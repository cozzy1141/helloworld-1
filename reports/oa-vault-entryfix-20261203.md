# OA vault 入口常量 G0 修复 — oa-vault-entryfix-20261203

- 日期：2026-12-03
- 基线：main @ `636e483`（A4 合入后当刻 main；派发时 4df985f，已在前移后重建分支）
- 分支：`oa-vault-entryfix-20261203`（branch-only，禁写 main）
- 工作目录：`/work/oa-vault-entryfix-20261203/repo`（租约 `/work/one-agent` 为无 .git 的同步快照，故在本租约子目录 clone）
- 克隆方式：`--filter=tree:0 --no-checkout --sparse`（tree:0 + sparse，未使用 blob:none）；sparse 面：
  `/* /src/* /public/* /worker/* /tests/* /scripts/* /skills/* /reports/* /eslint-rules/*`

## 段0（本提交）：骨架 + 现状取证

### G0 缺陷确认（代码级）

`src/app/main.tsx:14`：

```ts
const SECRET_SOURCE: SecretSource = "env" as SecretSource;
```

- 入口常量硬编码 `"env"`，绕过 2425 已落地的 `resolveSecretSource()` 默认值（该函数在
  `src/execution/host-credentials.ts` 中为 `env[OA_SECRET_SOURCE_KEY] ?? "vault"`）。
- 后果：构建产物默认走 env 明文分支；`OA_SECRET_SOURCE` 未设置时 vault 模式不可达，
  与 `host-credentials.ts` 文档宣称的 “vault: DEFAULT” 不一致；vault 切换对 main.tsx
  零 diff 属未登记依赖。
- 安全面：vault 侧 fail-closed 无回退（不会因默认值变化而泄露），但“切换未生效”。

### 待做清单（段1+）

1. 入口修复：`SECRET_SOURCE` 读 `window.__OA_SECRET_SOURCE__` + env（`OA_SECRET_SOURCE`，
   经 `process.env`/注入），非法值 fail-closed，最终默认 `vault`；显式 `env` 仍为回滚路径。
2. `npm run build:wave3` 重建 `public/assets`；
   产物断言：`??"env"` 模式出现次数 = 0，且默认 vault 证据行可 grep。
3. 全量套件（含 typecheck）新增 FAIL=0；双侧对照。
4. 真机六相抽验（agent-browser，仅租约内）：console/network 零报错；PLAN 已删入口仍不存在。
5. 回滚等价：`OA_SECRET_SOURCE=env` 注入时行为与修复前一致（产物/运行证据）。
6. 末行 marker + `git ls-remote` 自证。

## 未完成段

- 段1 入口实现与构建产物断言：**未完成**
- 全量套件：**未完成**
- 真机六相抽验：**未完成**
- 回滚等价证据：**未完成**

（本段仅骨架，后续每段 push 后更新本报告。）

### 段0 接力自证（第 4 接力会话，2026-12-03）

- UTC：`2026-12-03T01:53:51Z`
- 接棒时分支头自证：`oa-vault-entryfix-20261203` @ `32e05bdf`（`git rev-parse --short=8 HEAD`）
- Gate0：`git ls-remote https://github.com/stickland1101/one-agent.git HEAD` → rc=0，main @ `636e4833`
- 克隆：`/work/oa-vg0r-f61ab1e8`（独占，`--filter=tree:0 --no-checkout --single-branch` + cone sparse：src worker tests skills public reports）
- 接力结论：段1–段3 在本回合内推进；段1 完成即 push。

### 段0 rebase 自证（第 5 接力会话，2026-12-03）

- UTC：`2026-12-03T03:48Z`
- Gate0（单条 bash）：`credential.helper = store --file=/work/credstage/.git-credentials`；`ls-remote` rc=0
  - `main = a435082686eaea0d15413359b1e3fe36adec0f6b`（首行匹配钉值 `a4350826`）
  - `oa-vault-entryfix-20261203 = 8a2f4dcdf052117f49912f6e2c3570bee64513f5`（`8a2f4dcd`）
- 独占目录：`/work/oa-vault-entryfix-20261203/repo`（`--filter=tree:0 --no-checkout --single-branch`；
  cone sparse = src tests skills public reports scripts worker）
- rebase 前 git 身份：`OA Lab <lab@oa.local>`（`git config user.name/email`）
- rebase：`git rebase --merge origin/main` → **2/2 successful，冲突 0**
  - 底座：`636e483` → `a4350826`（main 领先 13 提交）
  - 重放：`3bc54b1`（段0 骨架）→ `3198b45`（段0 接力自证）
  - rebase 后 HEAD = `3198b45c91e538c91d9730d8db1c48af63c3cc37`
