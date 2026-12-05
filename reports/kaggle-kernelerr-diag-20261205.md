# Kaggle kernel_error 诊断检查点（rebasing 前）

状态：检查点，先推送防工作丢失；随后 rebase 到当前 `origin/main=e9ddb0344b171b4ec28da9832e532eac30a8bdcc` 并继续实现与验证。

## Gate0

- 显式远端：`https://github.com/stickland1101/colab-lab.git`。
- 已执行 `mkdir -p ~/.config/git`，从 `/work/credstage/.git-credentials` 复制凭据到 `~/.config/git/credentials`；未输出凭据内容。
- `git ls-remote` 对上述远端返回 rc=0，确认 `main=e9ddb03…`、目标 feat 骨架 `4bf56e9…`。

## 当前已诊断结论（代码层）

1. `active` 是控制器在一次轮询读到 Kaggle `running` 后写入的本地状态；不是 bootstrap 已成功的证据。下一轮询若平台返回 `error`，状态映射为 `error`，控制器立即以 `kernel_error` 退休。默认轮询 60 秒，因此 active 后约 66 秒退役与轮询周期加 API 延迟相符，没有独立的 66 秒阈值。
2. bootstrap 的前序是：读取 claim 配置（env → Kaggle secrets → `/kaggle/input/*/bridge-claim.json`）→ POST 一次性 nonce claim → 准备 `/work` → Node → bridge 下载/校验 → artifacts → 可选 PI 安装 → 清理旧 serve → 启动 `bridge serve` 并确认未立即退出。任一早期错误都可能在 1 分钟内表现为平台 `error`。
3. 原退役路径先删除 kernel、再清理 nonce dataset，且没有先抓 logs/output；因此 `kernel_error` 时 state 可能没有具体原因，平台输出也不可再取。修复方向是控制器在删除前通过 Kaggle CLI 抓取 `kernels logs` 与 `kernels output`，脱敏后写入 state 目录；抓取失败必须写入 `last_error`，且不阻塞后续删除/接班。
4. 长排队风险需在 rebase 后按新基线复核：队列耐心提交已把 queue/register/claim TTL 扩展，但 push-time nonce dataset 的版本快照、挂载可见性和 claim 执行时刻仍可能使长排队后的启动失败。此检查点不对真实 Wave5 kernel 的具体错误行下结论；最终结论必须以新实现保存的 kernel 输出/日志为证据。

## 监督线索（待真实输出定案）

- Wave5 bootstrap kernel 启动约 66 秒 `kernel_error`；
- 同窗金丝雀 diag5 `COMPLETE`、batch 0/5；
- 该组合更指向 bootstrap/nonce 挂载类失败，而非单纯准入排队类失败，但仍须以 kernel 输出/日志证据定案；
- 禁止把 relay token 放进 dataset 或 kernel 代码。

## 下一步

1. 将本 feat 骨架 rebase 到 `e9ddb03`；
2. 在新基线代码上实现 kernel_error 退役前 logs/output 抓取与脱敏落盘；
3. 增加成功、失败、脱敏单测；
4. 运行定向测试及与 `e9ddb03` 双侧全量对账，目标失败集对称差为 0；
5. 更新本报告并以 `KAGGLE-KERNELERR-DIAG-DONE` 收尾。

检查点标记：KAGGLE-KERNELERR-DIAG-CHECKPOINT
