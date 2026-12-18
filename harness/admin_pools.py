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
import sys
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

HARNESS_DIR = Path(__file__).resolve().parent
if str(HARNESS_DIR) not in sys.path:
    sys.path.insert(0, str(HARNESS_DIR))

import executor_telemetry  # noqa: E402
import provider_status as pstatus  # noqa: E402

PROVIDERS = ("kaggle", "modelscope", "survival")
POOL_PROVIDERS = ("kaggle", "modelscope")  # 文件态池；survival 走 admin 的 LeaseManager
#: 支持“控制台添加/禁用/删除 + 先校验后落盘”凭据的池（目前只有 kaggle）。
MANAGED_ACCOUNT_PROVIDERS = ("kaggle",)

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
DEFAULT_PROVIDER_STATUS_DIR = "~/.local/state/colab-lab/provider-status"
# legacy 池名 → 控制器规范 provider 名（survival 池即 colab 控制器）；聚合时按
# canonical 名去重，discovered 状态文档优先于 legacy 兼容映射。
LEGACY_PROVIDER_ALIASES = {"survival": "colab"}


def canonical_provider(provider: Any) -> str:
    name = str(provider or "").strip().lower()
    return LEGACY_PROVIDER_ALIASES.get(name, name)
DEFAULT_KAGGLE_ACCOUNTS = str(HARNESS_DIR / "kaggle-accounts.json")
DEFAULT_MODELSCOPE_SITES = str(HARNESS_DIR / "modelscope-accounts.json")

#: 首屏分区判据：当前在租赁约族 / 历史终态族。
CURRENT_LEASE_STATUSES = ("active", "warm", "starting", "queued", "draining", "stopping")
HISTORY_LEASE_STATUSES = ("lost", "stopped", "failed", "expired", "closed", "deleted")
#: 当前族排序：正在服务的排最前，让位/停机的排后面。
_LEASE_STATUS_RANK = {
    "active": 0,
    "warm": 1,
    "starting": 2,
    "queued": 3,
    "draining": 4,
    "stopping": 5,
}

#: kaggle.json 上限（真实文件 ~100 字节；限长避免把大文件塞进请求体）。
KAGGLE_JSON_MAX_BYTES = 8192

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
    provider_status_dir: str = DEFAULT_PROVIDER_STATUS_DIR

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
            provider_status_dir=os.environ.get(
                pstatus.ENV_STATUS_DIR, self.provider_status_dir
            ),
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


def credential_present(token_file: str) -> bool:
    """凭据文件是否存在且非空；**只查存在性/大小，不读内容**。"""
    if not token_file:
        return False
    try:
        p = Path(token_file).expanduser()
        return p.is_file() and p.stat().st_size > 0
    except OSError:
        return False


