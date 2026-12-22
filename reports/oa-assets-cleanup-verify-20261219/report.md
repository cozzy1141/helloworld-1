# OA assets 清理候选复核（beta ca926cb）

- Lane / 分支：`fix/oa-assets-cleanup-verify-20261219`
- Marker：`OA-ASSETS-CLEANUP-VERIFY-DONE`
- 基线：`origin/beta=ca926cb`（`merge-I`，含 6379 审计与 manifest 报告）；`main=3a8c244`
- 上游审计：`reports/oa-assets-stale-audit-20261219/report.md`（`7022db1`，基线 `a34a896`）
- 隔离目录：`/work/oa-assets1018`（独立 clone，未使用共享 checkout）
- 会话临时目录：`/tmp/oa-assets1018-verify/`
- 结论口径：**只复核、只报告，不删除任何文件**。所有“可删”均为待批准建议。

## 1. 结论

- `public/assets` 仍有 **63 个 `wave3-app-*`**，仍是 **3 套代际 × 25**（19 个本代独有 + 6 个三代共享）。
- 现行 live 入口仍为 `public/index.html:42` 的 `wave3-app-DqWKKpuX.js`；上一 live 回滚根 `wave3-app-CHuEiZOY.js` 与更早一代 `wave3-app-CQfSJAWS.js` 均仍在。
- 在 `ca926cb` 重新计算：`live=25`、`CHu=25`、`CQ=25`，三代交集 **6**，`CQ - (live ∪ CHu)` = **19 个文件，7,530,821 B**，与 6379 审计完全一致。
- 该 19 个候选与 `live ∪ CHu` 闭包交集为空；6 个共享 chunk 不在候选内。
- `a34a896..ca926cb` 对 `public/ src/ scripts/ package.json vite.config.ts wrangler.toml` 的 diff 为空（该区间只新增 3 个报告文件），因此代际结构未因 beta 前进而变化。
- **无条件可删：0 个。** 19 个仅在“只保留现行 + 一套回滚（CHu）”的策略批准后可退役；本 lane 未删除、未移动任何 asset。

