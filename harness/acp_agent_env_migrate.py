#!/usr/bin/env python3
"""把 codeg custom-agent spec 里的密钥迁到凭证库 + acp-remote env 文件。

背景：`custom-agent-*.json` 的 `spec.binary.*.env` 里长期躺着
ANTHROPIC_AUTH_TOKEN 等明文。acp-remote 已经支持 `-env-from` /
ACP_REMOTE_ENV_FILE，所以可以把密钥从 spec 里拿掉，只留 non-secret 的
`-set`。

本工具默认 **dry-run**：只打印会迁移哪些 key（不打印值）。
`--apply` 才会：
  1. 写/合并凭证库条目（默认 bridge/acp-remote）；
  2. 渲染 ~/.config/bridge/acp-remote.env（0600，不打印值）；
  3. 输出 `<spec>.migrated.json`（0600），其中 secret 已删除，
     env 里补 ACP_REMOTE_ENV_FILE。
原始 spec 默认**不覆盖**；确认后再 `--in-place`。

注意：codeg 的实际 agent 定义在 codeg 的 DB 里，不是这些备份 JSON。
本工具不会调用 codeg API；`--apply` 后仍需用 codeg 管理接口/UI 重新保存
一次（或导入 .migrated.json）。这样避免在未确认的情况下改线上 agent。

用法：
    python3 harness/acp_agent_env_migrate.py                    # dry-run
    python3 harness/acp_agent_env_migrate.py --apply            # 写 vault/env/migrated
    python3 harness/acp_agent_env_migrate.py --apply --in-place # 覆盖原 spec（先备份）
"""

from __future__ import annotations

import argparse
import copy
import glob
import json
import os
import re
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))

import acp_env  # noqa: E402
import cred  # noqa: E402

SECRET_RE = re.compile(r"(TOKEN|KEY|SECRET|PASSWORD|AUTH)", re.I)
DEFAULT_SPEC_GLOB = str(Path.home() / ".local/state/bridge/custom-agent-*.json")
DEFAULT_ENTRY = "bridge/acp-remote"


def iter_envs(node: object, path: str = ""):
    """遍历 spec，产出 (路径, env dict)；只认 key 恰好是 env 的 dict。"""
    if isinstance(node, dict):
        for key, value in node.items():
            child = f"{path}.{key}" if path else key
            if key == "env" and isinstance(value, dict):
                yield child, value
            else:
                yield from iter_envs(value, child)
    elif isinstance(node, list):
        for i, value in enumerate(node):
            yield from iter_envs(value, f"{path}[{i}]")


def split_env(env: dict) -> tuple[dict[str, str], dict[str, str]]:
    secrets: dict[str, str] = {}
    plain: dict[str, str] = {}
    for key, value in env.items():
        if not acp_env.ENV_RE.match(str(key)):
            raise SystemExit(f"非法环境变量名：{key!r}")
        text = str(value)
        if any(ch in text for ch in "\n\r\x00"):
            raise SystemExit(f"{key} 的值含换行/NUL")
        (secrets if SECRET_RE.search(str(key)) else plain)[str(key)] = text
    return secrets, plain


def sanitize(spec: dict, env_file: str) -> dict:
    out = copy.deepcopy(spec)
    for _, env in iter_envs(out):
        _, plain = split_env(env)
        env.clear()
        env.update(plain)
        env.setdefault("ACP_REMOTE_ENV_FILE", env_file)
    return out


def load_vault(path: str, key_file: str) -> cred.Vault:
    kwargs = {}
    if path:
        kwargs["path"] = Path(path).expanduser()
    if key_file:
        kwargs["key_path"] = Path(key_file).expanduser()
    return cred.Vault(**kwargs) if kwargs else cred.Vault()


def existing_env(vault: cred.Vault, entry: str) -> dict[str, str]:
    try:
        payload = vault.get(entry)
    except Exception:
        return {}
    if isinstance(payload, dict) and isinstance(payload.get("env"), dict):
        return {str(k): str(v) for k, v in payload["env"].items()}
    if isinstance(payload, dict):
        return {str(k): str(v) for k, v in payload.items()}
    return {}


