# newapi 合入 lane 报告：migration/api-verify-gap034-035-20261130 → main

标记：`NEWAPI-MERGE-API-VERIFY-GAP034-035-DONE`

- lane 类型：branch-only 合入（不部署、不重启 harness、不改生产配置与凭据）
- 工作主目录：`/work/newapi`（内部；并发 lane 也在用，实际操作在专用 worktree `/tmp/wt-api-verify`）
- 远端：`https://github.com/stickland1101/newapi.git`
- 凭据：仅 `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`，未匿名访问私仓

## 0. Gate0（落点检查，全 PASS）

| 检查 | 实测证据 | 判定 |
| --- | --- | --- |
| 主机判定（证据链，非 hostname 形式） | hostname `4d805bca856e`（12 位十六进制 = 租约容器 ID，≠ 控制面 `hcss-ecs-47d5`）；`/work/newapi` 是 git 仓库；`/work/gitcred-stage/.git-credentials` 存在（root 600, 128B）；`/work` 下存在其它租约期 lane 目录 | PASS（租约容器，非控制面） |
| 工作目录 | `/work/newapi` 为 git 仓库，`extensions.partialClone=origin`、`remote.origin.partialclonefilter=tree:0`（已按 sparse/tree:0 方式初始化，未全量 clone） | PASS |
| 凭据 | staged `store --file=/work/gitcred-stage/.git-credentials`，每条网络命令显式带 `-c credential.helper=...` | PASS |

零写盘阶段只做 `ls-remote` 与 `tree:0` 显式 refspec fetch。

## 1. Step 1 — Step-6 复核（先复核，再合入）

### 1.1 头值复核（ls-remote 实测）

```
261acfe3c778c83eddd52462a6f63115c0e43b7c  refs/heads/main
5b3a777e3f794e50aac411e083be940fdd50d14e  refs/heads/migration/api-verify-gap034-035-20261130
```

- 分支头 = `5b3a777`：与 2026-12-09 第一轮清理时的登记一致，**未漂移、未改写**。
- main 头开单时为 `261acfe`，与任务一致。
- 取回方式：`fetch --filter=tree:0 --no-tags origin <sha>:refs/remotes/...`（显式 refspec，非懒取回全量比对；未用 `--no-filter` / `--unshallow` / `--find-object` / 逐文件 blob 批量比对）。

### 1.2 分支独有内容（vs 当前 main）

`git diff --name-status -M <merge-base 2f29f2d>..5b3a777` → 该分支相对其基底**只新增 5 个文件**，未修改任何 `src/**`、既有 `tests/**`、`package.json`：

| 路径 | 内容 | main 侧现状 |
| --- | --- | --- |
| `.mcp.json` | API Testing MCP（`@cocaxcode/api-testing-mcp@0.14.3`）项目配置，用 `${NEWAPI_*}` 变量占位，**无明文密钥** | main 有同名文件，但 `env` 为空对象 `{}`；**分支版多出 6 个变量透传键** → 非等价 |
| `tests/api-collection/collection.json` | 29 条请求的 MCP collection（仅请求模板 + 占位符，无凭据值） | main 无此文件 |
| `tests/api-collection/README.md` | collection 复跑说明书（隔离端口 9411/9412、seed、MCP 变量表、工具限制） | main 无此文件 |
| `reports/openapi-gap034-035-draft.json` | GAP-034/035 端点契约草案（`info.description` 自标"由端点清单生成，非上游原生"） | main 无此文件 |
| `reports/api-verify-gap034-035-20261130.md` | 独立后端 API 验证报告（83 条 MCP 断言 + 1 条 load_test） | main 无此文件 |

main 侧 gap034/gap035 报告面（`reports/iteration-gap034-kvfix-20261130.md`、`reports/iteration-gap035-e2e-20261130.md`、`reports/gap035-*`、`reports/merge-gap0*` 等）与 `tests/test_gap034_*.mjs` / `tests/test_gap035_*.mjs` 均在，但**都不含**本 lane 的独立 MCP 外部观测证据与可重放 collection。

