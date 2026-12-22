# CRED-TRAFFIC-S2 mirror + clone --reference 门禁与最小接线规格

- 分支：`fix/cred-traffic-s2-mirror-gate-20261223`
- Marker：`CRED-TRAFFIC-S2-MIRROR-GATE-DONE`
- 性质：checkpoint；**只写 fail-first 门与最小接线规格，不改生产代码**
- 前置：8083 S1 clone 分档已结算；本路解决 S2 租约内重复 `git clone` 流量

## 1. 目标与非目标

目标：同一租约内每个 repo 只从 broker/上游取一次对象，落到租约本地 bare
mirror；各隔离 lane 用 `git clone --reference <mirror>` 共享对象，不再把 pack
复制进每个 lane，也不再为每个 lane 重复拉取。

非目标（本 checkpoint 明确不做）：

- 不改 `harness/workspace_provision.py`、`harness/executor_lease.py`、
  `harness/gitcred_capability.py`、`harness/okx_hygiene.py` 等生产模块；
- 不新增/放宽 broker grant、capability 七键或 `ref_allow`；
- 不读取、不打印、不落盘任何 token/PAT；凭据继续只走既有 capability helper；
- 不合并、不部署、不触碰 `main`/`beta`。

## 2. Fail-first 门（已落 `tests/test_cred_traffic_s2_mirror_gate_20261223.py`）

四道门在 S2 模块接线前必须为红，接线后转绿：

| 门 | 测试 | 锁定行为 |
|---|---|---|
| mirror freshness | `test_gate_mirror_freshness` | bare mirror 有原子写入的新鲜度 marker（repo/remote/fetched_at/head）；TTL 内零网络；过期后恰好一次 refresh 并更新 marker |
| single-repo isolation | `test_gate_single_repo_isolation` | 一仓一 mirror；alternates 只指向同仓 mirror；拒绝非法 repo 名、lane 根外目录、已存在/共享 checkout |
| revocation unreadable | `test_gate_revocation_unreadable` | 撤销后的 capability 无法 refresh 或 clone 新修订；失败不推进 marker；token 不进入任何本地文件/返回/异常文本 |
| traffic comparison | `test_gate_traffic_comparison` | 对比直连 clone，warm mirror + `clone --reference` 的 lane 对象库 pack 字节为 0，且两 lane 共用一次 bare mirror 拉取、无额外 fetch |

## 3. 目标契约（后续 S2 实现模块 `harness/cred_mirror.py`）

本 checkpoint 只定义最小接口；实现时不得输出 token 值，异常/审计只允许键名、
路径、SHA 与计数。

### 3.1 路径与命名

- 默认 mirror 根：`/work/.cred-mirror`（可参数覆盖，便于测试/租约根注入）。
- 每仓 bare mirror：`<mirror_root>/<repo>.git`。
- mirror 内 marker：`<mirror_root>/<repo>.git/.cred-mirror.json`（不进入工作树）。
- 默认 lane 根：`/work/.cred-lanes`；lane dest 必须是 lane 根的直接子目录，
  推荐默认名 `<repo>-<lane_id>`。
- `repo` 只允许单段安全名（拒绝 `/`、`..`、空串与符号链接逃逸）。

### 3.2 Marker schema（最小）

```json
{
  "version": 1,
  "repo": "colab-lab",
  "remote": "https://github.com/stickland1101/colab-lab.git",
  "fetched_at": 1797917271.0,
  "head": "<40-hex>",
  "lease_id": "lease-cred-colab-lab-20261216"
}
```

规则：只在 clone/fetch 成功后原子替换（临时文件 + rename）；marker 缺失、损坏、
repo/remote 不匹配或 mirror 非 bare 时 fail-closed（`MirrorFreshnessError`），
不得静默复用错仓 mirror；marker 内绝不写任何 capability/token。

### 3.3 公共 API