def write_secure(path: Path, data: bytes) -> None:
    path = path.expanduser()
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="迁移 custom-agent spec 密钥")
    ap.add_argument(
        "--spec", action="append", default=[], help="spec JSON（可重复；默认 custom-agent-*.json）"
    )
    ap.add_argument("--entry", default=DEFAULT_ENTRY, help=f"凭证库条目（默认 {DEFAULT_ENTRY}）")
    ap.add_argument("--env-out", default=str(acp_env.DEFAULT_OUT), help="acp-remote env 输出")
    ap.add_argument("--vault", default="", help="凭证库路径（默认 cred.VAULT_PATH）")
    ap.add_argument("--key-file", default="", help="master.key 路径")
    ap.add_argument("--apply", action="store_true", help="真正写 vault/env/migrated 文件")
    ap.add_argument("--in-place", action="store_true", help="覆盖原 spec（先写 .bak）")
    ap.add_argument("--force", action="store_true", help="同一 key 值冲突时以最后一份为准")
    ap.add_argument("--json", action="store_true", help="机器可读输出（仍不含值）")
    args = ap.parse_args(argv)

    specs = args.spec or sorted(glob.glob(DEFAULT_SPEC_GLOB))
    if not specs:
        print("没有找到 custom-agent spec；用 --spec 指定", file=sys.stderr)
        return 2
    env_out = str(Path(args.env_out).expanduser())
    all_secrets: dict[str, str] = {}
    all_plain: dict[str, str] = {}
    report: list[dict[str, Any]] = []
    for spec_path in specs:
        p = Path(spec_path).expanduser()
        try:
            spec = json.loads(p.read_text())
        except Exception as exc:  # noqa: BLE001
            print(f"{p}: 读取/解析失败：{type(exc).__name__}: {exc}", file=sys.stderr)
            return 1
        found = 0
        for _path, env in iter_envs(spec):
            secrets, plain = split_env(env)
            found += len(secrets)
            for key, value in secrets.items():
                if key in all_secrets and all_secrets[key] != value and not args.force:
                    print(
                        f"冲突：{key} 在两个 spec 里值不同；加 --force 以最后一份为准",
                        file=sys.stderr,
                    )
                    return 1
                all_secrets[key] = value
            all_plain.update(plain)
        report.append(
            {
                "spec": str(p),
                "secret_keys": sorted({k for _, env in iter_envs(spec) for k in split_env(env)[0]}),
                "secrets": found,
            }
        )

    result = {
        "specs": report,
        "secret_keys": sorted(all_secrets),
        "env_out": env_out,
        "entry": args.entry,
        "apply": bool(args.apply),
    }
    result["written"] = []

    def emit() -> None:
        if args.json:
            json.dump(result, sys.stdout, indent=2, ensure_ascii=False)
            print()
            return
        for row in report:
            print(
                f"{row['spec']}: {row['secrets']} 个密钥 -> {', '.join(row['secret_keys']) or '（无）'}"
            )
        print(f"vault 条目: {args.entry}（{len(all_secrets)} 个 key）")
        print(f"env 输出: {env_out}")
        for path in result["written"]:
            print(f"wrote {path}")

    if not args.apply:
        emit()
        notice = "dry-run：未写任何文件。确认后加 --apply。"
        print(notice, file=sys.stderr if args.json else sys.stdout)
        return 0
    if not all_secrets:
        emit()
        print("没有发现密钥，无需迁移。", file=sys.stderr if args.json else sys.stdout)
        return 0

    vault = load_vault(args.vault, args.key_file)
    merged = existing_env(vault, args.entry)
    merged.update(all_secrets)
    vault.put(args.entry, {"env": merged}, meta={"source": "acp_agent_env_migrate"})
    write_secure(Path(env_out), acp_env.render(merged))
    result["written"].append(env_out)

    for row in report:
        p = Path(row["spec"])
        try:
            spec = json.loads(p.read_text())
        except Exception as exc:  # noqa: BLE001
            print(f"{p}: 重新读取失败：{exc}", file=sys.stderr)
            continue
        clean = sanitize(spec, env_out)
        target = p if args.in_place else p.with_suffix(p.suffix + ".migrated.json")
        if args.in_place:
            backup = p.with_suffix(p.suffix + ".bak")
            write_secure(backup, p.read_bytes())
            result["written"].append(str(backup))
        write_secure(target, json.dumps(clean, indent=2, ensure_ascii=False).encode() + b"\n")
        result["written"].append(str(target))
    emit()
    print(
        "注意：codeg 的实际 agent 定义需用其管理接口/UI 重新保存 .migrated.json。",
        file=sys.stderr if args.json else sys.stdout,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
