# Colab 租约 API 创建/销毁现状核查（fix/colab-lease-api-v2-20261216）

- Lane: `fix/colab-lease-api-verify-20261219`
- Marker: `COLAB-LEASE-API-VERIFY-DONE`
- Repo: `colab-lab`
- Isolated dir: `/work/colab-leaseapi-0633`
- Base: `origin/beta` @ `5ec7a9edecf2a4e0890617c1e10525d82ece1be9`
- 核查时间: 2026-12-18 UTC

## 结论（TL;DR）

**源分支 `fix/colab-lease-api-v2-20261216` 在 origin 上不存在**（`ls-remote` 空输出，rc=0）。
因此：

1. 无法计算该支与 `beta` 的祖先关系（没有 SHA 可比较）；
2. 无法证明“租约 API 创建/销毁 v2”代码已进入 `beta` 或 `main`；
3. 当前 `beta`/`main` 只有既有的 v1 租约 API（`/api/leases` 创建、`DELETE /api/leases/{id}` 销毁），相关测试全绿；
4. 需要恢复/重新推送该分支（或给出替代 SHA），才能做真正的 v2 验收。

本报告只做现状核查与验收草稿，不改业务代码。

## 0. Gate0 与环境

| 检查 | 结果 |
|---|---|
| 落租约宿主 | `0c6b9d55c7c8`（12 位 hex，仅作环境标识；沙箱判断以下面的 `/work`/repo/remote 为准） |
| `/work` 可写、空间 | `overlay 108G 3.2G 105G 3% /` → 可用 105G，≥ 20G |
| `/work/colab-lab` 是 git 仓 | 是，remote `origin` 指向 broker |
| remote 经 insteadOf 指向 broker | `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`（global 与 repo 均生效） |
| 隔离目录 | 新建 `/work/colab-leaseapi-0633`，唯一后缀 `0633`；会话临时目录 `/tmp/colab-leaseapi-0633` |
| 共享 checkout | 未用于修改/测试；只在 `/work/colab-lab` 读取 remote 与 git config |

Clone 配方（凭据由 capability broker/cred helper 注入，未写入日志或本报告）：

```sh
git clone --filter=blob:none --no-checkout \
  https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git \
  /work/colab-leaseapi-0633
```

首次 clone 遇到一次瞬时 `HTTP 522`；重试后成功。未直连 `github.com`。

## 1. ls-remote 与 beta 祖先关系

在隔离 clone 内执行（`origin` 即 broker 地址）：

```text
$ git ls-remote origin refs/heads/fix/colab-lease-api-v2-20261216
（空输出）
rc=0

$ git ls-remote origin refs/heads/beta refs/heads/main
5ec7a9edecf2a4e0890617c1e10525d82ece1be9	refs/heads/beta
d61da98f3642e8a68e3d2792d5f79684a6e7a601	refs/heads/main

$ git merge-base --is-ancestor origin/main origin/beta
rc=0        # main 是 beta 的祖先

$ git for-each-ref | grep -i lease-api
（无匹配）

$ git log --all --oneline --grep='lease.api' -i
（无匹配）
```

- 该支与 `beta` 的祖先关系：**无法判定**（分支不存在，无 head SHA）。
- `beta` 领先 `main`：`git rev-list --left-right --count origin/beta...origin/main` → `53  0`。
- origin 共有 61 个 head；其中没有任何 `lease-api` 分支。
- 在 `/work` 下所有可读 git 元数据中检索 `colab-lease-api`，同样无 ref。未尝试删除任何分支。

## 2. 代码是否已入 beta/main

当前 `beta` 与 `main` 都有同一组租约 HTTP 路由（`harness/admin_app.py`）：

```text
("GET",    "/api/leases",              "_route_leases_list")
("POST",   "/api/leases",              "_route_lease_create")
("POST",   "/api/leases/ensure",       "_route_lease_ensure")
("GET",    "/api/leases/([0-9a-f]{12})", "_route_lease_get")
("DELETE", "/api/leases/([0-9a-f]{12})", "_route_lease_stop")
```

`origin/main` 与 `origin/beta` 的租约相关差异：

```text
$ git diff --stat origin/main origin/beta -- \
    harness/admin_app.py harness/executor_lease.py \
    tests/test_admin_lease_routes.py tests/test_executor_lease.py
 harness/executor_lease.py    | 324 ++++++++++++++++++++++++++++++++++++++-----
 tests/test_executor_lease.py |  83 ++++++++---
 2 files changed, 346 insertions(+), 61 deletions(-)
```

beta 独有的、触及 `executor_lease.py` 的提交只有：

```text
5355309 fix(lease): make dead-kernel 404 evidence terminal and shared
bbc8b1a fix(lease): emit explicit no_data for missing workspace source
7486ead executor-telemetry: colab overflow/lease lifecycle/alive producer + JSONL store
```

这三点分别是 404 终态、缺失 workspace 的 `no_data`、遥测生产，**均不是**“租约 API 创建/销毁 v2”。`admin_app.py` 与 `tests/test_admin_lease_routes.py` 在 main/beta 间无差异。

判定：

