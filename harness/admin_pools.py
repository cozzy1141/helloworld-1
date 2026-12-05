#!/usr/bin/env python3
"""Admin 租约池聚合：kaggle / modelscope / survival 三池快照 + 控制 + 账号导入。

设计约束：
- stdlib-only，所有路径可注入（测试用临时目录），默认走环境变量/家目录。
- 凭据只写 0600 文件，永不进入返回值、日志、审计字段。
- 标记文件双格式兼容：旧 ``{"lease_id": "..."}`` 与 SNT-3
  ``{"leases": {id: {...}}}`` 字典并存；写回时统一用 leases 字典，
  读旧格式时自动归一化（与 feat/snt3-sentinel-slots-20261204 的
  sentinel.normalize_marker 语义一致）。
"""

from __future__ import annotations

import json
import os
import re
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

HARNESS_DIR = Path(__file__).resolve().parent

PROVIDERS = ("kaggle", "modelscope", "survival")
POOL_PROVIDERS = ("kaggle", "modelscope")  # 文件态池；survival 走 admin 的 LeaseManager

SLUG_RE = re.compile(r"^[a-z0-9_-]{1,32}$")
LEASE_ID_RE = re.compile(r"^[0-9A-Za-z_.-]{1,128}$")

SENTINEL_STATE_ENV = "COLAB_LAB_SENTINEL_STATE"
DEFAULT_SENTINEL_STATE = "~/.local/state/colab-lab/kaggle-sentinel.json"
SURVIVAL_LOG_ENV = "COLAB_LAB_SURVIVAL_LOG"

KAGGLE_REGISTER_TIMEOUT_S = 5400
MODELSCOPE_REGISTER_TIMEOUT_S = 1800
SURVIVAL_REGISTER_TIMEOUT_S = 5400

DEFAULT_KAGGLE_STATE = "~/.local/state/colab-lab/kaggle-lease-state.json"
DEFAULT_MODELSCOPE_STATE = "~/.local/state/colab-lab/modelscope-lease-state.json"
DEFAULT_KAGGLE_BUDGET = "~/.local/state/colab-lab/kaggle-lease-budget.json"
DEFAULT_MODELSCOPE_BUDGET = "~/.local/state/colab-lab/modelscope-lease-budget.json"
DEFAULT_SURVIVAL_STATE = "~/.config/bridge/colab-lease.json"
DEFAULT_KAGGLE_ACCOUNTS = str(HARNESS_DIR / "kaggle-accounts.json")
DEFAULT_MODELSCOPE_SITES = str(HARNESS_DIR / "modelscope-accounts.json")

#: 人话状态：把机器 status 翻给管理员看。
STATUS_TEXT = {
    "queued": "排队等资源",
    "starting": "启动中（等 REGISTER）",
    "active": "在线服务中",
    "draining": "让位中（等接班）",
    "stopping": "停机中",
    "stopped": "已停止",
    "failed": "失败",
    "lost": "丢失（疑似死亡）",
    "none": "无租约",
}


@dataclass
class PoolPaths:
    """三池用到的全部文件路径；测试整体替换为临时目录。"""

    kaggle_state_file: str = DEFAULT_KAGGLE_STATE
    modelscope_state_file: str = DEFAULT_MODELSCOPE_STATE
    kaggle_budget_file: str = DEFAULT_KAGGLE_BUDGET
    modelscope_budget_file: str = DEFAULT_MODELSCOPE_BUDGET
    survival_state_file: str = DEFAULT_SURVIVAL_STATE
    kaggle_accounts_file: str = DEFAULT_KAGGLE_ACCOUNTS
    modelscope_sites_file: str = DEFAULT_MODELSCOPE_SITES
    sentinel_marker_file: str = DEFAULT_SENTINEL_STATE
    survival_log_file: str = ""
    token_dir: str = ""  # 导入凭据落盘目录；空 = 按 provider 默认位置

    def resolve(self) -> "PoolPaths":
        """环境变量覆盖（与 config/sentinel 的约定一致）。"""
        return PoolPaths(
            kaggle_state_file=os.environ.get("COLAB_LAB_KAGGLE_STATE", self.kaggle_state_file),
            modelscope_state_file=os.environ.get(
                "COLAB_LAB_MODELSCOPE_STATE", self.modelscope_state_file
            ),
            kaggle_budget_file=os.environ.get("COLAB_LAB_KAGGLE_BUDGET", self.kaggle_budget_file),
            modelscope_budget_file=os.environ.get(
                "COLAB_LAB_MODELSCOPE_BUDGET", self.modelscope_budget_file
            ),
            survival_state_file=os.environ.get(
                "COLAB_LAB_SURVIVAL_STATE", self.survival_state_file
            ),
            kaggle_accounts_file=self.kaggle_accounts_file,
            modelscope_sites_file=self.modelscope_sites_file,
            sentinel_marker_file=os.environ.get(SENTINEL_STATE_ENV, self.sentinel_marker_file),
            survival_log_file=os.environ.get(SURVIVAL_LOG_ENV, self.survival_log_file),
            token_dir=self.token_dir,
        )