def account_status_text(enabled: bool, credential_ok: bool) -> str:
    """账号列表只报状态，不报任何凭据内容。"""
    if not enabled:
        return "已禁用"
    return "可用" if credential_ok else "缺凭据"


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
            enabled = bool(row.get("enabled", True))
            cred_ok = credential_present(str(row.get("token_file") or ""))
            out.append({
                "slug": str(row["slug"]).lower(),
                "username": str(row.get("username") or row["slug"]),
                "enabled": enabled,
                "credential_ok": cred_ok,
                "status_text": account_status_text(enabled, cred_ok),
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


def _lease_sort_key(card: dict[str, Any]) -> tuple[Any, ...]:
    status = str(card.get("status") or card.get("state") or "").strip().lower()
    return (
        _LEASE_STATUS_RANK.get(status, 9),
        -int(_number(card.get("remaining_s"), 0)),
        -int(_number(card.get("started") or card.get("created"), 0)),
        str(card.get("id") or ""),
    )


def lease_sections(cards: list[dict[str, Any]], now: float | None = None) -> dict[str, Any]:
    """租约卡片分区：``current`` 当前在场（首屏）/ ``history`` 历史（折叠）。

    这是“当前在场过滤 + 排序 + 计数”的**唯一实现**：UI 只消费返回的
    三个字段，别的 lane（如 console-lease-list）要改口径就在这里改，
    不要在前端或路由里再写一套过滤。

    判据：status 命中当前族 → current；命中终态族 → history；
    未知/空 status 用 ``expires_at`` 与 ``remaining_s`` 兜底（未过期算在场）。
    排序：current 先按状态优先级（active 最前），再按剩余时间、启动时间倒序；
    history 按最后更新/到期倒序，最新的历史在前。
    """
    now_f = time.time() if now is None else float(now)
    current: list[dict[str, Any]] = []
    history: list[dict[str, Any]] = []
    for card in cards or []:
        if not isinstance(card, dict):
            continue
        status = str(card.get("status") or card.get("state") or "").strip().lower()
        expires = int(_number(card.get("expires_at"), 0))
        remaining = card.get("remaining_s")
        if status in CURRENT_LEASE_STATUSES:
            current.append(card)
        elif status in HISTORY_LEASE_STATUSES:
            history.append(card)
        elif remaining is not None and int(_number(remaining, 0)) > 0:
            current.append(card)
        elif expires and expires > now_f:
            current.append(card)
        else:
            history.append(card)
    current.sort(key=_lease_sort_key)

    def _hist_key(card: dict[str, Any]) -> tuple[Any, ...]:
        return (
            -int(_number(card.get("updated") or card.get("expires_at") or card.get("started"), 0)),
            str(card.get("id") or ""),
        )

    history.sort(key=_hist_key)
    by_status: dict[str, int] = {}
    for card in current + history:
        status = str(card.get("status") or card.get("state") or "unknown").strip().lower()
        by_status[status] = by_status.get(status, 0) + 1
    return {
        "current": current,
        "history": history,
        "counts": {
            "current": len(current),
            "history": len(history),
            "active": sum(1 for c in current if str(c.get("status") or c.get("state")) == "active"),
            "by_status": by_status,
        },
    }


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
    *,
    kind: str = "leased",
    controls: dict[str, bool] | None = None,
) -> dict[str, Any]:
    """一张租约池卡片：人话状态/排队时长/预算条/哨兵徽标/REGISTER 三件套。

    discovery 泛化字段（kind/balance/health_ok/load/mem_pct/sessions/
    region/size/instance_id/readiness/controls）与 legacy 字段并存：
    leased 显示 REGISTER 三件套，resident 显示等价三件套 readiness
    （health 200 / 真会话 / 迁移门），不使用 nonce 领取语义。
    """
    lease_id = str(rec.get("id") or "")
    account = str(rec.get("account") or "")
    used = int(budget.get("accounts", {}).get(account, 0))
    limit = account_limit(provider, account, paths) if provider in POOL_PROVIDERS else 0
    expires = int(_number(rec.get("expires_at"), 0))
    row = marker_lease(marker, lease_id)
    kind_name = str(kind or rec.get("kind") or "leased").strip().lower()
    if kind_name not in pstatus.PROVIDER_KINDS:
        kind_name = "leased"
    balance_raw = rec.get("balance") if isinstance(rec.get("balance"), dict) else None
    if balance_raw is not None:
        balance = {
            "amount": _number(balance_raw.get("amount"), 0) if balance_raw.get("amount") is not None else None,
            "currency": str(balance_raw.get("currency") or ""),
            "runway_h": _number(balance_raw.get("runway_h"), 0) if balance_raw.get("runway_h") is not None else None,
        }
    elif limit > 0:
        # starts/deploys 日预算是 balance 的一种呈现（amount=今日剩余次数）。
        balance = {"amount": float(max(0, limit - used)), "currency": "starts", "runway_h": None}
    else:
        balance = None
    sessions_raw = rec.get("sessions") if isinstance(rec.get("sessions"), dict) else {}
    sessions = {
        "active": (
            None
            if sessions_raw.get("active") is None
            else int(_number(sessions_raw.get("active"), 0))
        ),
        "max": (
            None
            if sessions_raw.get("max") is None
            else int(_number(sessions_raw.get("max"), 0))
        ),
    }
    health_ok = rec.get("health_ok") if isinstance(rec.get("health_ok"), bool) else None
    if controls is None:
        controls = (
            {"stop": True, "takeover": True, "sentinel": True}
            if provider in PROVIDERS
            else {"stop": False, "takeover": False, "sentinel": False}
        )
    readiness = (
        pstatus.resident_readiness(
            {"health_ok": health_ok, "sessions": sessions,
             "migration_gate": rec.get("migration_gate")}
        )
        if kind_name == "resident"
        else None
    )
    # 激活/回收时间：新字段优先；旧记录仅在已有真实 started_at/started 时
    # 回退显示（不把 created 伪造成激活时间），缺失保持 0/空串。
    if provider == "kaggle":
        activated_raw = rec.get("activated_at") or rec.get("started_at")
    else:
        activated_raw = (
            rec.get("activated_at") or rec.get("started_at") or rec.get("started")
        )
    activated_at = int(_number(activated_raw, 0))
    reclaimed_at = int(_number(rec.get("reclaimed_at") or 0, 0))
    reclaim_reason = str(rec.get("reclaim_reason") or rec.get("lost_reason") or "")
    alive_s = None
    if activated_at > 0:
        if reclaimed_at > 0:
            alive_s = max(0, reclaimed_at - activated_at)
        elif str(rec.get("status") or rec.get("state") or "").lower() in (
            "active",
            "starting",
            "warm",
            "running",
            "queued",
        ):
            alive_s = max(0, int(now) - activated_at)
    return {
        "provider": provider,
        "id": lease_id,
        "account": account,
        "backend": str(rec.get("backend") or f"{provider}-{account}"),
        "slot": int(_number(rec.get("slot"), 0)),
        "site": str(rec.get("site") or ""),
        "status": str(rec.get("status") or rec.get("state") or ""),
        "status_text": status_text(rec.get("status") or rec.get("state")),
        "role": str(rec.get("role") or "active"),
        "draining": bool(rec.get("draining")),
        "queue_latency_s": int(_number(rec.get("queue_latency_s"), 0)),
        "started": int(_number(rec.get("started") or rec.get("created"), 0)),
        # 提交/推送/最后更新：页面显示“提交于 / 启动于 / 剩余”，三列可追溯。
        "submitted": int(_number(rec.get("created") or rec.get("pushed_at"), 0)),
        "pushed_at": int(_number(rec.get("pushed_at"), 0)),
        "updated": int(_number(rec.get("updated"), 0)),
        "created": int(_number(rec.get("created") or rec.get("started"), 0)),
        "expires_at": expires,
        "remaining_s": max(0, expires - int(now)) if expires else None,
        "failure_reason": str(
            rec.get("lost_reason") or rec.get("last_error") or rec.get("stop_reason") or ""
        )[:200],
        "sentinel": bool(rec.get("sentinel")) or row is not None,
        "sentinel_since": int(_number((row or {}).get("since"), 0)) if row else 0,
        "register": None if kind_name == "resident" else register_trio(provider, rec),
        "budget": {"day": budget.get("day") or "", "used": used, "limit": limit},
        "endpoint": str(rec.get("endpoint") or ""),
        "probe_failures": int(_number(rec.get("probe_failures"), 0)),
        "last_error": str(rec.get("last_error") or rec.get("error") or "")[:200],
        "lost_reason": str(rec.get("lost_reason") or ""),
        "activated_at": activated_at,
        "reclaimed_at": reclaimed_at,
        "reclaim_reason": reclaim_reason,
        "alive_s": alive_s,
        "generation": int(_number(rec.get("generation"), 1)),
        # —— discovery 泛化字段 ——
        "kind": kind_name,
        "state": str(rec.get("state") or rec.get("status") or ""),
        "health_ok": health_ok,
        "load": _number(rec.get("load"), 0) if rec.get("load") is not None else None,
        "mem_pct": _number(rec.get("mem_pct"), 0) if rec.get("mem_pct") is not None else None,
        "sessions": sessions,
        "balance": balance,
        "region": str(rec.get("region") or ""),
        "size": str(rec.get("size") or ""),
        "instance_id": str(rec.get("instance_id") or ""),
        "migration_gate": rec.get("migration_gate") if isinstance(rec.get("migration_gate"), bool) else None,
        "degraded": bool(rec.get("degraded")),
        "controls": dict(controls),
        "readiness": readiness,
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


def status_dirs(paths: PoolPaths) -> list[str]:
    """discovery 扫描目录（靠前优先）：显式配置 > 各 legacy 状态文件同级
    ``provider-status/`` 约定目录。显式目录由环境变量/PoolPaths 给出时，
    同级目录只是补充来源（同名 provider 以靠前目录为准）。"""
    candidates: list[str] = []
    primary = os.environ.get(pstatus.ENV_STATUS_DIR, "") or paths.provider_status_dir
    if primary:
        candidates.append(primary)
    for state_file in (
        paths.kaggle_state_file,
        paths.modelscope_state_file,
        paths.survival_state_file,
    ):
        if state_file:
            candidates.append(str(Path(state_file).expanduser().parent / "provider-status"))
    seen: set[str] = set()
    out: list[str] = []
    for cand in candidates:
        key = str(Path(cand).expanduser())
        if key not in seen:
            seen.add(key)
            out.append(cand)
    return out


def discovered_docs(paths: PoolPaths) -> list[dict[str, Any]]:
    return pstatus.discover_status_docs(status_dirs(paths))


def _card_from_backend(
    doc: dict[str, Any], backend: dict[str, Any], marker: dict[str, Any],
    paths: PoolPaths, now: float,
) -> dict[str, Any]:
    lease = backend.get("lease") if isinstance(backend.get("lease"), dict) else {}
    rec: dict[str, Any] = {
        "id": str(backend.get("instance_id") or backend.get("name") or ""),
        "account": str(backend.get("name") or ""),
        "backend": str(backend.get("name") or ""),
        "status": str(backend.get("state") or ""),
        "state": str(backend.get("state") or ""),
        "role": str(lease.get("role") or "active"),
        "draining": str(backend.get("state") or "") == "draining"
        or str(lease.get("role") or "") == "draining",
        "expires_at": int(_number(lease.get("expires_at"), 0)),
        "health_ok": backend.get("health_ok"),
        "load": backend.get("load"),
        "mem_pct": backend.get("mem_pct"),
        "sessions": backend.get("sessions") or {"active": None, "max": None},
        "balance": backend.get("balance"),
        "region": backend.get("region") or "",
        "size": backend.get("size") or "",
        "instance_id": backend.get("instance_id") or "",
        "migration_gate": backend.get("migration_gate"),
        "degraded": bool(backend.get("degraded")),
        "kind": doc.get("kind") or "leased",
    }
    # 租约生命周期扩展（provider-status lease.activated_at/reclaimed_at/
    # reclaim_reason）：透传给 build_card 计算/展示，不伪造旧记录缺失值。
    for key in ("activated_at", "reclaimed_at", "reclaim_reason"):
        if lease.get(key) is not None:
            rec[key] = lease.get(key)
        elif backend.get(key) is not None:
            rec[key] = backend.get(key)
    card = build_card(
        str(doc.get("provider") or ""), rec, marker,
        {"day": "", "accounts": {}}, paths, now,
        kind=str(doc.get("kind") or "leased"),
        controls={"stop": False, "takeover": False, "sentinel": False},
    )
    # 读侧显式陈旧标注：按当前时钟重算（不信任文件里可能过期的 stale 字段）。
    # 旧文档没有 telemetry 扩展时也显式投影 source=missing（no_data），
    # 不用缺失字段伪造 0。
    raw_telemetry = backend.get("telemetry")
    if not isinstance(raw_telemetry, dict):
        raw_telemetry = executor_telemetry.missing_snapshot(
            str(backend.get("name") or "")
        )
    view = executor_telemetry.evaluate_telemetry(raw_telemetry, now=now)
    view["backend"] = str(backend.get("name") or view.get("backend") or "")
    card["telemetry"] = view
    return card


def discovered_snapshot(doc: dict[str, Any], paths: PoolPaths, now: float) -> dict[str, Any]:
    """discovered provider（任意名）的只读快照：冻结契约 backends + UI 卡片。"""
    marked = pstatus.mark_stale(doc, now=now)
    marker = load_marker(paths.sentinel_marker_file)
    cards = [
        _card_from_backend(marked, backend, marker, paths, now)
        for backend in marked.get("backends") or []
    ]
    return {
        "provider": str(marked.get("provider") or ""),
        "kind": str(marked.get("kind") or "leased"),
        "generated_at": int(now),
        "updated_at": int(_number(marked.get("updated_at"), 0)),
        "stale": bool(marked.get("stale")),
        "degraded": bool(marked.get("degraded")),
        "age_s": marked.get("age_s"),
        "leases": cards,
        "backends": marked.get("backends") or [],
        "events": marked.get("events") or [],
        "accounts": [],
        "sentinel_enabled": sorted(marker.get("leases", {})),
        "survival_log": [],
    }


def snapshot_pool(provider: str, paths: PoolPaths, now: float | None = None) -> dict[str, Any]:
    """一个池的只读快照：legacy 三池走状态文件，任意新 provider 走 discovery。"""
    now = time.time() if now is None else now
    if provider not in PROVIDERS:
        for doc in discovered_docs(paths):
            if canonical_provider(doc.get("provider")) == canonical_provider(provider):
                return discovered_snapshot(doc, paths, now)
        raise PoolError(f"未知池：{provider}", "unknown_pool", 404)
    marker = load_marker(paths.sentinel_marker_file)
    budget = load_budget(_pool_budget_file(provider, paths)) if provider in POOL_PROVIDERS else {"day": "", "accounts": {}}
    rows = load_pool_leases(_pool_state_file(provider, paths))
    cards = [
        build_card(provider, rec, marker, budget, paths, now)
        for rec in sorted(rows.values(), key=lambda r: str(r.get("id") or ""))
    ]
    sections = lease_sections(cards, now)
    return {
        "provider": provider,
        "kind": "leased",
        "generated_at": int(now),
        "leases": cards,
        # 首屏只渲染 current；history 折叠。UI 不自己再过滤一遍。
        "current_leases": sections["current"],
        "history_leases": sections["history"],
        "lease_counts": sections["counts"],
        "accounts": load_pool_accounts(provider, paths) if provider in POOL_PROVIDERS else [],
        "sentinel_enabled": [k for k in marker.get("leases", {})],
        "survival_log": survival_log_tail(paths.survival_log_file, 12) if provider == "survival" else [],
    }


def _find_legacy_card(card: dict[str, Any], legacy_cards: list[dict[str, Any]]) -> dict[str, Any] | None:
    """按 lease 身份在 legacy 卡中找对应卡：id / instance_id / backend 依次匹配。"""
    pairs = (("id", "id"), ("instance_id", "id"), ("backend", "backend"), ("backend", "id"))
    for disc_key, legacy_key in pairs:
        disc_val = str(card.get(disc_key) or "")
        if not disc_val:
            continue
        for legacy_card in legacy_cards:
            if str(legacy_card.get(legacy_key) or "") == disc_val:
                return legacy_card
    return None


def _apply_legacy_faces(card: dict[str, Any], legacy_card: dict[str, Any] | None) -> dict[str, Any]:
    """discovered 卡缺面时回退 legacy 对应面（F1 修复，聚合层方案 A）。

    控制器发布的状态文档不带 controls/budget/REGISTER 面，discovered 卡
    这三面恒为只读默认（controls 全假 / budget.limit=0 / register
    since_push=0）；此时按同 lease 的 legacy 卡继承这三面。discovered
    自带面的值（任一 controls 为真、budget.limit 非零、register
    since_push 非零）视为已自带，优先保留、不被 legacy 覆盖。
    其余仅在 discovered 为空/零而 legacy 非空时补齐展示与诊断字段。
    """
    if legacy_card is None:
        return card
    merged = dict(card)
    legacy_controls = legacy_card.get("controls")
    disc_controls = card.get("controls")
    if isinstance(legacy_controls, dict) and legacy_controls and (
        not isinstance(disc_controls, dict)
        or not any(disc_controls.get(k) for k in ("stop", "takeover", "sentinel"))
    ):
        controls = dict(disc_controls) if isinstance(disc_controls, dict) else {}
        for key, value in legacy_controls.items():
            controls[key] = bool(value)
        merged["controls"] = controls
    legacy_budget = legacy_card.get("budget")
    disc_budget = card.get("budget")
    if isinstance(legacy_budget, dict) and legacy_budget and (
        not isinstance(disc_budget, dict) or not disc_budget.get("limit")
    ):
        merged["budget"] = dict(legacy_budget)
    if merged.get("kind") != "resident":
        legacy_register = legacy_card.get("register")
        disc_register = card.get("register")
        if isinstance(legacy_register, dict) and legacy_register.get("since_push") and (
            not isinstance(disc_register, dict) or not disc_register.get("since_push")
        ):
            merged["register"] = dict(legacy_register)
    if merged.get("balance") is None and isinstance(legacy_card.get("balance"), dict):
        merged["balance"] = dict(legacy_card["balance"])
    for key in ("site", "queue_latency_s", "probe_failures", "started",
                "last_error", "lost_reason", "endpoint", "sentinel_since",
                "activated_at", "reclaimed_at", "reclaim_reason", "alive_s"):
        if merged.get(key) in (None, "", 0) and legacy_card.get(key) not in (None, "", 0):
            merged[key] = legacy_card[key]
    if not merged.get("sentinel") and legacy_card.get("sentinel"):
        merged["sentinel"] = True
    if not merged.get("expires_at") and legacy_card.get("expires_at"):
        merged["expires_at"] = legacy_card["expires_at"]
        if merged.get("remaining_s") is None:
            merged["remaining_s"] = legacy_card.get("remaining_s")
    legacy_id = str(legacy_card.get("id") or "")
    if legacy_id and legacy_id in (str(card.get("id") or ""), str(card.get("instance_id") or "")):
        if legacy_card.get("account"):
            merged["account"] = legacy_card["account"]
    return merged


def aggregate_pool_snapshots(
    paths: PoolPaths,
    legacy_snapshots: dict[str, Any],
    now: float | None = None,
) -> dict[str, Any]:
    """聚合全部 provider 状态（discovery 驱动）+ legacy 三池兼容映射。

    ``providers``：在场 provider 的冻结契约文档（附 UI 卡片 ``leases``）。
    来源优先级：discovered 状态文档 > legacy 快照兼容转换（同一 canonical
    provider 只出现一次；legacy 转换仅在有在场后端时入列，空池不制造列）。
    ``legacy``：旧三池快照原样保留一版（退役计划：全部 leased 控制器改为
    发布 provider-status 文档后，下一版删除 ``legacy`` 映射与按名路由）。
    同一 canonical provider 既有 discovered 文档又有 legacy 快照时，
    discovered 条目仍优先，但其卡片缺面（controls/budget/REGISTER）
    按同 lease 回退 legacy 对应面（见 ``_apply_legacy_faces``）。
    """
    now_f = time.time() if now is None else float(now)
    providers_by_key: dict[str, dict[str, Any]] = {}
    for doc in discovered_docs(paths):
        marked = pstatus.mark_stale(doc, now=now_f)
        entry = dict(marked)
        snap = discovered_snapshot(doc, paths, now_f)
        entry["leases"] = snap["leases"]
        entry["legacy_key"] = next(
            (k for k, v in LEGACY_PROVIDER_ALIASES.items() if v == entry["provider"]), ""
        )
        providers_by_key[canonical_provider(entry["provider"])] = entry
    for legacy_key, snap in (legacy_snapshots or {}).items():
        canonical = canonical_provider(legacy_key)
        if canonical in providers_by_key:
            entry = providers_by_key[canonical]
            legacy_cards = (
                [c for c in (snap.get("leases") or []) if isinstance(c, dict)]
                if isinstance(snap, dict)
                else []
            )
            disc_cards = entry.get("leases") or []
            if legacy_cards and disc_cards:
                merged_cards = []
                for card in disc_cards:
                    if not isinstance(card, dict):
                        merged_cards.append(card)
                        continue
                    legacy_card = _find_legacy_card(card, legacy_cards)
                    if legacy_card is None and len(disc_cards) == 1 and len(legacy_cards) == 1:
                        legacy_card = legacy_cards[0]
                    merged_cards.append(_apply_legacy_faces(card, legacy_card))
                entry["leases"] = merged_cards
            entry["legacy_key"] = legacy_key
            continue
        converted = pstatus.doc_from_legacy_snapshot(
            snap, provider_name=LEGACY_PROVIDER_ALIASES.get(legacy_key, legacy_key), now=now_f
        )
        if converted is None or not converted["backends"]:
            continue
        entry = dict(pstatus.mark_stale(converted, now=now_f))
        entry["leases"] = list(snap.get("leases") or [])
        entry["legacy_key"] = legacy_key
        providers_by_key[canonical] = entry
    providers = [providers_by_key[k] for k in sorted(providers_by_key)]
    for entry in providers:
        # 分区/排序/计数只在 lease_sections 里做一次，接口直接下发结果。
        sections = lease_sections(list(entry.get("leases") or []), now_f)
        entry["current_leases"] = sections["current"]
        entry["history_leases"] = sections["history"]
        entry["lease_counts"] = sections["counts"]
    events: list[dict[str, Any]] = []
    for entry in providers:
        for event in entry.get("events") or []:
            row = dict(event)
            row.setdefault("provider", entry.get("provider", ""))
            row.setdefault("kind", entry.get("kind", "leased"))
            events.append(row)
    events.sort(key=lambda e: int(_number(e.get("ts"), 0)))
    return {
        "generated_at": int(now_f),
        "providers": providers,
        "events": events[-50:],
        "legacy": legacy_snapshots or {},
        "importable_providers": list(POOL_PROVIDERS),
        # UI 用它填凭据卡片的平台下拉，避免前端写死 provider 名。
        "account_providers": list(MANAGED_ACCOUNT_PROVIDERS),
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


def _account_config(provider: str, paths: PoolPaths) -> tuple[Path, str]:
    if provider == "kaggle":
        return Path(paths.kaggle_accounts_file), "accounts"
    if provider == "modelscope":
        return Path(paths.modelscope_sites_file), "accounts"
    raise PoolError("provider 只能是 kaggle 或 modelscope", "bad_provider")


def _account_rows(provider: str, paths: PoolPaths) -> tuple[dict[str, Any], Path, str, list]:
    path, key = _account_config(provider, paths)
    doc = _read_json(path, {})
    if not isinstance(doc, dict):
        doc = {"version": 1, key: []}
    rows = doc.setdefault(key, [])
    if not isinstance(rows, list):
        raise PoolError("账号配置损坏（accounts 不是列表）", "accounts_corrupt", 500)
    return doc, path, key, rows


def _upsert_account(
    provider: str, entry: dict[str, Any], token_file: str, paths: PoolPaths
) -> None:
    """账号配置 upsert：只写 token_file 路径，**token 值不进配置文件**。"""
    doc, path, key, rows = _account_rows(provider, paths)
    existing = next(
        (r for r in rows if isinstance(r, dict) and str(r.get("slug") or "") == entry["slug"]),
        {},
    )
    if provider == "kaggle":
        row = {
            **existing,
            "slug": entry["slug"], "username": entry.get("username") or entry["slug"],
            "token_file": token_file, "note": entry.get("note") or existing.get("note") or "",
        }
    else:
        row = {
            **existing,
            "slug": entry["slug"], "site": entry.get("site") or "cn",
            "owner": entry.get("owner") or entry["slug"], "token_file": token_file,
            "note": entry.get("note") or existing.get("note") or "",
        }
    row["enabled"] = True
    for limit_key in ("max_starts_per_day", "max_deploys_per_day", "max_concurrent"):
        if entry.get(limit_key) not in (None, ""):
            row[limit_key] = int(_number(entry[limit_key], 0))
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


# —— Kaggle 账号凭据：username+key / kaggle.json 上传 ——

#: Kaggle 用户名允许的字符（用户名/邮箱前缀）；不放进 URL 或文件路径。
KAGGLE_USERNAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.@+-]{0,63}$")


def slug_from_username(username: str) -> str:
    """由 Kaggle 用户名派生 slug（小写，非法字符折叠成 ``-``）。"""
    slug = re.sub(r"[^a-z0-9_-]+", "-", str(username or "").strip().lower()).strip("-_")[:32]
    return slug or "kaggle"


def _parse_kaggle_json(raw: Any) -> dict[str, str]:
    """解析 kaggle.json（字符串/bytes/dict）→ ``{username, key}``。不打印、不落日志。"""
    doc: Any = raw
    if isinstance(doc, (bytes, bytearray)):
        if len(doc) > KAGGLE_JSON_MAX_BYTES:
            raise PoolError("kaggle.json 太大", "bad_kaggle_json")
        try:
            doc = doc.decode("utf-8")
        except UnicodeDecodeError:
            raise PoolError("kaggle.json 不是 UTF-8 文本", "bad_kaggle_json") from None
    if isinstance(doc, str):
        if len(doc.encode("utf-8", "ignore")) > KAGGLE_JSON_MAX_BYTES:
            raise PoolError("kaggle.json 太大", "bad_kaggle_json")
        try:
            doc = json.loads(doc)
        except ValueError:
            raise PoolError("kaggle.json 不是合法 JSON", "bad_kaggle_json") from None
    if not isinstance(doc, dict):
        raise PoolError("kaggle.json 必须是对象", "bad_kaggle_json")
    return {
        "username": str(doc.get("username") or "").strip(),
        "key": str(doc.get("key") or doc.get("api_key") or "").strip(),
    }


def normalize_kaggle_entry(entry: Any) -> dict[str, Any]:
    """归一化一条 Kaggle 账号输入：username+key 或 kaggle.json，返回含 token 的内部项。

    返回值里的 ``token`` 只给 probe 与 ``write_token_file``，**不得**进入
    响应/审计/日志（调用方用 ``_safe_kaggle_result`` 剥离）。
    """
    if not isinstance(entry, dict):
        raise PoolError("账号项必须是 JSON 对象", "bad_entry")
    username = str(entry.get("username") or "").strip()
    key = str(entry.get("key") or entry.get("token") or "").strip()
    if entry.get("kaggle_json") is not None:
        parsed = _parse_kaggle_json(entry.get("kaggle_json"))
        username = username or parsed["username"]
        key = key or parsed["key"]
    if not username:
        raise PoolError("缺少 Kaggle username", "bad_username")
    if not KAGGLE_USERNAME_RE.match(username):
        raise PoolError("Kaggle username 含非法字符", "bad_username")
    if len(key) < 8:
        raise PoolError("Kaggle key 太短，不是合法凭据", "bad_key")
    if any(ch.isspace() for ch in key):
        raise PoolError("Kaggle key 含空白字符", "bad_key")
    slug = str(entry.get("slug") or "").strip().lower() or slug_from_username(username)
    if not SLUG_RE.match(slug):
        raise PoolError("slug 只能小写字母/数字/_/-，1-32 位", "bad_slug")
    out: dict[str, Any] = {
        "slug": slug,
        "username": username,
        "token": key,
        "note": str(entry.get("note") or "")[:200],
    }
    for limit_key in ("max_starts_per_day", "max_concurrent"):
        if entry.get(limit_key) not in (None, ""):
            out[limit_key] = int(_number(entry[limit_key], 0))
    return out


def add_kaggle_account(
    entry: Any,
    paths: PoolPaths,
    probe: ProbeFn | None = None,
    now: float | None = None,
) -> dict[str, Any]:
    """添加 Kaggle 账号：**先校验，通过才落盘**。

    选型（校验失败不落盘）：探针失败（凭据假/网络不可达）一律不写 token 文件、
    不写账号行。理由：池会用落盘凭据直接拉起 kernel，留下 invalid 行只会
    让调度器反复用坏凭据失败；管理员重试成本低于坏行持续污染。
    响应只回 ``ok/slug/username/status_text`` 与失败码，不回任何凭据值。
    """
    norm = normalize_kaggle_entry(entry)
    probe = probe or default_probe
    ok, detail = probe("kaggle", {"slug": norm["slug"], "username": norm["username"],
                                 "token": norm["token"]})
    if not ok:
        return {
            "ok": False, "slug": norm["slug"], "username": norm["username"],
            "error_code": "probe_failed", "error": "凭据校验失败", "detail": detail,
        }
    token_file = write_token_file(_default_token_path("kaggle", norm, paths), norm["token"])
    _upsert_account("kaggle", norm, token_file, paths)
    return {
        "ok": True, "slug": norm["slug"], "username": norm["username"],
        "enabled": True, "credential_ok": True, "status_text": account_status_text(True, True),
    }


def _token_roots(paths: PoolPaths) -> list[Path]:
    """允许删除凭据文件的目录白名单：token_dir / 家目录下两个 provider 配置目录。"""
    roots: list[Path] = []
    if paths.token_dir:
        roots.append(Path(paths.token_dir).expanduser())
    roots.append(Path.home() / ".config" / "kaggle")
    roots.append(Path.home() / ".config" / "modelscope")
    return [r.resolve() for r in roots]


def _remove_token_file(token_file: str, paths: PoolPaths) -> bool:
    """只删白名单目录内的普通文件；符号链接/目录/外部路径一律不动。"""
    if not token_file:
        return False
    try:
        p = Path(token_file).expanduser()
        if p.is_symlink() or not p.is_file():
            return False
        resolved = p.resolve()
        if not any(resolved == root or root in resolved.parents for root in _token_roots(paths)):
            return False
        resolved.unlink()
        return True
    except OSError:
        return False


def set_pool_account_enabled(
    provider: str, slug: str, enabled: bool, paths: PoolPaths
) -> dict[str, Any]:
    """启用/禁用账号；只改 ``enabled``，不动凭据文件。"""
    norm_slug = str(slug or "").strip().lower()
    if not SLUG_RE.match(norm_slug):
        raise PoolError("slug 非法", "bad_slug")
    doc, path, _key, rows = _account_rows(provider, paths)
    for row in rows:
        if isinstance(row, dict) and str(row.get("slug") or "") == norm_slug:
            row["enabled"] = bool(enabled)
            _atomic_write(path, doc)
            return {"slug": norm_slug, "enabled": bool(enabled)}
    raise PoolError(f"没有这个账号：{norm_slug}", "unknown_account", 404)


def delete_pool_account(provider: str, slug: str, paths: PoolPaths) -> dict[str, Any]:
    """删除账号行，并尽力删掉白名单内的 0600 凭据文件。"""
    norm_slug = str(slug or "").strip().lower()
    if not SLUG_RE.match(norm_slug):
        raise PoolError("slug 非法", "bad_slug")
    doc, path, _key, rows = _account_rows(provider, paths)
    target = None
    for row in rows:
        if isinstance(row, dict) and str(row.get("slug") or "") == norm_slug:
            target = row
            break
    if target is None:
        raise PoolError(f"没有这个账号：{norm_slug}", "unknown_account", 404)
    rows[:] = [
        r
        for r in rows
        if not (isinstance(r, dict) and str(r.get("slug") or "") == norm_slug)
    ]
    _atomic_write(path, doc)
    removed_file = _remove_token_file(str(target.get("token_file") or ""), paths)
    return {"slug": norm_slug, "deleted": True, "token_file_removed": removed_file}


def test_pool_account(
    provider: str, slug: str, paths: PoolPaths, probe: ProbeFn | None = None
) -> dict[str, Any]:
    """用已落盘凭据跑一次探针；只回 ok/detail，不回凭据值。"""
    norm_slug = str(slug or "").strip().lower()
    if not SLUG_RE.match(norm_slug):
        raise PoolError("slug 非法", "bad_slug")
    _doc, _path, _key, rows = _account_rows(provider, paths)
    row = next(
        (r for r in rows if isinstance(r, dict) and str(r.get("slug") or "") == norm_slug), None
    )
    if row is None:
        raise PoolError(f"没有这个账号：{norm_slug}", "unknown_account", 404)
    token_file = str(row.get("token_file") or "")
    if not credential_present(token_file):
        return {"slug": norm_slug, "ok": False, "error_code": "missing_credential",
                "error": "凭据文件不存在"}
    try:
        if provider == "kaggle":
            import kaggle_lease  # 惰性导入：复用 token 文件三格式解析，避免复制一份

            username, key = kaggle_lease.load_kaggle_credentials(
                token_file, str(row.get("username") or norm_slug)
            )
            entry = {"slug": norm_slug, "username": username, "token": key}
        else:
            username, key = str(row.get("owner") or norm_slug), Path(
                token_file
            ).expanduser().read_text().strip()
            entry = {"slug": norm_slug, "owner": username, "token": key,
                     "site": str(row.get("site") or "cn")}
    except (OSError, ValueError):
        return {"slug": norm_slug, "ok": False, "error_code": "missing_credential",
                "error": "凭据不可读"}
    ok, detail = (probe or default_probe)(provider, entry)
    return {"slug": norm_slug, "ok": bool(ok), "detail": detail}
