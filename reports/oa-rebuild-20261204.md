# one-agent 一次重建执行段0 — oa-rebuild-20261204

- 项目：`https://github.com/stickland1101/one-agent.git`
- 重建分支：`oa-rebuild-20261203-r3`
- 段0基线提交：`1ce454e68d70344ca25863311a117f23ed701aa5`
- main 实测头：`35b20c99af7d86287879320836a23402df4be53c`
- 同车任务书：`oa-rebuild2-taskbook-20261203` @ `1d511cba66b01361f2da32d8b8730fe62a2c2b95`
- 独占克隆：`/work/one-agent-rebuild-20261203T222650Z`
- 凭据：Gate0 仅确认 `/work/credstage/.git-credentials` 存在（397 bytes）；未读取、打印或写入凭据值。

## 重建目标

2693 复验发现线上 committed bundle 仍是旧副本，导致 OBS-1 文案 FAIL① 未关闭。本次一次重建用于把当前源码、B4 横幅修复和 vault hint 双态修复确定性构建为新的 `public/` bundle，并为线上入口复验提供可核对的产物与门禁证据。

纯前端约束保持不变：执行能力只经浏览器内 WebContainer + Pyodide；Worker 只承担代理、网关和 D1 日志；不复活 invitations、expert center、skills、connectors、library 等假入口；全局搜索保持现有真实检索接线。

## 2693 FAIL① 证据引用

- `reports/oa-obs1-copyfix-20261203.md`：源码文案已修正，旧文案在新 emit 的 chunk 中为 0；但 committed `public/assets/wave3-app-BZUnn3qe.js` 仍含旧文案，明确要求合入后另刀重建。
- `reports/oa-obs1-merge-20261203.md`：OBS-1 文案修复已合入源码面，尚未重建 committed `public/`。
- `reports/oa-vault-hintfix-20261203.md`：vault/env 两态 hint 已实现，需在重建 bundle 后复验运行时选择与互斥文案。
- `reports/oa-mcp-b4fix-20261203.md`：B4 失败横幅与重试清除行为已修复，需在新 bundle 上复验。

## 分段计划

### 段1：构建新 bundle

归属：段1构建。

- 安装依赖：`npm ci --no-audit --no-fund`。
- 双类型检查：`npm run typecheck:app`；`npx tsc -p tsconfig.json`。
- 运行两次 `npm run build:wave3`，记录每次产物清单、入口名称、大小和 sha256。
- 检查 `public/index.html` 的唯一 module 主入口与入口文件一致。
- 对比两次构建的 `public/` 产物逐文件字节，确认确定性。
- 登记旧入口删除块与保留的 legacy `index-*.js`；确认已删入口不存在。
- 段0不运行构建；以上命令留待下回合执行。

### 段2：门禁与合入准备

归属：段2门禁。

- 运行全量测试，要求相对基线新增 FAIL=0，并登记既有 skip/blocked 项。
- 复跑双 tsc 并保存完整 rc 和输出摘要。
- 做 A4 面字节证明：`worker/` 128 上限相关面、`src/execution/secret-sink.ts` 的 128 截断、`src/execution/secret-redaction.ts` 的 `CREDENTIAL_SHAPES` 均与基线逐字节相同；确认无越界改动。
- 检查提交面白名单：产品变更仅为任务要求的重建 `public/` 产物与报告；不写 `main`，不部署切换。
- 记录回滚法：产品面恢复上一版 `public/`；整体用 `git revert`；入口面回指旧入口并恢复旧入口文件；默认源紧急回滚按 `OA_SECRET_SOURCE=env` 的既有部署流程处理。

### 段3：真机与线上复验

归属：段3真机。

- 新 bundle 文案面：OBS-1 旧文案 0 命中；新 vault 默认文案命中；`??vault` 判据为 1，`??env` 判据为 0。
- B4 横幅：写失败显示失败横幅，恢复写入后点击重试，横幅消失；失败路径文案、role、aria-live 和错误码正确。
- vault hint 双态：vault 态含“不回退 env”，env 回滚态含“env 回滚态”，两态文案互斥且不改变接线。
- 已删入口不存在：新入口可访问，旧入口按发布缓存策略返回 404；页面 module 入口唯一。
- 真机 console、page errors、network 均无异常；线上入口字节与本地新入口 sha256 一致。
- 线上复验完成后才将分支标记 READY；监督串行派发合入段。

## 段1执行记录（进行中）

### 1.0 段1开工检查点

- Gate0：显式远端 `HEAD` rc=0；`main=35b20c9`；重建分支=`ea04ede`。
- 独占克隆：`/work/one-agent/rebuild-seg1-20261204T001001Z`，`tree:0 + sparse`，目标文件面已在位。
- 构建策略：产物只用于本地校验和报告登记；本段不提交 `public/`，不部署，不写 `main`。
- 本检查点随后普通 push 到 `oa-rebuild-20261203-r3`，并用 `ls-remote` 自证。

## 段1执行记录（进行中）

### 1.0 段1开工检查点

- Gate0：显式远端 `HEAD` rc=0；`main=35b20c9`；重建分支起点=`ea04ede`。
- 独占克隆：`/work/one-agent/rebuild-seg1-20261204T001001Z`，`tree:0 + sparse`，`src/`、`public/`、`worker/`、`reports/`、package 文件均在位。
- 本段构建产物仅作本地校验和登记，不提交 `public/`，不部署，不写 `main`。

### 1.1 依赖与类型检查

| 命令 | 结果 |
|---|---|
| `npm ci --no-audit --no-fund` | rc=0，275 packages |
| `npm run typecheck:app` | rc=0 |
| `npx tsc -p tsconfig.json` | rc=0 |

### 1.2 双构建确定性

- 两次 `npm run build:wave3` 均 rc=0；Vite 5.4.21，764 modules transformed。
- 两次构建各 123 个 `public/` 文件，逐文件 sha256 完全一致。
- 两次均生成 32 个 `wave3-app-*.js` chunk，清单一致。
- 新入口：`public/assets/wave3-app-Dqyes9CO.js`；`public/index.html` 唯一 module 入口指向该文件。
- `public/index.html` sha256：`be0e7cc5cf8f5bf4b73490026cc6a4ecb9180fdf8ed524ef9eac898b1d8429bb`。
- 构建警告仅为 Vite CJS API、publicDir/outDir 同目录和大 chunk 提示；两次 rc 均为 0。
- 本地生成的新增 `public` 文件后续清理，不纳入本段提交或推送。

## 段0执行记录

| 项 | 结果 |
|---|---|
| Gate0 凭据文件 | PASS：存在，397 bytes；值未读取 |
| Gate0 显式远端 HEAD | PASS：rc=0，`35b20c9` |
| 三头核对 | PASS：main `35b20c9`；rebuild `1ce454e`；taskbook `1d511cb` |
| 独占克隆 | PASS：tree:0 + sparse，目标分支 checkout，`src/` `public/` `worker/` `reports/` 与 `package.json` 在位 |
| 本回合产品面 | PASS：`public/` 工作树无改动 |
| 本回合构建 | 未执行，留待段1 |
| 本回合 main | 未写入 |

OA-REBUILD-SEG0-DONE
