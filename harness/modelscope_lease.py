#!/usr/bin/env python3
"""魔搭（ModelScope）创空间租约控制器（P1-S4B）。

把「魔搭 docker 创空间」建模成与 ``executor_lease`` / ``kaggle_lease`` 同形态的
租约实体：

    create（首次建空间）→ git push → nonce 写 secrets → POST /deploy
      → GET /studios/{o}/{r} 轮询 status（8 值枚举）
      → 12h 会话上限、11h 主动排空（停新会话 → stop）
      → Sleeping（FC 域名已删 = 实例销毁）→ POST /deploy 重建
      → 死亡（Stopped/DeployFailed/BuildFailed/REGISTER 超时/探活失败）→ stop → deploy → 接班
      → 平台 running 但 relay 未挂载持续超阈（挂载探针，见 ``_tick_mount_probe``）
        → ``mount_recovered`` 事件 + retire（cause=mount_unmounted）→ 接班（有界）
      → 发布与 colab-lease.json 同 schema 的 modelscope-lease.json

双站（``cn`` = modelscope.cn / ``ai`` = modelscope.ai）差异**全部走配置**
（``harness/modelscope-accounts.json`` 的 ``sites`` 段）：base URL、studio git 端点、
应用域名（``ms.show`` / ``ms.fun``）、免费档硬件、token staging **路径**。
本模块只引用路径，从不打印 / 落盘 / 记录 token 值。

秘密纪律：

* 魔搭 API token 只在进程内从 staging 路径读，**不打印、不落盘、不进 argv / 日志**。
* nonce 只经 studio **secrets 通道**（默认）注入空间；明文不写空间文件、不进 git、
  不进日志、不进状态/租约文件。
* relay token 完全不经过本控制器：空间 ``app.py`` 凭 nonce 向控制面 claim 端点领取，
  只进 ``bridge serve`` 子进程环境。

用法::

    python3 harness/modelscope_lease.py status
    python3 harness/modelscope_lease.py tick
    python3 harness/modelscope_lease.py run --interval 60
    python3 harness/modelscope_lease.py stop --id stickland/bridge-ms-stickland#g1
    python3 -m harness modelscope-lease status
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Iterable

HARNESS_DIR = Path(__file__).resolve().parent
if str(HARNESS_DIR) not in sys.path:
    sys.path.insert(0, str(HARNESS_DIR))

import claim  # noqa: E402
import config  # noqa: E402
import provider_status as pstatus  # noqa: E402
import sentinel  # noqa: E402
import survival_log  # noqa: E402

# —— 常量 ——

#: 租约状态（与 bridge ColabLease 口径一致：starting/active 才算活；lost 是终态）。
LEASE_STARTING = "starting"
LEASE_ACTIVE = "active"
LEASE_STOPPED = "stopped"
LEASE_LOST = "lost"
LIVE_STATUSES = (LEASE_STARTING, LEASE_ACTIVE)
TERMINAL_STATUSES = (LEASE_STOPPED, LEASE_LOST)

#: 会话上限 12h；11h 主动排空（留 1h 给在跑会话收尾）。
SESSION_MAX_S = 12 * 3600
DRAIN_AT_S = 11 * 3600
DEFAULT_DRAIN_GRACE_S = 300
#: deploy 后多久还没 Running 判 REGISTER 超时。
DEFAULT_REGISTER_TIMEOUT_S = 1800
#: 连续探活失败多少次判死。
DEFAULT_MAX_PROBE_FAILURES = 5
#: Sleeping 后最多唤醒（重建）几次，超过视为僵尸槽位。
DEFAULT_MAX_WAKE_ATTEMPTS = 3
DEFAULT_SUCCESSOR_TARGET_S = 600
DEFAULT_POLL_S = 60.0
DEFAULT_MAX_DEPLOYS_PER_DAY = 20
#: docker 创空间必须监听 7860（P0 实测 16/16）。
DEFAULT_APP_PORT = 7860
#: 挂载探针：平台 running 后给冷启动 REGISTER 的宽限（实测冷启 ~60s 恢复挂载，
#: 180s 是 3 倍余量）；宽限内未挂载不起计时、不误杀。
DEFAULT_MOUNT_GRACE_S = 180
#: 持续未挂载超过该时长才回收（轮询 60s 粒度下最坏宽限+阈值+poll≈540s 检出，
#: 远小于 2026-12-10 实测 ~47min 无人回收窗口）。
DEFAULT_MOUNT_UNMOUNTED_TIMEOUT_S = 300
#: 同一接班链内挂载回收次数上限；超限停手（degraded+留痕），不再反复 stop/deploy。
DEFAULT_MAX_MOUNT_RECOVERIES = 3
#: 挂载回收的独立 death_cause（survival_log 已列入 PLANNED_CAUSES：控制器计划性
#: 介入，fold regime=planned，不污染自然 lost 死亡样本口径）。
MOUNT_UNMOUNTED_CAUSE = "mount_unmounted"
#: MS 隧道周期寿命下界（诊断实测簇 1823-1899s，n=8；下界口径偏保守=早触发）。
DEFAULT_TUNNEL_PERIOD_S = 1823
#: 预热提前量：预计死亡前先拉起 successor（冷启 REGISTER 实测 ~60-180s，
#: 取 480s 覆盖上界并留切换裕量；诊断段 5a 建议 5-8min）。
DEFAULT_PREWARM_LEAD_S = 480
#: 预热预算保留：扣完预热那次 deploy 后当日至少还剩该次数给正常接班冷启。
DEFAULT_PREWARM_BUDGET_RESERVE = 1
#: serve 侧隧道自愈参数（注入 app.py 模板；45s 与 bridge 读超时静默口径一致）。
DEFAULT_TUNNEL_STALL_TIMEOUT_S = 45
DEFAULT_RECONNECT_BASE_S = 5
DEFAULT_RECONNECT_MAX_S = 60
DEFAULT_MAX_TUNNEL_RECONNECTS = 5
#: 重连尝试计数重置门槛：新进程 ESTABLISHED 持续活满该时长才清 episode
#: 尝试数（与 controller 300s 挂载阈值同窗，防 flap 风暴；静默计时本身
#: 在每次 True 进度时立即刷新，与 controller True 清零口径一致）。
DEFAULT_RECONNECT_STABLE_S = 300

DEFAULT_SITES_FILE = HARNESS_DIR / "modelscope-accounts.json"
DEFAULT_CLAIM_URL = "http://127.0.0.1:8790/v1/executor/claim"
DEFAULT_CLAIM_BACKEND = "modelscope"
DEFAULT_CLAIM_TTL_S = 600
DEFAULT_NONCE_SECRET = "BRIDGE_CLAIM_NONCE"
DEFAULT_LEASE_FILE = "~/.config/bridge/modelscope-lease.json"
STATE_FILENAME = "modelscope-lease-state.json"
BUDGET_FILENAME = "modelscope-lease-budget.json"
STORE_VERSION = 1
MAX_ERROR_CHARS = 300

#: 平台 status 枚举（P0 全站采样到的 8 个值）。
PLATFORM_RUNNING = "running"
PLATFORM_STARTING = ("building", "deploying", "initialized")
PLATFORM_SLEEPING = "sleeping"
PLATFORM_STOPPED = "stopped"
PLATFORM_FAILED = ("deployfailed", "buildfailed", "failed")
PLATFORM_STATUSES = (
    "running",
    "stopped",
    "initialized",
    "sleeping",
    "building",
    "deploying",
    "deployfailed",
    "buildfailed",
)

_SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
_SITE_RE = re.compile(r"^[a-z][a-z0-9]{0,15}$")
#: 浏览器 UA：ms.show / ms.fun 前置 WAF 对默认 curl UA 直接 403。
BROWSER_UA = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/124.0 Safari/537.36"
)


def _log(msg: str) -> None:
    print(f"[modelscope-lease {time.strftime('%H:%M:%S')}] {msg}", file=sys.stderr, flush=True)


def _redact(text: Any, *secrets: str) -> str:
    """把已知秘密从文本里抹掉；日志/异常落盘前的最后一道闸。"""
    out = str(text)
    for secret in secrets:
        if secret:
            out = out.replace(secret, "<redacted>")
    return out


def _safe_error_code(value: Any) -> str:
    """平台 code 只保留安全字符，避免把任意响应文本写进诊断字段。"""
    return re.sub(r"[^A-Za-z0-9_.:-]", "", str(value or ""))[:80]


def _as_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def _as_float(value: Any, default: float = 0.0) -> float:
    try:
        out = float(value)
    except (TypeError, ValueError):
        return default
    return out if math.isfinite(out) else default


def utc_day(now: float) -> str:
    return time.strftime("%Y-%m-%d", time.gmtime(now))


def normalize_status(raw: Any) -> str:
    """把平台 ``status`` / ``runtime.status`` 归一到 8 值枚举（小写）。

    认不出就返回 ``"unknown"``；控制器的判死逻辑据此只累计探活失败，
    不会把一次解析异常当成实例死亡。
    """
    low = str(raw or "").strip().lower()
    if low in PLATFORM_STATUSES:
        return low
    if low.startswith("runtime_"):
        low = low[len("runtime_"):]
        if low in PLATFORM_STATUSES:
            return low
    return "unknown"


# —— 站点 / 账号配置 ——


@dataclass(frozen=True)
class SiteConfig:
    """一个站点的全部差异；``token_file`` 只是**路径**，值永远不读进配置对象。"""

    name: str
    api_base: str
    studio_git_base: str
    app_domain: str
    hardware: str
    token_file: str = ""
    app_port: int = DEFAULT_APP_PORT
    note: str = ""

    def api(self, *parts: str) -> str:
        """拼 API URL：``site.api("studios", owner, repo, "deploy")``。"""
        base = self.api_base.rstrip("/")
        tail = "/".join(str(p).strip("/") for p in parts if str(p).strip("/"))
        return f"{base}/{tail}" if tail else base

    def git_url(self, owner: str, repo: str) -> str:
        return f"{self.studio_git_base.rstrip('/')}/{owner}/{repo}.git"

    def app_url(self, owner: str, repo: str) -> str:
        slug = re.sub(r"[^a-z0-9-]+", "-", f"{owner}-{repo}".lower())
        return f"https://{slug}.{self.app_domain}"


@dataclass
class MsAccount:
    slug: str
    site: str
    owner: str = ""
    token_file: str = ""
    enabled: bool = True
    max_deploys_per_day: int = DEFAULT_MAX_DEPLOYS_PER_DAY
    max_concurrent: int = 1
    note: str = ""

    @property
    def account_owner(self) -> str:
        return self.owner or self.slug


@dataclass
class MsLeaseConfig:
    name: str = "modelscope"
    session_max_s: int = SESSION_MAX_S
    drain_at_s: int = DRAIN_AT_S
    drain_grace_s: int = DEFAULT_DRAIN_GRACE_S
    register_timeout_s: int = DEFAULT_REGISTER_TIMEOUT_S
    max_probe_failures: int = DEFAULT_MAX_PROBE_FAILURES
    max_wake_attempts: int = DEFAULT_MAX_WAKE_ATTEMPTS
    successor_target_s: int = DEFAULT_SUCCESSOR_TARGET_S
    poll_s: float = DEFAULT_POLL_S
    max_deploys_per_day: int = DEFAULT_MAX_DEPLOYS_PER_DAY
    claim_url: str = DEFAULT_CLAIM_URL
    claim_backend: str = DEFAULT_CLAIM_BACKEND
    claim_ttl_s: int = DEFAULT_CLAIM_TTL_S
    # —— 挂载探针（relay 服务面）：三态 True=已挂载/False=明确未挂载/None=未知 ——
    mount_grace_s: int = DEFAULT_MOUNT_GRACE_S
    mount_unmounted_timeout_s: int = DEFAULT_MOUNT_UNMOUNTED_TIMEOUT_S
    max_mount_recoveries: int = DEFAULT_MAX_MOUNT_RECOVERIES
    #: backend→relay 监听端口（控制面本地口，如 modelscope-cn-stickland 的
    #: 19019）；只作 relay-status 无端口时的 /v1/health 兜底口，优先用
    #: relay-status 条目自带端口，避免配置端口漂移误判。
    mount_backend_ports: dict[str, int] = field(default_factory=dict)
    #: relay-status.json 路径；空串走 rotation_controller 默认路径（env
    #: BRIDGE_RELAY_STATUS 或 ~/.local/state/bridge/relay-status.json）。
    mount_relay_status_path: str = ""
    mount_health_timeout_s: float = 3.0
    # —— 隧道自愈（serve 侧，注入 app.py 模板）+ successor 预热（controller 侧）——
    tunnel_stall_timeout_s: int = DEFAULT_TUNNEL_STALL_TIMEOUT_S
    reconnect_base_s: int = DEFAULT_RECONNECT_BASE_S
    reconnect_max_s: int = DEFAULT_RECONNECT_MAX_S
    max_tunnel_reconnects: int = DEFAULT_MAX_TUNNEL_RECONNECTS
    reconnect_stable_s: int = DEFAULT_RECONNECT_STABLE_S
    successor_prewarm: bool = True
    tunnel_period_s: int = DEFAULT_TUNNEL_PERIOD_S
    prewarm_lead_s: int = DEFAULT_PREWARM_LEAD_S
    prewarm_budget_reserve: int = DEFAULT_PREWARM_BUDGET_RESERVE
    nonce_channel: str = "secrets"
    nonce_secret_name: str = DEFAULT_NONCE_SECRET
    visibility: str = "private"
    license: str = "Apache License 2.0"
    state_file: str = DEFAULT_LEASE_FILE
    state_dir: str = ""
    sites_file: str = str(DEFAULT_SITES_FILE)
    app_port: int = DEFAULT_APP_PORT
    bridge_bin: str = "/usr/local/bin/bridge"
    # 旧值 colab-relay.stickland.top 无 DNS（2026-12-08 实证）；改用 code vhost
    # 通用 register 路由（WS 升级 101），避免生成的 app.py 回退到死主机。
    relay_fallback: str = "wss://code.stickland.top/v1/tunnel/register"

    def account_state_dir(self) -> Path:
        return Path(self.state_dir).expanduser() if self.state_dir else config.state_dir()

    def state_path(self) -> Path:
        return self.account_state_dir() / STATE_FILENAME

    def budget_path(self) -> Path:
        return self.account_state_dir() / BUDGET_FILENAME


def _site_from_doc(name: str, row: Any) -> SiteConfig | None:
    if not isinstance(row, dict):
        return None
    stem = str(name or "").strip().lower()
    if not _SITE_RE.match(stem):
        return None
    api_base = str(row.get("api_base") or "").strip()
    git_base = str(row.get("studio_git_base") or "").strip()
    if not api_base or not git_base:
        return None
    return SiteConfig(
        name=stem,
        api_base=api_base,
        studio_git_base=git_base,
        app_domain=str(row.get("app_domain") or "").strip(),
        hardware=str(row.get("hardware") or "").strip(),
        token_file=str(row.get("token_file") or "").strip(),
        app_port=max(1, _as_int(row.get("app_port"), DEFAULT_APP_PORT)),
        note=str(row.get("note") or ""),
    )


def _account_from_doc(row: Any, default_deploys: int) -> MsAccount | None:
    if not isinstance(row, dict):
        return None
    slug = str(row.get("slug") or "").strip().lower()
    if not _SLUG_RE.match(slug):
        return None
    site = str(row.get("site") or "").strip().lower()
    if not _SITE_RE.match(site):
        return None
    deploys = _as_int(row.get("max_deploys_per_day"), default_deploys)
    if deploys <= 0:
        deploys = default_deploys
    return MsAccount(
        slug=slug,
        site=site,
        owner=str(row.get("owner") or slug),
        token_file=str(row.get("token_file") or "").strip(),
        enabled=bool(row.get("enabled", True)),
        max_deploys_per_day=deploys,
        max_concurrent=max(1, _as_int(row.get("max_concurrent"), 1)),
        note=str(row.get("note") or ""),
    )


@dataclass
class SiteTable:
    sites: dict[str, SiteConfig] = field(default_factory=dict)
    accounts: list[MsAccount] = field(default_factory=list)

    def site(self, name: str) -> SiteConfig | None:
        return self.sites.get(str(name or "").strip().lower())

    def account(self, slug: str) -> MsAccount | None:
        return account_by_slug(self.accounts, slug)

    def token_file(self, account: MsAccount) -> str:
        """账号侧 token 路径优先，回落到站点路径；只回路径，**不读值**。"""
        if account.token_file:
            return account.token_file
        site = self.site(account.site)
        return site.token_file if site else ""


def load_sites(path: str | Path = DEFAULT_SITES_FILE) -> SiteTable:
    """读站点 + 账号配置；**从不打开任何 token 文件**，只保留路径字符串。"""
    try:
        doc = json.loads(Path(path).expanduser().read_text())
    except (OSError, ValueError):
        return SiteTable()
    if not isinstance(doc, dict):
        return SiteTable()
    default_deploys = _as_int(doc.get("max_deploys_per_day"), DEFAULT_MAX_DEPLOYS_PER_DAY)
    sites: dict[str, SiteConfig] = {}
    rows = doc.get("sites")
    if isinstance(rows, dict):
        for name, row in rows.items():
            site = _site_from_doc(name, row)
            if site is not None:
                sites[site.name] = site
    accounts: list[MsAccount] = []
    seen: set[str] = set()
    arows = doc.get("accounts")
    if isinstance(arows, list):
        for row in arows:
            acct = _account_from_doc(row, default_deploys)
            if acct is None or acct.slug in seen or acct.site not in sites:
                continue
            seen.add(acct.slug)
            accounts.append(acct)
    return SiteTable(sites=sites, accounts=accounts)


def account_by_slug(accounts: Iterable[MsAccount], slug: str) -> MsAccount | None:
    for acct in accounts:
        if acct.slug == slug:
            return acct
    return None


def backend_name(account: MsAccount, slot: int = 0) -> str:
    """租约 backend 名：``modelscope-<site>-<slug>``，多槽加序号。"""
    stem = f"modelscope-{account.site}-{account.slug}"
    return stem if slot <= 0 else f"{stem}-{slot + 1}"


def space_name(slug: str, slot: int = 0) -> str:
    """空间仓库名（槽位长期复用；OpenAPI 无删空间路由）。"""
    stem = f"bridge-ms-{slug}"
    return stem if slot <= 0 else f"{stem}-{slot + 1}"


def lease_id(account: MsAccount, slot: int, generation: int) -> str:
    return f"{account.account_owner}/{space_name(account.slug, slot)}#g{max(1, generation)}"


def runtime_id(account: MsAccount, slot: int, generation: int) -> str:
    """执行端自报的运行时 id（``BRIDGE_RUNTIME_ID``）。

    与租约 id 同代同槽，但只含安全字符（不带 ``/`` / ``#``），便于放进 env 与
    health JSON；同代 wake 不变（wake 用的是既有记录，不新起一代）。
    """
    return f"{backend_name(account, slot)}-g{max(1, generation)}"


def relay_mount_probe(
    rec: dict[str, Any], cfg: MsLeaseConfig, *, now: float
) -> bool | None:
    """默认挂载探针（relay 服务面，三态）：True 已挂载 / False 明确未挂载 / None 未知。

    信号选择（2026-12-10 两次实测盲区：19019=503 而平台 running）：

    1. 首选 relay-status 证据 `rotation_controller.read_relay_target_evidence`
       （relay 每 5s 刷盘、180s 新鲜度窗）：该 backend 条目 connected 三态直接
       回答「执行端是否挂在 relay 上」；条目存在但全局无此 backend 也判 False。
    2. connected=None（仅 listen 信息）或 relay-status 不可确认时，兜底拨本机
       relay 端口 `/v1/health`（`read_backend_health`）：200=挂载（True），
       503/拒连/空响应=未挂载（False）。端口优先 relay-status 条目 addr，
       其次 `cfg.mount_backend_ports` 配置映射。
    3. 两路都拿不到（文件缺失/过期且无端口）返回 None=未知：调用方不计时、
       不回收（fail-safe，与 rotation_controller 的 unverified 口径一致）。

    弃选：app.py 7860 ``/health`` 的 phase 字段——serve 进程存活但隧道掉线时
    phase 仍是 serving，测不出 relay 侧无挂载；claim nonce 只在启动消费一次
    （harness/claim.py 无后续心跳），测不出运行中掉线。二者只作背景，不入探针。
    本函数只读本机文件/回环端口，任何异常都收敛为 None（未知），不抛给 tick。
    """
    backend = str(rec.get("backend") or "")
    if not backend:
        return None
    try:
        import rotation_controller as rc  # 延迟导入：避免循环与重模块的装载成本
    except Exception:  # noqa: BLE001 — 探针不可用按未知处理，不拖垮 tick
        return None
    port: Any = None
    try:
        evidence = rc.read_relay_target_evidence(
            cfg.mount_relay_status_path or None, now=float(now)
        )
    except Exception:  # noqa: BLE001
        evidence = None
    if isinstance(evidence, dict) and evidence:
        entry = evidence.get(backend)
        if entry is None:
            return False
        connected = entry.get("connected") if isinstance(entry, dict) else None
        if connected is True:
            return True
        if connected is False:
            return False
        if isinstance(entry, dict):
            port = entry.get("port")
    if port is None:
        raw = (cfg.mount_backend_ports or {}).get(backend)
        port = _as_int(raw, 0) or None
    if port is None:
        return None
    try:
        health = rc.read_backend_health(
            "127.0.0.1", int(port), float(cfg.mount_health_timeout_s or 3.0)
        )
    except Exception:  # noqa: BLE001
        return None
    return health is not None


def prewarm_due(rec: dict[str, Any], now: float, *, period_s: int, lead_s: int) -> bool:
    """纯函数：现役 lease 是否进入预热窗口（预计隧道死亡前 lead 秒）。

    锚点取隧道寿命起点近似：ready_at（晋升 active 时刻）优先，其次 started，
    最后 deployed_at；锚点缺失（0）或参数非正一律 False。触发年龄 =
    max(0, period_s-lead_s)，恰满即到期（边界确定性，单测逐秒断言）。
    """
    period = max(0, int(period_s or 0))
    lead = max(0, int(lead_s or 0))
    if period <= 0:
        return False
    anchor = max(
        _as_float(rec.get("ready_at")),
        _as_float(rec.get("started")),
        _as_float(rec.get("deployed_at")) if _as_float(rec.get("ready_at")) <= 0 else 0.0,
    )
    if anchor <= 0:
        return False
    return float(now) - anchor >= max(0, period - lead)


def reconnect_delay(attempt: int, *, base_s: int, cap_s: int) -> int:
    """纯函数：serve 侧重连退避（与 app.py 模板内同名逻辑镜像，改一处须同步）。

    attempt=1→base，翻倍递增，cap 封顶；attempt<=0 不等待。
    """
    n = int(attempt or 0)
    if n <= 0:
        return 0
    delay = int(base_s or 0) * (2 ** (n - 1))
    cap = int(cap_s or 0)
    return min(cap, delay) if cap > 0 else delay


# —— deploy 预算（跨重启持久） ——


class DeployBudget:
    """按账号、按 UTC 日计 deploy 次数；文件 0600、原子写。"""

    def __init__(self, path: str | Path, default_limit: int = DEFAULT_MAX_DEPLOYS_PER_DAY):
        self.path = Path(path).expanduser()
        self.default_limit = default_limit

    def _load(self) -> dict[str, Any]:
        try:
            doc = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return {"version": STORE_VERSION, "day": "", "accounts": {}}
        if not isinstance(doc, dict):
            return {"version": STORE_VERSION, "day": "", "accounts": {}}
        accounts = doc.get("accounts")
        if not isinstance(accounts, dict):
            accounts = {}
        return {
            "version": STORE_VERSION,
            "day": str(doc.get("day") or ""),
            "accounts": {str(k): max(0, _as_int(v)) for k, v in accounts.items()},
        }

    def _save(self, doc: dict[str, Any]) -> None:
        _atomic_write_json(self.path, doc)

    def _today(self, now: float) -> dict[str, Any]:
        doc = self._load()
        day = utc_day(now)
        if doc["day"] != day:
            doc = {"version": STORE_VERSION, "day": day, "accounts": {}}
            self._save(doc)
        return doc

    def used(self, slug: str, now: float) -> int:
        return _as_int(self._today(now)["accounts"].get(slug), 0)

    def remaining(self, slug: str, now: float, limit: int | None = None) -> int:
        cap = self.default_limit if limit is None else int(limit)
        return max(0, cap - self.used(slug, now))

    def consume(self, slug: str, now: float, limit: int | None = None) -> bool:
        cap = self.default_limit if limit is None else int(limit)
        doc = self._today(now)
        used = _as_int(doc["accounts"].get(slug), 0)
        if used >= cap:
            return False
        doc["accounts"][slug] = used + 1
        self._save(doc)
        return True

    def snapshot(self, now: float) -> dict[str, Any]:
        doc = self._today(now)
        return {"day": doc["day"], "accounts": dict(doc["accounts"])}


# —— 原子写 / 租约存储 + 发布 ——


def _atomic_write_json(path: Path, doc: Any) -> None:
    parent = path.parent
    parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(parent, 0o700)
    except OSError:
        pass
    fd, tmp_name = tempfile.mkstemp(dir=str(parent), prefix=f".{path.name}.tmp", text=False)
    tmp = Path(tmp_name)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as f:
            json.dump(doc, f, ensure_ascii=False, indent=2, allow_nan=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass


class LeaseStore:
    """控制器内部状态 + bridge 公开租约文件（与 colab-lease.json 同 schema）。"""

    def __init__(self, path: str | Path):
        self.path = Path(path).expanduser()

    def _load(self) -> dict[str, Any]:
        try:
            doc = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return {"version": STORE_VERSION, "updated": 0, "leases": {}}
        if not isinstance(doc, dict):
            return {"version": STORE_VERSION, "updated": 0, "leases": {}}
        leases = doc.get("leases")
        if not isinstance(leases, dict):
            leases = {}
        return {
            "version": STORE_VERSION,
            "updated": _as_int(doc.get("updated")),
            "leases": {str(k): v for k, v in leases.items() if isinstance(v, dict)},
        }

    def _save(self, doc: dict[str, Any]) -> None:
        _atomic_write_json(self.path, doc)

    def all(self) -> list[dict[str, Any]]:
        return list(self._load()["leases"].values())

    def get(self, lease_ref: str) -> dict[str, Any] | None:
        rec = self._load()["leases"].get(str(lease_ref))
        return dict(rec) if isinstance(rec, dict) else None

    def upsert(self, rec: dict[str, Any]) -> None:
        doc = self._load()
        doc["leases"][str(rec["id"])] = dict(rec)
        doc["updated"] = _as_int(rec.get("updated") or rec.get("created"))
        self._save(doc)

    def delete(self, lease_ref: str) -> None:
        doc = self._load()
        if doc["leases"].pop(str(lease_ref), None) is not None:
            doc["updated"] = int(time.time())
            self._save(doc)

    def find(self, *, backend: str = "", account: str = "", status: str = "") -> list[dict[str, Any]]:
        out = []
        for rec in self.all():
            if backend and rec.get("backend") != backend:
                continue
            if account and rec.get("account") != account:
                continue
            if status and rec.get("status") != status:
                continue
            out.append(rec)
        return out

    def publish(self, path: str | Path, now: float) -> None:
        """原子发布 bridge 公开视图；不含任何 token / nonce。"""
        rows = [public_row(rec) for rec in self.all()]
        rows.sort(key=lambda r: (str(r["backend"]), str(r["id"])))
        _atomic_write_json(
            Path(path).expanduser(),
            {"version": 1, "updated": int(now), "leases": rows},
        )


def public_row(rec: dict[str, Any]) -> dict[str, Any]:
    """把内部记录投影成 bridge ``ColabLease`` 字段（与 colab 发布逐字段对齐）。"""
    return {
        "backend": rec.get("backend") or "",
        "account": rec.get("account") or "",
        "kind": "modelscope",
        "site": rec.get("site") or "",
        "id": rec.get("id") or "",
        "status": rec.get("status") or "",
        "degraded": bool(rec.get("degraded")),
        "role": rec.get("role") or "active",
        "draining": bool(rec.get("draining")),
        "draining_since": int(rec.get("draining_since") or 0),
        "accelerator": rec.get("accelerator") or "CPU",
        "endpoint": rec.get("endpoint") or "",
        "expires_at": int(rec.get("expires_at") or 0),
        "started": int(rec.get("started") or 0),
        "updated": int(rec.get("updated") or 0),
        "probe_failures": int(rec.get("probe_failures") or 0),
        "last_probe_at": int(rec.get("last_probe_at") or 0),
        "last_error": str(rec.get("last_error") or "")[:MAX_ERROR_CHARS],
        "lost_reason": rec.get("lost_reason") or "",
        "generation": int(rec.get("generation") or 1),
        "space": f"{rec.get('owner') or ''}/{rec.get('repo') or ''}".strip("/"),
    }


# —— nonce 通道 / 签发 ——


class StudioNonceChannel:
    """nonce → 空间的注入通道。

    ``secrets``（默认）：值只进 ``POST /studios/{o}/{r}/secrets`` 请求体；平台
    ``GET .../secrets`` 只回 key，明文不进空间文件、不进 git、不进日志。
    ``variables``：平台不支持 secrets 时的兼容路径（变量值是明文可读的），
    仍然是**平台侧配置通道**，不落空间文件。
    两条路都不会把明文写进 ``Dockerfile`` / ``app.py`` / 租约文件。
    """

    def __init__(self, mode: str = "secrets", secret_name: str = DEFAULT_NONCE_SECRET):
        self.mode = "variables" if str(mode).lower() == "variables" else "secrets"
        self.secret_name = secret_name or DEFAULT_NONCE_SECRET

    def secret_key(self) -> str:
        return self.secret_name if self.mode == "secrets" else ""

    def inject(
        self,
        api: Any,
        space: Any,
        nonce: str,
        claim_url: str,
        backend: str,
        lease_id: str = "",
        runtime_id: str = "",
    ) -> None:
        """注入 nonce + 两个非秘密 claim 配置项 + 本代运行时租约标识。

        ``BRIDGE_LEASE_ID`` / ``BRIDGE_RUNTIME_ID`` 每代重新注入（wake 同一代沿用
        既有记录 id）：执行端 /v1/health 用它们自报租约与运行时，控制面据此做
        临期排空 / 换代后作废旧 affinity。二者都不是秘密，但仍走同一通道
        （secrets 或 variables），不落空间文件。
        """
        if not nonce:
            raise ValueError("nonce 不能为空")
        pairs = [
            (self.secret_name, nonce),
            ("BRIDGE_CLAIM_URL", claim_url),
            ("BRIDGE_CLAIM_BACKEND", backend),
        ]
        if lease_id:
            pairs.append(("BRIDGE_LEASE_ID", str(lease_id)))
        if runtime_id:
            pairs.append(("BRIDGE_RUNTIME_ID", str(runtime_id)))
        if self.mode == "secrets":
            for key, value in pairs:
                api.put_secret(space, key, value)
        else:
            for key, value in pairs:
                api.put_variable(space, key, value)


class LocalClaimIssuer:
    """用 ``harness.claim`` 的 issue 语义签发 nonce（与控制面 8790 共享状态目录）。"""

    def __init__(self, store: claim.NonceStore | None = None):
        self.store = store or claim.NonceStore()

    def issue(self, backend: str = DEFAULT_CLAIM_BACKEND, ttl: int = DEFAULT_CLAIM_TTL_S) -> str:
        return self.store.issue(backend, ttl)


# —— 空间文件构建（**不含任何秘密**） ——

#: 魔搭新一代执行端 bootstrap 资产：pi ACP 适配器是 **CJS bundle**（607679 字节）。
#: 与 ``harness/artifacts-colab.json`` 的 ``pi-acp-pkg`` 条目同源同 sha256。
PI_ACP_PKG_URL = (
    "https://raw.githubusercontent.com/stickland1101/bridge-artifacts/main/pi-acp-pkg.cjs"
)
PI_ACP_PKG_SHA256 = (
    "1477fc8511ebbb9c8f2277b2ba2d49f8b7b0d370392edf99383676e5e4c3f549"
)
PI_ACP_PKG_CJS = "/work/pi-acp-pkg.cjs"
PI_ACP_PKG_MJS = "/work/pi-acp-pkg.mjs"

#: 静态 curl 快路径：generation 构建期下载一次算/核 sha256 后注入 URL+sha256，
#: 执行端用 python 15s 内下载；apt-get 降兜底。sha 来自上游 sha256sum.txt。
STATIC_CURL_URL = (
    "https://github.com/moparisthebest/static-curl/releases/download/v8.21.0/curl-amd64"
)
STATIC_CURL_SHA256 = (
    "e45ae1805ceb3f816e9768fbbaba05d98a2dc9c5577f66395f37660941d88e19"
)
#: generation 仓库内随镜像落盘的工件缓存目录（新容器重建后仍在）。
MS_VENDOR_DIRNAME = ".ms-bootstrap"
MS_NODE_VERSION = "22.14.0"
MS_PI_PACKAGE = "@earendil-works/pi-coding-agent@1.8.0"

DOCKERFILE_TEMPLATE = """FROM python:3.12-slim
ENV PYTHONUNBUFFERED=1 \\
    BRIDGE_APP_PORT=@@APP_PORT@@
