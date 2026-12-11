#!/usr/bin/env python3
"""执行端二次装载器（Phase 1，框架层）。

职责边界（刻意收窄）：

* 本模块**不知道任何 agent / mcp / skill 的名字**；它只读清单、按 ``installer``
  id 调用调用方注册的 installer、把每个单元的结果写进状态文件并打印证据行。
* agent / mcp / skill / artifact 都是“二次安装单元”。每个单元自带 manifest：
  名字、版本、来源、依赖、启用条件、健康检查、是否可 fail bootstrap。
* 配置是单一 YAML（Goose 式 profile + 默认 profile），MCP 用 Registry 式
  ``server.json``，skill 目录按 Agent Skills 规范读 ``SKILL.md`` frontmatter。
* 配置里禁放凭据；本模块只接受路径/版本/sha/installer id，不接受 token。

本文件同时被控制面 import（用于收集并嵌入 manifest）和被 Colab 侧 bootstrap
``exec``（loader 本体随 bootstrap 下发），因此只用标准库、不 import harness 包。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from pathlib import Path
from typing import Any, Callable

DEFAULT_CONFIG_NAME = "executor.yaml"
DEFAULT_STATE_DIR = "/work/.executor"
STATE_FILE_NAME = "state.json"
EVIDENCE_MARKER = "__EXECUTOR_UNITS__"

_SECRET_KEY_RE = re.compile(
    r"(token|password|passwd|secret|api[_-]?key|credential|authorization|private[_-]?key)",
    re.IGNORECASE,
)
_URL_SECRET_RE = re.compile(r"https?://[^/\s:@]+:[^@\s]+@")
_SECTIONS = ("agents", "mcp", "skills", "artifacts")
_OK_PREFIXES = ("cached", "installed", "downloaded", "cache-hit", "ok", "installed-skills")
_FAIL_PREFIXES = (
    "error", "failed", "npm-failed", "fatal", "required", "no-node", "no-npm",
    "bad-node", "node-too-old", "pi-missing", "pi-exec-failed", "unavailable",
    "missing", "invalid",
)


class ConfigError(ValueError):
    """配置/manifest 非法（含凭据泄漏）——启动期显式失败，不静默降级。"""


# —— 最小 YAML 子集解析器（不为 Phase 1 引入 PyYAML 依赖） ——
# 支持：缩进 map / list-of-map / 内联 [] {} / 注释 / 单双引号 / bool/null/数字。
# 配置文件本身就是这份解析器支持的子集；JSON（YAML 1.2 flow style）也直接接受。


def _strip_comment(line: str) -> str:
    quote = ""
    for i, ch in enumerate(line):
        if quote:
            if ch == quote and (i == 0 or line[i - 1] != "\\"):
                quote = ""
            continue
        if ch in ("'", '"'):
            quote = ch
        elif ch == "#" and (i == 0 or line[i - 1].isspace()):
            return line[:i]
    return line


def _scalar(text: str) -> Any:
    token = text.strip()
    if not token:
        return None
    if token.startswith(("{", "[")):
        try:
            return json.loads(token)
        except ValueError:
            # YAML flow style 允许单引号；退回到简单替换后再试。
            try:
                return json.loads(token.replace("'", '"'))
            except ValueError:
                return token
    if len(token) >= 2 and token[0] == token[-1] == '"':
        try:
            return json.loads(token)
        except ValueError:
            return token[1:-1]
    if len(token) >= 2 and token[0] == token[-1] == "'":
        return token[1:-1].replace("''", "'")
    low = token.lower()
    if low in ("true", "yes", "on"):
        return True
    if low in ("false", "no", "off"):
        return False
    if low in ("null", "~", "none"):
        return None
    try:
        return int(token)
    except ValueError:
        pass
    try:
        return float(token)
    except ValueError:
        pass
    return token


def parse_yaml(text: str) -> Any:
    """解析本项目 executor.yaml 使用的 YAML 子集；JSON 输入原样接受。"""
    stripped = (text or "").strip()
    if not stripped:
        return {}
    if stripped.startswith(("{", "[")):
        try:
            return json.loads(stripped)
        except ValueError as exc:
            raise ConfigError(f"YAML/JSON 解析失败: {exc}") from exc

    lines: list[tuple[int, str]] = []
    for raw in stripped.splitlines():
        content = _strip_comment(raw).rstrip()
        if not content.strip():
            continue
        indent = len(content) - len(content.lstrip(" "))
        lines.append((indent, content.strip()))
    if not lines:
        return {}

    pos = 0

    def parse_map(indent: int) -> dict[str, Any]:
        nonlocal pos
        out: dict[str, Any] = {}
        while pos < len(lines):
            cur_indent, content = lines[pos]
            if cur_indent < indent or content.startswith("- "):
                break
            if cur_indent > indent:
                raise ConfigError(f"YAML 缩进异常: {content!r}")
            if ":" not in content:
                raise ConfigError(f"YAML 映射缺少 ':': {content!r}")
            key, rest = content.split(":", 1)
            key = key.strip().strip("'\"")
            if not key:
                raise ConfigError("YAML 映射 key 为空")
            rest = rest.strip()
            pos += 1
            if rest:
                out[key] = _scalar(rest)
                continue
            if pos < len(lines) and lines[pos][0] > indent:
                out[key] = parse_block(lines[pos][0])
            else:
                out[key] = None
        return out

    def parse_list(indent: int) -> list[Any]:
        nonlocal pos
        out: list[Any] = []
        while pos < len(lines):
            cur_indent, content = lines[pos]
            if cur_indent != indent or not (content == "-" or content.startswith("- ")):
                break
            rest = content[1:].strip()
            pos += 1
            if not rest:
                if pos < len(lines) and lines[pos][0] > indent:
                    out.append(parse_block(lines[pos][0]))
                else:
                    out.append(None)
                continue
            if ":" in rest and not rest.startswith(("{", "[")):
                # 把 "- key: value" 改写成同缩进的 map 首行，后续行自然并入。
                lines.insert(pos, (indent + 2, rest))
                out.append(parse_map(indent + 2))
                continue
            out.append(_scalar(rest))
        return out

    def parse_block(indent: int) -> Any:
        if lines[pos][1] == "-" or lines[pos][1].startswith("- "):
            return parse_list(indent)
        return parse_map(indent)

    value = parse_block(lines[0][0])
    if pos != len(lines):
        raise ConfigError(f"YAML 未能完整解析，停在 {lines[pos][1]!r}")
    return value


def assert_no_credentials(value: Any, path: str = "config") -> None:
    """递归拒绝配置/manifest 中的凭据字段或 URL 内联密码。"""
    if isinstance(value, dict):
        for key, item in value.items():
            key_text = str(key)
            if _SECRET_KEY_RE.search(key_text) and item not in (None, "", False, [], {}):
                raise ConfigError(f"{path}.{key_text} 不允许出现凭据字段")
            assert_no_credentials(item, f"{path}.{key_text}")
    elif isinstance(value, list):
        for i, item in enumerate(value):
            assert_no_credentials(item, f"{path}[{i}]")
    elif isinstance(value, str) and _URL_SECRET_RE.search(value):
        raise ConfigError(f"{path} 不允许 URL 内联凭据")


def load_config(text: str) -> dict[str, Any]:
    doc = parse_yaml(text)
    if not isinstance(doc, dict):
        raise ConfigError("executor 配置顶层必须是映射")
    assert_no_credentials(doc)
    if int(doc.get("version") or 0) != 1:
        raise ConfigError("executor 配置 version 只支持 1")
    profiles = doc.get("profiles")
    if not isinstance(profiles, dict) or not profiles:
        raise ConfigError("executor 配置缺少 profiles")
    default = str(doc.get("default_profile") or "")
    if default not in profiles:
        raise ConfigError(f"default_profile {default!r} 不在 profiles 中")
    for name, profile in profiles.items():
        if not isinstance(profile, dict):
            raise ConfigError(f"profile {name!r} 必须是映射")
        for section in _SECTIONS:
            rows = profile.get(section) or []
            if not isinstance(rows, list):
                raise ConfigError(f"profile {name!r}.{section} 必须是列表")
    return doc


def load_skill_manifest(skill_text: str, *, dir_key: str = "") -> dict[str, Any]:
    """按 Agent Skills 规范读 SKILL.md frontmatter，不发明新格式。"""
    lines = (skill_text or "").splitlines()
    if not lines or lines[0].strip() != "---":
        raise ConfigError(f"SKILL.md 缺少 frontmatter: {dir_key}")
    end = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), -1)
    if end < 0:
        raise ConfigError(f"SKILL.md frontmatter 未闭合: {dir_key}")
    front = parse_yaml("\n".join(lines[1:end]))
    if not isinstance(front, dict) or not front.get("name") or not front.get("description"):
        raise ConfigError(f"SKILL.md 必须包含 name/description: {dir_key}")
    meta = front.get("metadata") if isinstance(front.get("metadata"), dict) else {}
    return {
        "name": str(front["name"]),
        "version": str(meta.get("version") or "1"),
        "kind": "skill",
        "source": {"type": "agent-skills", "dir": dir_key, "file": "SKILL.md"},
        "description": str(front["description"]),
        "dependencies": meta.get("dependencies") or {},
        "enabled": meta.get("enabled", True),
        "enabled_when": meta.get("enabled_when") or "always",
        "health_check": meta.get("health_check") or {"file": "SKILL.md"},
        "installer": meta.get("installer") or "unavailable",
        "bootstrap_fatal": bool(meta.get("bootstrap_fatal", False)),
    }


def collect_manifest_files(
    config_text: str,
    *,
    config_dir: str | Path = "",
    manifest_root: str | Path = "",
) -> dict[str, Any]:
    """控制面侧：把配置引用的所有 manifest 收集成可嵌入的字典。

    返回 ``{"files": {相对路径: 文本}, "dirs": {相对路径: {"SKILL.md": 文本}}}``。
    租约上没有仓库 checkout，所有 manifest 必须随 bootstrap 一起下发。
    """
    doc = load_config(config_text)
    base = Path(manifest_root) if manifest_root else Path(config_dir)
    files: dict[str, str] = {}
    dirs: dict[str, dict[str, str]] = {}
    for profile in doc["profiles"].values():
        for section in _SECTIONS:
            for entry in profile.get(section) or []:
                if not isinstance(entry, dict):
                    continue
                rel = str(entry.get("manifest") or "")
                if rel:
                    if rel not in files:
                        path = Path(rel)
                        if not path.is_absolute():
                            path = base / path
                        files[rel] = Path(path).read_text(encoding="utf-8")
                    continue
                skill_dir = str(entry.get("dir") or "")
                if skill_dir and section == "skills" and skill_dir not in dirs:
                    path = Path(skill_dir)
                    if not path.is_absolute():
                        path = base / path
                    skill_file = path / "SKILL.md"
                    dirs[skill_dir] = {"SKILL.md": skill_file.read_text(encoding="utf-8")}
    return {"files": files, "dirs": dirs}


def _version_tuple(value: Any) -> tuple[int, ...] | None:
    parts = str(value).strip().lstrip("v").split(".")
    if len(parts) > 4 or not all(p.isdigit() for p in parts):
        return None
    return tuple(int(p) for p in parts) + (0,) * (4 - len(parts))


def evaluate_when(expr: Any, facts: dict[str, Any], unit: dict[str, Any] | None = None) -> bool:
    """通用启用条件求值；只认识事实键与比较运算符，不认识任何 agent 名字。"""
    text = str(expr or "always").strip()
    if text in ("", "always", "true", "yes", "on"):
        return True
    if text in ("never", "false", "no", "off"):
        return False
    if text == "explicit":
        return bool((unit or {}).get("explicit_optin"))
    match = re.match(r"^([A-Za-z_][\w.]*)\s*(>=|<=|==|!=|>|<)\s*(.+)$", text)
    if not match:
        raise ConfigError(f"不支持的 enabled_when: {text!r}")
    key, op, wanted = match.groups()
    have = facts.get(key)
    if key == "node" and have is None:
        have = facts.get("node_version")
    if have is None:
        return False
    hv, wv = _version_tuple(have), _version_tuple(wanted)
    if hv is not None and wv is not None:
        left: Any = hv
        right: Any = wv
    else:
        left, right = str(have), str(wanted).strip("'\"")
    return {
        ">=": left >= right, "<=": left <= right, "==": left == right,
        "!=": left != right, ">": left > right, "<": left < right,
    }[op]


def _normalize_result(raw: Any) -> tuple[str, str]:
    text = str(raw if raw is not None else "").strip()
    low = text.lower()
    if low in ("", "skipped"):
        return "skipped", text
    if low.startswith("disabled"):
        return "skipped", text
    if any(low.startswith(p) for p in _FAIL_PREFIXES):
        return "failed", text
    if any(low.startswith(p) for p in _OK_PREFIXES):
        return "ok", text
    # installer 返回一个裸版本号（历史 install_pi 行为）按成功处理。
    return "ok", text


def _unit_digest(unit: dict[str, Any]) -> str:
    payload = {
        "name": unit.get("name"),
        "kind": unit.get("kind"),
        "version": unit.get("version"),
        "source": unit.get("source"),
        "installer": unit.get("installer"),
        "sha256": unit.get("sha256") or (unit.get("health_check") or {}).get("sha256", ""),
    }
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()


def _atomic_write_text(path: Path, text: str, *, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


class ExecutorLoader:
    """框架层装载器：不认识任何单元名字，只执行清单。"""

    def __init__(
        self,
        config: str | dict[str, Any],
        *,
        config_dir: str | Path = DEFAULT_STATE_DIR,
        manifests: dict[str, Any] | None = None,
    ) -> None:
        raw = load_config(config) if isinstance(config, str) else config
        assert_no_credentials(raw)
        self.config = raw
        self.config_dir = Path(config_dir)
        self.manifests = manifests or {"files": {}, "dirs": {}}

    def select(self, profile: str = "") -> dict[str, Any]:
        name = str(profile or self.config.get("default_profile") or "")
        profiles = self.config["profiles"]
        if name not in profiles:
            raise ConfigError(f"executor profile 不存在: {name!r}")
        return {"name": name, **profiles[name]}

    def _read(self, rel: str) -> str:
        key = str(rel)
        embedded = (self.manifests.get("files") or {}).get(key)
        if embedded is not None:
            return embedded
        path = Path(key)
        if not path.is_absolute():
            path = self.config_dir / path
        return path.read_text(encoding="utf-8")

    def resolve(self, profile: dict[str, Any]) -> list[dict[str, Any]]:
        out: list[dict[str, Any]] = []
        for section in _SECTIONS:
            for entry in profile.get(section) or []:
                if not isinstance(entry, dict):
                    raise ConfigError(f"profile {profile['name']}.{section} 条目必须是映射")
                merged = dict(entry)
                rel = str(entry.get("manifest") or "")
                if rel:
                    doc = parse_yaml(self._read(rel))
                    if not isinstance(doc, dict):
                        raise ConfigError(f"manifest 必须是映射: {rel}")
                    assert_no_credentials(doc, rel)
                    doc.update({k: v for k, v in entry.items() if k != "manifest"})
                    merged = doc
                elif section == "skills" and entry.get("dir"):
                    skill_dir = str(entry["dir"])
                    embedded_dir = (self.manifests.get("dirs") or {}).get(skill_dir) or {}
                    skill_text = embedded_dir.get("SKILL.md")
                    if skill_text is None:
                        path = Path(skill_dir)
                        if not path.is_absolute():
                            path = self.config_dir / path
                        skill_text = (path / "SKILL.md").read_text(encoding="utf-8")
                    doc = load_skill_manifest(skill_text, dir_key=skill_dir)
                    doc.update({k: v for k, v in entry.items() if k != "dir"})
                    merged = doc
                if not merged.get("name"):
                    raise ConfigError("单元 manifest 缺少 name")
                merged.setdefault("kind", section)
                merged["section"] = section
                if "enabled" in entry:
                    merged["explicit_optin"] = bool(entry["enabled"])
                out.append(merged)
        names = [str(u["name"]) for u in out]
        if len(names) != len(set(names)):
            raise ConfigError(f"profile {profile['name']} 存在重复单元名")
        return out

    def install(
        self,
        profile: str = "",
        *,
        installers: dict[str, Callable[[dict[str, Any], dict[str, Any]], Any]] | None = None,
        facts: dict[str, Any] | None = None,
        state_path: str | Path | None = None,
        skip_sections: tuple[str, ...] = (),
        emit: Callable[[str], None] = print,
    ) -> dict[str, Any]:
        """按 profile 顺序安装单元；单单元失败只降级，fatal 单元单独上报。"""
        selected = self.select(profile)
        units = [u for u in self.resolve(selected) if u["section"] not in skip_sections]
        installers = installers or {}
        facts = dict(facts or {})
        # env 只参与条件求值，绝不写进 state / marker / 证据行。
        facts.setdefault("env", dict(os.environ))
        state_file = Path(state_path or self.config_dir / STATE_FILE_NAME)
        marker_dir = state_file.parent / "units"
        marker_dir.mkdir(parents=True, exist_ok=True, mode=0o700)

        # 配置副本随租约落盘：轮换/重建不因为控制面配置变更而丢 profile 语义。
        _atomic_write_text(
            self.config_dir / DEFAULT_CONFIG_NAME,
            json.dumps(self.config, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        )

        summaries: list[dict[str, Any]] = []
        by_section: dict[str, dict[str, str]] = {s: {} for s in _SECTIONS}
        fatal: list[str] = []
        done: dict[str, str] = {}
        started = int(time.time())

        for unit in units:
            name = str(unit["name"])
            digest = _unit_digest(unit)
            marker = marker_dir / (re.sub(r"[^A-Za-z0-9_.-]", "_", name)[:80] + ".sha256")
            previous = ""
            try:
                previous = marker.read_text(encoding="utf-8").strip()
            except OSError:
                pass
            deps = unit.get("dependencies") or {}
            dep_names = deps.get("units") or []
            unmet = [d for d in dep_names if done.get(str(d)) not in ("ok", "cached")]
            node_min = deps.get("node_min") or ""
            if node_min and not evaluate_when("node>=%s" % node_min, facts, unit):
                unmet.append("node>=%s" % node_min)

            if unit.get("enabled") is False:
                status, detail = "skipped", "disabled"
            elif not evaluate_when(unit.get("enabled_when"), facts, unit):
                status, detail = "skipped", "condition-not-met"
            elif unmet:
                status, detail = "degraded", "unsatisfied:" + ",".join(map(str, unmet))
            else:
                installer = installers.get(str(unit.get("installer") or ""))
                if installer is None:
                    status, detail = "degraded", "no-installer"
                else:
                    try:
                        status, detail = _normalize_result(installer(unit, facts))
                    except Exception as exc:  # 单单元失败不冒泡
                        status, detail = "failed", f"{type(exc).__name__}: {str(exc)[:120]}"
                    if status == "ok":
                        _atomic_write_text(marker, digest + "\n")

            if status == "ok" and detail.lower().startswith("cached"):
                status = "cached"
            done[name] = status if status in ("ok", "cached") else "failed"
            by_section.setdefault(str(unit.get("section")), {})[name] = status
            row = {
                "name": name,
                "kind": str(unit.get("kind") or ""),
                "section": str(unit.get("section") or ""),
                "installer": str(unit.get("installer") or ""),
                "version": str(unit.get("version") or ""),
                "status": status,
                "detail": detail[:160],
                "marker_hit": previous == digest,
                "sha256": digest,
                "required": bool(unit.get("bootstrap_fatal")),
            }
            summaries.append(row)
            if status in ("failed", "degraded") and unit.get("bootstrap_fatal"):
                fatal.append(f"{name}:{status}:{detail[:80]}")
            marker_name = str(unit.get("marker") or "")
            if marker_name and status in ("ok", "cached"):
                emit(f"{marker_name} {unit.get('version') or detail}")

        summaries.sort(key=lambda r: r["name"])
        state = {
            "version": 1,
            "profile": selected["name"],
            "default_model": str(selected.get("default_model") or ""),
            "updated": int(time.time()),
            "elapsed_s": int(time.time()) - started,
            "fatal": fatal,
            "units": summaries,
        }
        _atomic_write_text(state_file, json.dumps(state, indent=2, sort_keys=True) + "\n")
        emit(EVIDENCE_MARKER + " " + json.dumps(
            {"profile": selected["name"], "units": summaries}, sort_keys=True
        ))
        emit("__EXECUTOR_PROFILE__ " + selected["name"])
        emit("__EXECUTOR_MODEL__ " + state["default_model"])
        return {
            "profile": selected["name"],
            "default_model": state["default_model"],
            "fatal": fatal,
            "units": summaries,
            "by_section": by_section,
            "state_path": str(state_file),
        }


def main(argv: list[str] | None = None) -> int:
    """控制面离线自检：打印默认/指定 profile 的单元清单，不执行任何安装。"""
    import argparse

    parser = argparse.ArgumentParser(description="executor loader 清单自检")
    parser.add_argument("--config", default="")
    parser.add_argument("--profile", default="")
    parser.add_argument("--manifest-root", default="")
    args = parser.parse_args(argv)
    here = Path(__file__).resolve().parent.parent
    config_path = Path(args.config or here / DEFAULT_CONFIG_NAME)
    text = config_path.read_text(encoding="utf-8")
    loader = ExecutorLoader(
        text,
        config_dir=config_path.parent,
        manifests=collect_manifest_files(
            text, config_dir=config_path.parent,
            manifest_root=args.manifest_root or here / "harness" / "executor" / "manifests",
        ),
    )
    selected = loader.select(args.profile)
    rows = loader.resolve(selected)
    print(json.dumps({
        "profile": selected["name"],
        "default_model": selected.get("default_model", ""),
        "units": [{"name": u.get("name"), "kind": u.get("kind"), "installer": u.get("installer")}
                  for u in rows],
    }, indent=2, sort_keys=True, ensure_ascii=False))
    return 0


# 嵌入 bootstrap 时 __name__ 也是 "__main__"，用哨兵避免误跑离线自检 CLI。
if __name__ == "__main__" and not globals().get("EXECUTOR_EMBEDDED"):
    raise SystemExit(main())
