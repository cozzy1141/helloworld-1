# Kaggle kernel_error 启动诊断与退役前抓日志修复报告（2026-12-05）

## 范围、Gate0 与基线

- 显式远端：`https://github.com/stickland1101/colab-lab.git`；未从租约文件推断远端。
- 目标分支：`feat/kaggle-kernelerr-diag-20261205`，只推该 feat 分支。
- Gate0 v3：已执行 `mkdir -p ~/.config/git`，从 `/work/credstage/.git-credentials` 复制凭据到 `~/.config/git/credentials`，`git ls-remote` 对显式远端返回 rc=0；凭据值未输出。
- 第一动作已完成：先在原骨架 `4bf56e9` 上写入诊断检查点并普通推送，检查点提交为 `d015b25`，防止会话迁移丢失工作。
- 随后将骨架与检查点 rebase 到当前基线 `origin/main=e9ddb0344b171b4ec28da9832e532eac30a8bdcc`；rebase 后骨架为 `80a80e3`、检查点为 `53d2084`。
- `e9ddb03` 已包含队列耐心合入 `9e63bfc`：`QUEUE=21600`、`REGISTER=1800`、`CLAIM_TTL=25200`、`MAX_TTL_S=25200`。
- 本回合没有合入 main、部署、重启控制器、拉取 GHCR，也没有启动任何 Kaggle kernel。

## 结论

Wave5 在启动约 66 秒后 `kernel_error`，已可由控制器代码定性为 **bootstrap 早期失败后平台状态转 error 并被下一轮轮询退休**，不是 queue_timeout、register_timeout、12h session max 或排空逻辑的直接触发。监督线索中的同窗金丝雀 diag5 `COMPLETE` 与 batch 0/5 说明同窗准入面并非整体不可用，因此此前的判断方向应落在 bootstrap/nonce 挂载与领取链路，而不是单纯排队准入。

但必须明确证据边界：旧控制器在 `_retire()` 中先删 kernel、后清理 nonce dataset，且没有先抓 `kernels logs/output`。因此 Wave5 那次事件的现存 state 没有保留首个失败行，无法从仓库或 state 单独区分以下子因：

- claim 配置未找到（dataset 未挂载、文件缺失或四字段不完整）；
- claim 被拒绝（nonce 过期、已消费、backend 不匹配或端点拒绝）；
- Node / bridge / 工件下载或校验失败；
- PI 安装超时或异常退出；
- `bridge serve` 启动后立即退出。

本分支的修复不是猜测其中某一行，而是改变退役顺序：`kernel_error` 时先抓 logs/output、脱敏写入 state，再删 kernel；抓取失败写入 `last_error` 且不抛错。部署该修复后，下一次同类事件的输出即可把结论从“bootstrap 早期失败类”推进到确切失败行。

## 1. 约 66 秒 `kernel_error` 的判定条件

### 平台状态映射

`harness/kaggle_lease.py::parse_kernel_status()` 先把 `kaggle kernels status` 输出转小写，再按词边界依次匹配：

- `running` → `running`
- `queued` → `queued`
- `complete` → `complete`
- `error` → `error`
- `cancelled` / `canceled` → `canceled`
- `failed` → `failed`
- 未匹配 → `unknown`

每轮 `_tick_lease()` 对每个 live lease 调用一次 `api.status()`。若状态为 `complete/error/canceled/failed`，立即调用 `_retire(..., lost=True)`；平台 `error` 对应的 `lost_reason` 为 `kernel_error`。

### 轮询间隔

- `DEFAULT_POLL_S=60.0`；
- CLI `run` 默认每 60 秒执行一次 `reconcile()`；
- `reconcile()` 只轮询 `starting/active` 租约，status 异常只累计 `probe_failures` 并写 `status_error:<ExceptionType>`，不会直接判死。

因此，控制器第一次读到平台 `running` 时把本地状态写为 `active` 并记录 `started_at`；约一个 60 秒周期后的下一次轮询若读到 `error`，就立即写 `status=lost`、`lost_reason=kernel_error` 并触发接班。观察到的约 66 秒可用“60 秒轮询周期 + status/API/调度延迟”解释，代码没有 66 秒阈值。

### 超时边界（新基线）

