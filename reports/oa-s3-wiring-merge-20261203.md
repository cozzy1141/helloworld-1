# OA S3 wiring merge into main — 20261203

- 独占克隆：`/work/oa-wiringmerge-20261203-0420`（`git clone --filter=tree:0 --no-checkout` + `sparse-checkout init --cone`）
- sparse cone：`src tests skills public worker reports eslint-rules scripts`
  - 任务书最小集 `src tests skills public worker` 之外，**必须**加 `reports`（本报告落库）+ `eslint-rules`/`scripts`（缺二者致 `fetch_lint` / `vendor_models_dev` 2 例假红，G2 已消除）。
- 合入分支：`oa-s3-wiring-merge-20261203`（Gate0 骨架 push 自证 `c794ce4b`）
- 合入源：`oa-s3-wiring-20261202 @ 1be96fc9`（报告末行 `OA-S3-WIRING-DONE`）
- 合入前 main（双钉实测）：`5b3449cff3f48a8215021d4310b795825cf93969`
- 合入提交：`c2b63c1c4f46d7503e036315531dba9fd9361f1a`（parents `c794ce4b` + `1be96fc9`）
- 推 main 后新头：`c2b63c1c4f46d7503e036315531dba9fd9361f1a`

## 硬性纪律核对

| 项 | 结果 |
|---|---|
| Gate0 骨架 push + ls-remote 自证 | ✅ `c794ce4b8255f59473804743216a5ceefda4b27c` 远端==本地 |
| main 开工双钉 | ✅ `5b3449cf`（与预期一致） |
| 推 main 前 ls-remote 复核 | ✅ 仍 `5b3449cf`，未被他人推进 |
| 禁 force-push | ✅ 仅 `git push origin HEAD:refs/heads/main`，输出 `5b3449c..c2b63c1` |
| 禁部署切换（`OA_SECRET_SOURCE`=env） | ✅ `src/app/main.tsx:14` `const SECRET_SOURCE: SecretSource = "env"` 未改 |
| 禁改面板只读语义 | ✅ `SnapshotStoragePanel` / `SnapshotVaultPanel` 未改 |
| 禁改 `snapshot-storage-async.ts` 签名 | ✅ 该文件不在改动面（diff 空） |
| OBS-A 35 个 legacy index 块不动 | ✅ 改动面仅 src 4 / tests 2 / public 29 / reports，无 legacy 块 |
| 断言只比标量/字符串 | ✅ 新增用例（沿用 S3 分支）只比 DOM 属性字符串与计数 |
| 禁凭据入输出 | ✅ push 日志脱敏，无 token |

## G1 谱系 / 预测

- `git merge-tree --write-tree --name-only main 1be96fc9` → rc=0，单树 `5d79ed1158f9b49909a0c904d98424436bb8d6fd`，**冲突清单为空 → 0 冲突**。
- 真合并（`--no-ff --no-commit`）rc=0 "Automatic merge went well"，index `write-tree` = `af373ce695ba0a2e4e4904d9acaf168f6980de08`。
- 预测树 vs 真合并树差异：**仅 1 项 `reports/oa-s3-wiring-merge-20261203.md`**（Gate0 骨架文件，在预测之后才加入），其余逐字节一致 → 预测树 == 真合并树（除去本刀自身骨架件）。
- 改动面清单（`git diff --name-status 5b3449cf HEAD`，共 62：59 A + 3 M）：

| 面 | 数量 | 明细 |
|---|---|---|
| src | 4 | `app/host-vault-wiring.ts`(A)、`execution/vault-snapshot-bridge.ts`(A)、`app/main.tsx`(M)、`app/wave3-app.tsx`(M) |
| tests | 2 | `oa_s3_wiring.test.tsx`(A)、`oa_s3_wiring_bridge.test.ts`(A) |
| public | 29 | `index.html`(M，entry→`wave3-app-Hnct_aZD.js`) + 28 个重建 hashed chunk |
| reports | 27 | S3 分支证据（20）+ 本刀报告目录 |

- **偏差登记复核（`host-vault-wiring.ts`）**：S3 报告「偏差 1」登记该 +66 行纯函数（白名单外），理由为 G5 腿 2（桥直通）在抽取前打不红。复核结论：**接受**。该文件无新逻辑，与 `main.tsx` 原内联组装逐行等价，仅提供 `buildVaultWiringWith` 测试注入入口；本刀 G4 三腿据此真实红（见下）。另一偏差（G7 `snapshot-panel-locked` 静态串）属禁改面板的等价证据，本刀真机复核 `snapshot-panel-locked` 实际命中（G3 态 1）。