main 侧 MCP 面另有 `tests/mcp_api_probe.mjs`、`reports/d1-realtime-mcp-collection.json`、`reports/mcp/ssrf-r2r3-ops-collection.json` —— 它们是**别的 lane 的** collection，与被测 GAP-034/035 端点不同，不能等价替代。

### 1.3 复核结论

- 独有内容 **仍需要**（唯一存世的 GAP-034/035 外部黑盒验证证据 + 可重放工具），**未被 main 等价吸收**，**未废弃**。
- 与现 main 的冲突面 **仅 `.mcp.json` 一处 add/add**，内容可并集成超集（main 的 `"type": "stdio"` + 分支的 `env` 变量透传），无代码级冲突。
- 判定：**继续 Step 2**。

## 2. Step 2 — rebase + 测试 + 合入

### 2.1 rebase

- 首次 rebase 到 `261acfe` 时 `.mcp.json` 出现 add/add 冲突。解法 = 并集（保留 main 的 `"type": "stdio"`，并入分支 6 个 `${NEWAPI_*}` 环境变量键），`python3 -c json.load` 校验合法后 `rebase --continue`。
- rebase 期间发现 **main 被其它 lane 并发推进**（`261acfe → 31e792f`（dbverify-gap034）`→ 3d7f64e`（ssrf-residual-verify）），故后续所有操作改在专用 worktree `/tmp/wt-api-verify`，基于 **`3d7f64e`** 重新落一次（cherry-pick 已解冲突的提交，`.mcp.json` 因 main 侧该 blob 未变而干净应用）。

合入内容（相对最终落点 `3d7f64e`）：

```
M  .mcp.json                                   (+6 行 env 变量透传)
A  reports/api-verify-gap034-035-20261130.md
A  reports/openapi-gap034-035-draft.json
A  tests/api-collection/README.md
A  tests/api-collection/collection.json
```

### 2.2 测试

**定向套件（合入后主树上复跑）**

| 套件 | 结果 |
| --- | --- |
| `tests/test_gap034_token.mjs` | rc=0，20/20 passed |
| `tests/test_gap034_remediation.mjs` | rc=0 |
| `tests/test_gap034_kv_invalidation.mjs` | rc=0，6 passed / 0 failed |
| `tests/test_gap035_model_whitelist.mjs` | rc=0，47/47 passed |
| `tests/test_gap035_type_field.mjs` | rc=0，6/6 passed |

**整链 `npm run test:unit`（候选 vs 纯净基线消融，同一台机、串行执行）**

| 口径 | 基线 `3d7f64e`（纯净 main worktree） | 候选（本 lane 树上） |
| --- | --- | --- |
| 链 rc | 1 | 1 |
| `ok` 段数 | 2722 | 2722 |
| FAIL 集 | 1 条 | 1 条（同一路径同一断言） |
| 唯一 FAIL | `清理后真实树真凭据形态零命中（实得 20 / 扫描 962 文件）` | 同断言 `（实得 20 / 扫描 966 文件）`（+4 = 本 lane 新增文件） |

- FAIL 集 **逐字相同**，仅"扫描文件数"因本 lane 新增 4 个非 `.mcp.json` 文件而 +4；**新增失败 0**。
- 该唯一红点是 **main 既有继承红**，非本 lane 引入：肇因文件 `reports/dbverify-gap034-20261130.md`（另一 lane 2026-12-10 合入，扫描器报"真形态 20 条"，其中 84 条为 entropy 误报），在**纯净 main worktree 上同样 20 条、同样 FAIL**。
- `tests/test_credential_scan_guard.mjs` 在基线/候选上 FAIL 集 `IDENTICAL_FAIL_SET`（48 项断言口径一致）。
- 本 lane 5 个文件的凭据形态复核：`.mcp.json` / `collection.json` / `README.md` / `openapi-gap034-035-draft.json` = **扫描器零命中**；`reports/api-verify-gap034-035-20261130.md` = 3 条全部判 `真形态 0 / 误报 3`（entropy-hex/b64，哈希类）。→ **本 lane 引入真凭据形态 0 条**。
- 修正说明：早期一次 `test_credential_scan_guard` 单跑为 rc=0 / 53 项断言，那是在 `261acfe` 基线的树上（该树尚无 dbverify 报告）；main 并入 dbverify 报告后同套件在基线即转红，属继承红，已用上面的双侧消融证实，不归因本 lane。