- `starting + queued`：以 `pushed_at` 计算 `since_push`；`since_push >= queue_timeout_s`（默认 21600 秒）才判 `queue_timeout`。
- `starting + unknown` 等非 running/non-queued：register 截止为 `started_at + register_timeout_s`；旧记录没有 `started_at` 时回退到 `pushed_at`；严格超过 1800 秒才判 `register_timeout`。
- `starting + running`：本 tick 先写入 `started_at` 并激活，不在同一 tick 判 register_timeout；同时立即清理 nonce dataset。
- `active` 后没有 queue/register 超时；只受平台终态、12h session max、11h drain 等路径影响。

所以，66 秒事件不是“耐心不够”：queue 窗口是 21600 秒，register 窗口是首次 RUNNING 后 1800 秒，而 kernel_error 是平台已明确返回终态后的即时退休。

## 2. bootstrap 前两分钟实际执行什么

`kaggle/bootstrap.py::main()` 使用同一文件作为 Kaggle `script.py`，顺序如下：

1. **领取 relay 配置**：`acquire_relay()` 按 environment → Kaggle `UserSecretsClient` → 私有 dataset 顺序读取 claim 配置；dataset 模式最终读取 `/kaggle/input/*/bridge-claim.json`。
   - dataset 文档必须精确包含四个非空字符串字段：`claim_url`、`claim_backend`、`lease_id`、`nonce`；
   - 缺字段、多字段、JSON 损坏或文件不可读都会被跳过，最终抛 `ClaimConfigurationError`，错误行只列来源和字段名，不回显 nonce/URL；
   - 读到配置后 POST 到 claim 端点，timeout 为 20 秒。成功才取得 relay token；HTTP 或连接失败抛 `ClaimError`，且 fail-closed，不回退到磁盘 token；
   - relay token 只经 claim 响应进入 `bridge serve` 子进程环境，不写入 dataset 或 kernel 代码。
2. **准备工作根**：检查 `/work` 可写性；不可写时创建 `/kaggle/working/work` 并尝试软链 `/work`，随后创建 roots。
3. **Node**：复用已有 Node；没有时从 nodejs.org 下载 tarball（600 秒 timeout），可选校验 SHA256，并解压/软链。
4. **bridge**：复用已校验的本地 `BRIDGE_BIN`；没有时从 claim 返回的 `BRIDGE_URL` 下载（300 秒 timeout），可选校验 SHA256。
5. **Artifacts**：读取本地或 URL 清单并逐个下载/校验/安装。单个工件失败进入状态字符串；必需工件失败会记录但现代码继续执行，不单独阻断 PI/serve。
6. **PI**：Node 满足最低版本且启用时运行 npm 全局安装（900 秒 timeout）；版本匹配可复用。npm 非零返回状态字符串而非直接 fail，但 subprocess timeout 等异常会向上穿透。
7. **启动 serve**：先清理旧 PID 与同名旧 `bridge serve`，再由 `start_bridge()` 把 relay token 仅注入子进程 `BRIDGE_TOKEN`，同时设置 runtime kind/id、lease 状态与到期时间；启动后等待 2 秒，若立即退出则 `fail()` 并附日志尾部。
8. **心跳等待**：输出 `__BRIDGE_PID__` 与 `__KAGGLE_BOOTSTRAP__ ok` 后，每秒检查 serve，每 60 秒打印 heartbeat；serve 退出即 bootstrap 以其退出码结束。

这意味着平台 `running` 只说明 Kaggle 已开始执行 kernel，不等于 claim、Node、bridge、PI 或 serve 成功。启动后约 1 分钟内的 error，最可能落在前七步的早期同步失败，而不是长稳运行后的会话问题。

## 3. 排队数小时后仍可能失效的点

新基线已把 claim TTL 放宽到 25200 秒，等于 queue 21600 + register 1800 + 余量 1800，因此“排队约 5 小时”本身不会仅因当前默认值而使 nonce 过期；若实际 push 到 claim 的间隔不超过 25200 秒且 dataset 快照正确，TTL 不是首要嫌疑。仍需关注：

