#!/usr/bin/env python3
"""把状态侧账号映射落到 relay 后端策略目录（端口对齐的唯一落地点）。

为什么需要这个模块（L5R2 根因）：bridge relay 的**后端监听端口**完全由
``-policy-dir`` 里的 ``<name>.json`` 的 ``listen.backend`` 决定。colab-lab 侧的
自动端口分配（``colab-e``/``colab-f``/新账号）和 primary 迁移只写
``account-backends.json``（状态侧映射），从不改策略文件：

* primary 迁移：映射写 ``colab-a: 19006``、``state=done``，策略文件仍是
  ``19002``（与通用 ``colab`` 同端口，relay 直接跳过）→ **19006 从未监听**，
  但 ``capacity.serviceable`` 仍把这条租约算作可服务。
* 自动分配的账号：端口是“第一个空闲端口”，可能与仓库里的模板端口不一致
  （模板是静态的），同样需要按映射覆盖。

所以：repo 里的 ``harness/relay-backends/*.json`` 只作**模板**，实际生效端口
以映射（外加手写 rotation.json 的 accounts）为准；keepalive 每分钟调用
``reconcile``，控制器在迁移/验证时也会单独写一条。

用法::

    python3 -m harness.relay_policy --policy-dir DIR --src-dir DIR \\
        --mapping account-backends.json [--rotation-config rotation.json] [--dry-run]

退出码 0 表示“策略目录已与映射对齐”；异常时非 0，调用方（keepalive.sh）
会退回旧的静态安装，保证不会比原来更差。
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from pathlib import Path
from typing import Any, Iterable

#: relay 后端策略目录（keepalive.sh 里的 ``POLICY_DIR``）。
DEFAULT_POLICY_DIR = "~/.config/bridge/executors"
#: 仓库里的策略模板目录。
DEFAULT_SRC_DIR = Path(__file__).resolve().parent / "relay-backends"
#: 自动分配的账号没有模板时，用这份“完整执行端策略”派生（含 proxy_port）。
DEFAULT_TEMPLATE = Path(__file__).resolve().parent / "executor-colab.json"
#: 策略文件权限：只允许属主读（relay 密钥不在这里，但保持与 keepalive 一致）。
POLICY_MODE = 0o600
#: 自动分配端口的起点（与 rotation_controller.AUTO_PORT_START 一致）。
AUTO_PORT_START = 19002


def _read_json(path: Path | str) -> Any:
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def effective_ports(
    mapping: Any,
    *,
    configured: Any = None,
) -> dict[str, int]:
    """backend 名 → 生效端口。

    优先级（与 ``rotation_controller.resolve_account_configs`` 一致）：

    1. 手写 rotation.json 的 ``accounts``（用户意图，最高）；
    2. 状态侧映射 ``accounts``（自动分配，已持久化）；
    3. 状态侧映射 ``migrations``：**目标端口**（迁移/验证中都要提前绑定，
       否则对端永远不会监听，验证也永远不会通过）。
    """
    out: dict[str, int] = {}

    def _put(backend: Any, port: Any) -> None:
        if not isinstance(backend, str) or not backend:
            return
        if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
            return
        out[backend] = int(port)

    doc = mapping if isinstance(mapping, dict) else {}
    for entry in (doc.get("migrations") or {}).values():
        if isinstance(entry, dict):
            _put(entry.get("backend"), entry.get("to_port"))
    for entry in (doc.get("accounts") or {}).values():
        if isinstance(entry, dict):
            _put(entry.get("backend"), entry.get("port"))
    cfg = configured if isinstance(configured, dict) else {}
    for entry in (cfg.get("accounts") or {}).values():
        if isinstance(entry, dict):
            _put(entry.get("backend"), entry.get("port"))
    return out


def _first_free_port(used: Iterable[int], *, start: int = AUTO_PORT_START) -> int:
    """从 19002 起第一个没被占用的端口（与控制器的分配规则一致）。"""
    taken = {int(port) for port in used}
    port = int(start)
    while port in taken:
        port += 1
    return port


def _template_doc(src_dir: Path, template: Path | None) -> dict[str, Any]:
    """派生新后端策略时用的模板：``--template`` > 第一个 ``relay-backends/*.json``。"""
    candidates: list[Path] = []
    if template is not None:
        candidates.append(Path(template))
    if src_dir.is_dir():
        candidates.extend(sorted(src_dir.glob("*.json")))
    for path in candidates:
        doc = _read_json(path)
        if isinstance(doc, dict):
            return dict(doc)
    return {
        "version": 1,
        "kind": "colab",
        "tunnel": "wss://colab.uglycat.cc/v1/tunnel/register",
        "token_file": "~/.config/bridge/colab.token",
        "lease_file": "~/.config/bridge/colab-lease.json",
        "roots": ["/work", "/tmp", "/content"],
        "sessions": {"max": 5, "idle": "45m"},
        "path_map": {"/home/collin": "/work"},
        "priority": 50,
        "max_concurrent": 5,
        "agents": ["pi", "claude", "qoder"],
        "listen": {"relay": 18881},
    }


def build_policy(
    backend: str,
    port: int,
    *,
    base: dict[str, Any] | None = None,
    template: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """以 ``base``（现有策略，保留其 roots/sessions 等）或模板派生一份策略。"""
    doc = dict(base) if isinstance(base, dict) and base else dict(template or {})
    doc["version"] = doc.get("version") or 1
    doc["name"] = backend
    doc.setdefault("kind", "colab")
    listen = doc.get("listen") if isinstance(doc.get("listen"), dict) else {}
    listen = dict(listen)
    listen["backend"] = int(port)
    listen.setdefault("relay", 18881)
    doc["listen"] = listen
    # 通用后端专属字段不该被派生到具体后端策略里。
    doc.pop("proxy_port", None)
    return doc


def _atomic_write_json(path: Path, doc: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(doc, fh, ensure_ascii=False, indent=1)
            fh.write("\n")
        os.chmod(tmp, POLICY_MODE)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def write_backend_policy(
    policy_dir: Path | str,
    backend: str,
    port: int,
    *,
    src_dir: Path | str | None = None,
    template: Path | str | None = None,
) -> bool:
    """只写一条后端策略（迁移/验证用）。返回是否已就位。"""
    policy_dir = Path(policy_dir).expanduser()
    if not policy_dir.is_dir():
        return False
    src = Path(src_dir).expanduser() if src_dir else DEFAULT_SRC_DIR
    tpl_path = Path(template).expanduser() if template else DEFAULT_TEMPLATE
    target = policy_dir / f"{backend}.json"
    current = _read_json(target)
    if not isinstance(current, dict):
        for candidate in (src / f"{backend}.json", tpl_path):
            doc = _read_json(candidate)
            if isinstance(doc, dict):
                current = doc
                break
    doc = build_policy(
        backend,
        int(port),
        base=current if isinstance(current, dict) else None,
        template=_template_doc(src, tpl_path),
    )
    if _read_json(target) == doc:
        return True
    try:
        _atomic_write_json(target, doc)
    except OSError:
        return False
    return True


def reconcile(
    policy_dir: Path | str,
    src_dir: Path | str,
    mapping: Any,
    *,
    configured: Any = None,
    template: Path | str | None = None,
    dry_run: bool = False,
) -> dict[str, Any]:
    """把策略目录里的 ``listen.backend`` 对齐到映射端口，并补齐缺失的后端策略。

    不删除任何文件（``agent.json`` 等非 colab 策略不受影响）；内容相同时不重写
    （避免每分钟刷 mtime 让 relay 反复重载）。模板里没有映射的后端保留模板端口，
    但与映射端口撞车时顺移到下一个空闲端口（否则 relay 会因端口冲突跳过其中
    一个，表现就是“迁移已 done 但目标端口没监听”）。返回 ``{"written": [...],
    "unchanged": [...], "created": [...], "bumped": [...], "ports": {...}}``。
    """
    policy_dir = Path(policy_dir)
    src_dir = Path(src_dir)
    template_path = (
        Path(template).expanduser() if template else DEFAULT_TEMPLATE
    )
    ports = dict(effective_ports(mapping, configured=configured))
    tpl_doc = _template_doc(src_dir, template_path)
    written: list[str] = []
    unchanged: list[str] = []
    created: list[str] = []

    src_files = sorted(src_dir.glob("*.json")) if src_dir.is_dir() else []
    names: list[str] = []
    template_ports: dict[str, int] = {}
    for path in src_files:
        doc = _read_json(path)
        name = doc.get("name") if isinstance(doc, dict) else None
        name = name if isinstance(name, str) and name else path.stem
        if name in names:
            continue
        names.append(name)
        listen = doc.get("listen") if isinstance(doc, dict) else None
        port = listen.get("backend") if isinstance(listen, dict) else None
        if isinstance(port, int) and not isinstance(port, bool):
            template_ports[name] = port

    # 映射优先；模板端口与映射端口撞车时顺移，避免 relay 因端口冲突跳过其一。
    assigned = set(ports.values())
    bumped: list[str] = []
    for name, tpl_port in template_ports.items():
        if name in ports or tpl_port not in assigned:
            continue
        # 19002 永远归通用 colab（旧部署兼容），自动分配的端口从 19003 起。
        new_port = _first_free_port(assigned | {AUTO_PORT_START})
        ports[name] = new_port
        assigned.add(new_port)
        bumped.append(name)

    for name in names:
        target = policy_dir / f"{name}.json"
        current = _read_json(target)
        tpl = _read_json(src_dir / f"{name}.json")
        base = current if isinstance(current, dict) else (tpl if isinstance(tpl, dict) else {})
        port = ports.get(name)
        desired = dict(base)
        if port is not None:
            desired = build_policy(name, port, base=base, template=tpl_doc)
        if current == desired:
            unchanged.append(target.name)
            continue
        written.append(target.name)
        if not dry_run:
            _atomic_write_json(target, desired)

    # 映射里有、模板里没有的后端（自动分配的新账号）→ 派生一份。
    for backend, port in ports.items():
        if backend in names:
            continue
        target = policy_dir / f"{backend}.json"
        current = _read_json(target)
        desired = build_policy(
            backend,
            int(port),
            base=current if isinstance(current, dict) else None,
            template=tpl_doc,
        )
        if current == desired:
            unchanged.append(target.name)
            continue
        written.append(target.name)
        if current is None:
            created.append(target.name)
        if not dry_run:
            _atomic_write_json(target, desired)

    return {
        "written": sorted(written),
        "unchanged": sorted(unchanged),
        "created": sorted(created),
        "bumped": sorted(bumped),
        "ports": dict(sorted(ports.items())),
    }


def main(argv: Iterable[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="把账号映射端口同步到 relay 后端策略目录")
    parser.add_argument("--policy-dir", default=DEFAULT_POLICY_DIR)
    parser.add_argument("--src-dir", default=str(DEFAULT_SRC_DIR))
    parser.add_argument("--template", default=str(DEFAULT_TEMPLATE))
    parser.add_argument("--mapping", default="", help="account-backends.json")
    parser.add_argument("--rotation-config", default="", help="rotation.json（手写映射优先）")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(list(argv) if argv is not None else None)

    mapping = _read_json(Path(args.mapping).expanduser()) if args.mapping else {}
    configured = (
        _read_json(Path(args.rotation_config).expanduser()) if args.rotation_config else {}
    )
    try:
        summary = reconcile(
            Path(args.policy_dir).expanduser(),
            Path(args.src_dir).expanduser(),
            mapping,
            configured=configured,
            template=Path(args.template).expanduser(),
            dry_run=args.dry_run,
        )
    except OSError as exc:
        print(f"relay policy reconcile failed: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(summary, ensure_ascii=False))
    return 0


if __name__ == "__main__":  # pragma: no cover - CLI 入口
    raise SystemExit(main())
