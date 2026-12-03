# Kaggle nonce dataset 通道补修（段0/段1/段2）

分支：`fix/kaggle-nonce-channel-20261203`（**branch-only**：不合 main、不部署、不本地打包、不真 push kernel）
独占克隆：`/work/colab-lab/kgn-2320`（`--filter=tree:0 --no-checkout`，sparse = harness/kaggle/tests/reports）
基线：`origin/main` = **`d56aa9e`**（Gate0 `ls-remote` 复核，无漂移）
日期：2026-12-03
后端：Kaggle Kernel + 私有 Dataset；执行模型：Codex（GPT-6）

---

## 0. Gate0 自证

| 项 | 证据 | 结论 |
|---|---|---|
| credential.helper 只写路径形式 | `git config --show-origin --get credential.helper` → `file:/tmp/.gitconfig  store --file=/work/gitcred-stage/.git-credentials` | ✅ 只出现**路径**，无内联凭据、无 `!command` 形式 |
| 远端可达 | `git ls-remote https://github.com/stickland1101/colab-lab refs/heads/main` → `d56aa9e8222b57a0f9695ef1d8962e99d77f8572  refs/heads/main`，`rc=0` | ✅ rc=0 |
| 基线漂移 | `origin/main` 头 = `d56aa9e`，与任务书基线一致 | ✅ 无漂移，无需重定基线 |

> 全程未读取/打印任何 token、nonce、密钥；未做 env 全量转储；凭据文件只以「路径 + 字节数」形式出现。

---

## 1. attempt2 根因复核（对 `d56aa9e` 的代码实证）

监督实证：S3 Kaggle attempt2 失败，kernel 内 `BRIDGE_CLAIM_NONCE` 为空。逐点复核如下（行号均为 `d56aa9e`）：

| # | 事实 | 位置 | 后果 |
|---|---|---|---|
| R1 | `KernelNonceChannel.__init__` 只归一化 `env` / `secrets` 两种模式 | `harness/kaggle_lease.py:462-464` | 无 `dataset` 模式可选 |
| R2 | `push_env()` 把 nonce 放进**本机 push 子进程**的 env | `harness/kaggle_lease.py:466-472` | Kaggle 平台侧跑 kernel 时不继承 push 进程 env → kernel 内 `BRIDGE_CLAIM_NONCE` 必然为空 |
| R3 | `metadata_extras()` 的 `secrets` 模式只在 metadata 写 secret **名字** | `harness/kaggle_lease.py:474-476` | 名字不等于值；仓库内无任何把值注入 Kaggle Secrets 的路径 |
| R4 | bootstrap 的 nonce 只从 env 读 | `kaggle/bootstrap.py:85-91`（`CLAIM_URL` / `CLAIM_NONCE`） | 无 `UserSecretsClient`、无 dataset 文件源 |
| R5 | `acquire_relay()` 仅在 `claim_url and claim_nonce` 时领取，否则回落到 token 路径 | `kaggle/bootstrap.py:245-264` | nonce 为空 → 直接跳过 claim → fail-closed 退出（attempt2 现象） |
| R6 | `DEFAULT_CLAIM_URL` 是 `http://127.0.0.1:8790/...` | `harness/kaggle_lease.py:84` | 即便 nonce 送达，kernel 侧也**不可达**该回环地址 |
| R7 | `CliKaggleApi` 只有 `push/status/delete/list_kernels` | `harness/kaggle_lease.py:586-613` | 无 `datasets create/version/delete` 适配层 |

**结论**：照现控制器 tick 必然复现 attempt2 失败（R2 + R4 + R5 组合成确定性失败链，R6 是第二道拦截）。修复必须新增一条**平台可见**的 nonce 交付通道。

---

## 2. 设计定案（口径）

nonce 经**私有 dataset 附件**传递（dataset `is_private=true`，仅账号可见）；**relay token 永不进 dataset / kernel 代码 / metadata**；nonce **单次有效、TTL 有界**，REGISTER 成功转 active 后立即删 dataset。

### 2.1 控制器侧（`harness/kaggle_lease.py`）

- `KernelNonceChannel` 新增 `mode="dataset"` 并**设为默认**；`env` / `secrets` 保留兼容，但在文档与日志中标注「kernel 运行时不可达」。
- push 前流水线（一次 tick 内）：
  1. `issue nonce`，TTL **1800s**（`claim.NonceStore` 上限 3600，1800 留足 push→REGISTER 窗口）；
  2. 构建 nonce 文件 `bridge-claim.json`：字段 `claim_url` / `claim_backend` / `lease_id` / `nonce`；
     `claim_url` 用公网 `https://colab.uglycat.cc/v1/executor/claim`；
  3. 经 Kaggle API/CLI 创建或更新私有 dataset（slug `bridge-nonce-<slot>`，`is_private=true`）；
  4. kernel metadata 的 `dataset_sources` 附件该 dataset；
  5. push。
- 删除时机：
  - REGISTER 成功（`starting → active`）后删 dataset；
  - 租约 `retire` / `lost` / `failed` 时删 dataset。