def default_paths(survival_state_file: str = "") -> PoolPaths:
    p = PoolPaths()
    if survival_state_file:
        p.survival_state_file = survival_state_file
    return p.resolve()


# —— 标记文件：双格式兼容 ——


def _number(value: Any, default: float = 0.0) -> float:
    try:
        return float(value)
    except (TypeError, ValueError):
        return default


def normalize_marker(doc: Any) -> dict[str, Any]:
    """归一化为 ``{"leases": {id: row}}``；旧 ``lease_id`` 单租约并入字典。"""
    if not isinstance(doc, dict):
        return {"leases": {}}
    leases = doc.get("leases")
    rows: dict[str, Any] = {}
    if isinstance(leases, dict):
        for lease_id, row in leases.items():
            if isinstance(row, dict) and str(lease_id):
                rows[str(lease_id)] = dict(row)
    elif isinstance(leases, list):  # published 文件是列表形态
        for row in leases:
            if isinstance(row, dict) and str(row.get("id") or ""):
                rows[str(row["id"])] = dict(row)
    legacy_id = str(doc.get("lease_id") or "").strip()
    if legacy_id and legacy_id not in rows:
        rows[legacy_id] = {
            "provider": str(doc.get("provider") or "kaggle"),
            "slot": int(_number(doc.get("slot"), 0)),
            "mode": str(doc.get("mode") or "busy"),
            "since": _number(doc.get("since") or doc.get("started"), 0),
        }
    out = {k: v for k, v in doc.items() if k not in ("lease_id", "leases")}
    out["leases"] = rows
    return out


def load_marker(path: str | Path | None = None) -> dict[str, Any]:
    p = Path(path or os.environ.get(SENTINEL_STATE_ENV, DEFAULT_SENTINEL_STATE)).expanduser()
    try:
        doc = json.loads(p.read_text())
    except (OSError, ValueError):
        return {"leases": {}}
    return normalize_marker(doc)


def save_marker(doc: dict[str, Any], path: str | Path | None = None) -> None:
    """原子写回；统一用 leases 字典格式（旧 lease_id 字段不再保留）。"""
    p = Path(path or os.environ.get(SENTINEL_STATE_ENV, DEFAULT_SENTINEL_STATE)).expanduser()
    p.parent.mkdir(parents=True, exist_ok=True)
    norm = normalize_marker(doc)
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(norm, ensure_ascii=False, indent=1))
    os.replace(tmp, p)


def marker_lease(doc: Any, lease_id: str) -> dict[str, Any] | None:
    row = normalize_marker(doc).get("leases", {}).get(str(lease_id))
    return dict(row) if isinstance(row, dict) else None


def set_marker_lease(
    lease_id: str, *, provider: str, enabled: bool, now: float, path: str | Path | None = None
) -> dict[str, Any]:
    """哨兵开关落标记文件；enable 写入 leases 字典，disable 摘除。返回新标记。"""
    doc = load_marker(path)
    rows = doc.setdefault("leases", {})
    if enabled:
        rows[str(lease_id)] = {
            "provider": provider,
            "slot": 2,
            "mode": "busy",
            "since": int(now),
        }
    else:
        rows.pop(str(lease_id), None)
    save_marker(doc, path)
    return doc