### 2.3 合入与推送

串行、单目标、无 force：

```
3d7f64e..0fea9fc  HEAD -> main     # 内容提交（rebase 后的 0fea9fc，5 文件）
0fea9fc..d655c85  HEAD -> main     # 祖先记录 merge（-s ours，树与 0fea9fc 完全相同）
```

- 第二次推送原因：合入验收要求"分支头是 main 祖先"，而 rebase 重写了提交，故补一个 `--no-ff -s ours` 合并提交把原始头 `5b3a777` 记为父，**树不变**（`git diff 0fea9fc d655c85` 为空），不做 force-push、不改写已推历史。
- 推前每次先 `ls-remote` 复核 main 头等于本地父提交，漂移则重落；两次推送均为纯 fast-forward。
- **分支未删除**（删分支由监督执行）。

## 3. 核实（远端回读，不认转录字样）

```
$ git ls-remote --heads origin main migration/api-verify-gap034-035-20261130
d655c85d546fb700f1aa982f7b352a431b993534  refs/heads/main
5b3a777e3f794e50aac411e083be940fdd50d14e  refs/heads/migration/api-verify-gap034-035-20261130

$ git merge-base --is-ancestor 5b3a777 origin/main && echo YES
YES
$ git merge-base 5b3a777 origin/main
5b3a777e3f794e50aac411e083be940fdd50d14e      # merge-base == 分支头 ⇒ 分支头是 main 祖先
```

落点内容回读（main 树 @ `d655c85`）：

```
.mcp.json                                     # env 变量透传已并入（type: stdio 保留）
reports/api-verify-gap034-035-20261130.md
reports/openapi-gap034-035-draft.json
tests/api-collection/README.md
tests/api-collection/collection.json
# 同目录下 ssrf lane 的 3 个文件未被触碰：
tests/api-collection/ssrf-residual-stub.mjs
tests/api-collection/ssrf-residual-workerd.collection.json
tests/api-collection/verify_ssrf_residual.mjs
```

- 分支头 `5b3a777` 仍为远端原值（未被改写）。
- 合入后主树定向套件复跑全绿（见 2.2）。

## 4. 边界与遗留

- 未部署、未重启 harness/wrangler、未改任何生产配置或凭据；未开启被测 Worker（合入内容为配置/文档/collection，不含运行时行为）。
- 未触碰 `migration/colab-20261126`、`fix/newapi-r2-gap024-20261206`、`feat/log-self-stat-1.12.0`、`investigate/group3-mrl-20261208`（仅 `ls-remote` 列表可见，未 fetch/checkout/修改）。
- 继承红（**非本 lane 引入，需监督/主会话处置**）：`tests/test_credential_scan_guard.mjs` 因 `reports/dbverify-gap034-20261130.md` 的 20 条真形态命中而在**纯净 main 上即红**，导致整链 `test:unit` 停在 `rc=1`。建议由 dbverify 报告 owner 做最小 redact（摘要截断/前缀+长度登记）后复跑。
- 本 lane 未对 GAP-034/035 做活体验证（bg 报告为 2026-11-30 的历史证据快照，DB 层仍未验证；报告内已自标"DB 层未验证"）。
- `.mcp.json` 变量为 `${VAR}` 形式，未设变量时按 MCP 客户端行为可能展开为空；main 内唯一引用点是 `tests/mcp_api_probe.mjs` 注释（该脚本自行 spawn 服务器、不解析 `.mcp.json`），故无运行时回归风险。
- 本报告为 docs-only 提交，追加在 `d655c85` 之上。

标记：`NEWAPI-MERGE-API-VERIFY-GAP034-035-DONE`
