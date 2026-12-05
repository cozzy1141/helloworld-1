# OA-VAULT-INIT-DONE

完成日期：2026-12-05

结论：**无 vault 时的首次初始化路径已补齐**——侧栏解锁入口旁新增“首次设置”，仅当 vault 被证明为空时显示；两次口令输入本地校验后经既有 vault 写入 seam 创建首个 verifier 条目并进入解锁态。已有 vault 的解锁链、`NO_VERIFIER` fail-closed 与 env 回退语义保持不变。本分支不合入 main（串行刀另派）。

未在报告中写入任何口令、密钥、token 或凭据值；测试仅使用 FAKE 占位口令。

## Gate0 与分支

- 远端按用户给定 URL：`https://github.com/stickland1101/one-agent.git`，未从租约文件推断远端。
- `mkdir -p ~/.config/git`，由 `/work/credstage/.git-credentials` 复制凭据到 `~/.config/git/credentials`，权限 `0600`；global credential helper 为 `store`；`git ls-remote ... HEAD` 返回 `rc=0`（main `274d9e0`）。
- 独占克隆目录 `/work/oa-vault-init-20261205`，`--filter=tree:0 --no-checkout --sparse` 克隆后恢复工作树，每条 git 命令均带 timeout。
- 分支 `fix/oa-vault-init-20261205`；骨架提交 `f3e086d` 已推送远端并经 ls-remote 复核；本终稿追加至同一分支。

## 实施（按审计 3445 最小修复方案）

审计基线：`audit/oa-vault-unlock-20261205=0a6b052`（OA-VAULT-AUDIT-DONE）。

- 存储层探针（`src/execution/secret-vault.ts` 新增 `probeVaultIndexState`）：索引缺失或 keys 为空才返回 `empty`；索引损坏或存储失败返回 `unavailable`，绝不冒充空 vault；不读条目、不需要口令。
- Resolver 写入 seam（`src/execution/host-credentials.ts`）：`CredentialResolver` 新增可选 `put` 与 `probeIndexState`（不破坏既有 fake 实现的类型兼容）；vault 模式经既有 vault 句柄写入，env 模式 fail-closed。`src/execution/vault-snapshot-bridge.ts` 仅向 credential 腿委托两 seam，快照腿仍只镜像 unlock/lock，生产接线（bridged resolver + 共享 session）无需改动。
- 会话初始化（`src/execution/vault-session.ts` 新增 `initialize` / `probeInitialization`）：与 `unlock` 共用本地口令校验（空/过短/过长）和进入解锁态的 `enterUnlocked`；写入前再次探针，非空返回 `ALREADY_INITIALIZED`、不可用返回 `INIT_FAILED`，均不写存储。首条条目使用专用 verifier key `OA_VAULT_VERIFIER`（明确非凭据用途、固定公开 sentinel 明文），由既有 canary 校验逻辑在后续解锁时验证；它不是 provider credential key，不会被误当 API key。空 vault 的 `unlock` 仍返回 `NO_VERIFIER` 并保持锁定。
- 面板 UI（`src/ui/VaultUnlockPanel.tsx`）：探针为 `empty` 时，状态行的“解锁”旁显示“首次设置”；表单为初始口令 + 确认口令两个 password 输入与“创建 vault”按钮，沿用面板既有紧凑内联样式，输入框全宽堆叠、无新增装饰与样式文件（移动优先）。本地校验（非空、长度下限/上限、两次一致）在调用会话前完成，失败零存储写入并只显示无秘密文案；提交前清空两个受控输入；保留既有“口令只在本页内存中”提示。错误文案由新增 `describeInitFailure` 映射，内部 resolver 代码不外泄。

范围外保持不变：设置保存仍走既有内存 `SecretSink` 链路（审计认定的最小缺口仅首次初始化入口）；初始化不迁移任何凭据、不改变 env 回滚语义。

## 测试

- 定向 `tests/oa_vault_init.test.tsx`（runner `tests/run_oa_vault_init.sh`）5/5 通过：
  - I1 空 vault 初始化创建 verifier 条目并进入 unlocked（含“索引存在但 keys 为空”形态）；
  - I2 刷新（新 resolver/session）后锁定态、重初始化被拒、错误口令 `UNLOCK_FAILED` 保持锁定、正确口令经 verifier canary 解锁（production verifyKey 配置下）；空 vault 解锁仍 `NO_VERIFIER`；
  - I3 弱/空/过长口令、已初始化、损坏索引、env 源全部拒绝且零写入/不覆盖（损坏索引字节保持不变）；
  - I4 面板流程：空 vault 才现“首次设置”、不一致/弱/空口令本地报错且零写入、创建后已解锁且入口消失、刷新后锁定且入口不现、错误口令显示“口令错误”、正确口令解锁，0 网络、口令不进 DOM；
  - I5 snapshot bridge 委托 put/probe 且 unlock 镜像到快照腿。
- 相关 vault 回归（11 文件：vault_unlock_ui、secret_vault_14c2/wiring、s3 wiring/bridge/panel、vault_failfix2、write_contract、secret_resolver_adopt、vault_entry_source_g0、oa_vault_init）：103/103 通过。
- Typecheck：`tsc -p tsconfig.app.json` rc=0；`tsc -p tsconfig.json` rc=0。Vite 构建（临时 outDir）完成，产物包含首次设置入口，`public/` 未改动。
- 全量对账（detached 工作树 + 日志轮询，`tests/run_oa_wave3_full_suite.sh`）：

| 树 | tests | pass | fail | skipped |
| --- | --- | --- | --- | --- |
| main `274d9e0` | 606 | 605 | 0 | 1 |
| 本分支 | 611 | 610 | 0 | 1 |

  逐项对称差：仅新增 I1–I5 五项（全 pass），已有用例状态变化 0、仅基线存在 0。明细见 [evidence/full-suite-reconciliation.txt](./evidence/full-suite-reconciliation.txt)。

## 限制与说明

- 跨标签页同时初始化的竞态：探针与写入不在同一原子操作内（既有 vault 只在单实例内串行化）；串行完成后再次初始化会被 `ALREADY_INITIALIZED` 拒绝。空 vault 下并发初始化仅影响 verifier 条目，不涉及任何既有凭据。
- 真实浏览器时序（如后台标签页 timer 节流）沿既有会话墙钟截止逻辑，未在本刀的 jsdom 用例中观测；真实生产口令未尝试、生产状态未改动。

## 证据索引

- [full-suite-reconciliation.txt](./evidence/full-suite-reconciliation.txt)：全量两边数字与逐项对称差。
- [typecheck.txt](./evidence/typecheck.txt)：typecheck 与构建结果。
- 代码：`src/execution/secret-vault.ts`、`src/execution/host-credentials.ts`、`src/execution/vault-snapshot-bridge.ts`、`src/execution/vault-session.ts`、`src/ui/VaultUnlockPanel.tsx`；测试：`tests/oa_vault_init.test.tsx`、`tests/run_oa_vault_init.sh`。

OA-VAULT-INIT-DONE