# —— 池状态读取（兼容内部 state 字典形态与 published 列表形态）——


def _read_json(path: str | Path, default: Any) -> Any:
    try:
        return json.loads(Path(path).expanduser().read_text())
    except (OSError, ValueError):
        return default


def _atomic_write(path: str | Path, doc: Any) -> None:
    p = Path(path).expanduser()
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=1))
    os.replace(tmp, p)


def load_pool_leases(path: str | Path) -> dict[str, dict[str, Any]]:
    """读池状态文件为 {lease_id: rec}；leases 为 dict 或 list 都认。"""
    doc = _read_json(path, {})
    if not isinstance(doc, dict):
        return {}
    leases = doc.get("leases")
    rows: dict[str, dict[str, Any]] = {}
    if isinstance(leases, dict):
        for k, v in leases.items():
            if isinstance(v, dict) and str(k):
                rows[str(k)] = dict(v)
    elif isinstance(leases, list):
        for v in leases:
            if isinstance(v, dict) and str(v.get("id") or ""):
                rows[str(v["id"])] = dict(v)
    return rows


def save_pool_leases(path: str | Path, rows: dict[str, dict[str, Any]], now: float) -> None:
    _atomic_write(path, {"version": 1, "updated": int(now), "leases": rows})


def load_budget(path: str | Path) -> dict[str, Any]:
    doc = _read_json(path, {})
    if not isinstance(doc, dict):
        return {"day": "", "accounts": {}}
    accounts = doc.get("accounts")
    return {
        "day": str(doc.get("day") or ""),
        "accounts": {str(k): int(_number(v)) for k, v in accounts.items()}
        if isinstance(accounts, dict)
        else {},
    }


def load_pool_accounts(provider: str, paths: PoolPaths) -> list[dict[str, Any]]:
    """账号元数据（slug/开关/日限额）；只读配置，**从不打开 token 文件**。"""
    if provider == "kaggle":
        doc = _read_json(paths.kaggle_accounts_file, {})
        default_limit = int(_number(doc.get("max_starts_per_day"), 10)) if isinstance(doc, dict) else 10
        rows = doc.get("accounts") if isinstance(doc, dict) else []
        out = []
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict) or not SLUG_RE.match(str(row.get("slug") or "")):
                continue
            out.append({
                "slug": str(row["slug"]).lower(),
                "username": str(row.get("username") or row["slug"]),
                "enabled": bool(row.get("enabled", True)),
                "limit": int(_number(row.get("max_starts_per_day"), default_limit)),
                "max_concurrent": max(1, int(_number(row.get("max_concurrent"), 1))),
            })
        return out
    if provider == "modelscope":
        doc = _read_json(paths.modelscope_sites_file, {})
        default_limit = int(_number(doc.get("max_deploys_per_day"), 20)) if isinstance(doc, dict) else 20
        rows = doc.get("accounts") if isinstance(doc, dict) else []
        out = []
        for row in rows if isinstance(rows, list) else []:
            if not isinstance(row, dict) or not SLUG_RE.match(str(row.get("slug") or "")):
                continue
            out.append({
                "slug": str(row["slug"]).lower(),
                "site": str(row.get("site") or "cn").lower(),
                "owner": str(row.get("owner") or row["slug"]),
                "enabled": bool(row.get("enabled", True)),
                "limit": int(_number(row.get("max_deploys_per_day"), default_limit)),
                "max_concurrent": max(1, int(_number(row.get("max_concurrent"), 1))),
            })
        return out
    return []


def account_limit(provider: str, slug: str, paths: PoolPaths) -> int:
    for row in load_pool_accounts(provider, paths):
        if row["slug"] == slug:
            return int(row.get("limit") or 0)
    return 0


def status_text(status: Any) -> str:
    return STATUS_TEXT.get(str(status or ""), str(status or "") or "未知")