WORKDIR /app
COPY app.py /app/app.py
@@VENDOR_COPY@@EXPOSE @@APP_PORT@@
CMD ["python3", "-u", "/app/app.py"]
"""

APP_PY_TEMPLATE = '''#!/usr/bin/env python3
"""魔搭 docker 创空间执行端启动器（控制器生成，**不含任何秘密**）。

顺序：凭 secrets 注入的 nonce 向控制面 claim 端点领取 relay 配置 → 下载并校验
bridge → 只把 BRIDGE_TOKEN 放进 ``bridge serve`` 子进程环境 → 本地 7860 提供
健康面（平台要求 docker 空间监听 7860）。

nonce 用完即从环境变量里删除；relay token 不写文件、不进 argv、不进日志。
"""

import hashlib
import json
import os
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

BACKEND = "@@BACKEND@@"
APP_PORT = @@APP_PORT@@
SESSION_MAX_S = @@SESSION_MAX_S@@
BRIDGE_BIN = os.environ.get("BRIDGE_BIN") or "@@BRIDGE_BIN@@"
RELAY_FALLBACK = "@@RELAY_FALLBACK@@"
# 构建期注入的静态 curl URL+sha256（env 已显式给出时不覆盖，测试可传空串关掉）。
os.environ.setdefault("BRIDGE_CURL_URL", "@@BRIDGE_CURL_URL@@")
os.environ.setdefault("BRIDGE_CURL_SHA256", "@@BRIDGE_CURL_SHA256@@")
# 隧道自愈参数（控制器构建期注入；退避/上限语义见 BridgeSupervisor）
TUNNEL_STALL_TIMEOUT_S = @@TUNNEL_STALL_TIMEOUT_S@@
RECONNECT_BASE_S = @@RECONNECT_BASE_S@@
RECONNECT_MAX_S = @@RECONNECT_MAX_S@@
MAX_TUNNEL_RECONNECTS = @@MAX_TUNNEL_RECONNECTS@@
RECONNECT_STABLE_S = @@RECONNECT_STABLE_S@@
TUNNEL_POLL_S = 5
MAX_RESTARTS = MAX_TUNNEL_RECONNECTS

# 新一代镜像 /work 是空的（只有 .cache）：这些资产**每次启动自愈**。
PI_ACP_CJS = os.environ.get("PI_ACP_CJS") or "@@PI_ACP_CJS@@"
PI_ACP_MJS = os.environ.get("PI_ACP_MJS") or "@@PI_ACP_MJS@@"
PI_ACP_URL = os.environ.get("PI_ACP_URL") or "@@PI_ACP_URL@@"
PI_ACP_SHA256 = (os.environ.get("PI_ACP_SHA256") or "@@PI_ACP_SHA256@@").lower()
# generation 仓库随镜像落盘的预下载缓存：新容器重建后仍在，本地解压零网络。
VENDOR_DIR = os.environ.get("MS_VENDOR_DIR") or "@@MS_VENDOR_DIR@@"
try:
    VENDOR_SPECS = json.loads(os.environ.get("MS_VENDOR_SPECS") or "@@MS_VENDOR_SPECS@@")
except Exception:  # noqa: BLE001 — 清单损坏不能阻塞启动
    VENDOR_SPECS = []
# pi-acp-pkg 是 CJS bundle，直接作 .mjs 跑会 ReferenceError: require is not defined。
# 首行 shebang + 0755：pi 适配器按**可执行文件**直接 execve 这个路径，没有
# shebang（或没有执行位）会 exit 126 / ENOEXEC，会话起不来。
PI_ACP_MJS_SOURCE = """#!/usr/bin/env node
// 由 modelscope bootstrap 生成：pi-acp-pkg 是 CJS bundle，
// 直接作 .mjs 运行会报 "require is not defined"，故用 createRequire 加载。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('@@CJS@@');