- 失败语义：dataset 创建/删除失败走**现有退避与 `lost_reason` 语义**，不静默吞错（`last_error` 记 `dataset_create_failed:<ExcType>` / `dataset_delete_failed:<ExcType>`，明文本 nonce 一律 `_redact`）。
- `CliKaggleApi` 扩展 `datasets create/version/delete`；全部可 mock 注入（测试零网络）。

### 2.2 bootstrap 侧（`kaggle/bootstrap.py`）

claim 读取顺序改为：**env → dataset 文件 → 旧 `relay.token` 法（默认仍关闭）**

- dataset 文件源：扫描 `/kaggle/input/*/bridge-claim.json`，取**首个可解析者**；字段 `claim_url` / `claim_backend` / `lease_id` / `nonce`。
- 日志只打 `source` 与 nonce **长度**，永不打印 nonce 值（沿用 `__KAGGLE_TOKEN__ source=... len=N` 形态）。
- claim 成功后行为不变：relay token **只进 `bridge serve` 子进程环境**。
- 无 env 且无 dataset 文件 → 维持现有报错路径（不猜测、不回落到公网默认值）。

### 2.3 claim_url 默认值

- 控制器 `DEFAULT_CLAIM_URL` 改为公网 `https://colab.uglycat.cc/v1/executor/claim`（kernel 可达）；`--claim-url` 仍可覆盖。

---

## 3. 补修面清单（逐文件）

| 文件 | 改动面 | 段 |
|---|---|---|
| `harness/kaggle_lease.py` | `KernelNonceChannel` 加 `dataset` 模式并切默认；`ClaimPayload`/`bridge-claim.json` 构建；`CliKaggleApi.datasets_create/version/delete`；`_start_lease` 插入 dataset 步骤；`_tick_lease` active 转换处删 dataset；`_retire` 删 dataset；`DEFAULT_CLAIM_URL` 改公网 | 2/3 |
| `kaggle/bootstrap.py` | `_scan_claim_datasets()`；`acquire_relay()` 顺序 env → dataset → 旧法；日志 source+len；错误路径不变 | 2 |
| `harness/kaggle-accounts.json` | 槽位/并发配置示例（`max_concurrent`），token 仍只写路径 | 4 |
| `harness/executor-kaggle.json` | 槽位→backend 名→端口映射说明与 `max_concurrent` 对齐（**只改 colab-lab 侧**） | 4 |
| `tests/test_kaggle_lease.py` | dataset 通道全生命周期、失败退避、nonce 不泄漏断言 | 5 |
| `tests/test_kaggle_bootstrap.py`（新增） | 三源优先级、dataset 解析失败降级 | 5 |
| `reports/kaggle-nonce-channel-20261203.md` | 本报告 | 0/1/6 |

---

## 4. 槽位/后端接线（待段4 核查填写）

- 控制器：`backend_name(slug, slot)` → `kaggle-<slug>`（slot0）/ `kaggle-<slug>-<n+1>`
- 目标：单账号 3 槽位（`max_concurrent=3`，P0 已实测 3 并发）
- 待核查：控制器 lease backend 命名 ↔ `harness/executor-kaggle.json` ↔ bridge `backends` 的对应关系；bridge 侧需 supervisor 执行的 `executor apply` 动作清单。

**段4 交付项（本报告后续小节补齐）**：槽位→backend 名→端口映射表 + bridge 侧动作清单。

---

## 5. 验收口径

1. **测试全绿**：全量 `pytest` junitxml 落盘；失败集与基线 `d56aa9e` **逐条一致**（基线 4F / 1114P）。
2. **dataset 通道生命周期**：issue → dataset 构建 → metadata 附件 → active 删 → retire 删，全部有单测断言。
3. **失败退避**：dataset 创建/删除失败 → 退避 + `lost_reason` 记账，不静默吞错。
4. **零泄漏断言**：nonce 明文不出现在 kernel 代码（`script.py`）/ `kernel-metadata.json` / 日志 / 状态文件 / 租约文件 / `bridge-claim.json` 之外的任何落盘面；测试断言 `bridge-claim.json` 内 nonce 存在但**不含 relay token**。
5. **bootstrap 三源优先级**：env > dataset 文件 > 旧法（默认关闭）；dataset 解析失败 → 降级到既有报错路径。
6. **全 mock**：禁止真 push kernel、禁止读真实 token 文件（测试用临时假文件）。
7. **硬约束**：不读/不打印任何密钥、token、nonce 明文；不 env 全量转储；不合 main、不部署、不本地打包。

---

## 6. 监督 live tick 操作步骤（待段6 补齐最终命令）

占位：命令与预期证据（`__KAGGLE_TOKEN__ source=dataset:... len=N`、`bridge-claim.json` 存在、active 后 dataset 消失）在段6 落地。

---

## 7. 状态

- [x] 段0/段1：Gate0 自证、基线 `d56aa9e` 确认、独占克隆 + 分支建立、骨架报告（本节）
- [x] 段2：控制器 dataset 通道、bootstrap `bridge-claim.json` 源、mock 生命周期/失败单测
- [ ] 段3：bootstrap nonce 源 + claim_url 默认值（本段仅加入段2所需的 dataset claim 读取接线）
- [ ] 段4：槽位/后端接线核查
- [ ] 段5：测试（全生命周期 + 三源优先级）
- [ ] 段6：报告收尾（live tick 步骤、测试数字）