def register_trio(provider: str, rec: dict[str, Any]) -> dict[str, int]:
    """REGISTER 三件套：超时秒数 / 推送时刻 / REGISTER 截止时刻。"""
    timeout = {
        "kaggle": KAGGLE_REGISTER_TIMEOUT_S,
        "modelscope": MODELSCOPE_REGISTER_TIMEOUT_S,
        "survival": SURVIVAL_REGISTER_TIMEOUT_S,
    }.get(provider, SURVIVAL_REGISTER_TIMEOUT_S)
    since_push = int(_number(rec.get("since_push") or rec.get("started") or rec.get("created"), 0))
    return {
        "timeout_s": timeout,
        "since_push": since_push,
        "deadline": since_push + timeout if since_push else 0,
    }


def build_card(
    provider: str,
    rec: dict[str, Any],
    marker: dict[str, Any],
    budget: dict[str, Any],
    paths: PoolPaths,
    now: float,
) -> dict[str, Any]:
    """一张租约池卡片：人话状态/排队时长/预算条/哨兵徽标/REGISTER 三件套。"""
    lease_id = str(rec.get("id") or "")
    account = str(rec.get("account") or "")
    used = int(budget.get("accounts", {}).get(account, 0))
    expires = int(_number(rec.get("expires_at"), 0))
    row = marker_lease(marker, lease_id)
    return {
        "provider": provider,
        "id": lease_id,
        "account": account,
        "backend": str(rec.get("backend") or f"{provider}-{account}"),
        "site": str(rec.get("site") or ""),
        "status": str(rec.get("status") or ""),
        "status_text": status_text(rec.get("status")),
        "role": str(rec.get("role") or "active"),
        "draining": bool(rec.get("draining")),
        "queue_latency_s": int(_number(rec.get("queue_latency_s"), 0)),
        "started": int(_number(rec.get("started") or rec.get("created"), 0)),
        "expires_at": expires,
        "remaining_s": max(0, expires - int(now)) if expires else None,
        "sentinel": bool(rec.get("sentinel")) or row is not None,
        "sentinel_since": int(_number((row or {}).get("since"), 0)) if row else 0,
        "register": register_trio(provider, rec),
        "budget": {"day": budget.get("day") or "", "used": used,
                   "limit": account_limit(provider, account, paths) if provider in POOL_PROVIDERS else 0},
        "endpoint": str(rec.get("endpoint") or ""),
        "probe_failures": int(_number(rec.get("probe_failures"), 0)),
        "last_error": str(rec.get("last_error") or rec.get("error") or "")[:200],
        "lost_reason": str(rec.get("lost_reason") or ""),
        "generation": int(_number(rec.get("generation"), 1)),
    }


def survival_log_tail(path: str | Path, limit: int = 20) -> list[dict[str, Any]]:
    """生存日志（JSONL）尾部 N 条；缺文件返回空表。只取非敏感字段。"""
    if not path:
        return []
    try:
        lines = Path(path).expanduser().read_text().splitlines()
    except OSError:
        return []
    out: list[dict[str, Any]] = []
    for line in lines[-max(1, limit) * 4:]:
        try:
            row = json.loads(line)
        except ValueError:
            continue
        if not isinstance(row, dict):
            continue
        out.append({
            "ts": _number(row.get("ts") or row.get("time") or row.get("at"), 0),
            "provider": str(row.get("provider") or row.get("kind") or ""),
            "mode": str(row.get("mode") or ""),
            "event": str(row.get("event") or row.get("type") or row.get("status") or ""),
        })
    return out[-max(1, limit):]


def _pool_state_file(provider: str, paths: PoolPaths) -> str:
    return {
        "kaggle": paths.kaggle_state_file,
        "modelscope": paths.modelscope_state_file,
        "survival": paths.survival_state_file,
    }[provider]


def _pool_budget_file(provider: str, paths: PoolPaths) -> str:
    return {
        "kaggle": paths.kaggle_budget_file,
        "modelscope": paths.modelscope_budget_file,
    }.get(provider, "")