## G2 套件双侧

- **基线**（main `5b3449cf`）：**484 / 483 / 0 / 1**（rc=0），`g2-baseline-suite.txt`
- **合并树**（`c2b63c1`）：**496 / 495 / 0 / 1**（rc=0），`g2-merged-suite.txt`
- **+12 逐名**（对比测试名，零删除）：
  - 门禁 7：`T1`（host 注入存储到面板/加密非默认 IDB）、`T2`（一次 UI 解锁开快照腿 locked→ready）、`T5`（relock 回 locked 无残留）、`T6`（自动过渡，无「重新读取」点击，面板 key 随 status）、`T7`（env 形宿主保持接线前面）、`T8`（卸载恰好释放注入 session 一次）、`T9`（双腿共享唯一 vault index key）
  - 桥 5：credential 腿失败双腿锁 / env resolver 透传不解锁 / lock() 关双腿 / 一次解锁开双腿同存储 / snapshot 腿失败重抛并重锁 credential 腿
- **新增 FAIL = 0**
- **tsc 双 rc=0**：`tsc -p tsconfig.app.json --noEmit` rc=0；`tsc -p tsconfig.json --noEmit` rc=0
- 运行器：node 原生测试 + esbuild 模块钩子（`.ts/.tsx/.json`；钩子置于 `/tmp`，不入库、不改改动面）。真实浏览器 bundle 重建 `npm run build:wave3` rc=0，`git status public/` 空 → 提交的 bundle 可复现。

## G3 真机（agent-browser，租约 headless，session `wiring-merge`）

环境：`agent-browser 0.45.0` + Chrome 158 已就位；先 `skills get core` 再 `skills get dogfood`。服务：合并树 env 构建（`8911`）+ 临时 vault 变体构建（`8912`，仅 1 行常量 `SECRET_SOURCE="vault"`，构建后 `git diff` 验证已还原）。**注**：租约上残留上一 S3 lane 的旧 890x 静态服务（指向旧产物），已杀死并仅用本刀合并树产物。

| # | 态 | 注入 | 实测 | 截图 sha256[0:12] |
|---|---|---|---|---|
| 1 | locked | vault 构建，干净存储 | `phase=locked`、`enc=true`、`locked=true`、`rows=0`、`snapshot-panel-locked` 命中 | `s1-locked.png` 9937b69e5a72 |
| 2 | ready(enc) | vault 构建 + UI 输口令解锁 | **自动** `phase=ready`、`enc=true`、`locked=false`、`rows=1`、`id=oa.capability-snapshot.14c.v1`（全程未点「重新读取」） | `s2-ready-encrypted.png` b78591aeb514 |
| 3 | ready(plain) | env 构建 + 真 `saveSnapshotAsync` 种子 | `phase=ready`、`enc=false`、`backend=IndexedDB KV`、`rows=1` | `s3-ready-plain.png` 6a1a87c99e96 |
| 4 | empty | env 构建 + 清空 IDB | `phase=empty`、`enc=false`、`rows=0` | `s4-empty.png` e679de085eaa |
| 5 | error | env 构建 + 坏 JSON 记录 | `phase=error`、`code=SNAPSHOT_INVALID_DATA`、`rows=0` | `s5-error.png` b9861fb6ced8 |
| 6 | unavailable | env 构建 + init-script 删 `window.indexedDB` | `typeof indexedDB=undefined`、`phase=unavailable`、文案含「未接入」 | `s6-unavailable.png` 8af86632f1f8 |
| 7 | relock | 态 2 后点「立即锁定」 | `phase=locked`、`enc=true`、`locked=true`、`rows=0`（与态 1 同语义面） | `s7-relocked.png` 325d9afd2abe |

- `console messages=0`、`pageerror=0`；network：**30×200 + 5×204，零非 2xx**（`/api/logs/ingest` 桩 204、`/favicon.ico` 200）。
- IDB 键枚举（态 2 后）：`one-agent-idb::kv` = `["oa.secret-vault.14c2.v1.entry.6f612e6361706162696c697479…","oa.secret-vault.14c2.v1.index"]` → **单 index + 单 envelope**（R2/O1）。
- 已删入口仍不存在：`邀请 / 专家中心 / 技能 / 连接器 / 资料库 / 全局搜索旧` 均 `false`。
- MCP 注册表仍在：`src/app/mcp-registry.ts`(16584 B)、`src/ui/McpToolsPanel.tsx`(12805 B)；真机 DOM `mcp-tools / mcp-count / mcp-tool-search / mcp-empty / mcp-server-config` 齐备。

