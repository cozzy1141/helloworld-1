# OBS-1 文案合入后第6步复验（测试 lane）

- 目标提交：main c87a458（复验基线；本报告骨架 98f1259 已在 main）
- 克隆：/work/oa-cfv-da7c4217（tree:0 + --no-checkout + sparse，`/*` `!data`，data/ 文件数=0）
- 台账：Gate0 `git ls-remote` rc=0；凭据 helper=store(system+global)，内容不外泄

## 1. 源码面（静态）

### 1.1 旧文案面已修正（3/3）
| 面 | 位置 | 现文案 |
|---|---|---|
| SnapshotStoragePanel | `src/ui/SnapshotStoragePanel.tsx:103` | `密钥来源 OA_SECRET_SOURCE（默认 vault，本面板不改变）；…` |
| SnapshotStoragePanel 注释 | `:9` | `OA_SECRET_SOURCE` credential default (`vault`; never opts back into legacy `env`) |
| VaultUnlockPanel | `src/ui/VaultUnlockPanel.tsx:258` | `…凭据路径保持 vault 默认（fail-closed，不回退 env、未静默改写）。` |
| wave3-app 注释 | `src/app/wave3-app.tsx:1025` | `…凭据路径保持 vault 默认（fail-closed，不回退 env）。 */` |

### 1.2 旧串残留扫描
`grep -rn "env 默认|OA_SECRET_SOURCE=env（默认" src/ tests/` → `src/` **0 命中**；
仅 `tests/vault_unlock_ui.test.tsx:382`、`tests/oa_s3_vault_panel.test.tsx:140/323` 三处**反向护栏断言**（`includes(...) === false`），属应保留。

### 1.3 合法面未误改（字节级）
`git diff --stat 095b674..HEAD` 对 `src/app/entry-secret-source.ts`、`src/execution/host-credentials.ts`、
`secret-sink.ts`、`secret-redaction.ts`、`credential-shapes.ts` → **空**（0 文件变更）。
两处 `OA_SECRET_SOURCE=env` 命中确认为**合法的回滚路径说明**：
- `entry-secret-source.ts:12`：`OA_SECRET_SOURCE=env npm run build:wave3` 即 one-version rollback
- `host-credentials.ts:14`：`env` = explicit legacy rollback path（fail-closed 语义保留

状态：静态面 PASS，真机面进行中。