## 2. Gate0 与隔离

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `618299bb79fc`（12 位 hex） | 辅助信息，不能单独证明沙箱 |
| `/work` 存在 | 是 | PASS |
| 目标仓 | `/work/one-agent` 为 git 仓（`git rev-parse --show-toplevel` → `/work/one-agent`） | PASS |
| remote | `origin` 为 broker 重写后的 `code.stickland.top/.../stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → broker；另有 cnb rewrite | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 101G（≥20G） | PASS |
| 隔离 | 独立 clone `/work/oa-assets1018`；临时目录 `/tmp/oa-assets1018-verify/` | PASS |

12 位 hex hostname 不能单独证明沙箱，以上以 git 仓、broker remote、磁盘三项正向检查为准。凭据由 capability broker 注入，本报告不回显任何 token。

## 3. 复核方法

1. 从真实根入口递归闭包：扫描 `public/assets/wave3-app-*` 文本中的 asset basename，沿“入口 → 引用 chunk → 其引用 chunk”方向 BFS；根分别为 live `DqWKKpuX`、回滚 `CHuEiZOY`、更早 `CQfSJAWS`。
2. 外部引用：对 19 个候选逐个 `git grep -l -F`，范围全仓但排除 `public/assets`。
3. 公共目录非 asset 文件：检查 `public/` 下除 `public/assets` 外的所有文件是否引用候选。
4. asset 内部引用者：检查除候选自身外，是否还有 live/CHu 代际文件引用候选。
5. CI pin：检查 `.github/workflows/deploy.yml`、`.cnb.yml`。
6. 真构建 + wrangler 真启动 GET（见 §6）。

## 4. 19 个候选复核结果

与 `live ∪ CHu` 的交集为空；三代共享 6 个 chunk 均不在候选中。

- 外部引用（排除 `public/assets`）只命中 `reports/` 历史文本：`oa-assets-stale-audit-20261219`、`oa-beta-promote-audit-20261218`、`oa-legacy-assets-fixtures-20261215`、`oa-workspace-label-20261214`、`one-agent-assets-wave3-cleanup-20261218`、`one-agent-beta-preflight-20261218`、`one-agent-bundle-fresh-20261218`、`one-agent-release-entry-20261218`、`one-agent-stale-bundle-cleanup-20261218`、`one-agent-wave3-assets-cleanup-20261218`。
- 未命中 `public/index.html`、CI、tests、scripts、src。
- `.github/workflows/deploy.yml`、`.cnb.yml`：无候选 basename。
- `public/` 下非 asset 文件：无候选引用。
- `public/assets` 内除候选自身外的引用者：只有候选代际内部互相引用，无 live/CHu 文件引用候选。

| 文件 | 字节 | sha256[:16] |
|---|---:|---|
| `wave3-app-CQfSJAWS.js` | 6,725,196 | `4907f949cd158472` |
| `wave3-app-adapters-CwfDy8CA.js` | 9,588 | `37a5d0a5553ed7db` |
| `wave3-app-anthropic-messages-BJMb0E30.js` | 218,286 | `ed6bdc5917fb525a` |
| `wave3-app-classifier-shared-eXiMW6nt.js` | 774 | `5756701b4195df93` |
| `wave3-app-github-copilot-headers-CZvSFKVg.js` | 11,884 | `1f2b802402236f8d` |
| `wave3-app-google-generative-ai-BZD0mdn7.js` | 478,009 | `b1e9688821e53ad7` |
| `wave3-app-json-request-DVM2NUBh.js` | 1,297 | `075bf433de2d9599` |
| `wave3-app-node.browser-CJvDI533.js` | 2,136 | `42dbdd53afba60a1` |
| `wave3-app-node.browser-COS9Nruu.js` | 574 | `b8c7bd8fdea92270` |
| `wave3-app-openai-completions-DUHU2N7m.js` | 25,053 | `a93fd03bedf1f4fc` |
| `wave3-app-openai-decisions-_j0CeHeT.js` | 3,340 | `ed7e25d27a87eb39` |
| `wave3-app-openai-responses-BbqfWgsV.js` | 20,833 | `b187824a9f68435f` |
| `wave3-app-openrouter-chat-images-BDdVZNSb.js` | 2,223 | `9f60a4feba48df6f` |
| `wave3-app-openrouter-images-BC3XRC47.js` | 1,907 | `a1957c19ce557f1d` |
| `wave3-app-openrouter-images-shared-BMVhN2hG.js` | 1,446 | `cbac4d5a5732d2c1` |
| `wave3-app-opfs-BVtpfDQp.js` | 10,545 | `5cab4ac3d6ae50ef` |
| `wave3-app-provider-retry-Bl17_TPo.js` | 3,739 | `99567ff83fa99ede` |
| `wave3-app-transform-messages-Caf2tmod.js` | 10,307 | `d60ac69e27e49a56` |
| `wave3-app-typesafe-system-one-DdKUN0SQ.js` | 3,684 | `073b615f868fff58` |
| **合计** | **7,530,821** | |

## 5. 可删清单、前提与回滚

**可删集合 = §4 的 19 个文件（7,530,821 B）**，仅当产品明确：

1. 只保留“现行 live（`DqWKKpuX`）+ 一套回滚（`CHuEiZOY`）”；并
2. 接受 `CQfSJAWS` 回滚点失效；并
3. 批准后在实际清理分支按当时 beta 重新计算闭包（不得把旧树清理强合进新 beta）。

未获批准前：**禁删**。批准后回滚方式（文件均仍存在于 `ca926cb`）：

```bash
#  manifest: 19 个候选
cat > /tmp/oa-assets1018-rollback.txt <<'EOF'
wave3-app-CQfSJAWS.js
wave3-app-adapters-CwfDy8CA.js
wave3-app-anthropic-messages-BJMb0E30.js
wave3-app-classifier-shared-eXiMW6nt.js
wave3-app-github-copilot-headers-CZvSFKVg.js
wave3-app-google-generative-ai-BZD0mdn7.js
wave3-app-json-request-DVM2NUBh.js
wave3-app-node.browser-CJvDI533.js
wave3-app-node.browser-COS9Nruu.js
wave3-app-openai-completions-DUHU2N7m.js
wave3-app-openai-decisions-_j0CeHeT.js
wave3-app-openai-responses-BbqfWgsV.js
wave3-app-openrouter-chat-images-BDdVZNSb.js
wave3-app-openrouter-images-BC3XRC47.js
wave3-app-openrouter-images-shared-BMVhN2hG.js
wave3-app-opfs-BVtpfDQp.js
wave3-app-provider-retry-Bl17_TPo.js
wave3-app-transform-messages-Caf2tmod.js
wave3-app-typesafe-system-one-DdKUN0SQ.js
EOF
git restore --source=ca926cb -- $(sed 's#^#public/assets/#' /tmp/oa-assets1018-rollback.txt)
# 然后重跑 wrangler GET：live 25/25 200、CHu 25/25 200、CQ 入口恢复 200
```

回滚判据：live 或保留回滚闭包任一文件非 200，立即恢复并停止清理。

## 6. 冒烟

模块：前端 wave3 bundle 构建 + wrangler 本地 Worker 静态资源服务。

| 项目 | 确切命令 | 结果 |
|---|---|---|
| 依赖 | `npm ci --cache /tmp/oa-assets1018-verify/npm-cache` | rc=0 |
| 真构建 | `npm run build:wave3 -- --outDir /tmp/oa-assets1018-verify/build` | rc=0，`✓ built in 18.56s` |
| 构建 vs live | `python3 scripts/wave3_entry.py select --dir .../build/assets`；`resolve --index public/index.html`；`sha256sum` | 入口均 `wave3-app-DqWKKpuX.js`；两侧 sha256 均 `4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56` |
| 真启动 | `npx wrangler dev --local --ip 127.0.0.1 --port 8920 --persist-to /tmp/oa-assets1018-verify/wrangler-state --show-interactive-dev-session false` | 启动成功，`[wrangler:info] Ready on http://127.0.0.1:8920`（常驻进程，GET 后 kill） |