```python
class MirrorError(RuntimeError): ...
class MirrorFreshnessError(MirrorError): ...
class MirrorIsolationError(MirrorError): ...

MARKER_NAME = ".cred-mirror.json"

def mirror_dir(repo: str, mirror_root: str | Path = "/work/.cred-mirror") -> Path: ...

def ensure_mirror(
    repo: str,
    remote: str,
    *,
    mirror_root: str | Path = "/work/.cred-mirror",
    env: Mapping[str, str] | None = None,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
    now_fn: Callable[[], float] = time.time,
    ttl_s: float = 6 * 3600,
    lease_id: str = "",
) -> dict[str, Any]:
    """缺 mirror 则 clone --bare；过期/缺 ref 则定向 fetch；fresh 则零网络。

    返回至少含 repo/mirror/refreshed/network_fetches/head/age_s/fresh。
    """

def clone_reference(
    repo: str,
    remote: str,
    dest: str | Path,
    *,
    mirror_root: str | Path = "/work/.cred-mirror",
    lane_root: str | Path = "/work/.cred-lanes",
    lane_id: str = "",
    lease_id: str = "",
    env: Mapping[str, str] | None = None,
    runner: Callable[..., subprocess.CompletedProcess[str]] | None = None,
    now_fn: Callable[[], float] = time.time,
    ttl_s: float = 6 * 3600,
    branch: str = "",
) -> dict[str, Any]:
    """用同仓 fresh mirror 执行 git clone --reference <mirror> <remote> <dest>。

    必须检查 dest 在 lane 根的直接子层且不存在；成功后 alternates 仅含本仓
    mirror objects；返回至少含 dest/mirror/alternates/origin。
    """
```

### 3.4 四道门的实现约束

1. **freshness**：`ensure_mirror` 先读 marker 与本地 ref；TTL 内且请求 ref 存在时
   不发任何 git 命令/网络请求。过期后执行一次定向 fetch，成功后更新
   `fetched_at`/`head`；失败不写 marker。
2. **isolation**：`clone_reference` 只接受 `mirror_dir(repo)`，不得接受跨仓
   mirror 覆写；clone 后校验 alternates 中每个条目都属于本仓 mirror 的
   `objects/`。dest 必须位于 `lane_root` 直接子层、非符号链接、不存在，且不能
   是常驻 `/work/<repo>` 或 mirror 根内路径。
3. **revocation**：git 子进程只从 `env` 继承既有 `BRIDGE_CRED_*` 与
   `!cred-git-helper`，不得把 token 拼进 URL/argv/配置文件，不得回退
   `.git-credentials`/PAT。认证/403/撤销导致 fetch/clone 非零时抛 `MirrorError`
   （错误文本脱敏，不含 token），marker/ref 保持不变；此后 `clone_reference`
   因 mirror 仍为 stale 而拒绝创建新 lane（`MirrorFreshnessError`）。
4. **traffic**：warm mirror 上 `git clone --no-checkout --reference <mirror> <remote>
   <dest>` 的 dest 对象库不得出现 pack 文件（对象走 alternates）；同一 TTL 内
   多 lane 复用同一 mirror，不得为每个 lane 再 clone --bare/fetch。门用直连 clone
   的 pack 字节作为基线，要求 reference lane 的 pack 字节严格为 0。

## 4. 最小接线（下一段 S2 实现，不在本 checkpoint 改）

1. 新增 `harness/cred_mirror.py` 实现 §3 契约；纯标准库 + 既有 runner 约定，
   不依赖新第三方包。
2. `harness/workspace_provision.py`：
   - `provision_workspaces` 增加可选 `mirror_root`（默认租约路径
     `/work/.cred-mirror`）与 `lease_id` 透传；
   - 每个 repo 先按选中的 repo-bound capability 调 `ensure_mirror`，再用
     `clone_reference` 落到现有 target 流程；保留既有 4repo 幂等/“已有 `.git`
     跳过”/失败降级语义；
   - 结果 JSON 的 repo entry 追加可选 `mirror`/`reference` 证据字段；bump
     `PROVISION_VERSION`（沿用模块既有版本触发逻辑），不改既有字段语义。
3. `harness/executor_lease.py`：只在调用 `workspace_provision_code()` 处透传
   mirror 根/`lease_id`；租约 retired/删除时按租约清理 mirror/lane 根，沿用既有
   sweep 风格与“只删带 marker/登记项”的保守策略。
4. `harness/gitcred_capability.py` / `colab_templates.py`：不改 capability 七键、
   helper 名与 scrub 清单；仅复用既有 per-repo cap 选择与 helper 注入。
5. 回滚：新增模块与三处接线可整体 revert；不涉及 schema 迁移，不回写 broker。
   上线开关复用版本/部署节奏，无需新增 env 或 registry 表项。

## 5. 本 checkpoint 验收

- 四道门在未实现 S2 时按预期红（缺 `harness/cred_mirror.py` / 契约缺项），错误
  文本可定位到具体门，不含 token；
- 既有相关能力/克隆测试保持绿（证明无生产回归）；
- 真实 git CLI 用本地 bare repo 验证 `clone --reference` 的 pack 字节差与
  alternates 行为；
- 只推 `fix/cred-traffic-s2-mirror-gate-20261223`，不合并。