1. **push-time dataset 快照/版本**：控制器 push 前执行 `datasets create`，失败则 `datasets version`，并把 dataset ref 写入 `kernel-metadata.json` 的 `dataset_sources`。metadata 只保存 ref，没有 pin 具体 version。仓库离线测试无法证明 Kaggle 在长时间排队后选择的是 push 时版本还是后续被同 slug 更新覆盖后的版本；若选到旧版本，可能没有本次 lease 的 nonce；若选到其他 lease 的文档，bootstrap 会按排序后的第一个四字段文档 claim，可能被拒绝。
2. **dataset 挂载结果**：bootstrap 只扫描 `/kaggle/input/*/bridge-claim.json` 并要求精确四字段。未挂载、路径变化、文件缺失或文档被更新为非四字段，都会进入 `ClaimConfigurationError`，随后 `fail("claim 失败…")`，平台转为 error。
3. **claim 执行时刻**：nonce TTL 从控制器签发时开始，不从 kernel 真正启动时开始。若队列、状态轮询或平台调度使实际执行晚于 25200 秒钟，或控制器运行副本仍是旧 TTL/旧配置，claim 仍可被拒绝。当前仓库默认值已经对齐，但线上运行副本需要部署本基线后才生效。
4. **active 后立即删除 nonce dataset 的竞态**：控制器在第一次观察到 `running` 时就删除 nonce dataset。若平台状态先变为 running、而 bootstrap 尚未完成 dataset 读取，Kaggle 的挂载快照通常应在脚本启动前成立，但仓库没有真实平台输出证明该时序；这也是后续需要用 kernel logs/output 核对 `__KAGGLE_TOKEN__` 是否出现的点。当前修复未改变 dataset 删除时机，只改变 kernel_error 的留证顺序。
5. **`dataset_delete_failed` 历史**：既有代码删除失败会写 `dataset_delete_failed:<ExceptionType>`，日志只保留截断且脱敏的 detail。原实现会覆盖先前 `last_error`；本分支改为串联保留 prior error，避免抓取失败被后续清理失败覆盖。dataset 删除失败本身不等于 bootstrap 失败，但会让同 slug dataset 残留并增加后续版本/挂载混淆风险。
6. **下载与 serve**：Node、bridge 的网络下载和校验失败会直接 `fail()`；`bridge serve` 立即退出也会直接 `fail()`。这些失败与 claim 失败在平台侧都只表现为 `error`，必须靠输出区分。

## 4. 与 16:xx 诊断 kernel 的差异

任务提供的 16:xx 诊断 kernel 参数为 dataset + internet + timeout 7200 且约 40 秒 COMPLETE。仓库历史也只记录了“同形状诊断 kernel 约 40 秒启动/完成、其他 kernel 排队数小时”，没有保存该诊断 kernel 的 ref、metadata 快照、dataset version 或 stdout。因此可确认的对照如下：

- 生产 builder 生成的 metadata 为 `enable_internet=true`，`timeout=min(session_max_s, KAGGLE_MAX_TIMEOUT_S)`；当前默认即 43200 秒。诊断 kernel 的 7200 秒是上限配置差异，但 40 秒 COMPLETE 不是 timeout 7200 触发的结果。
- 生产路径使用完整 `kaggle/bootstrap.py`，包含 claim、Node、bridge、artifacts、PI 与 serve；诊断 kernel 若只是短脚本或短探测，它的 COMPLETE 只能证明平台准入与短脚本执行可达，不能证明完整 bootstrap 链路成功。
- 双方都启用 dataset/internet 时，平台和网络面已初步对齐；剩余差异应在实际 `dataset_sources` 快照、claim 文档执行时刻、完整 bootstrap 步骤和输出行中寻找。
- 因此，把 40 秒 COMPLETE 的诊断 kernel 与 66 秒 error 的生产 kernel 归因于同一“调度彩票”并不足够；两者最大的实验价值是证明同窗准入不是完全阻塞，下一步需要生产 kernel 自身输出来定位首个失败行。

## 5. 本分支实现

### 退役前抓取

`CliKaggleApi.fetch_kernel_diagnostics()` 使用 Kaggle CLI 的只读接口：

- `kaggle kernels logs <owner>/<kernel>`，timeout 120 秒；
- `kaggle kernels output <owner>/<kernel> -p <tmpdir> -q -o`，timeout 300 秒。

实现细节：

- 输出先写入临时目录，优先 `/dev/shm`，不在 state 目录暂存未脱敏原文；
- logs 与 output 分别尝试：任一路成功都会保留可用证据，另一路失败写入 `fetch_errors.txt`，只包含来源和异常类型；两路都失败才抛错；
- `KaggleLeaseController._retire()` 只对 `reason == "kernel_error"` 在删除 kernel 前调用 `_capture_kernel_error()`；
- 抓取文件汇总写入 `account_state_dir`，文件名包含安全化 kernel ref 与 UTC 时间戳；目录权限 0700，文件通过原子写并设置为 0600；
- 文件头记录 kernel ref、captured_at、lost_reason、last_status、pushed_at、started_at、queue_latency_s 与 nonce_dataset ref，便于区分排队时长和启动时刻；
- 落盘前替换已知 Kaggle key/API token/username，并把边界外长度至少 32 的 token 形字符串替换为 `<redacted-token>`；二进制按 UTF-8 replacement 解码。