GET 原文（脱敏，无凭据；`rc` 为 HTTP 状态）：

```text
GET /                                  rc=200 bytes=3249
GET /assets/wave3-app-DqWKKpuX.js       rc=200 bytes=6726971 sha256=4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
GET /logs.html                         rc=200 bytes=4550
GET /assets/index-7282b95bd7.css        rc=200 bytes=55584
```

Dry-run（仅 `/tmp` 副本删 19 个，仓库未动；wrangler 端口 8921，`--assets /tmp/oa-assets1018-verify/public-dry`）：

```text
remaining_wave3=44
Ready on http://127.0.0.1:8921
GET /                                  rc=200 bytes=3249
GET /assets/wave3-app-DqWKKpuX.js       rc=200 bytes=6726971
GET /assets/wave3-app-CHuEiZOY.js       rc=200 bytes=6726960
GET /assets/wave3-app-CQfSJAWS.js       rc=404 bytes=0
GET /logs.html                         rc=200 bytes=4550
GET /assets/index-7282b95bd7.css        rc=200 bytes=55584
live_files=25 all_200=True bad=[]
CHu_files=25  all_200=True bad=[]
```

## 7. 新问题

无阻断性新问题。

- 本地 `wrangler dev` 未初始化 D1 表时日志出现 `D1_ERROR: no such table: logs`；这是本地持久化初始状态，与 assets 清理无关，不影响静态资源 GET。
- 既有观察：发布只新增代际、不自动 prune；63 个 wave3 共约 22.6 MB。清理必须逐次按当时 beta 重算闭包并保留一套回滚。

## 8. 验收状态

- 本支只推报告，未删除/修改任何 asset。
- Marker：`OA-ASSETS-CLEANUP-VERIFY-DONE`
- 分支 HEAD 推送后由 `git ls-remote --heads origin fix/oa-assets-cleanup-verify-20261219` 自核，并记录在 lane done 事件中。