- v1 API：`beta` 有、`main` 有（main 是 beta 祖先）。
- v2 分支代码：**无法确认存在**；没有可识别的 v2 提交、文件或测试。

## 3. 缺口清单

1. **源分支缺失（阻断）**：`fix/colab-lease-api-v2-20261216` 不在 origin，也不在任何本地 ref；无 SHA，无法 `merge-base`/`--is-ancestor`。
2. **无可比对对象**：没有分支 head、merge commit、PR 记录或 patch 可用来回答“已入 beta/main 否”。
3. **无 v2 规格落盘**：仓库内没有 PLAN§3 原文或 `lease-api-v2` 设计/验收文档；无法确认 v2 的期望语义。
4. **v1 覆盖现状**：创建/列表/查询/ensure/销毁路由齐全；重复创建同账号当前返回 `409 lease_conflict`，销毁为异步 `202`，无 `wait` 语义、无 client request id。
5. **验收缺口**：没有名为 `lease_api_v2` 的测试或报告；本 lane 的先失败草稿见 §4。

## 4. 先失败验收草稿

> 说明：以下为**草稿**，未作为可执行测试提交。§4.1 在源分支缺失时立即失败；§4.2 的断言语义是依据“创建/销毁”范围作的待确认假设，必须与恢复后的分支规格对齐后再固化。基线为 `origin/beta` @ `5ec7a9e`。

### 4.1 分支存在/祖先门禁（当前即失败）

```python
def test_source_branch_present_and_ancestor_of_beta():
    out = git("ls-remote", "origin", "refs/heads/fix/colab-lease-api-v2-20261216")
    assert out.strip(), "源分支 fix/colab-lease-api-v2-20261216 不在 origin"
    head = out.split()[0]
    assert git("merge-base", "--is-ancestor", head, "origin/beta").returncode == 0
```

### 4.2 API 创建/销毁语义（待分支规格确认）

```python
# 预期：以下 1-3 在当前 beta 上失败；4 是当前已满足的回归守护。

def test_create_replay_same_account_is_idempotent(self):
    first = POST("/api/leases", {"account": "primary"})
    assert first.status == 202
    second = POST("/api/leases", {"account": "primary"})
    # 现状：409 {"error_code": "lease_conflict"}
    assert second.status == 200
    assert second.body["id"] == first.body["id"]

def test_create_accepts_client_request_id(self):
    a = POST("/api/leases", {"account": "primary", "client_request_id": "r-1"})
    b = POST("/api/leases", {"account": "primary", "client_request_id": "r-1"})
    assert a.body["id"] == b.body["id"]

def test_destroy_wait_is_terminal_and_replay_safe(self):
    lease = create_and_wait_active("primary")
    res = DELETE(f"/api/leases/{lease['id']}?wait=1")
    # 现状：202 + status=stopping；无 wait 语义
    assert res.status == 200
    assert res.body["status"] in TERMINAL_STATUSES
    before = list(fake_runtime.unassigns)
    again = DELETE(f"/api/leases/{lease['id']}?wait=1")
    assert again.status == 200
    assert fake_runtime.unassigns == before, "重复销毁不得重复 unassign/kill"

def test_destroy_unknown_is_404(self):
    res = DELETE("/api/leases/000000000000")
    assert res.status == 404
    assert res.body["error_code"] == "lease_not_found"
```

## 5. 冒烟

模块：`harness/admin_app.py`（租约 HTTP 路由）+ `harness/executor_lease.py`（LeaseManager 创建/停止）。

在隔离 clone 的 `origin/beta` @ `5ec7a9e` 上真跑：

```text
$ python3 -m pytest tests/test_admin_lease_routes.py tests/test_executor_lease.py -q
217 passed, 23 subtests passed in 24.38s

$ python3 -m pytest \
    tests/test_console_lease_list_20261214.py \
    tests/test_console_kaggle_leases_key_20261214.py \
    tests/test_lease_no_reclaim_record_times_20261215.py \
    tests/test_cred_existing_lease_refresh_20261215.py \
    tests/test_lease_bridge_refresh_20261215.py \
    tests/test_gitcred_dead_lease_20261218.py -q
88 passed in 10.97s
```

同一批测试在 `origin/main` @ `d61da98` 上同样通过（分别 `15 passed`、`201 passed, 23 subtests passed`、`81 passed`、`6 passed`）。

说明：上述冒烟证明**既有 v1 租约 API**可用；因源分支缺失，**v2 分支本身无法冒烟**。

## 6. 新问题

- **源分支 `fix/colab-lease-api-v2-20261216` 在 origin 缺失**：现象为 `ls-remote` 空输出；影响是无法验证 v2 是否已合入 `beta`/`main`，也无法固化验收；建议由 executor/负责人恢复分支或提供替代 SHA/补丁，再重跑 §4。

## 边界声明

- 只推本 lane 分支 `fix/colab-lease-api-verify-20261219`；未推 `main`/`beta`。
- 未删除任何分支；未使用 `--no-filter`/`--unshallow`/`--find-object` 做全量比对。
- 凭据经 capability broker/cred helper 注入，未写入日志或报告。
- 合并前本 lane 只算“已结算待合”。

`COLAB-LEASE-API-VERIFY-DONE`