### 失败不阻塞

- `_capture_kernel_error()` 捕获所有抓取/落盘异常，把 `last_error` 设置为 `kernel_error_diagnostics_failed:<ExceptionType>` 后正常返回；
- `_retire()` 随后仍执行 kernel delete 与 nonce dataset 清理，既有 successor 逻辑在同一 reconcile 中继续运行；抓取失败不会让租约卡住；
- kernel delete 失败和 dataset delete 失败不再覆盖抓取失败原因，而是用分号串联到 `last_error`；
- 成功抓取时 `last_error=kernel_error_diagnostics_saved:<filename>`，内部 state 记录 `kernel_error_log` 绝对路径。公开 lease 行不新增字段，也不包含日志正文。

### 密钥边界

- 本修复没有把 relay token 放进 dataset 或 kernel 代码；
- nonce 仍只放在 push 前创建的私有 claim dataset 中，由 bootstrap 读取后向控制面 claim；
- diagnostics 只读取平台 logs/output，不读取 claim dataset 内容；落盘前做已知凭据与长 token 形字符串脱敏。

## 6. 测试与双侧对账

### 定向测试

- `python -m pytest -q tests/test_kaggle_lease.py tests/test_claim.py`：**91 passed**。
- 新增/覆盖三路证据：
  1. 成功：Fake API 返回 logs/output，确认脱敏后落盘、文件权限 0600，并用事件序列确认 diagnostics 在 delete 之前；
  2. 失败：Fake API 抛 `RuntimeError`，确认仍执行 delete，`last_error=kernel_error_diagnostics_failed:RuntimeError`，且 snapshot 可见；
  3. CLI：确认 `kernels logs` 与 `kernels output -p ... -q -o` 的参数和 timeout。
- `python -m py_compile harness/kaggle_lease.py kaggle/bootstrap.py`：通过。
- `git diff --check`：通过。
- Kaggle CLI 本地 `--help` 已核对：`kernels logs [kernel]`、`kernels output [kernel] -p PATH -q -o` 参数存在；本回合未调用真实 Kaggle kernel API。

### 双侧全量对账（基线 e9ddb03）

同一环境、同一 Python/pytest，按既有仓库口径拆为“忽略慢文件全量 + 慢文件单独运行”两段，两段均双侧执行：

| 范围 | feat | main 基线 `e9ddb03` |
|---|---|---|
| 忽略 `tests/test_snt2_hazard_estimator.py` | 25 failed / 1286 passed，221.55s | 25 failed / 1283 passed，240.72s |
| `tests/test_snt2_hazard_estimator.py` 单独 | 9 passed，750.42s | 9 passed，417.67s |
| 合计 | **25 failed / 1295 passed** | **25 failed / 1292 passed** |

逐条提取两侧 `FAILED` 节点并排序比较：feat-minus-main 与 main-minus-feat 均为空，**失败集对称差为 0**。passed 差 +3 正好是本分支新增的三路 kernel_error diagnostics 测试。25 个共同失败为本机既有可选依赖/环境问题（主要是缺少 `mcp_server_colab_exec` 及相关环境断言），没有 Kaggle 定向失败。

## 7. 部署后核验要点

本分支尚未部署。下一次真实窗口若再出现 `kernel_error`，先不要只看公开 lease，应在控制器内部 state 中读取 `kernel_error_log`，按以下顺序定案：

1. 是否出现 `__KAGGLE_TOKEN__`：没有则看 claim 配置缺失或 claim 失败行；
2. 是否出现 `__KAGGLE_WORK__`、`__BRIDGE_NODE__`、`__BRIDGE_STATE__`：定位到 work/Node/bridge 阶段；
3. artifacts 与 PI 行：区分下载/校验与 npm 阶段；
4. `bridge serve` 立即退出日志：看 PID/log tail 与 relay 连接错误；
5. `fetch_errors.txt`：区分平台 logs/output 哪一路不可取。

若输出显示 claim 配置缺失，应优先核对实际 kernel 的 `dataset_sources`、dataset version 与 `/kaggle/input` 挂载快照；若显示 claim denied，再核对 push→claim 的实际间隔、nonce TTL 运行副本和 dataset 是否被同 slug 后续更新覆盖。

KAGGLE-KERNELERR-DIAG-DONE
