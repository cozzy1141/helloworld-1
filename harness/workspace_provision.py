#!/usr/bin/env python3
"""租约 bootstrap 期四仓（bridge / colab-lab / newapi / one-agent）浅克隆。

背景：协作租约轮换后 ``/work`` 是空目录（没有 ``.git``），控制面挂载又只
包含 ``newapi`` 且 ``.git`` 可能缺失；把控制面整包 push 当唯一取码路径已被
证明不可靠。这里在租约 bootstrap 阶段（git 凭据已就绪之后、bridge 启动之前）
按 repo 独立做一次浅克隆：

* 目标：``/work/<repo>``（真实 ``.git`` + origin + 可解析 HEAD）；
* 幂等：已有 ``.git`` 一律跳过，不 fetch/reset，绝不覆盖 lane 脏树/未跟踪文件；
* 降级：单个 repo 失败只记证据（失败原因 + 脱敏截断 ≤300 字符），不拖垮
  bootstrap；其它 repo 照常可用，空仓 lane 仍可走自己的隔离 clone 回退；
* 有界：``--depth 1 --no-tags --single-branch``，超时可配；
* 凭据：只继承调用方 git 配置/credential.helper/insteadOf，不读/不写/不打印
  任何令牌；证据里的错误文本会去掉 URL userinfo 与 token 形态。

本模块只依赖标准库；bootstrap 渲染时把源码 base64 内嵌，因此控制面代码与租约
侧执行的是同一份实现（见 ``colab_templates._WORKSPACE_PROVISION_TEMPLATE``）。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Callable

#: 四仓清单（顺序固定）。okx 体积大且有独立只读镜像/硬链接机制
#: (okx_hygiene)，不在这条四仓 bootstrap 路径里重复克隆。
WORKSPACE_REPOS: tuple[dict[str, str], ...] = (
    {"name": "bridge", "url": "https://github.com/stickland1101/bridge.git"},
    {"name": "colab-lab", "url": "https://github.com/stickland1101/colab-lab.git"},
    {"name": "newapi", "url": "https://github.com/stickland1101/newapi.git"},
    {"name": "one-agent", "url": "https://github.com/stickland1101/one-agent.git"},
)
#: 兼容别名：调用方/验收脚本可按名字引用。
REPOS = WORKSPACE_REPOS
REPO_URLS = {item["name"]: item["url"] for item in WORKSPACE_REPOS}

DEFAULT_WORK_ROOT = "/work"
DEFAULT_STATE_REL = ".colab-lab/workspace-provision.json"
DEFAULT_DEPTH = 1
DEFAULT_TIMEOUT_S = 300
ERROR_TEXT_LIMIT = 300
MARKER = "__BRIDGE_WORKSPACE_PROVISION__"

_SECRET_PATTERNS = (
    # URL userinfo: https://user:pass@host -> https://[REDACTED]@host
    (r"(?i)(https?://)([^/\s@]+@)", r"\1[REDACTED]@"),
    (
        r"(?i)\b(authorization|proxy-authorization)\b(\s*[:=]\s*)(?:(?:bearer|basic|token)\s+)?[^\s,;\"']+",
        r"\1\2[REDACTED]",
    ),
    (r"(?i)\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{6,}", r"\1 [REDACTED]"),
    (
        r"""(?i)(\b["']?[A-Za-z0-9_-]{0,64}(?:token|secret|password|credential|capability)[A-Za-z0-9_-]{0,64}["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)""",
        r"\1[REDACTED]",
    ),
    (r"\bcb[tak]_[A-Za-z0-9_-]{8,}\b", "[REDACTED]"),
    (
        r"\b(?:gh[pousr]_[A-Za-z0-9]{8,}|github_pat_[A-Za-z0-9_]{8,}|ya29\.[A-Za-z0-9._-]{8,}|sk-[A-Za-z0-9_-]{8,})\b",
        "[REDACTED]",
    ),
)


def sanitize_text(text: Any, limit: int = ERROR_TEXT_LIMIT) -> str:
    """去除凭据形态并按字符数截断（默认 ≤300 字符）。"""
    raw = str(text or "")
    for pattern, repl in _SECRET_PATTERNS:
        raw = re.sub(pattern, repl, raw)
    try:
        lim = max(1, int(limit))
    except (TypeError, ValueError):
        lim = ERROR_TEXT_LIMIT
    return raw[:lim]


def _default_env(env: dict[str, str] | None = None) -> dict[str, str]:
    out = dict(os.environ if env is None else env)
    # 禁止交互式用户名/密码提示；保留既有 credential.helper / insteadOf / HOME。
    out["GIT_TERMINAL_PROMPT"] = "0"
    return out


def _run(
    argv: list[str],
    *,
    timeout: float,
    env: dict[str, str],
    runner: Callable[..., Any] | None = None,
) -> Any:
    if runner is not None:
        return runner(argv, timeout=timeout, env=env)
    return subprocess.run(
        argv,
        text=True,
        capture_output=True,
        timeout=timeout,
        env=env,
    )


def _result_text(result: Any, attr: str) -> str:
    value = getattr(result, attr, "")
    if isinstance(value, bytes):
        return value.decode("utf-8", "replace")
    return str(value or "")


def _classify_failure(text: str) -> str:
    low = (text or "").lower()
    if any(
        token in low
        for token in (
            "403",
            "401",
            "authentication failed",
            "could not read username",
            "terminal prompts disabled",
            "access denied",
            "invalid username or password",
            "permission denied",
        )
    ):
        return "auth_or_403"
    if "not found" in low or "404" in low or "does not appear to be a git repository" in low:
        return "not_found"
    return "clone_failed"


def _inspect_existing(
    target: Path,
    *,
    timeout: float,
    env: dict[str, str],
    runner: Callable[..., Any] | None = None,
) -> dict[str, str]:
    """只读探测已有 checkout 的 HEAD/origin；失败不抛错。"""
    head, origin = "", ""
    try:
        res = _run(
            ["git", "-C", str(target), "rev-parse", "--verify", "HEAD"],
            timeout=min(timeout, 30), env=env, runner=runner,
        )
        if getattr(res, "returncode", 1) == 0:
            head = _result_text(res, "stdout").strip()
    except Exception:  # noqa: BLE001 — 诊断只读，不影响跳过语义
        pass
    try:
        res = _run(
            ["git", "-C", str(target), "config", "--get", "remote.origin.url"],
            timeout=min(timeout, 30), env=env, runner=runner,
        )
        if getattr(res, "returncode", 1) == 0:
            origin = sanitize_text(_result_text(res, "stdout").strip(), 500)
    except Exception:  # noqa: BLE001
        pass
    return {"head": head, "origin": origin}


def _merge_preserve(src: str, dst: str) -> None:
    """把 clone 出来的文件移入已有非 git 目录；已存在路径一律保留不覆盖。"""
    for entry in os.listdir(src):
        s = os.path.join(src, entry)
        d = os.path.join(dst, entry)
        if os.path.isdir(s) and not os.path.islink(s):
            if not os.path.exists(d) and not os.path.islink(d):
                os.replace(s, d)
            elif os.path.isdir(d) and not os.path.islink(d):
                _merge_preserve(s, d)
                try:
                    os.rmdir(s)
                except OSError:
                    pass
            # 已存在的同名文件/链接：保留 lane 现场，不覆盖。
        elif not os.path.exists(d) and not os.path.islink(d):
            os.replace(s, d)


def _graft_clone(clone_dir: Path, target: Path) -> bool:
    """把已完成克隆移入 target（空目录/不存在直接替换，非空目录保留现场合并）。"""
    if not target.exists() and not target.is_symlink():
        os.replace(str(clone_dir), str(target))
        return True
    if target.is_symlink() or not target.is_dir():
        return False
    if not any(target.iterdir()):
        target.rmdir()
        os.replace(str(clone_dir), str(target))
        return True
    _merge_preserve(str(clone_dir), str(target))
    return (target / ".git").exists()


def _normalize_repos(repos: Any) -> list[dict[str, str]]:
    if repos is None:
        return [dict(item) for item in WORKSPACE_REPOS]
    out: list[dict[str, str]] = []
    for item in repos:
        if isinstance(item, str):
            name = os.path.basename(item.rstrip("/"))
            if name.endswith(".git"):
                name = name[:-4]
            out.append({"name": name, "url": item})
        elif isinstance(item, dict):
            name = str(item.get("name") or "").strip()
            url = str(item.get("url") or item.get("origin") or "").strip()
            if name and url:
                out.append({"name": name, "url": url})
        elif isinstance(item, (tuple, list)) and len(item) >= 2:
            out.append({"name": str(item[0]), "url": str(item[1])})
    return out


def provision_workspaces(
    work_root: str = DEFAULT_WORK_ROOT,
    repos: Any = None,
    runner: Callable[..., Any] | None = None,
    state_path: str | None = None,
    *,
    depth: int = DEFAULT_DEPTH,
    timeout_s: float = DEFAULT_TIMEOUT_S,
    env: dict[str, str] | None = None,
    filter_blobs: bool = False,
) -> dict[str, Any]:
    """幂等/有界/单仓隔离地准备四仓 checkout；永远返回证据字典不抛单仓错误。"""
    root = Path(str(work_root or DEFAULT_WORK_ROOT))
    repo_defs = _normalize_repos(repos)
    state_file = (
        str(state_path)
        if state_path is not None
        else str(root / DEFAULT_STATE_REL)
    )
    run_env = _default_env(env)
    try:
        depth_i = max(1, int(depth))
    except (TypeError, ValueError):
        depth_i = DEFAULT_DEPTH
    try:
        timeout_f = max(1.0, float(timeout_s))
    except (TypeError, ValueError):
        timeout_f = float(DEFAULT_TIMEOUT_S)

    result: dict[str, Any] = {
        "work_root": str(root),
        "repos": {},
        "provisioned": [],
        "existing": [],
        "failed": [],
        "ok": [],
        "degraded": False,
        "complete": False,
        "depth": depth_i,
        "timestamp": int(time.time()),
    }
    try:
        root.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        for spec in repo_defs:
            name = spec["name"]
            entry = {
                "name": name,
                "url": spec["url"],
                "target": str(root / name),
                "status": "failed",
                "reason": "work_root_unwritable",
                "head": "",
                "origin": "",
                "grafted": False,
                "depth": depth_i,
                "error": sanitize_text(f"{type(exc).__name__}: {exc}"),
            }
            result["repos"][name] = entry
            result["failed"].append(name)
        result["degraded"] = bool(result["failed"])
        result["complete"] = not result["failed"]
        return result

    tmp_parent = root / ".colab-lab" / "provision-tmp"
    for spec in repo_defs:
        name = spec["name"]
        url = spec["url"]
        target = root / name
        entry: dict[str, Any] = {
            "name": name,
            "url": sanitize_text(url, 500),
            "target": str(target),
            "status": "",
            "reason": "",
            "head": "",
            "origin": "",
            "grafted": False,
            "depth": depth_i,
            "error": "",
        }
        try:
            if (target / ".git").exists():
                info = _inspect_existing(target, timeout=timeout_f, env=run_env, runner=runner)
                entry.update(info)
                entry["status"] = "existing"
                entry["reason"] = "existing_git"
                result["existing"].append(name)
                result["ok"].append(name)
                result["repos"][name] = entry
                continue

            if target.exists() and (
                target.is_symlink() or not target.is_dir()
            ):
                entry["status"] = "failed"
                entry["reason"] = "target_not_directory"
                entry["error"] = sanitize_text("target exists and is not a directory")
                result["failed"].append(name)
                result["repos"][name] = entry
                continue

            try:
                tmp_parent.mkdir(parents=True, exist_ok=True)
            except OSError:
                pass
            tmp_root = tempfile.mkdtemp(prefix=f".{name}.", dir=str(tmp_parent))
            clone_dir = os.path.join(tmp_root, "checkout")
            argv = [
                "git",
                "clone",
                "--depth",
                str(depth_i),
                "--no-tags",
                "--single-branch",
            ]
            if filter_blobs:
                argv += ["--filter=blob:none"]
            argv += [url, clone_dir]
            try:
                try:
                    proc = _run(
                        argv, timeout=timeout_f, env=run_env, runner=runner
                    )
                    rc = int(getattr(proc, "returncode", 1))
                    out = _result_text(proc, "stdout")
                    err = _result_text(proc, "stderr")
                    failure_reason = "" if rc == 0 else _classify_failure(err + "\n" + out)
                    if rc == 0 and not (Path(clone_dir) / ".git").exists():
                        rc = 1
                        failure_reason = "clone_failed"
                        err = err or "clone succeeded without .git"
                except subprocess.TimeoutExpired as exc:
                    rc = -1
                    failure_reason = "timeout"
                    out = _result_text(exc, "stdout")
                    err = _result_text(exc, "stderr") or f"timeout after {timeout_f}s"
                except Exception as exc:  # noqa: BLE001 — 单仓失败降级
                    rc = -1
                    failure_reason = "clone_failed"
                    out, err = "", f"{type(exc).__name__}: {exc}"

                if rc != 0:
                    detail = (err or out or f"git clone rc={rc}").strip()
                    entry["status"] = "failed"
                    entry["reason"] = failure_reason or "clone_failed"
                    entry["error"] = sanitize_text(detail)
                    result["failed"].append(name)
                    result["repos"][name] = entry
                    continue

                head = ""
                try:
                    probe = _run(
                        ["git", "-C", clone_dir, "rev-parse", "--verify", "HEAD"],
                        timeout=min(timeout_f, 30),
                        env=run_env,
                        runner=runner,
                    )
                    if getattr(probe, "returncode", 1) == 0:
                        head = _result_text(probe, "stdout").strip()
                except Exception:  # noqa: BLE001
                    head = ""

                was_existing = target.exists()
                if not _graft_clone(Path(clone_dir), target):
                    entry["status"] = "failed"
                    entry["reason"] = "target_not_directory"
                    entry["error"] = sanitize_text("could not place checkout into target")
                    result["failed"].append(name)
                    result["repos"][name] = entry
                    continue

                entry["status"] = "provisioned"
                entry["reason"] = "grafted" if was_existing else "cloned"
                entry["grafted"] = bool(was_existing)
                entry["head"] = head
                entry["origin"] = sanitize_text(url, 500)
                result["provisioned"].append(name)
                result["ok"].append(name)
                result["repos"][name] = entry
            finally:
                shutil.rmtree(tmp_root, ignore_errors=True)
        except Exception as exc:  # noqa: BLE001 — 绝对不让单仓异常冒泡
            entry["status"] = "failed"
            entry["reason"] = "unexpected_error"
            entry["error"] = sanitize_text(f"{type(exc).__name__}: {exc}")
            if name not in result["failed"]:
                result["failed"].append(name)
            result["repos"][name] = entry

    try:
        if tmp_parent.exists() and not any(tmp_parent.iterdir()):
            tmp_parent.rmdir()
    except OSError:
        pass

    result["degraded"] = bool(result["failed"])
    result["complete"] = bool(not result["failed"] and len(result["ok"]) == len(repo_defs))

    if state_file:
        try:
            state_p = Path(state_file)
            state_p.parent.mkdir(parents=True, exist_ok=True)
            tmp_state = str(state_p) + ".tmp"
            with open(tmp_state, "w", encoding="utf-8") as f:
                json.dump(result, f, sort_keys=True, ensure_ascii=False)
                f.write("\n")
            os.replace(tmp_state, str(state_p))
        except OSError:
            pass
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="provision four repos into a work root")
    parser.add_argument("--work-root", default=DEFAULT_WORK_ROOT)
    parser.add_argument("--state-path", default=None)
    parser.add_argument("--depth", type=int, default=DEFAULT_DEPTH)
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S)
    parser.add_argument(
        "--repo",
        action="append",
        default=None,
        help="override repo as name=url (repeatable)",
    )
    args = parser.parse_args(argv)
    repos = None
    if args.repo:
        repos = []
        for item in args.repo:
            if "=" not in item:
                parser.error("--repo expects name=url")
            name, url = item.split("=", 1)
            repos.append({"name": name, "url": url})
    result = provision_workspaces(
        work_root=args.work_root,
        repos=repos,
        state_path=args.state_path,
        depth=args.depth,
        timeout_s=args.timeout,
    )
    print(MARKER, json.dumps(result, sort_keys=True, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