def snapshot_pool(provider: str, paths: PoolPaths, now: float | None = None) -> dict[str, Any]:
    """一个池的只读快照：卡片 + 账号 + 预算 + 哨兵标记 + 生存日志尾部。"""
    if provider not in PROVIDERS:
        raise ValueError(f"未知池：{provider}")
    now = time.time() if now is None else now
    marker = load_marker(paths.sentinel_marker_file)
    budget = load_budget(_pool_budget_file(provider, paths)) if provider in POOL_PROVIDERS else {"day": "", "accounts": {}}
    rows = load_pool_leases(_pool_state_file(provider, paths))
    cards = [
        build_card(provider, rec, marker, budget, paths, now)
        for rec in sorted(rows.values(), key=lambda r: str(r.get("id") or ""))
    ]
    return {
        "provider": provider,
        "generated_at": int(now),
        "leases": cards,
        "accounts": load_pool_accounts(provider, paths) if provider in POOL_PROVIDERS else [],
        "sentinel_enabled": [k for k in marker.get("leases", {})],
        "survival_log": survival_log_tail(paths.survival_log_file, 12) if provider == "survival" else [],
    }


# —— 池控制操作（文件态池直接改状态文件；survival 由 admin 的 LeaseManager 接管）——


class PoolError(Exception):
    def __init__(self, message: str, error_code: str = "pool_error", status: int = 400) -> None:
        super().__init__(message)
        self.error_code = error_code
        self.status = status


def _require_pool_provider(provider: str) -> str:
    if provider not in POOL_PROVIDERS:
        raise PoolError(f"该操作只支持 kaggle/modelscope 池：{provider}", "bad_provider", 404)
    return provider


def _require_lease_id(lease_id: str) -> str:
    if not LEASE_ID_RE.match(lease_id or ""):
        raise PoolError("非法租约 id", "bad_lease_id")
    return lease_id


def stop_pool_lease(provider: str, lease_id: str, paths: PoolPaths, now: float) -> dict[str, Any]:
    """停租约：状态落 stopped + 摘哨兵标记；返回更新后的记录。"""
    _require_pool_provider(provider)
    _require_lease_id(lease_id)
    state = _pool_state_file(provider, paths)
    rows = load_pool_leases(state)
    rec = rows.get(lease_id)
    if rec is None:
        raise PoolError(f"没有这个租约：{lease_id}", "lease_not_found", 404)
    rec["status"] = "stopped"
    rec["lost_reason"] = "manual_stop"
    rec["updated"] = int(now)
    rec["sentinel"] = False
    rows[lease_id] = rec
    save_pool_leases(state, rows, now)
    set_marker_lease(lease_id, provider=provider, enabled=False, now=now, path=paths.sentinel_marker_file)
    return dict(rec)


def takeover_pool_lease(provider: str, lease_id: str, paths: PoolPaths, now: float) -> dict[str, Any]:
    """接班：当前租约标 draining 让位，由控制器开后继接班。"""
    _require_pool_provider(provider)
    _require_lease_id(lease_id)
    state = _pool_state_file(provider, paths)
    rows = load_pool_leases(state)
    rec = rows.get(lease_id)
    if rec is None:
        raise PoolError(f"没有这个租约：{lease_id}", "lease_not_found", 404)
    if rec.get("status") not in ("active", "starting", "queued", "draining"):
        raise PoolError(f"租约当前状态 {rec.get('status')} 不能接班", "bad_state", 409)
    rec["draining"] = True
    rec["draining_since"] = int(now)
    rec["role"] = "draining"
    rec["updated"] = int(now)
    rows[lease_id] = rec
    save_pool_leases(state, rows, now)
    return dict(rec)


def set_pool_sentinel(
    provider: str, lease_id: str, enabled: bool, paths: PoolPaths, now: float
) -> dict[str, Any]:
    """哨兵开关：标记文件 + 池记录双写；survival 池只写标记文件。"""
    if provider not in PROVIDERS:
        raise PoolError(f"未知池：{provider}", "bad_provider", 404)
    _require_lease_id(lease_id)
    doc = set_marker_lease(
        lease_id, provider=provider, enabled=enabled, now=now, path=paths.sentinel_marker_file
    )
    state = _pool_state_file(provider, paths)
    if provider in POOL_PROVIDERS:
        rows = load_pool_leases(state)
        rec = rows.get(lease_id)
        if rec is None:
            raise PoolError(f"没有这个租约：{lease_id}", "lease_not_found", 404)
        rec["sentinel"] = bool(enabled)
        rec["sentinel_since"] = int(now) if enabled else 0
        rec["updated"] = int(now)
        rows[lease_id] = rec
        save_pool_leases(state, rows, now)
    return {"lease_id": lease_id, "sentinel": bool(enabled), "marker_leases": sorted(doc.get("leases", {}))}