## G4 消融（G5 三腿口径复算；删接线挂载必红、还原必绿）

| 腿 | 消融动作 | 期望 | 实测（12 例内） | 证据 |
|---|---|---|---|---|
| 1 | 删 `{...snapshotSource}`（面板零 props） | T1 红 | **T1/T2/T5/T6 红**，pass 8/12 fail 4，rc=1 | `g4-leg1-red.txt` |
| 2 | 桥直通（`bridged = resolver`，不解锁快照腿） | T2 红 | **T2/T6 红**，pass 10/12 fail 2，rc=1 | `g4-leg2-red.txt` |
| 3 | 去 `useSyncExternalStore(subscribeVault…)` 且去 `key={vaultStatus}` | T6 红 | **T2/T5/T6 红**，pass 9/12 fail 3，rc=1 | `g4-leg3-red.txt` |
| — | 三腿全部还原 | 全绿 | **12/12 fail 0，rc=0** | `g4-restore-green.txt` |

还原后 `git diff` 对 `wave3-app.tsx` / `host-vault-wiring.ts` / `vault-snapshot-bridge.ts` 均为空 → 三腿真红、真还原。

## G5 回滚（父树法）

- 预合并 main 树 `5b3449cf^{tree}` = `feb8d2a92ad2d7708d81e2f24432fb59e63d6eea`
- 合入首父（骨架 `c794ce4b`）树 = `1a9536208309f90bc8a9bf0aa0897944e7ca064a`
- `git revert -m 1 --no-commit c2b63c1` rc=0，`write-tree` = `1a9536208309f90bc8a9bf0aa0897944e7ca064a` → **revert 树 == 首父树，逐字节相等**
- revert 树 vs 预合并 main 树差异 **仅 1 项 `reports/oa-s3-wiring-merge-20261203.md`**（Gate0 骨架件，属本刀自身产物，非 S3 接线面）→ 回滚对 S3 接线面逐字节等价。

## G6 推 main

- 推前 ls-remote 双复核：main 仍 `5b3449cff3f48a8215021d4310b795825cf93969`（未漂移）。
- `git push origin HEAD:refs/heads/main` rc=0，输出 `5b3449c..c2b63c1  HEAD -> main`（fast-forward，**非 force**）。
- ls-remote 自证新头：`c2b63c1c4f46d7503e036315531dba9fd9361f1a == 本地 HEAD`。
- 新 entry 闭包：`git fsck --connectivity-only` rc=0、`git fsck` 无 dangling/missing/broken（dangling=0）。
- 新 main 树含 `src/app/host-vault-wiring.ts`、`src/execution/vault-snapshot-bridge.ts`、`tests/oa_s3_wiring.test.tsx`，entry `public/assets/wave3-app-Hnct_aZD.js`；临时 vault 变体 bundle 未泄漏入库（`wave3-app-CJA9JXxL.js` 计数 0）。

## 结论

- S3 接线合入 main 全绿：G1 0 冲突且预测树吻合、G2 496/495/0/1（+12 逐名，新增 FAIL=0）+ tsc 双 0、G3 真机 7 态全绿且单 index+单 envelope、console/pageerror 0、network 零非 2xx、G4 三腿真红还原真绿、G5 revert 树逐字节等价、G6 已推 main（`c2b63c1`）且闭包干净。
- 硬不变量全部保持：`OA_SECRET_SOURCE` 仍 env 默认；面板只读语义与 `snapshot-storage-async.ts` 签名未动；OBS-A 35 个 legacy index 块未动。
- **vault 切换合入前置是否就绪：就绪。** S3 接线面已在 main 落地且回滚可逐字节还原、部署面（`OA_SECRET_SOURCE` / 面板语义）保持未动，vault 部署切换可作为**独立下一刀**对 `src/app/main.tsx:14` 单行常量与切换面单独合入；本刀未触碰该面，无冲突面。A4 上架面同样未被触碰（本刀禁碰）。

OA-S3-WIRING-MERGE-DONE
