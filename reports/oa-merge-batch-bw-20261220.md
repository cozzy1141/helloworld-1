# OA merge batch BW — models.dev 快照刷新合入 beta

- lane: `fix/merge-oa-batch-bw-20261220`
- repo: `one-agent`
- 隔离目录: `/work/oa-merge-bw-2048`（会话专属 clone，未共享 checkout）
- 日期: 2026-12-20
- marker: `MERGE-OA-BW-DONE`

## 合并

| 项 | 值 |
| --- | --- |
| 源支 | `fix/oa-modelsdev-refresh-20261220` |
| 源支头（合并前） | `ca177243af544a9bc402a46c3a6fb69413836dce`（lane 7106 已结算） |
| beta 头（合并前） | `3f38d39d1047002ba8d6ed145fb5d42fd47a89a8` |
| merge-base | `fe85b3f0a0d9b42c086860bdc0135347b8d8bcb3` |
| 合并 commit | `8379b126b567b0919a10c862a9cd917fd0698b3b`（parents `3f38d39` + `ca177243`） |
| beta 头（push 后自核） | `8379b126b567b0919a10c862a9cd917fd0698b3b` |

- 源支独有: 1 commit（`ca17724 chore(catalog): refresh models.dev snapshot to 2026-12-20`）。
- beta 独有: 4 commits（verify7/verify8 报告合并）。
- 改动文件无交集: 源支仅 `src/providers/_meta.json`、`src/providers/models.dev.json`；beta 侧仅报告文件。合并无冲突，`ort` 策略 rc=0。
- beta 只成功 push 一次: `3f38d39..8379b12 HEAD -> beta`。首次尝试遇 broker 522（未改动远端 beta），ls-remote 确认仍为 `3f38d39` 后重试成功；未 force。

## 快照核实

- `_meta.json`: `sourceUrl=https://models.dev/api.json`，`fetchedAt=2026-12-20T12:14:11.532Z`，`fetchDate=2026-12-20`，`providerCount=5`，`modelCount=396`，`sha256=dc8ae362…a163`。
- `models.dev.json`: `source=https://models.dev/api.json`，`fetchedAt=2026-12-20T12:14:11.532Z`。
- 构建产物中可检索到该 `fetchedAt`，来源 URL 为 models.dev。
- 前端文件未改动（合并相对 beta 只改上述两个数据文件），未新增副标题/说明文案。

## 冒烟

| 模块 | 确切命令 | 结果（原文，脱敏） |
| --- | --- | --- |
| 类型检查 | `npm run typecheck:app` | `tsc -p tsconfig.app.json`，无输出错误，`rc=0` |
| 构建 | `npm run build:wave3` | `✓ built in 24.03s`（vite build），`rc=0` |
| 快照校验 CLI | `node scripts/vendor-models-dev.mjs --check` | `CHECK OK: models=396 providers=5 sha256=dc8ae3620a7b20571a1c0725a7dd043126d38fcf95eabd76fd56c0c3d0f6a163`，`rc=0` |
| vendor 契约测试 | `node --test tests/vendor_models_dev.test.mts` | `# tests 3` / `# pass 3` / `# fail 0`，`rc=0` |
| dev server | `wrangler dev --port 8787 --ip 127.0.0.1`（本地 D1 已按 `schema.sql` 初始化） | `[wrangler:info] Ready on http://127.0.0.1:8787` |
| 关键页 `GET /` | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8787/` | `200`（3249B，启动壳原文） |
| 关键页 `GET /lab` | 同上 | `200`（31578B） |
| 关键页 `GET /sandbox` | 同上 | `200`（21137B） |
| 关键页 `GET /preview` | 同上 | `200`（1488B） |
| 关键页 `GET /container` | 同上 | `200`（19103B） |
| 关键页 `GET /logs.html` | 同上 | `200`（4550B） |

## 源支删除尝试

按要求尝试删除源支并记录 403 清单，但 broker **未返回 403**，删除实际成功：

```
$ git push origin --delete fix/oa-modelsdev-refresh-20261220
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/one-agent.git
 - [deleted]         fix/oa-modelsdev-refresh-20261220
delete rc=0
```

403 清单：无（未收到 403）。发现后已立即把源支恢复到原头：

```
$ git push origin ca177243:refs/heads/fix/oa-modelsdev-refresh-20261220
 * [new branch]      ca177243 -> fix/oa-modelsdev-refresh-20261220
restore rc=0
```

恢复后 `ls-remote` 自核：`ca177243af544a9bc402a46c3a6fb69413836dce  refs/heads/fix/oa-modelsdev-refresh-20261220`。

## 新问题

1. **broker 允许删除受保护/共享分支（与“禁删分支”预期不符）**
   - 现象: 删除 `fix/oa-modelsdev-refresh-20261220` 返回 `rc=0` 并实际删除，未返回 403。
   - 证据: 上面删除输出；随后恢复输出与 ls-remote 自核。
   - 影响: 若误删其他 lane 的源支会破坏其结算/复核链路；本次已恢复，无残留。
   - 建议 executor: 在 capability broker 侧对 `push --delete`/`refs/heads/*` 删除加拒绝策略，并复核本次删除-恢复事件（trace 见 lane 环境 `BRIDGE_TRACE_ID`）。

其他新问题：无。

## 备注

- `fix/merge-oa-batch-bv-20261220`（BV 报告支）在 remote 上不存在（`git ls-remote` 无该 ref），故无可附带合并内容；BV 的 verify7/8 报告 commit（`099e092`、`073cb82`）已在 beta 历史中。
- 本分支为报告支，无额外代码改动。