# —— 账号导入：探针先行，凭据只落 0600 文件，永不回显 ——


ProbeFn = Callable[[str, dict[str, Any]], tuple[bool, str]]


def validate_import_entry(provider: str, entry: Any) -> dict[str, str]:
    """校验单条导入项；返回归一化后的 {slug, token, ...}，token 不外泄。"""
    if provider not in POOL_PROVIDERS:
        raise PoolError("provider 只能是 kaggle 或 modelscope", "bad_provider")
    if not isinstance(entry, dict):
        raise PoolError("账号项必须是 JSON 对象", "bad_entry")
    slug = str(entry.get("slug") or "").strip().lower()
    if not SLUG_RE.match(slug):
        raise PoolError("slug 只能小写字母/数字/_/-，1-32 位", "bad_slug")
    token = str(entry.get("token") or "")
    if len(token) < 8:
        raise PoolError("token 太短，不是合法凭据", "bad_token")
    out = {"slug": slug, "token": token, "note": str(entry.get("note") or "")[:200]}
    if provider == "kaggle":
        out["username"] = str(entry.get("username") or slug).strip() or slug
    else:
        site = str(entry.get("site") or "cn").strip().lower()
        if not re.match(r"^[a-z0-9_-]{1,16}$", site):
            raise PoolError("site 非法", "bad_site")
        out["site"] = site
        out["owner"] = str(entry.get("owner") or slug).strip() or slug
    return out


def default_probe(provider: str, entry: dict[str, Any], timeout_s: float = 8.0) -> tuple[bool, str]:
    """默认探针：真 HTTP 验证凭据；测试用注入的假 probe 替换。只返回 ok/detail（不含凭据）。"""
    try:
        if provider == "kaggle":
            req = urllib.request.Request(
                "https://www.kaggle.com/api/v1/kernels/list?pageSize=1",
                headers={"Authorization": "Basic " + _basic(entry["username"], entry["token"])},
            )
            with urllib.request.urlopen(req, timeout=timeout_s) as resp:
                resp.read(256)
                return True, f"http_{resp.status}"
        return _modelscope_probe(entry, timeout_s)
    except Exception as exc:  # noqa: BLE001 — 探针失败原因脱敏后返回
        return False, f"{type(exc).__name__}"


def _modelscope_probe(entry: dict[str, Any], timeout_s: float = 8.0) -> tuple[bool, str]:
    """modelscope 凭据探针：只认服务端真校验 Bearer 的端点。

    F1 修复（2026-12-05）：旧实现打 ``/openapi/v1/models?pageSize=1``，该列表端点
    不校验凭据（伪造 Bearer 也回 200），导致假 token 判成功并落盘 0600。
    现改用身份端点 ``GET /openapi/v1/users/me``：伪造/缺失 Bearer → 401
    ``InvalidAuthentication``（cn 与 ai 站点一致实测）。
    若该端点给出非鉴权类失败（404/405/5xx/网络异常），回退到官方 SDK 的
    ``POST /api/v1/login``（body ``{"AccessToken": token}``，伪造 → 400
    ``Code 10010103009``）再判一次；任一路径明确拒绝即判失败。
    """
    token = str(entry["token"])
    site = str(entry.get("site") or "cn")
    root = _modelscope_site_root(site).rstrip("/")
    primary_reason = ""
    try:
        req = urllib.request.Request(
            root + "/openapi/v1/users/me",
            headers={"Authorization": "Bearer " + token},
        )
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            resp.read(256)
            return True, f"http_{resp.status}"
    except urllib.error.HTTPError as exc:
        # 401/403 = 服务端明确拒绝该 token，直接判失败，不做回退（避免兜圈判真）。
        if exc.code in (401, 403):
            return False, f"HTTPError"
        primary_reason = f"HTTPError_{exc.code}"
    except Exception as exc:  # noqa: BLE001
        primary_reason = type(exc).__name__
    try:
        body = json.dumps({"AccessToken": token}).encode("utf-8")
        req = urllib.request.Request(
            root + "/api/v1/login",
            data=body,
            method="POST",
            headers={
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
            },
        )
        with urllib.request.urlopen(req, timeout=timeout_s) as resp:
            resp.read(256)
            return True, f"http_{resp.status}"
    except Exception as exc:  # noqa: BLE001
        reason = type(exc).__name__
        if primary_reason and primary_reason != reason:
            reason = f"{primary_reason}/{reason}"
        return False, reason