export default pkg;
"""

STATE = {
    "phase": "boot",
    "since": int(time.time()),
    "claim": "",
    "bridge_pid": 0,
    "restarts": 0,
    "reconnects": 0,
    "reconnect_attempts": 0,
    "tunnel_last_progress_at": 0,
    "tunnel_stall_timeout_s": TUNNEL_STALL_TIMEOUT_S,
    "exit_code": None,
    "boot_at": int(time.time()),
    "curl": "",
    "pi_acp": "",
    "vendor": "",
    "vendor_s": 0.0,
    "curl_s": 0.0,
    "pi_acp_s": 0.0,
    "bootstrap_s": 0.0,
}
_LOCK = threading.Lock()
_CFG = {}


def _mark(**kw):
    with _LOCK:
        STATE.update(kw)


def claim_config(url, nonce, backend, timeout=20):
    """与 harness/claim.py 相同的领取语义；失败消息只含状态码/异常类型。"""
    body = json.dumps({"nonce": nonce, "backend": backend}).encode()
    req = urllib.request.Request(
        url,
        data=body,
        method="POST",
        headers={"Content-Type": "application/json", "User-Agent": "bridge-executor/2.0"},
    )
    try:
        resp = urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        raise RuntimeError("claim HTTP %s" % exc.code)
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError("claim 连接失败: %s" % type(exc).__name__)
    try:
        doc = json.loads(resp.read(65536))
    finally:
        resp.close()
    if not isinstance(doc, dict) or not doc.get("relay_token"):
        raise RuntimeError("claim 响应缺少 relay_token")
    return doc


def _sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _dest_mode(dest, mode=None):
    """落盘权限：下载/安装的是可执行包装器（.mjs/.sh）就必须 0755。

    pi 适配器按可执行文件直接 execve ``/work/pi-acp-pkg.mjs``；0644 会
    ``Permission denied``（exit 126）。.cjs 是 require() 的库文件，保持 0644。
    """
    if mode is not None:
        return int(mode)
    return 0o755 if str(dest).endswith((".mjs", ".sh")) else 0o644


def _download(url, dest, want_sha, mode=None, timeout=60):
    """流式下载到 dest 并校验 sha256；不符即删临时文件报错（不留半成品）。"""
    if not url or not want_sha:
        raise RuntimeError("缺 url/sha256")
    mode = _dest_mode(dest, mode)
    # 新容器 /work 根本不存在：写 .tmp 之前必须建父目录（cjs/mjs 两条路径都覆盖）。
    os.makedirs(os.path.dirname(os.path.abspath(dest)) or ".", exist_ok=True)
    tmp = dest + ".tmp"
    with urllib.request.urlopen(url, timeout=timeout) as resp, open(tmp, "wb") as fh:
        for chunk in iter(lambda: resp.read(1 << 20), b""):
            fh.write(chunk)
    if _sha256(tmp) != str(want_sha).lower():
        os.unlink(tmp)
        raise RuntimeError("sha256 不符：%s" % os.path.basename(dest))
    os.chmod(tmp, mode)
    os.replace(tmp, dest)
    return dest


def ensure_vendored_artifacts():
    """从 generation 仓库随镜像落盘的缓存本地装 node/pi/curl，全程不触网。

    魔搭每次唤醒是新容器，/work 为空；generation 仓库目录仍在镜像里。控制器
    在构建 generation 时把静态 curl + node + pi 压缩包预下载进该目录并注入清单，
    这里只做 sha256 校验 + 本地拷贝/解压（30s 预算，逐件打点）。
    """
    started = time.monotonic()
    results = []
    specs = VENDOR_SPECS if isinstance(VENDOR_SPECS, list) else []
    for spec in specs:
        if not isinstance(spec, dict):
            continue
        name = str(spec.get("name") or "file")
        if time.monotonic() - started > 30:
            results.append(name + ":timeout")
            continue
        src = str(spec.get("path") or os.path.join(VENDOR_DIR, name))
        sha = str(spec.get("sha256") or "").lower()
        try:
            if not os.path.isfile(src):
                results.append(name + ":missing")
                continue
            if _sha256(src) != sha:
                results.append(name + ":sha_mismatch")
                continue
            kind = str(spec.get("kind") or "file")
            marker = str(spec.get("marker") or "")
            dest = str(spec.get("dest") or "")
            if kind == "file" and dest:
                if marker and os.path.isfile(dest) and _sha256(dest) == sha:
                    results.append(name + ":cached")
                    continue
                os.makedirs(os.path.dirname(os.path.abspath(dest)) or ".", exist_ok=True)
                tmp = dest + ".vendor.tmp"
                shutil.copyfile(src, tmp)
                os.chmod(tmp, int(spec.get("mode") or 0o755))
                os.replace(tmp, dest)
                results.append(name + ":installed")
            elif kind in ("tar.xz", "tar.gz") and dest:
                if marker and os.path.exists(os.path.join(dest, marker)):
                    results.append(name + ":cached")
                    continue
                tmpdir = tempfile.mkdtemp(prefix="ms-vendor-")
                try:
                    mode = "r:xz" if kind == "tar.xz" else "r:gz"
                    with tarfile.open(src, mode) as tf:
                        members = []
                        for item in tf.getmembers():
                            clean = item.name.lstrip("/")
                            if clean.startswith("..") or "/../" in clean:
                                continue
                            item.name = clean
                            members.append(item)
                        tf.extractall(tmpdir, members=members)
                    parts = [p for p in os.listdir(tmpdir) if not p.startswith(".")]
                    root = os.path.join(tmpdir, parts[0]) if len(parts) == 1 else tmpdir
                    parent = os.path.dirname(os.path.abspath(dest)) or "."
                    os.makedirs(parent, exist_ok=True)
                    staged = os.path.join(parent, "." + os.path.basename(dest) + ".vendor")
                    if os.path.isdir(staged):
                        shutil.rmtree(staged)
                    elif os.path.lexists(staged):
                        os.unlink(staged)
                    shutil.move(root, staged)
                    if os.path.lexists(dest):
                        backup = dest + ".old"
                        if os.path.isdir(backup):
                            shutil.rmtree(backup)
                        elif os.path.lexists(backup):
                            os.unlink(backup)
                        os.replace(dest, backup)
                    os.replace(staged, dest)
                finally:
                    shutil.rmtree(tmpdir, ignore_errors=True)
                for link in spec.get("links") or []:
                    lname = str(link.get("name") or "")
                    target = str(link.get("target") or "")
                    if not lname or not target:
                        continue
                    # npm tarball 的 cli.js 常是 0644：软链目标必须补执行位，
                    # 否则 /usr/local/bin/pi 仍然 not found/permission denied。
                    target_abs = target if os.path.isabs(target) else os.path.join(dest, target)
                    if os.path.isfile(target_abs):
                        os.chmod(target_abs, os.stat(target_abs).st_mode | 0o111)
                    ldest = os.path.join(
                        os.environ.get("MS_BIN_DIR") or "/usr/local/bin", lname
                    )
                    os.makedirs(os.path.dirname(ldest) or ".", exist_ok=True)
                    if os.path.lexists(ldest):
                        os.unlink(ldest)
                    os.symlink(target, ldest)
                results.append(name + ":installed")
            else:
                results.append(name + ":unsupported")
        except Exception as exc:  # noqa: BLE001 — 单个工件失败不阻塞
            results.append(name + ":failed:" + type(exc).__name__)
    return ",".join(results) or "none"


def ensure_curl():
    """确保 curl 可用 —— bridge 的 ``artifacts ensure`` 把它当必需工具（缺失 exit=4）。

    快路径：**python 直接下载静态 curl 二进制**（URL+sha256 由 generation 构建期
    注入），15s 超时；apt-get 降为兜底，唤醒窗口只有 13-195s，不能再占主路径。
    两条都失败返回空串：只记账、不阻塞 bridge 启动。
    """
    found = shutil.which("curl")
    if found:
        return found
    url = os.environ.get("BRIDGE_CURL_URL") or ""
    want = (os.environ.get("BRIDGE_CURL_SHA256") or "").lower()
    dest = os.environ.get("BRIDGE_CURL_BIN") or "/usr/local/bin/curl"
    if url and want:
        try:
            _download(url, dest, want, mode=0o755, timeout=15)
            found = shutil.which("curl") or dest
            if found:
                return found
        except Exception:  # noqa: BLE001 — 静态下载失败 → apt 兜底
            pass
    try:
        subprocess.run(
            ["apt-get", "update", "-qq"],
            check=False,
            timeout=60,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        subprocess.run(
            ["apt-get", "install", "-y", "--no-install-recommends", "curl"],
            check=False,
            timeout=60,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    except Exception:  # noqa: BLE001 — 无 apt / 超时 → 记账但不阻塞
        pass
    return shutil.which("curl") or ""


def install_pi_acp_pkg():
    """安装 pi ACP 适配器：CJS bundle → ``.cjs``（校验 sha256）+ ESM 包装器。

    新一代 generation 的 /work 为空，pi 会话 Initialize 60s 超时成 NULL 空壳；
    bundle 本身是 CJS，直接当 ``.mjs`` 跑报 ``require is not defined``。所以装两份：
    ``/work/pi-acp-pkg.cjs``（原样，sha256 把关）+ ``/work/pi-acp-pkg.mjs``
    （createRequire 包装器，指向 .cjs）。缺文件或 sha 不符就重下，包装器每次对齐。
    """
    # /work 在新容器里不存在：cjs 下载与 mjs 包装器写入前都建父目录。
    os.makedirs(os.path.dirname(os.path.abspath(PI_ACP_CJS)) or ".", exist_ok=True)
    os.makedirs(os.path.dirname(os.path.abspath(PI_ACP_MJS)) or ".", exist_ok=True)
    ok = os.path.isfile(PI_ACP_CJS) and _sha256(PI_ACP_CJS) == PI_ACP_SHA256
    if not ok:
        _download(PI_ACP_URL, PI_ACP_CJS, PI_ACP_SHA256, mode=0o644)
    source = PI_ACP_MJS_SOURCE.replace("@@CJS@@", PI_ACP_CJS)
    try:
        with open(PI_ACP_MJS, "r", encoding="utf-8") as fh:
            current = fh.read()
    except OSError:
        current = None
    if current != source:
        with open(PI_ACP_MJS, "w", encoding="utf-8") as fh:
            fh.write(source)
    # 内容一致也要校正权限（历史上写成 0644 的残留文件会直接执行失败）。
    if stat.S_IMODE(os.stat(PI_ACP_MJS).st_mode) != 0o755:
        os.chmod(PI_ACP_MJS, 0o755)
    return PI_ACP_MJS


def bootstrap_tooling():
    """启动自检：持久缓存 → curl → pi-acp-pkg，逐段秒数写 /status。

    失败只记账到 /status，不打断 bridge 启动（保命优先）。
    """
    t0 = time.monotonic()
    try:
        vendor = ensure_vendored_artifacts()
    except Exception as exc:  # noqa: BLE001
        vendor = "failed:%s" % type(exc).__name__
    _mark(vendor=vendor, vendor_s=round(time.monotonic() - t0, 3))

    t1 = time.monotonic()
    curl = ensure_curl()
    _mark(curl=curl or "missing", curl_s=round(time.monotonic() - t1, 3))
    if not curl:
        sys.stderr.write("[ms-app] bootstrap: curl 不可用（artifacts ensure 会 exit=4）\\n")

    t2 = time.monotonic()
    try:
        install_pi_acp_pkg()
    except Exception as exc:  # noqa: BLE001 — 资产失败不阻塞 bridge
        _mark(pi_acp="failed:%s" % type(exc).__name__)
        sys.stderr.write("[ms-app] bootstrap: pi-acp-pkg 安装失败 %s\\n" % type(exc).__name__)
    else:
        _mark(pi_acp="ok")
    _mark(pi_acp_s=round(time.monotonic() - t2, 3),
          bootstrap_s=round(time.monotonic() - t0, 3))
    return curl


def ensure_bridge(cfg):
    if os.path.isfile(BRIDGE_BIN) and os.access(BRIDGE_BIN, os.X_OK):
        return BRIDGE_BIN
    url = cfg.get("bridge_url") or ""
    want = str(cfg.get("bridge_sha256") or "").lower()
    if not url or not want:
        raise RuntimeError("缺 bridge_url/bridge_sha256")
    tmp = BRIDGE_BIN + ".tmp"
    with urllib.request.urlopen(url, timeout=60) as resp, open(tmp, "wb") as fh:
        fh.write(resp.read())
    if _sha256(tmp) != want:
        os.unlink(tmp)
        raise RuntimeError("bridge sha256 不符")
    os.chmod(tmp, 0o755)
    os.replace(tmp, BRIDGE_BIN)
    return BRIDGE_BIN


def spawn(cfg):
    binary = ensure_bridge(cfg)
    env = os.environ.copy()
    env.pop("BRIDGE_CLAIM_NONCE", None)
    env["BRIDGE_TOKEN"] = cfg["relay_token"]
    # 运行时租约元数据：由控制面每代经 secrets 注入（BRIDGE_LEASE_ID /
    # BRIDGE_RUNTIME_ID），执行端 /v1/health 自报，用于临期排空与换代作废
    # affinity。显式归一化，空值也写空串，避免继承到别的代。
    env["BRIDGE_RUNTIME_KIND"] = "modelscope"
    env["BRIDGE_LEASE_ID"] = os.environ.get("BRIDGE_LEASE_ID") or ""
    env["BRIDGE_RUNTIME_ID"] = os.environ.get("BRIDGE_RUNTIME_ID") or ""
    env["BRIDGE_LEASE_EXPIRES_AT"] = str(int(cfg.get("lease_expires_at") or 0))
    env["BRIDGE_LEASE_TTL_S"] = str(SESSION_MAX_S)
    tunnel = cfg.get("tunnel") or RELAY_FALLBACK
    args = [binary, "serve", "-connect", tunnel, "-name", BACKEND]
    proc = subprocess.Popen(args, env=env)
    _mark(phase="serving", bridge_pid=proc.pid)
    return proc


def reconnect_delay(attempt, base=RECONNECT_BASE_S, cap=RECONNECT_MAX_S):
    # 指数退避：attempt=1 用 base，翻倍递增，cap 封顶；attempt<=0 不等待。
    # 与 harness/modelscope_lease.py 模块级 reconnect_delay 镜像，改一处须同步。
    n = int(attempt or 0)
    if n <= 0:
        return 0
    delay = int(base or 0) * (2 ** (n - 1))
    cap = int(cap or 0)
    return min(cap, delay) if cap > 0 else delay


def frame_stalled(last_progress_at, now, timeout=TUNNEL_STALL_TIMEOUT_S):
    # 进度信号静默满 timeout（默认 45s，与 bridge 读超时口径一致）判停滞；边界 >=。
    if last_progress_at is None:
        return False
    timeout = float(timeout or 0)
    return timeout > 0 and (float(now) - float(last_progress_at)) >= timeout


def bridge_tunnel_established(pid):
    # True=bridge 进程有 ESTABLISHED TCP 连接；False=进程在但无 ESTABLISHED；
    # None=/proc 不可读（未知，调用方 fail-safe 不据此杀进程）。
    try:
        pid = int(pid)
    except (TypeError, ValueError):
        return None
    if pid <= 0:
        return False
    inodes = set()
    try:
        names = os.listdir("/proc/%d/fd" % pid)
    except OSError:
        return None
    for name in names:
        try:
            link = os.readlink("/proc/%d/fd/%s" % (pid, name))
        except OSError:
            continue
        if link.startswith("socket:[") and link.endswith("]"):
            inodes.add(link[8:-1])
    if not inodes:
        return False
    saw = False
    owned = False
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                lines = fh.read().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            if len(parts) < 10:
                continue
            saw = True
            if parts[9] in inodes:
                if parts[3] == "01":  # tcp st=01 ESTABLISHED
                    return True
                owned = True
    if owned:
        return False
    return False if saw else None


class BridgeSupervisor:
    # serve 侧隧道自愈：进程退出或连接进度停滞满 TUNNEL_STALL_TIMEOUT_S 后
    # 杀进程并原地重 spawn（同 cfg 重新 REGISTER，不走 controller 300s
    # 挂载回收+全量 redeploy）。退避指数封顶、单 episode 尝试数封顶防风暴；
    # 进度恢复立即刷新静默计时（对齐 controller 探针 True 清
    # mount_unmounted_since），尝试计数在新进程稳定存活满 RECONNECT_STABLE_S
    # 后清零（防 flap 时连接一闪而过重置预算）。
    def __init__(
        self, cfg, spawn_fn=None, clock=None, sleep_fn=None, progress_fn=None,
        stall_timeout_s=TUNNEL_STALL_TIMEOUT_S, stable_s=RECONNECT_STABLE_S,
        max_reconnects=MAX_TUNNEL_RECONNECTS, base_s=RECONNECT_BASE_S,
        cap_s=RECONNECT_MAX_S, poll_s=TUNNEL_POLL_S, kill_grace_s=10,
    ):
        self.cfg = cfg
        self.spawn_fn = spawn_fn or spawn
        self.clock = clock or time.monotonic
        self.sleep_fn = sleep_fn or time.sleep
        self.progress_fn = progress_fn or bridge_tunnel_established
        self.stall_timeout_s = float(stall_timeout_s or 0)
        self.stable_s = float(stable_s or 0)
        self.max_reconnects = int(max_reconnects or 0)
        self.base_s = int(base_s or 0)
        self.cap_s = int(cap_s or 0)
        self.poll_s = float(poll_s or 1)
        self.kill_grace_s = float(kill_grace_s or 1)
        self.attempts = 0
        self.total_reconnects = 0
        self.proc = None
        self.spawned_at = None
        self.last_progress_at = None

    def _note_progress(self, now):
        self.last_progress_at = now
        _mark(tunnel_last_progress_at=int(time.time()))
        if (
            self.attempts
            and self.spawned_at is not None
            and self.stable_s > 0
            and now - self.spawned_at >= self.stable_s
        ):
            self.attempts = 0
            _mark(phase="serving", reconnect_attempts=0, restarts=0)

    def _terminate(self, proc):
        try:
            proc.terminate()
        except Exception:  # noqa: BLE001
            pass
        deadline = self.clock() + self.kill_grace_s
        while proc.poll() is None and self.clock() < deadline:
            self.sleep_fn(self.poll_s)
        if proc.poll() is None:
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass

    def _reconnect_or_stop(self):
        self.attempts += 1
        self.total_reconnects += 1
        _mark(
            phase="restarting", restarts=self.attempts,
            reconnect_attempts=self.attempts, reconnects=self.total_reconnects,
        )
        if self.attempts > self.max_reconnects:
            _mark(phase="bridge_dead", claim="tunnel_reconnect_exhausted")
            return False
        delay = reconnect_delay(self.attempts, self.base_s, self.cap_s)
        if delay > 0:
            self.sleep_fn(delay)
        try:
            self.proc = self.spawn_fn(self.cfg)
        except Exception as exc:  # noqa: BLE001
            _mark(claim="respawn_failed:%s" % type(exc).__name__)
            return self._reconnect_or_stop()
        now = self.clock()
        self.spawned_at = now
        self.last_progress_at = now
        _mark(
            phase="serving", bridge_pid=self.proc.pid,
            tunnel_last_progress_at=int(time.time()),
        )
        return True

    def run(self, proc=None, max_polls=None):
        if proc is not None:
            self.proc = proc
            now = self.clock()
            self.spawned_at = now
            self.last_progress_at = now
        polls = 0
        while True:
            if max_polls is not None and polls >= int(max_polls):
                return
            polls += 1
            if self.proc is None:
                if not self._reconnect_or_stop():
                    return
                continue
            proc = self.proc
            code = proc.poll()
            if code is not None:
                _mark(exit_code=code)
                self.proc = None
                if not self._reconnect_or_stop():
                    return
                continue
            now = self.clock()
            try:
                progress = self.progress_fn(proc.pid)
            except Exception:  # noqa: BLE001 — 进度未知不据此杀进程
                progress = None
            if progress is True:
                self._note_progress(now)
            elif progress is False and frame_stalled(
                self.last_progress_at, now, self.stall_timeout_s
            ):
                _mark(phase="tunnel_stalled", tunnel_last_progress_at=int(time.time()))
                self._terminate(proc)
                self.proc = None
                if not self._reconnect_or_stop():
                    return
                continue
            self.sleep_fn(self.poll_s)


def watchdog(cfg, proc):
    BridgeSupervisor(cfg).run(proc)


def boot():
    bootstrap_tooling()
    url = os.environ.get("BRIDGE_CLAIM_URL") or ""
    nonce = os.environ.pop("BRIDGE_CLAIM_NONCE", "")
    backend = os.environ.get("BRIDGE_CLAIM_BACKEND") or BACKEND
    if not url or not nonce:
        _mark(phase="bridge_off", claim="missing_claim_env")
        return
    try:
        cfg = claim_config(url, nonce, backend)
    except Exception as exc:  # noqa: BLE001 — 消息不含 nonce/token
        _mark(phase="bridge_off", claim=str(exc)[:120])
        return
    nonce = ""
    cfg.setdefault("backend", backend)
    _CFG.update(cfg)
    _mark(phase="claimed", claim="ok")
    try:
        proc = spawn(cfg)
    except Exception as exc:  # noqa: BLE001
        _mark(phase="bridge_off", claim="spawn_failed:%s" % type(exc).__name__)
        return
    threading.Thread(target=watchdog, args=(cfg, proc), name="watchdog", daemon=True).start()


def status_doc():
    with _LOCK:
        snap = dict(STATE)
    snap.update(
        backend=BACKEND,
        port=APP_PORT,
        session_max_s=SESSION_MAX_S,
        now=int(time.time()),
        relay_expires_at=int(_CFG.get("lease_expires_at") or 0),
    )
    return snap


class Handler(BaseHTTPRequestHandler):
    server_version = "bridge-ms/1.0"

    def do_GET(self):  # noqa: N802 — BaseHTTPRequestHandler 约定
        path = self.path.split("?", 1)[0]
        if path in ("/", "/health", "/status", "/probe.json"):
            body = json.dumps(status_doc(), ensure_ascii=False).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, fmt, *args):
        sys.stderr.write("[ms-app] " + (fmt % args) + "\\n")


def main():
    threading.Thread(target=boot, name="boot", daemon=True).start()
    httpd = ThreadingHTTPServer(("0.0.0.0", APP_PORT), Handler)
    httpd.serve_forever()


if __name__ == "__main__":
    main()
'''


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def vendor_cache_dir() -> Path:
    """控制器侧一次性缓存目录（generation 构建期下载一次，之后复用）。"""
    return Path(
        os.environ.get("MS_BOOTSTRAP_CACHE_DIR")
        or str(Path.home() / ".cache" / "colab-lab" / "ms-bootstrap")
    )


def _fetch_cached(url: str, want_sha: str = "", timeout: int = 8):
    """下载到控制器缓存并返回 ``(path, sha256)``；给了 want_sha 就核对。

    不伪造 sha：下载成功才算数，失败返回 None（generation 退化为无预装缓存）。
    """
    if not url:
        return None
    want = str(want_sha or "").lower()
    try:
        cache = vendor_cache_dir()
        cache.mkdir(parents=True, exist_ok=True)
        name = os.path.basename(urllib.parse.urlparse(url).path) or "artifact"
        key = want[:16] if want else hashlib.sha256(url.encode()).hexdigest()[:16]
        dest = cache / (key + "-" + name[:80])
        if dest.is_file():
            got = _sha256_file(dest)
            if not want or got == want:
                return dest, got
        tmp = dest.with_name(dest.name + ".tmp")
        req = urllib.request.Request(url, headers={"User-Agent": "colab-lab-ms-bootstrap/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp, open(tmp, "wb") as fh:
            for chunk in iter(lambda: resp.read(1 << 20), b""):
                fh.write(chunk)
        got = _sha256_file(tmp)
        if want and got != want:
            raise RuntimeError("sha256 mismatch")
        os.replace(tmp, dest)
        return dest, got
    except Exception:  # noqa: BLE001 — 离线/超时不阻塞 generation 构建
        try:
            tmp.unlink(missing_ok=True)
        except Exception:  # noqa: BLE001
            pass
        return None


def resolve_static_curl(timeout: int = 8) -> tuple[str, str]:
    """generation 构建期下载一次静态 curl 并核 sha，注入 URL+sha256。"""
    url = os.environ.get("MS_BOOTSTRAP_CURL_URL") or STATIC_CURL_URL
    sha = (os.environ.get("MS_BOOTSTRAP_CURL_SHA256") or STATIC_CURL_SHA256).lower()
    _fetch_cached(url, sha, timeout)
    return url, sha


def _node_vendor_spec(timeout: int = 8):
    """从 nodejs.org 的 SHASUMS256.txt 取 sha 并预下载 node 压缩包。"""
    arch = {"x86_64": "x64", "aarch64": "arm64"}.get(
        os.environ.get("MS_BOOTSTRAP_ARCH") or os.uname().machine, ""
    )
    if not arch:
        return None
    base = "https://nodejs.org/dist/v%s" % MS_NODE_VERSION
    name = "node-v%s-linux-%s.tar.xz" % (MS_NODE_VERSION, arch)
    try:
        with urllib.request.urlopen(base + "/SHASUMS256.txt", timeout=timeout) as resp:
            sha = ""
            for line in resp.read(65536).decode("utf-8", "replace").splitlines():
                parts = line.split()
                if len(parts) >= 2 and parts[1].lstrip("*") == name:
                    sha = parts[0].lower()
                    break
        if not sha:
            return None
    except Exception:  # noqa: BLE001
        return None
    return _fetch_cached(base + "/" + name, sha, timeout), name, arch


def _pi_vendor_spec(timeout: int = 8):
    """从 npm registry 取 pi 包 tarball，现场算 sha256 后预下载。"""
    name, version = MS_PI_PACKAGE.rsplit("@", 1)
    try:
        meta_url = "https://registry.npmjs.org/%s/%s" % (name.replace("/", "%2f"), version)
        with urllib.request.urlopen(meta_url, timeout=timeout) as resp:
            meta = json.load(resp)
        url = str((meta.get("dist") or {}).get("tarball") or "")
        return _fetch_cached(url, "", timeout)
    except Exception:  # noqa: BLE001
        return None


def build_vendor_specs(workdir: Path, timeout: int = 8) -> tuple[list[dict], str, str]:
    """generation 构建期预下载 curl/node/pi 进仓库，返回注入清单与 curl 参数。

    ``MS_BOOTSTRAP_VENDOR=0`` 可离线关闭（测试/无网环境）；关闭时不伪造 sha、
    不写缓存目录，执行端退回网络快路径+apt 兜底。
    """
    if os.environ.get("MS_BOOTSTRAP_VENDOR", "1") == "0":
        return [], "", ""
    curl_url, curl_sha = resolve_static_curl(timeout)
    specs: list[dict] = []
    vendor = Path(workdir) / MS_VENDOR_DIRNAME

    def stage(filename: str, obtained) -> Path | None:
        if not obtained:
            return None
        src = obtained[0]
        try:
            vendor.mkdir(parents=True, exist_ok=True)
            dest = vendor / filename
            if src.resolve() != dest.resolve():
                shutil.copyfile(src, dest)
            return dest
        except OSError:
            return None

    curl = stage("curl-static", _fetch_cached(curl_url, curl_sha, timeout))
    if curl:
        specs.append({
            "name": "curl", "kind": "file", "path": str(curl),
            "sha256": curl_sha, "dest": "/usr/local/bin/curl", "mode": 0o755,
        })
    node = _node_vendor_spec(timeout)
    if node and node[0]:
        obtained, filename, arch = node
        dest = stage(filename, obtained)
        if dest:
            root = "node-v%s-linux-%s" % (MS_NODE_VERSION, arch)
            links = [
                {"name": bin_name, "target": "/usr/local/lib/%s/bin/%s" % (root, bin_name)}
                for bin_name in ("node", "npm", "npx")
            ]
            specs.append({
                "name": "node", "kind": "tar.xz", "path": str(dest),
                "sha256": obtained[1], "dest": "/usr/local/lib/" + root,
                "marker": "bin/node", "links": links,
            })
    pi = _pi_vendor_spec(timeout)
    if pi:
        filename = "pi-coding-agent-%s.tgz" % MS_PI_PACKAGE.rsplit("@", 1)[1]
        dest = stage(filename, pi)
        if dest:
            root = "/usr/local/lib/node_modules/@earendil-works/pi-coding-agent"
            specs.append({
                "name": "pi", "kind": "tar.gz", "path": str(dest),
                "sha256": pi[1], "dest": root, "marker": "package.json",
                "links": [{"name": "pi", "target": root + "/dist/bundle/cli.js"}],
            })
    return specs, curl_url, curl_sha


@dataclass(frozen=True)
class SpaceRef:
    owner: str
    repo: str

    @property
    def name(self) -> str:
        return f"{self.owner}/{self.repo}"


@dataclass
class SpaceSpec:
    space: SpaceRef
    site: SiteConfig
    workdir: Path

    @property
    def git_url(self) -> str:
        return self.site.git_url(self.space.owner, self.space.repo)

    def file_names(self) -> list[str]:
        return sorted(p.name for p in self.workdir.iterdir() if p.is_file())


class SpaceBuilder:
    """写空间 git 目录（``Dockerfile`` + ``app.py``）；**从不写秘密**。"""

    def __init__(self, root: str | Path | None = None):
        self.root = Path(root).expanduser() if root else None

    def build(
        self, account: MsAccount, site: SiteConfig, space: SpaceRef, cfg: MsLeaseConfig,
        slot: int = 0,
    ) -> SpaceSpec:
        parent = self.root or Path(tempfile.mkdtemp(prefix="modelscope-lease-"))
        workdir = parent / space.repo
        workdir.mkdir(parents=True, exist_ok=True)
        # 构建期预下载进 generation 仓库：新容器重建后这些文件随镜像仍在。
        vendor_specs, curl_url, curl_sha = build_vendor_specs(workdir)
        dockerfile = DOCKERFILE_TEMPLATE.replace(
            "@@APP_PORT@@", str(cfg.app_port or site.app_port)
        )
        dockerfile = dockerfile.replace(
            "@@VENDOR_COPY@@",
            ("COPY %s /app/%s\n" % (MS_VENDOR_DIRNAME, MS_VENDOR_DIRNAME))
            if vendor_specs else "",
        )
        (workdir / "Dockerfile").write_text(dockerfile)
        app = APP_PY_TEMPLATE
        for key, value in (
            # BACKEND 必须跟槽位一致：多槽预热时若仍注入 slot0 名，
            # 新空间 REGISTER 会顶替现役槽的 relay 注册（互相顶替抖动）。
            ("@@BACKEND@@", backend_name(account, slot)),
            ("@@APP_PORT@@", str(cfg.app_port or site.app_port)),
            ("@@SESSION_MAX_S@@", str(int(cfg.session_max_s))),
            ("@@BRIDGE_BIN@@", cfg.bridge_bin),
            ("@@RELAY_FALLBACK@@", cfg.relay_fallback),
            ("@@PI_ACP_CJS@@", PI_ACP_PKG_CJS),
            ("@@PI_ACP_MJS@@", PI_ACP_PKG_MJS),
            ("@@PI_ACP_URL@@", PI_ACP_PKG_URL),
            ("@@PI_ACP_SHA256@@", PI_ACP_PKG_SHA256),
            ("@@BRIDGE_CURL_URL@@", curl_url),
            ("@@BRIDGE_CURL_SHA256@@", curl_sha),
            ("@@MS_VENDOR_DIR@@", "/app/" + MS_VENDOR_DIRNAME),
            ("@@MS_VENDOR_SPECS@@", json.dumps(vendor_specs, sort_keys=True)),
            ("@@TUNNEL_STALL_TIMEOUT_S@@", str(int(cfg.tunnel_stall_timeout_s))),
            ("@@RECONNECT_BASE_S@@", str(int(cfg.reconnect_base_s))),
            ("@@RECONNECT_MAX_S@@", str(int(cfg.reconnect_max_s))),
            ("@@MAX_TUNNEL_RECONNECTS@@", str(int(cfg.max_tunnel_reconnects))),
            ("@@RECONNECT_STABLE_S@@", str(int(cfg.reconnect_stable_s))),
        ):
            app = app.replace(key, value)
        (workdir / "app.py").write_text(app)
        return SpaceSpec(space=space, site=site, workdir=workdir)


# —— 平台 API 适配层 ——


class StudioApiError(RuntimeError):
    """平台错误；``code`` 是平台口径（InvalidAuthentication / QuotaLimitExceed / …）。"""

    def __init__(self, code: str, message: str = "", http_status: int | None = None):
        super().__init__(f"{code}: {_redact(message)}"[:MAX_ERROR_CHARS])
        self.code = code
        self.http_status = http_status


def _is_duplicate_entity(exc: StudioApiError) -> bool:
    """平台「实体已存在」错误判定（409 / DuplicateEntity）。

    平台响应有/无 ``error`` 信封并存：``code`` 可能是 ``DuplicateEntity``，也可能
    只有 HTTP 码（``_request`` 回落成 ``http_409``）。两路都认。
    """
    code = str(getattr(exc, "code", "") or "").strip().lower()
    text = str(exc).lower()
    if code in ("http_409", "409", "conflict", "duplicateentity", "duplicate_entity"):
        return True
    if "duplicate" in code or "alreadyexists" in code:
        return True
    if "duplicate" in text and "entity" in text:
        return True
    return "already exists" in text


@dataclass
class StudioInfo:
    status: str = "unknown"
    host: str = ""
    app_port: int = 0
    raw: dict[str, Any] | None = None


def _unwrap(doc: Any) -> dict[str, Any]:
    """平台响应有/无 ``data`` 信封并存，统一取出主体。"""
    if not isinstance(doc, dict):
        return {}
    inner = doc.get("data")
    if isinstance(inner, dict) and ("status" in inner or "host" in inner):
        merged = dict(inner)
        for key in ("code", "message", "success", "request_id"):
            if key in doc:
                merged.setdefault(key, doc[key])
        return merged
    return doc


def parse_studio_info(doc: Any) -> StudioInfo:
    body = _unwrap(doc)
    runtime = body.get("runtime") if isinstance(body.get("runtime"), dict) else {}
    status = normalize_status(body.get("status") or runtime.get("status"))
    host = str(body.get("host") or runtime.get("host") or "")
    port = _as_int(body.get("app_port") or runtime.get("app_port"), 0)
    return StudioInfo(status=status, host=host, app_port=port, raw=body)


def load_token(path: str) -> str:
    """从 staging 路径把 token 读进内存；**不打印、不落盘、不进 argv**。"""
    raw = Path(path).expanduser().read_text().strip()
    if not raw:
        raise ValueError("魔搭 token 文件为空")
    return raw


class HttpStudioApi:
    """stdlib urllib 实现的魔搭 OpenAPI 客户端。

    ``transport`` 可注入（测试完全离线）：``(method, url, headers, body) ->
    (status_code, text)``。token 只在 ``Authorization`` 头里，异常与日志先脱敏。
    """

    def __init__(
        self,
        site: SiteConfig,
        token: str,
        *,
        transport: Callable[[str, str, dict[str, str], bytes | None], tuple[int, str]] | None = None,
        timeout_s: int = 120,
    ):
        self.site = site
        self._token = token
        self._transport = transport or self._urllib_transport
        self.timeout_s = timeout_s

    # —— 传输 ——

    def _urllib_transport(
        self, method: str, url: str, headers: dict[str, str], body: bytes | None
    ) -> tuple[int, str]:
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=self.timeout_s) as resp:
                return resp.status, resp.read(1 << 20).decode("utf-8", "replace")
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read(1 << 20).decode("utf-8", "replace")
        except Exception as exc:  # noqa: BLE001 — 只保留异常类型，不含任何头部
            raise StudioApiError("transport_error", type(exc).__name__) from None

    def _request(
        self, method: str, path: str, body: dict[str, Any] | None = None, query: str = ""
    ) -> dict[str, Any]:
        url = self.site.api(path)
        if query:
            url = f"{url}?{query}"
        headers = {
            "Authorization": f"Bearer {self._token}",
            "Accept": "application/json",
            "User-Agent": BROWSER_UA,
        }
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            headers["Content-Type"] = "application/json"
        code, text = self._transport(method, url, headers, data)
        try:
            doc = json.loads(text) if text else {}
        except ValueError:
            doc = {}
        if code >= 400:
            body_doc = _unwrap(doc)
            err = body_doc.get("error") if isinstance(body_doc.get("error"), dict) else {}
            err_code = str(body_doc.get("code") or err.get("code") or f"http_{code}")
            message = str(body_doc.get("message") or err.get("message") or "")
            raise StudioApiError(err_code, f"HTTP {code} {message}", http_status=code)
        return doc if isinstance(doc, dict) else {}

    # —— 平台操作 ——

    def create(self, space: SpaceRef, cfg: MsLeaseConfig) -> bool:
        """建空间（= 建仓）；已存在（DuplicateEntity / http_409）视为幂等成功并返回 False。"""
        body = {
            "owner": space.owner,
            "repo_name": space.repo,
            "display_name": space.repo,
            "description": "bridge leased runtime（由 colab-lab 控制器管理）",
            "sdk_type": "docker",
            "sdk_version": "",
            "hardware": self.site.hardware,
            "visibility": cfg.visibility,
            "private": cfg.visibility != "public",
            "license": cfg.license,
        }
        try:
            self._request("POST", "studios", body)
            return True
        except StudioApiError as exc:
            if _is_duplicate_entity(exc):
                return False
            raise

    def deploy(self, space: SpaceRef) -> None:
        self._request("POST", f"studios/{space.owner}/{space.repo}/deploy")

    def stop(self, space: SpaceRef) -> None:
        self._request("POST", f"studios/{space.owner}/{space.repo}/stop")

    def status(self, space: SpaceRef) -> StudioInfo:
        return parse_studio_info(self._request("GET", f"studios/{space.owner}/{space.repo}"))

    def put_secret(self, space: SpaceRef, key: str, value: str) -> None:
        """写 secret：先 POST 创建，已存在（409 DuplicateEntity）回落 PUT 更新。

        平台语义：空间重启 / 重建时旧 secret 仍在，POST 会回
        ``409 DuplicateEntity``，旧实现直接 start_failed（CN 实测两次）。
        ``PUT`` 同路径 ``{key,value}`` 是幂等更新（监督实测 3 个 key 全部成功）。
        非 409 错误（401 / QuotaLimit / 5xx …）照旧上抛，不做静默降级。
        """
        url = f"studios/{space.owner}/{space.repo}/secrets"
        body = {"key": key, "value": value}
        try:
            self._request("POST", url, body)
            return
        except StudioApiError as exc:
            if not _is_duplicate_entity(exc):
                raise
            _log(f"secret_exists_use_put key={key} space={space.name}")
        self._request("PUT", url, body)

    def put_variable(self, space: SpaceRef, key: str, value: str) -> None:
        self._request(
            "POST", f"studios/{space.owner}/{space.repo}/variables", {"key": key, "value": value}
        )

    def secrets(self, space: SpaceRef) -> list[str]:
        """只回 key（平台从不下发明文）。"""
        doc = self._request("GET", f"studios/{space.owner}/{space.repo}/secrets")
        rows = doc.get("secrets") if isinstance(doc.get("secrets"), list) else doc.get("data")
        if not isinstance(rows, list):
            return []
        out = []
        for row in rows:
            if isinstance(row, str):
                out.append(row)
            elif isinstance(row, dict) and row.get("key"):
                out.append(str(row["key"]))
        return out

    def log_tail(self, space: SpaceRef, kind: str = "run", lines: int = 200) -> str:
        size = max(1, min(int(lines), 500))
        doc = self._request(
            "GET", f"studios/{space.owner}/{space.repo}/logs/{kind}", query=f"page_size={size}"
        )
        logs = _unwrap(doc).get("logs")
        if isinstance(logs, str):
            return logs
        if isinstance(logs, list):
            return "\n".join(str(item) for item in logs)
        return ""


class GitPusher:
    """把空间目录推到魔搭 git 端点。

    token 只经 ``GIT_ASKPASS`` 临时脚本 + 子进程环境交付：不进 argv、不进
    ``.git/config``、不进远端 URL、不进日志。``runner`` 可注入（测试离线）。
    """

    def __init__(self, runner: Callable[..., Any] | None = None, timeout_s: int = 600):
        self._runner = runner or subprocess.run
        self.timeout_s = timeout_s

    def _run(self, argv: list[str], env: dict[str, str]) -> Any:
        proc = self._runner(
            argv, capture_output=True, text=True, env=env, timeout=self.timeout_s
        )
        if getattr(proc, "returncode", 1) != 0:
            tail = ((getattr(proc, "stderr", "") or "") + (getattr(proc, "stdout", "") or ""))[-300:]
            raise StudioApiError("git_push_failed", _redact(tail))
        return proc

    def push(self, spec: SpaceSpec, token: str) -> None:
        if not token:
            raise StudioApiError("token_missing", "魔搭 token 为空")
        workdir = spec.workdir
        env = os.environ.copy()
        env["GIT_TERMINAL_PROMPT"] = "0"
        env["GIT_AUTHOR_NAME"] = env.get("GIT_AUTHOR_NAME", "bridge")
        env["GIT_AUTHOR_EMAIL"] = env.get("GIT_AUTHOR_EMAIL", "bridge@local")
        env["GIT_COMMITTER_NAME"] = env["GIT_AUTHOR_NAME"]
        env["GIT_COMMITTER_EMAIL"] = env["GIT_AUTHOR_EMAIL"]
        self._run(["git", "-C", str(workdir), "init", "-q", "-b", "main"], env)
        self._run(["git", "-C", str(workdir), "add", "-A"], env)
        self._run(
            ["git", "-C", str(workdir), "commit", "-q", "-m", "bridge modelscope space", "--allow-empty"],
            env,
        )
        with tempfile.TemporaryDirectory(prefix="ms-askpass-") as tmp:
            askpass = Path(tmp) / "askpass.sh"
            # 只从环境读值：脚本内容本身不含 token。
            askpass.write_text(
                '#!/bin/sh\ncase "$1" in\n'
                '  *[Uu]sername*) echo "modelscope" ;;\n'
                '  *) printenv MS_GIT_TOKEN ;;\n'
                "esac\n"
            )
            os.chmod(askpass, 0o700)
            env["GIT_ASKPASS"] = str(askpass)
            env["MS_GIT_TOKEN"] = token
            env["GIT_CONFIG_COUNT"] = "0"
            try:
                self._run(
                    [
                        "git",
                        "-C",
                        str(workdir),
                        "-c",
                        "credential.helper=",
                        "-c",
                        "core.askPass=" + str(askpass),
                        "push",
                        "--force",
                        spec.git_url,
                        "HEAD:main",
                    ],
                    env,
                )
            finally:
                env.pop("MS_GIT_TOKEN", None)


# —— 控制器 ——


class ModelscopeLeaseController:
    """按 tick 推进魔搭租约生命周期；依赖全部可注入。"""

    def __init__(
        self,
        cfg: MsLeaseConfig,
        table: SiteTable,
        *,
        api_factory: Callable[[MsAccount, SiteConfig], Any],
        store: LeaseStore,
        budget: DeployBudget,
        claimer: Any,
        channel: StudioNonceChannel,
        builder: SpaceBuilder,
        pusher: Any = None,
        token_loader: Callable[[str], str] = load_token,
        session_count: Callable[[dict[str, Any]], int | None] | None = None,
        mount_probe: Callable[[dict[str, Any]], bool | None] | None = None,
        now: Callable[[], float] = time.time,
    ):
        self.cfg = cfg
        self.sites = table
        self._api_factory = api_factory
        self.store = store
        self.budget = budget
        self.claimer = claimer
        self.channel = channel
        self.builder = builder
        self.pusher = pusher or GitPusher()
        self.token_loader = token_loader
        self._session_count = session_count or (lambda rec: None)
        # None=用默认 relay_mount_probe（relay-status+/v1/health）；注入假探针做离线测试。
        self._mount_probe = mount_probe
        self._now = now
        self._last_error = ""

    def _sentinel_marker(self) -> dict[str, Any]:
        return sentinel.load_marker()

    def _sentinel_row(self, rec: dict[str, Any], marker: dict[str, Any]) -> dict[str, Any] | None:
        if not sentinel.is_sentinel(rec, marker):
            return None
        return sentinel.marker_lease(marker, str(rec.get("id") or "")) or {}

    def _record_sentinel_event(
        self, rec: dict[str, Any], marker: dict[str, Any], event: str, now: float
    ) -> None:
        """哨兵接线事件统一经 SNT-1 ``survival_log.record`` 发出（V3 调和）。

        接线初版走 ``sentinel.regime_event`` / ``sentinel.record_event`` 写
        ``COLAB_LAB_SENTINEL_EVENT_LOG`` 旁路 JSONL（且该 env 默认未设时事件被静默
        丢弃）。V3 调和后本接线点不再开任何旁路文件，全部按 SNT-1 已合入的 schema
        （ts/ts_iso/provider/account/lease_id/seq/event/data）落统一生存日志。

        事件名映射（见 ``sentinel.SENTINEL_EVENT_*``）：

        * ``regime`` → ``SENTINEL_EVENT_REGIME``（data.regime="record"）；
        * ``lost``   → ``SENTINEL_EVENT_LOST``（**不用** ``survival_log.EVENT_DEATH``：
          ``_retire(lost=True)`` 已写过 death 行，再写会让死亡计数重复）。
        """
        row = self._sentinel_row(rec, marker)
        if row is None:
            return
        data: dict[str, Any] = {
            "sentinel": True,
            "mode": str(row.get("mode") or ""),
            "pi_version": sentinel.detect_pi_version(),
        }
        if event == "regime":
            name = sentinel.SENTINEL_EVENT_REGIME
            data["regime"] = "record"
        else:
            name = sentinel.SENTINEL_EVENT_LOST
            data["cause"] = f"sentinel_{event}"
            data["lost"] = True
            data["successor_needed"] = False
        survival_log.record(
            "modelscope",
            rec.get("account") or "",
            str(rec.get("id") or ""),
            name,
            data,
            ts=now,
        )

    def _settle_lost_sentinel(self, rec: dict[str, Any], marker: dict[str, Any], now: float) -> None:
        if self._sentinel_row(rec, marker) is None:
            return
        if sentinel.provider_mode(sentinel.sentinel_provider(rec)) == "record":
            rec["successor_needed"] = False
            self.store.upsert(rec)
            self._record_sentinel_event(rec, marker, "lost", now)

    # —— 账号 / 站点 ——

    def _site(self, account: MsAccount | None) -> SiteConfig | None:
        return self.sites.site(account.site) if account is not None else None

    def _api(self, account: MsAccount) -> Any:
        site = self._site(account)
        if site is None:
            raise StudioApiError("unknown_site", account.site)
        return self._api_factory(account, site)

    def _token(self, account: MsAccount) -> str:
        path = self.sites.token_file(account)
        if not path:
            raise StudioApiError("token_missing", f"账号 {account.slug} 未配置 token 路径")
        return self.token_loader(path)

    def _space(self, rec: dict[str, Any]) -> SpaceRef:
        return SpaceRef(owner=str(rec.get("owner") or ""), repo=str(rec.get("repo") or ""))

    def _holding(self, account: MsAccount, slot: int) -> dict[str, Any] | None:
        for rec in self.store.all():
            if (
                rec.get("account") == account.slug
                and _as_int(rec.get("slot")) == slot
                and rec.get("status") in LIVE_STATUSES
            ):
                return rec
        return None

    def _inject_nonce(
        self, api: Any, space: SpaceRef, lease_id: str = "", runtime_id: str = ""
    ) -> str:
        """签发并注入 nonce + 本代租约/运行时标识；明文只在本函数内存在。

        返回空串（nonce 用完即丢弃）。``lease_id`` / ``runtime_id`` 由调用方在
        注入**之前**算好（起租的新记录 id / 唤醒的既有记录 id），保证平台侧
        注入值与本地记录逐字一致。
        """
        nonce = self.claimer.issue(self.cfg.claim_backend, self.cfg.claim_ttl_s)
        try:
            self.channel.inject(
                api,
                space,
                nonce,
                self.cfg.claim_url,
                self.cfg.claim_backend,
                lease_id=lease_id,
                runtime_id=runtime_id,
            )
        finally:
            nonce = ""
        return ""

    # —— 启动一代租约 ——

    def start_lease(
        self, account_slug: str, now: float | None = None, slot: int = 0
    ) -> dict[str, Any] | None:
        """对外入口：按账号 slug 直接起一代租约（admin / CLI 用）。"""
        account = self.sites.account(account_slug)
        if account is None or not account.enabled:
            _log(f"account_unavailable slug={account_slug}")
            return None
        now = self._now() if now is None else float(now)
        if self._holding(account, slot) is not None:
            _log(f"slot_busy account={account_slug} slot={slot}")
            return None
        return self._start_lease(account, now, slot=slot)

    def _start_lease(
        self,
        account: MsAccount,
        now: float,
        slot: int = 0,
        predecessor: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        site = self._site(account)
        if site is None:
            return None
        limit = account.max_deploys_per_day or self.cfg.max_deploys_per_day
        if not self.budget.consume(account.slug, now, limit):
            _log(f"budget_exhausted account={account.slug} day={utc_day(now)}")
            self._last_error = "budget_exhausted"
            return None
        owner = account.account_owner
        repo = space_name(account.slug, slot)
        space = SpaceRef(owner=owner, repo=repo)
        generation = (_as_int((predecessor or {}).get("generation"), 0) or 0) + 1
        # 记录 id / 运行时 id 必须在 inject 之前生成：平台侧注入值要与本地记录一致。
        rec_id = lease_id(account, slot, generation)
        run_id = runtime_id(account, slot, generation)
        try:
            api = self._api(account)
            created = api.create(space, self.cfg)
            if created or predecessor is None:
                spec = self.builder.build(account, site, space, self.cfg, slot=slot)
                try:
                    self.pusher.push(spec, self._token(account))
                finally:
                    if self.builder.root is None:
                        shutil.rmtree(spec.workdir, ignore_errors=True)
            self._inject_nonce(api, space, lease_id=rec_id, runtime_id=run_id)
            api.deploy(space)
        except Exception as exc:  # noqa: BLE001 — 单代失败不拖垮整个 tick
            if isinstance(exc, StudioApiError):
                code = _safe_error_code(getattr(exc, "code", ""))
                http_status = getattr(exc, "http_status", None)
                detail = f"start_failed:{type(exc).__name__} code={code}"
                if http_status is not None:
                    detail += f" http={int(http_status)}"
                self._last_error = detail[:MAX_ERROR_CHARS]
            else:
                self._last_error = _redact(f"start_failed:{type(exc).__name__}")
            _log(f"start_failed account={account.slug} err={type(exc).__name__}")
            return None
        rec = {
            "id": rec_id,
            "runtime_id": run_id,
            "backend": backend_name(account, slot),
            "account": account.slug,
            "site": site.name,
            "owner": owner,
            "repo": repo,
            "slot": slot,
            "generation": generation,
            "status": LEASE_STARTING,
            "role": "active",
            "accelerator": "CPU",
            "endpoint": site.app_url(owner, repo),
            "created": int(now),
            "deployed_at": int(now),
            "started": 0,
            "updated": int(now),
            "expires_at": int(now + self.cfg.session_max_s),
            "drain_at": int(now + self.cfg.drain_at_s),
            "draining": False,
            "draining_since": 0,
            "degraded": False,
            "probe_failures": 0,
            "last_probe_at": int(now),
            "last_platform_status": "deploying",
            "wake_attempts": 0,
            "nonce_issued_at": int(now),
            "secret_channel": self.channel.mode,
            "last_error": "",
            "lost_reason": "",
            "successor_needed": False,
            "successor_attempts": 0,
            "predecessor": (predecessor or {}).get("id") or "",
            # 挂载回收链计数：仅当直系前任是因 mount_unmounted 退休时继承，
            # 自然死亡后的冷启/接班不背历史计数（有界按接班链计）。
            "mount_recoveries": (
                _as_int((predecessor or {}).get("mount_recoveries"))
                if (predecessor or {}).get("lost_reason") == MOUNT_UNMOUNTED_CAUSE
                else 0
            ),
            "mount_unmounted_since": 0,
            "mount_last_state": "",
            "mount_last_probe_at": int(now),
            "mount_recovery_exhausted": False,
            # successor 预热链路：prewarm_for=为哪一代预热（现役 id）；
            # prewarm_id/at=现役为自己拉起预热的记录；ready_at 由挂载探针
            # True 分支回填（见 _tick_mount_probe）。均默认空/0 保持旧记录兼容。
            "prewarm_for": "",
            "prewarm_id": "",
            "prewarm_at": 0,
            "prewarm_attempted_at": 0,
            "prewarm_ready_at": 0,
        }
        self.store.upsert(rec)
        self._record_sentinel_event(rec, self._sentinel_marker(), "regime", now)
        self._last_error = ""
        _log(f"started id={rec['id']} backend={rec['backend']} space={space.name}")
        survival_log.record(
            "modelscope", rec["account"], rec["id"], survival_log.EVENT_REGISTER_START,
            {"backend": rec["backend"], "site": site.name, "generation": generation,
             "predecessor": rec["predecessor"]}, ts=now,
        )
        return rec

    # —— Sleeping 唤醒（重建） ——

    def _wake(
        self, rec: dict[str, Any], account: MsAccount, api: Any, now: float
    ) -> None:
        space = self._space(rec)
        rec["wake_attempts"] = _as_int(rec.get("wake_attempts")) + 1
        rec["sleeping_at"] = int(now)
        marker = self._sentinel_marker()
        if rec["wake_attempts"] > self.cfg.max_wake_attempts:
            self._retire(rec, "wake_exhausted", now, lost=True)
            self._settle_lost_sentinel(rec, marker, now)
            return
        limit = account.max_deploys_per_day or self.cfg.max_deploys_per_day
        if not self.budget.consume(account.slug, now, limit):
            self._retire(rec, "budget_exhausted", now, lost=True)
            self._settle_lost_sentinel(rec, marker, now)
            return
        try:
            # 旧实例已销毁，老 nonce 也已消费：重建前必须换一枚新 nonce。
            # 同一代唤醒：沿用既有记录的 id / runtime_id（不新起一代、不换身份）。
            self._inject_nonce(
                api,
                space,
                lease_id=str(rec.get("id") or ""),
                runtime_id=str(rec.get("runtime_id") or ""),
            )
            api.deploy(space)
        except Exception as exc:  # noqa: BLE001
            rec["last_error"] = _redact(f"wake_failed:{type(exc).__name__}")
            self._retire(rec, "wake_failed", now, lost=True)
            self._settle_lost_sentinel(rec, marker, now)
            return
        rec["status"] = LEASE_STARTING
        rec["deployed_at"] = int(now)
        rec["last_platform_status"] = "deploying"
        rec["wake_reason"] = "sleeping"
        # 唤醒是新一轮冷启窗口：挂载未挂载计时与已耗尽标记清零（计数不跨 wake）。
        rec["mount_unmounted_since"] = 0
        rec["mount_recovery_exhausted"] = False
        rec["updated"] = int(now)
        rec["last_error"] = ""
        self.store.upsert(rec)
        survival_log.record(
            "modelscope", rec.get("account") or "", rec["id"], survival_log.EVENT_WAKE,
            {"attempts": rec["wake_attempts"]}, ts=now,
        )
        _log(
            f"wake space={space.name} attempts={rec['wake_attempts']} "
            f"deploy=ok status=starting"
        )

    # —— 死亡 / 退休 ——

    def _retire(
        self, rec: dict[str, Any], reason: str, now: float, *, lost: bool, successor: bool = True
    ) -> None:
        account = self.sites.account(str(rec.get("account") or ""))
        rec["status"] = LEASE_LOST if lost else LEASE_STOPPED
        rec["lost_reason"] = reason
        rec["draining"] = False
        rec["updated"] = int(now)
        rec["successor_needed"] = bool(successor)
        rec["successor_since"] = int(now)
        if account is not None:
            try:
                self._api(account).stop(self._space(rec))
            except Exception as exc:  # noqa: BLE001 — 停不掉也按终态记账
                rec["last_error"] = _redact(f"stop_failed:{type(exc).__name__}")
        self.store.upsert(rec)
        _log(f"retired id={rec['id']} reason={reason} lost={lost}")
        survival_log.record(
            "modelscope", rec.get("account") or "", rec["id"], survival_log.EVENT_DEATH,
            {"cause": reason, "lost": bool(lost)}, ts=now,
        )

    # —— 挂载探针（平台 running 但 relay 无执行端挂载） ——

    def _probe_mount(self, rec: dict[str, Any], now: float) -> bool | None:
        """三态挂载探测；注入探针优先，否则默认 relay_mount_probe。异常收敛为 None。"""
        try:
            if self._mount_probe is not None:
                result = self._mount_probe(rec)
            else:
                result = relay_mount_probe(rec, self.cfg, now=now)
        except Exception as exc:  # noqa: BLE001 — 探针故障不拖垮 tick，按未知处理
            _log(f"mount_probe_error id={rec.get('id')} err={type(exc).__name__}")
            return None
        if result is True:
            return True
        if result is False:
            return False
        return None

    def _tick_mount_probe(
        self, rec: dict[str, Any], now: float, marker: dict[str, Any]
    ) -> bool:
        """验证服务面挂载；持续未挂载超阈且未超回收界时 retire 走接班冷启。

        返回 True 表示本代已退休（调用方应立即返回本 tick）。语义：
        * 冷启宽限：now < max(deployed_at,ready_at,started)+mount_grace_s 时
          未挂载不起计时（避开 ~60s REGISTER 正常窗口，默认宽限 180s）；
        * 未知（None）：不起计时、清除在途计时、不触发（fail-safe：持续性
          必须由连续的明确 False 证据构成，未知间隙打断连续性）；
        * 超阈回收：先写 EVENT_MOUNT_RECOVERED 事件，再以独立 cause
          ``mount_unmounted``、lost=False 退休（fold regime=planned，
          不污染自然死亡样本），接班链继承计数；
        * 超界停手：degraded+last_error 留痕、只写一次 give_up 事件，
          不再 stop/deploy，避免 relay 侧持续故障时反复 churn。
        serve 原地重启无此路：MS 控制器只有平台 API（create/deploy/stop/
        status/secrets/logs），无进空间 exec 通道；executor_lease 的隧道
        restart 依赖挂载本身，挂载丢失时循环不可达。故回退 retire→接班。
        """
        mounted = self._probe_mount(rec, now)
        rec["mount_last_probe_at"] = int(now)
        rec["mount_last_state"] = (
            "mounted" if mounted is True else ("unmounted" if mounted is False else "unknown")
        )
        if mounted is True:
            rec["mount_unmounted_since"] = 0
            rec["mount_recovery_exhausted"] = False
            if rec.get("prewarm_for") and not rec.get("prewarm_ready_at"):
                # 预热代首次被探针确认挂载：REGISTER 就绪时刻（接班零间隙判据）。
                rec["prewarm_ready_at"] = int(now)
            return False
        if mounted is None:
            rec["mount_unmounted_since"] = 0
            return False
        anchor = max(
            _as_float(rec.get("deployed_at")),
            _as_float(rec.get("ready_at")),
            _as_float(rec.get("started")),
        )
        if anchor > 0 and now < anchor + float(max(0, self.cfg.mount_grace_s)):
            rec["mount_unmounted_since"] = 0
            return False
        since = _as_int(rec.get("mount_unmounted_since"))
        if since <= 0:
            since = int(now)
            rec["mount_unmounted_since"] = since
        unmounted_for = now - float(since)
        if unmounted_for < float(max(0, self.cfg.mount_unmounted_timeout_s)):
            return False
        recoveries = _as_int(rec.get("mount_recoveries"))
        if recoveries >= max(0, int(self.cfg.max_mount_recoveries)):
            rec["degraded"] = True
            rec["last_error"] = "mount_unmounted_recovery_exhausted"
            if not rec.get("mount_recovery_exhausted"):
                rec["mount_recovery_exhausted"] = True
                survival_log.record(
                    "modelscope", rec.get("account") or "", rec["id"],
                    survival_log.EVENT_MOUNT_RECOVERED,
                    {"action": "give_up_exhausted", "cause": MOUNT_UNMOUNTED_CAUSE,
                     "backend": rec.get("backend") or "",
                     "unmounted_for_s": int(unmounted_for), "recoveries": recoveries},
                    ts=now,
                )
                _log(
                    f"mount_recovery_exhausted id={rec['id']} "
                    f"recoveries={recoveries} unmounted_for_s={int(unmounted_for)}"
                )
            return False
        rec["mount_recoveries"] = recoveries + 1
        rec["mount_unmounted_since"] = 0
        survival_log.record(
            "modelscope", rec.get("account") or "", rec["id"],
            survival_log.EVENT_MOUNT_RECOVERED,
            {"action": "retire_successor", "cause": MOUNT_UNMOUNTED_CAUSE,
             "backend": rec.get("backend") or "",
             "unmounted_for_s": int(unmounted_for), "recoveries": recoveries + 1,
             "platform": rec.get("last_platform_status") or PLATFORM_RUNNING,
             "mount_state": rec["mount_last_state"]},
            ts=now,
        )
        _log(
            f"mount_unmounted_recovering id={rec['id']} "
            f"unmounted_for_s={int(unmounted_for)} recoveries={recoveries + 1}"
        )
        self._retire(rec, MOUNT_UNMOUNTED_CAUSE, now, lost=False, successor=True)
        self._settle_lost_sentinel(rec, marker, now)
        return True

    # —— successor 预热（~31min 隧道周期，诊断段 5a） ——

    def _maybe_prewarm_successor(self, rec: dict[str, Any], now: float) -> bool:
        """现役 lease 进入预热窗口时，提前在另一空槽拉起 successor。

        守卫（全部满足才动手）：预热开启、现役 active 且未 draining、本 tick
        挂载探针 True（mount_last_state=mounted）、到达触发年龄
        （tunnel_period_s-prewarm_lead_s，默认周期下界 1823-480=1343s）、本
        代未尝试过预热、同账号有空槽（必异于现役槽，max_concurrent 不突破）、
        当日预算余量 > prewarm_budget_reserve（预热那次 deploy 经
        _start_lease 的 DeployBudget.consume 记账，扣后仍留 reserve 次给
        正常接班）。成功后新代回填 prewarm_for=现役 id；现役只记一次
        attempted，预热代失败也不逐 tick 重试烧预算。
        """
        cfg = self.cfg
        if not cfg.successor_prewarm:
            return False
        if rec.get("status") != LEASE_ACTIVE or rec.get("draining"):
            return False
        if rec.get("mount_last_state") != "mounted":
            return False
        if rec.get("prewarm_attempted_at"):
            return False
        if any(
            r.get("prewarm_for") == rec.get("id") and r.get("status") in LIVE_STATUSES
            for r in self.store.all()
        ):
            return False
        if not prewarm_due(
            rec, now, period_s=cfg.tunnel_period_s, lead_s=cfg.prewarm_lead_s
        ):
            return False
        account = self.sites.account(str(rec.get("account") or ""))
        if account is None or not account.enabled:
            return False
        cur_slot = _as_int(rec.get("slot"))
        slot: int | None = None
        for cand in range(max(0, int(account.max_concurrent or 0))):
            if cand == cur_slot:
                continue
            if self._holding(account, cand) is None:
                slot = cand
                break
        if slot is None:
            return False
        limit = account.max_deploys_per_day or cfg.max_deploys_per_day
        reserve = max(0, int(cfg.prewarm_budget_reserve or 0))
        if self.budget.remaining(account.slug, now, limit) <= reserve:
            return False
        rec["prewarm_attempted_at"] = int(now)
        new = self._start_lease(account, now, slot=slot, predecessor=rec)
        if new is None:
            _log(f"prewarm_failed id={rec.get('id')} slot={slot}")
            return False
        new["prewarm_for"] = rec.get("id") or ""
        self.store.upsert(new)
        rec["prewarm_id"] = new["id"]
        rec["prewarm_at"] = int(now)
        _log(f"prewarm_started id={rec.get('id')} successor={new['id']} slot={slot}")
        return True

    def _adopt_prewarmed_successor(self, rec: dict[str, Any], now: float) -> bool:
        """现役退休待接班时，若其预热代仍活着则直接收养，不再冷启浪费预算。

        间隙口径：预热代在退休时刻（successor_since）前已就绪
        （prewarm_ready_at 或 ready_at <= successor_since）记 gap_s=0；
        否则以正常接班延迟（now-successor_since）记账，不冒报零间隙。
        mount_unmounted 链继承与 _start_lease 同规则：退休代
        lost_reason==mount_unmounted 才把其 mount_recoveries 回填给收养代。
        """
        target: dict[str, Any] | None = None
        for cand in self.store.all():
            if cand.get("prewarm_for") != rec.get("id"):
                continue
            if cand.get("status") not in LIVE_STATUSES:
                continue
            target = cand
            break
        if target is None:
            return False
        since = _as_float(rec.get("successor_since"), now)
        ready = _as_float(target.get("prewarm_ready_at")) or _as_float(target.get("ready_at"))
        gap = 0 if (ready > 0 and ready <= since) else max(0, int(float(now) - since))
        rec["successor_needed"] = False
        rec["successor_latency_s"] = gap
        rec["successor_id"] = target["id"]
        rec["updated"] = int(now)
        self.store.upsert(rec)
        if rec.get("lost_reason") == MOUNT_UNMOUNTED_CAUSE:
            target["mount_recoveries"] = _as_int(rec.get("mount_recoveries"))
        target["updated"] = int(now)
        self.store.upsert(target)
        survival_log.record(
            "modelscope", rec.get("account") or "", rec["id"], survival_log.EVENT_SUCCESSOR,
            {"successor_id": target["id"], "gap_s": gap, "prewarmed": True}, ts=now,
        )
        _log(f"prewarm_adopted id={rec['id']} successor={target['id']} gap_s={gap}")
        return True

    # —— 单租约推进 ——

    def _tick_lease(self, rec: dict[str, Any], now: float) -> None:
        account = self.sites.account(str(rec.get("account") or ""))
        if account is None:
            return
        space = self._space(rec)
        try:
            api = self._api(account)
            info = api.status(space)
        except Exception as exc:  # noqa: BLE001 — 轮询失败只累计，不直接判死
            rec["probe_failures"] = _as_int(rec.get("probe_failures")) + 1
            rec["degraded"] = rec["probe_failures"] >= 2
            rec["last_error"] = _redact(f"status_error:{type(exc).__name__}")
            rec["updated"] = int(now)
            if rec["probe_failures"] >= self.cfg.max_probe_failures:
                self._retire(rec, "status_probe_failed", now, lost=True)
                return
            self.store.upsert(rec)
            return
        platform = normalize_status(info.status)
        rec["last_platform_status"] = platform
        rec["probe_failures"] = 0
        rec["degraded"] = False
        rec["last_probe_at"] = int(now)
        rec["updated"] = int(now)
        if info.host:
            rec["endpoint"] = info.host

        # 1) Sleeping = 实例销毁（FC 域名已删）→ 只能 deploy 重建
        if platform == PLATFORM_SLEEPING:
            self._wake(rec, account, api, now)
            return
        # 2) 平台失败 / 已停 → 死亡
        marker = self._sentinel_marker()
        if platform in PLATFORM_FAILED:
            self._retire(rec, f"platform_{platform}", now, lost=True)
            self._settle_lost_sentinel(rec, marker, now)
            return
        if platform == PLATFORM_STOPPED:
            self._retire(rec, "platform_stopped", now, lost=True)
            self._settle_lost_sentinel(rec, marker, now)
            return
        # 3) 运行中 / 启动中 / 未知
        if platform == PLATFORM_RUNNING:
            if rec.get("status") == LEASE_STARTING:
                rec["status"] = LEASE_ACTIVE
                rec["started"] = int(now)
                rec["expires_at"] = int(now + self.cfg.session_max_s)
                rec["drain_at"] = int(now + self.cfg.drain_at_s)
                rec["ready_at"] = int(now)
                _log(f"active id={rec['id']} space={space.name}")
                survival_log.record(
                    "modelscope", rec.get("account") or "", rec["id"], survival_log.EVENT_ACTIVE,
                    {"site": rec.get("site")}, ts=now,
                )
            else:
                rec["ready_at"] = int(rec.get("ready_at") or now)
                survival_log.record(
                    "modelscope", rec.get("account") or "", rec["id"], survival_log.EVENT_ALIVE,
                    {}, ts=now,
                )
            # 3b) 服务面挂载探针：平台 running 不等于 relay 已挂载（2026-12-10
            # 两次盲区事故）。晋升 active 后在同一 tick 验证挂载，持续未挂载
            # 超阈则有界回收并接班；冷启宽限内不起计时。
            if self._tick_mount_probe(rec, now, marker):
                return
            # 3c) successor 预热：挂载健康且年龄进入窗口时提前拉起下一代，
            # 死亡检出（300s）到来时直接收养、间隙≈0（守卫见
            # _maybe_prewarm_successor；失败/不满足一律静默跳过走原路径）。
            self._maybe_prewarm_successor(rec, now)
        elif platform in PLATFORM_STARTING:
            survival_log.record(
                "modelscope", rec.get("account") or "", rec["id"], survival_log.EVENT_QUEUED,
                {"platform": platform}, ts=now,
            )
            if now - _as_float(rec.get("deployed_at")) > self.cfg.register_timeout_s:
                self.store.upsert(rec)
                self._retire(rec, "register_timeout", now, lost=True)
                self._settle_lost_sentinel(rec, marker, now)
                return
        else:  # unknown
            if now - _as_float(rec.get("deployed_at")) > self.cfg.register_timeout_s:
                self.store.upsert(rec)
                self._retire(rec, "register_timeout", now, lost=True)
                self._settle_lost_sentinel(rec, marker, now)
                return

        # 4) 12h 硬上限
        if now >= _as_float(rec.get("expires_at")):
            self.store.upsert(rec)
            self._retire(rec, "session_max", now, lost=False)
            return
        # 5) 11h 主动排空
        if now >= _as_float(rec.get("drain_at")):
            if not rec.get("draining"):
                rec["draining"] = True
                rec["draining_since"] = int(now)
                _log(f"draining id={rec['id']}")
                survival_log.record(
                    "modelscope", rec.get("account") or "", rec["id"],
                    survival_log.EVENT_DRAINING, {}, ts=now,
                )
            sessions = self._session_count(rec)
            grace_done = now - _as_float(rec.get("draining_since")) >= self.cfg.drain_grace_s
            if sessions == 0 or (sessions is None and grace_done):
                self.store.upsert(rec)
                self._retire(rec, "drained", now, lost=False)
                return
        self.store.upsert(rec)

    # —— 接班 ——

    def _pick_account(self, now: float, preferred: str = "") -> MsAccount | None:
        ordered = list(self.sites.accounts)
        if preferred:
            pref = account_by_slug(ordered, preferred)
            if pref is not None:
                ordered = [pref] + [a for a in ordered if a.slug != preferred]
        for account in ordered:
            if not account.enabled or self._site(account) is None:
                continue
            if any(
                self._holding(account, slot) is not None for slot in range(account.max_concurrent)
            ):
                continue
            limit = account.max_deploys_per_day or self.cfg.max_deploys_per_day
            if self.budget.remaining(account.slug, now, limit) <= 0:
                continue
            return account
        return None

    def _start_successors(self, now: float) -> int:
        started = 0
        pending = [rec for rec in self.store.all() if rec.get("successor_needed")]
        pending.sort(key=lambda r: _as_float(r.get("successor_since")))
        for rec in pending:
            if self._adopt_prewarmed_successor(rec, now):
                started += 1
                continue
            account = self._pick_account(now, preferred=str(rec.get("account") or ""))
            if account is None:
                rec["successor_attempts"] = _as_int(rec.get("successor_attempts")) + 1
                rec["updated"] = int(now)
                self.store.upsert(rec)
                continue
            slot = _as_int(rec.get("slot"))
            if slot >= account.max_concurrent or self._holding(account, slot) is not None:
                slot = 0
                while slot < account.max_concurrent and self._holding(account, slot) is not None:
                    slot += 1
                if slot >= account.max_concurrent:
                    continue
            new = self._start_lease(account, now, slot=slot, predecessor=rec)
            if new is None:
                rec["successor_attempts"] = _as_int(rec.get("successor_attempts")) + 1
                rec["updated"] = int(now)
                self.store.upsert(rec)
                continue
            latency = int(now - _as_float(rec.get("successor_since"), now))
            rec["successor_needed"] = False
            rec["successor_latency_s"] = latency
            rec["successor_id"] = new["id"]
            rec["updated"] = int(now)
            self.store.upsert(rec)
            survival_log.record(
                "modelscope", rec.get("account") or "", rec["id"], survival_log.EVENT_SUCCESSOR,
                {"successor_id": new["id"], "gap_s": latency}, ts=now,
            )
            started += 1
            if latency > self.cfg.successor_target_s:
                _log(f"successor_slow latency={latency}s target={self.cfg.successor_target_s}s")
        return started

    def _start_cold(self, now: float) -> int:
        """冷启动：账号零活租约且预算有余时起一个空间（每 tick 最多一个）。

        12-03 那批 ``manual_stop`` 终态记录不置 ``successor_needed``，接班路径
        不会接管它们。这里按账号维度补一个入口，仍复用 ``_start_lease`` 的
        预算记账 / nonce 注入 / 租约发布 / 日志路径，不新开部署通道。
        """
        account = self._pick_account(now)
        if account is None:
            return 0
        # 取该账号首槽最近一代作前任：保留历史终态记录，且已有空间走
        # create 幂等（不再重复 build/push），直接 deploy 重建。
        previous: dict[str, Any] | None = None
        for rec in self.store.all():
            if rec.get("account") != account.slug or _as_int(rec.get("slot")) != 0:
                continue
            if previous is None or _as_int(rec.get("generation")) > _as_int(
                previous.get("generation")
            ):
                previous = rec
        if self._start_lease(account, now, slot=0, predecessor=previous) is None:
            return 0
        _log(
            f"cold_start account={account.slug} site={account.site} "
            f"backend={backend_name(account, 0)}"
        )
        return 1

    def _publish_provider_status(self, now: float) -> None:
        """统一发布 provider 状态 JSON（冻结契约）：best-effort，失败不影响租约。

        生命周期事件由快照差分生成（onboard/register/drain/offboard/health），
        并经契约日志行落 stderr；deploy 日预算以 balance 呈现
        （amount=今日剩余次数，currency=starts，与其他 provider 的
        starts 呈现口径一致；站点信息保留在公开租约文件而非状态契约中）。
        """
        try:
            backends = []
            for rec in self.store.all():
                balance = None
                try:
                    balance = {
                        "amount": float(self.budget.remaining(str(rec.get("account") or ""), now)),
                        "currency": "starts",
                        "runway_h": None,
                    }
                except Exception:  # noqa: BLE001 — 预算读失败不阻断状态发布
                    balance = None
                try:
                    active = self._session_count(rec)
                except Exception:  # noqa: BLE001
                    active = None
                backends.append({
                    "name": rec.get("backend") or rec.get("id"),
                    "state": rec.get("status"),
                    "health_ok": not rec.get("degraded") and _as_int(rec.get("probe_failures")) == 0,
                    "sessions": {"active": active or 0, "max": 0},
                    "lease": {
                        "role": rec.get("role") or "",
                        "expires_at": int(_as_float(rec.get("expires_at"))),
                    },
                    "balance": balance,
                    "region": rec.get("site") or "",
                    "instance_id": rec.get("id") or "",
                })

            def _on_events(events: list[dict[str, Any]]) -> None:
                for event in events:
                    _log(json.dumps(pstatus.make_log_record(
                        level="INFO", provider="modelscope", backend=event["backend"],
                        kind="leased", event=event["event"], msg=event.get("detail") or event["event"],
                        ts=event.get("ts") or int(now),
                    ), ensure_ascii=False))

            pstatus.publish_status(
                "modelscope", kind="leased", backends=backends,
                preferred=str(self.cfg.account_state_dir()), now=now, on_events=_on_events,
            )
        except Exception as exc:  # noqa: BLE001 — 状态发布失败只记账，不影响租约
            self._last_error = _redact(f"provider_status_publish_failed:{type(exc).__name__}")

    # —— 主循环 ——

    def reconcile(self, now: float | None = None) -> dict[str, Any]:
        now = self._now() if now is None else float(now)
        records = self.store.all()
        # 冷启动只看 tick 开始时的存量：本 tick 内刚死亡/退休的租约交给接班路径。
        live_at_start = any(rec.get("status") in LIVE_STATUSES for rec in records)
        for rec in records:
            if rec.get("status") in LIVE_STATUSES:
                self._tick_lease(rec, now)
        has_pending = any(rec.get("successor_needed") for rec in self.store.all())
        started = self._start_successors(now)
        if started == 0 and not has_pending and not live_at_start:
            # 零活租约 + 无接班任务（manual_stop 不置位）→ 冷起一个空间。
            started = self._start_cold(now)
        try:
            self.store.publish(self.cfg.state_file, now)
        except (OSError, ValueError) as exc:  # noqa: BLE001 — 发布失败不影响租约
            self._last_error = _redact(f"publish_failed:{type(exc).__name__}")
        self._publish_provider_status(now)
        return self.snapshot(now=now, started=started)

    def snapshot(self, now: float | None = None, started: int = 0) -> dict[str, Any]:
        now = self._now() if now is None else float(now)
        rows = []
        for rec in self.store.all():
            rows.append(
                {
                    "backend": rec.get("backend"),
                    "account": rec.get("account"),
                    "site": rec.get("site"),
                    "id": rec.get("id"),
                    "space": f"{rec.get('owner')}/{rec.get('repo')}",
                    "status": rec.get("status"),
                    "role": rec.get("role"),
                    "generation": rec.get("generation"),
                    "draining": bool(rec.get("draining")),
                    "platform": rec.get("last_platform_status"),
                    "expires_in_s": max(0, int(_as_float(rec.get("expires_at")) - now)),
                    "wake_attempts": _as_int(rec.get("wake_attempts")),
                    "successor_needed": bool(rec.get("successor_needed")),
                    "mount_state": rec.get("mount_last_state") or "",
                    "mount_recoveries": _as_int(rec.get("mount_recoveries")),
                    "mount_unmounted_since": _as_int(rec.get("mount_unmounted_since")),
                    "prewarm_for": rec.get("prewarm_for") or "",
                    "prewarm_ready": bool(rec.get("prewarm_ready_at")),
                }
            )
        rows.sort(key=lambda r: (str(r["backend"]), str(r["id"])))
        return {
            "now": int(now),
            "leases": rows,
            "started": started,
            "budget": self.budget.snapshot(now),
            "sites": {name: site.api_base for name, site in sorted(self.sites.sites.items())},
            "secret_channel": self.channel.mode,
            "last_error": self._last_error,
        }


def build_api_factory(
    table: SiteTable,
    *,
    token_loader: Callable[[str], str] = load_token,
    transport: Callable[[str, str, dict[str, str], bytes | None], tuple[int, str]] | None = None,
) -> Callable[[MsAccount, SiteConfig], HttpStudioApi]:
    """默认装配：每个账号一个 ``HttpStudioApi``（token 懒读，进程内缓存）。"""
    cache: dict[str, tuple[str, HttpStudioApi]] = {}

    def factory(account: MsAccount, site: SiteConfig) -> HttpStudioApi:
        path = table.token_file(account)
        hit = cache.get(account.slug)
        if hit is not None and hit[0] == path:
            return hit[1]
        token = token_loader(path) if path else ""
        api = HttpStudioApi(site, token, transport=transport)
        cache[account.slug] = (path, api)
        return api

    return factory


def build_controller(
    *,
    config_path: str | Path = DEFAULT_SITES_FILE,
    state_dir: str = "",
    lease_file: str = "",
    claim_url: str = "",
    nonce_channel: str = "secrets",
    api_factory: Callable[[MsAccount, SiteConfig], Any] | None = None,
    pusher: Any = None,
    transport: Callable[[str, str, dict[str, str], bytes | None], tuple[int, str]] | None = None,
    mount_probe: Callable[[dict[str, Any]], bool | None] | None = None,
    mount_backend_ports: dict[str, int] | None = None,
    mount_relay_status_path: str = "",
    successor_prewarm: bool = True,
    tunnel_period_s: int = DEFAULT_TUNNEL_PERIOD_S,
    prewarm_lead_s: int = DEFAULT_PREWARM_LEAD_S,
    prewarm_budget_reserve: int = DEFAULT_PREWARM_BUDGET_RESERVE,
    now: Callable[[], float] = time.time,
) -> ModelscopeLeaseController:
    """按仓库内配置装配控制器；admin 主进程可直接调用后 ``reconcile()``。"""
    table = load_sites(config_path)
    cfg = MsLeaseConfig(
        sites_file=str(config_path),
        state_dir=state_dir,
        state_file=lease_file or DEFAULT_LEASE_FILE,
        claim_url=claim_url or DEFAULT_CLAIM_URL,
        nonce_channel=nonce_channel,
        mount_backend_ports=dict(mount_backend_ports or {}),
        mount_relay_status_path=mount_relay_status_path,
        successor_prewarm=successor_prewarm,
        tunnel_period_s=tunnel_period_s,
        prewarm_lead_s=prewarm_lead_s,
        prewarm_budget_reserve=prewarm_budget_reserve,
    )
    channel = StudioNonceChannel(cfg.nonce_channel, cfg.nonce_secret_name)
    return ModelscopeLeaseController(
        cfg,
        table,
        api_factory=api_factory or build_api_factory(table, transport=transport),
        store=LeaseStore(cfg.state_path()),
        budget=DeployBudget(cfg.budget_path(), cfg.max_deploys_per_day),
        claimer=LocalClaimIssuer(),
        channel=channel,
        builder=SpaceBuilder(),
        pusher=pusher,
        mount_probe=mount_probe,
        now=now,
    )


# —— CLI ——


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(
        prog="python3 harness/modelscope_lease.py",
        description="魔搭创空间租约控制器（默认 mock 友好；不自动创建/部署空间）",
    )
    p.add_argument("--config", default=str(DEFAULT_SITES_FILE), help="站点 + 账号配置路径")
    p.add_argument("--state-dir", default="", help="状态目录（默认 COLAB_LAB_STATE）")
    p.add_argument("--lease-file", default="", help="发布的租约文件路径")
    p.add_argument("--claim-url", default="", help="控制面 claim 端点 URL")
    p.add_argument(
        "--nonce-channel", choices=("secrets", "variables"), default="secrets",
        help="nonce 注入通道（默认 secrets）",
    )
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status", help="打印租约/预算快照（不含任何秘密）")
    sub.add_parser("tick", help="执行一次 reconcile")
    pr = sub.add_parser("run", help="循环 reconcile（长驻控制器）")
    pr.add_argument("--interval", type=float, default=DEFAULT_POLL_S)
    ps = sub.add_parser("smoke", help="只读冒烟：查一个空间的状态（不写）")
    ps.add_argument("--account", default="", help="账号 slug（默认第一个启用账号）")
    ps.add_argument("--repo", default="", help="空间仓库名（默认第一个槽位）")
    pst = sub.add_parser("stop", help="停一个租约并标 stopped（不接班）")
    pst.add_argument("--id", required=True, help="租约 id（owner/repo#gN）")
    return p


def _make(args: argparse.Namespace) -> tuple[ModelscopeLeaseController, SiteTable]:
    table = load_sites(args.config)
    cfg = MsLeaseConfig(
        sites_file=str(args.config),
        state_dir=args.state_dir,
        state_file=args.lease_file or DEFAULT_LEASE_FILE,
        claim_url=args.claim_url or DEFAULT_CLAIM_URL,
        nonce_channel=args.nonce_channel,
    )
    channel = StudioNonceChannel(cfg.nonce_channel, cfg.nonce_secret_name)
    ctrl = ModelscopeLeaseController(
        cfg,
        table,
        api_factory=build_api_factory(table),
        store=LeaseStore(cfg.state_path()),
        budget=DeployBudget(cfg.budget_path(), cfg.max_deploys_per_day),
        claimer=LocalClaimIssuer(),
        channel=channel,
        builder=SpaceBuilder(),
    )
    return ctrl, table


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    if args.cmd == "smoke":
        table = load_sites(args.config)
        acct = table.account(args.account) if args.account else None
        if acct is None:
            enabled = [a for a in table.accounts if a.enabled]
            acct = enabled[0] if enabled else None
        if acct is None:
            print("没有可用账号（检查配置或 enabled）", file=sys.stderr)
            return 2
        site = table.site(acct.site)
        path = table.token_file(acct)
        if site is None or not path or not Path(path).expanduser().is_file():
            print(f"账号 {acct.slug} 的 token 路径不可用，跳过只读冒烟", file=sys.stderr)
            return 3
        space = SpaceRef(acct.account_owner, args.repo or space_name(acct.slug))
        try:
            api = HttpStudioApi(site, load_token(path))
            info = api.status(space)
        except Exception as exc:  # noqa: BLE001 — 只读冒烟失败不打印任何凭据
            print(f"smoke 失败：{type(exc).__name__}", file=sys.stderr)
            return 1
        print(
            json.dumps(
                {
                    "site": site.name,
                    "space": space.name,
                    "status": info.status,
                    "app_port": info.app_port,
                    "has_host": bool(info.host),
                },
                ensure_ascii=False,
                indent=2,
            )
        )
        return 0
    ctrl, _table = _make(args)
    if args.cmd == "status":
        print(json.dumps(ctrl.snapshot(), ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "tick":
        print(json.dumps(ctrl.reconcile(), ensure_ascii=False, indent=2))
        return 0
    if args.cmd == "run":
        interval = max(1.0, float(args.interval))
        try:
            while True:
                ctrl.reconcile()
                time.sleep(interval)
        except KeyboardInterrupt:
            return 0
    if args.cmd == "stop":
        rec = ctrl.store.get(args.id)
        if rec is None:
            print(f"找不到租约 {args.id}", file=sys.stderr)
            return 2
        now = time.time()
        ctrl._retire(rec, "manual_stop", now, lost=False, successor=False)
        ctrl.store.publish(ctrl.cfg.state_file, now)
        return 0
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