def _basic(user: str, token: str) -> str:
    import base64

    return base64.b64encode(f"{user}:{token}".encode()).decode()


def _modelscope_site_root(site: str) -> str:
    return {
        "cn": "https://modelscope.cn",
        "ai": "https://www.modelscope.ai",
    }.get(site, "https://modelscope.cn")


def _modelscope_api_base(site: str) -> str:
    return _modelscope_site_root(site) + "/openapi/v1"


def write_token_file(path: str | Path, token: str) -> str:
    """凭据只落 0600 文件；返回落盘路径。父目录一并 0700。"""
    p = Path(path).expanduser()
    p.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(p.parent, 0o700)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as fh:
        fh.write(token + "\n")
        fh.flush()
        os.fsync(fh.fileno())
    os.chmod(p, 0o600)
    return str(p)


def _default_token_path(provider: str, entry: dict[str, str], paths: PoolPaths) -> str:
    if paths.token_dir:
        return str(Path(paths.token_dir).expanduser() / f"{provider}-{entry['slug']}.token")
    home = Path.home()
    if provider == "kaggle":
        return str(home / ".config" / "kaggle" / f"token-{entry['slug']}")
    return str(home / ".config" / "modelscope" / f"token-{entry['slug']}-{entry.get('site', 'cn')}")


def _upsert_account(provider: str, entry: dict[str, str], token_file: str, paths: PoolPaths) -> None:
    """账号配置 upsert：只写 token_file 路径，**token 值不进配置文件**。"""
    if provider == "kaggle":
        path, key = paths.kaggle_accounts_file, "accounts"
        row = {
            "slug": entry["slug"], "username": entry.get("username") or entry["slug"],
            "token_file": token_file, "enabled": True, "note": entry.get("note") or "",
        }
    else:
        path, key = paths.modelscope_sites_file, "accounts"
        row = {
            "slug": entry["slug"], "site": entry.get("site") or "cn",
            "owner": entry.get("owner") or entry["slug"], "token_file": token_file,
            "enabled": True, "note": entry.get("note") or "",
        }
    doc = _read_json(path, {})
    if not isinstance(doc, dict):
        doc = {"version": 1, key: []}
    rows = doc.setdefault(key, [])
    if not isinstance(rows, list):
        raise PoolError("账号配置损坏（accounts 不是列表）", "accounts_corrupt", 500)
    rows[:] = [r for r in rows if isinstance(r, dict) and str(r.get("slug") or "") != entry["slug"]]
    rows.append(row)
    _atomic_write(path, doc)


def import_accounts(
    provider: str,
    entries: list[Any],
    paths: PoolPaths,
    probe: ProbeFn | None = None,
    now: float | None = None,
) -> list[dict[str, Any]]:
    """单/批量导入：逐条先探针，通过才落 0600 凭据 + 账号配置。返回逐条结果（无 token）。"""
    probe = probe or default_probe
    results: list[dict[str, Any]] = []
    for raw in entries:
        try:
            entry = validate_import_entry(provider, raw)
        except PoolError as exc:
            results.append({"slug": str(raw.get("slug") or "") if isinstance(raw, dict) else "",
                            "ok": False, "error_code": exc.error_code, "error": str(exc)})
            continue
        safe = {k: v for k, v in entry.items() if k != "token"}
        ok, detail = probe(provider, entry)
        if not ok:
            results.append({**safe, "ok": False, "error_code": "probe_failed",
                            "error": f"探针未通过：{detail}"})
            continue
        token_file = write_token_file(_default_token_path(provider, entry, paths), entry["token"])
        _upsert_account(provider, entry, token_file, paths)
        results.append({**safe, "ok": True, "token_file": token_file})
    return results
