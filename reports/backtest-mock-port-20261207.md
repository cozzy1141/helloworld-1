# newapi 本地回测 99 FAIL 修复（回测 mock 端口）

日期：2026-12-07 · 分支：`fix/backtest-mock-port-20261207` · 基线 main：`2bc0437ad9f89415cc93db455da1c73f8cfdcff1`

## 1. Gate0 自证

- `mkdir -p ~/.config/git` 完成；凭据由 `/work/credstage/.git-credentials` 复制到 git 标准凭据路径（仅文件名/路径留痕，值未输出、未入仓、未写日志/报告）。
- `git ls-remote https://github.com/stickland1101/newapi.git refs/heads/main` → rc=0，头 `2bc0437ad9f89415cc93db455da1c73f8cfdcff1`，与任务锚点一致。
- 开工先推骨架提交：`8b091a9 chore(backtest): open mock-port fix lane (skeleton)`（分支-only）。

## 2. 失败复现（改动前）

严格按 CI 步骤：全新 local D1（`schema.sql` → `scripts/migrate.py --local`），Worker 以 CI 原命令在 `:8787` 启动，执行

```
python3 tests/backtest.py --mode local --base http://127.0.0.1:8787
```

结果 rc=1，**903/1005 passed，3 skipped，99 FAIL**，与 CI run 47786688680 一致；首条失败为
`FAIL autokey: fixture pool created :: {'success': False, 'message': 'base_url rejected: port 8787 is not allowed'}`。

## 3. 代码定位（非猜测）

- `tests/backtest.py:1900`（原）：autokey fixture 的 `base_url` 直接写 `base`，即 CI 的 `http://127.0.0.1:8787`（Worker 自身），这是首个 8787 拒绝的来源。
- `tests/backtest.py` 其余 mock 上游（`_MockUpstream`、embeddings / moderations / rerank / images / audio / gemini / completions / pricing-sync、SSE、pxr）均以 `ThreadingHTTPServer(('127.0.0.1', 0), …)` 绑定随机端口。
- `src/security/ssrf.js`：默认 `SSRF_ALLOWED_PORTS = 80,443,8080,8443`，`SSRF_ALLOW_PRIVATE_IP=false`；`wrangler.toml` 将这两项加固值钉死。实测 `validateUrl('http://127.0.0.1:8080/v1')` → `private or reserved IP address is not allowed`，即改为任何本地端口都必须同时具备回测本地 hatch。
- `.github/workflows/deploy.yml`：CI 原命令未注入这两个本地 hatch（日志实测 `both escape hatches closed`），因此 8787 与随机 mock 端口全部被拒；失败在 images / moderations / rerank / gemini / pxr / embeddings / channel-health / quota reserve 等需要 mock 上游 channel 的用例级联。
- `quota reserve` 组另用 `http://127.0.0.1:9`（故意关闭的 discard 端口）制造网络失败，需该端口也在本地 hatch 内。

## 4. 修法（方案 2：移走 mock 上游，不碰生产校验）

- **未改** `src/**` 任何文件；未改 `channel base_url` 校验逻辑、默认 allowlist、`wrangler.toml`；**8787 未加入任何 allowlist**。
- 选定专用端口 **18887**（全仓检索无占用，非 Worker 8787，也非 8788/8790/8812/8813/8877/8891/8892/8961/8962/8971/8991/18788/18789/18790/18791 等历史端口）：autokey fixture 改由 `127.0.0.1:18887` 的最小 401 mock 上游供数，保留其「bogus key → 确定性 401 → 仅禁用该 key」语义；`finally` 中 `server_close()` 保证端口回收。
- CI「本地搭建 D1 + 启动 Worker」步骤仅对该 **本地 `wrangler dev` 实例**加 `--var SSRF_ALLOW_PRIVATE_IP:1` 与 `--var SSRF_ALLOWED_PORTS:9,1024-8786,8788-65535`：放行回测 loopback mock 与故意关闭的 :9，**显式排除 8787**，使 channel 永远不能回指 Worker 自身。生产部署步骤未触碰。

改动文件仅两处：`.github/workflows/deploy.yml`（本地 env）、`tests/backtest.py`（fixture 端口 + 全部引用点）。

## 5. 验证

- 修复后同命令回测：rc=0，**1005/1005 passed，0 FAIL，0 SKIP**（先 99 FAIL → 中间 3 FAIL（:9 未放行）→ 补 :9 后全绿）。
- 全量 `npm run test:unit`：rc=0（与 CI 顺序一致，先于 Worker 启动执行；Worker 存活时会触发 stage115 live 分支，属环境差异，非本刀回归）。
- 未运行、未修改任何生产部署步骤。

## 6. 合入与 CI

- 合入前远端 main 头复核：`git ls-remote origin refs/heads/main` = `2bc0437ad9f89415cc93db455da1c73f8cfdcff1`，与锚点一致、无漂移。
- `main..branch` diff 仅 3 个文件：`.github/workflows/deploy.yml`（本地 dev env）、`tests/backtest.py`（fixture 端口及引用）、本报告；`src/**` 零改动，无生产校验/allowlist 逻辑改动。
- fast-forward push：`2bc0437..db4eed7  HEAD -> main`；合入后远端 main = `db4eed777a747d90c0d7fe09a4f06ee55633c357`。
- 新 CI run id：**47811609540**（head `db4eed7`，`newapi CI/CD`）。
  - `ci` job：**success**。逐步骤 success：安装依赖、Worker 构建校验 (dry-run)、纯逻辑单元测试、本地搭建 D1 + 启动 Worker、**本地回测（提交前必过）**。原 99 FAIL 已消除。
  - `deploy-production` job：**failure**，卡在「部署（迁移 + secret + Worker）」的 `bash scripts/deploy.sh` 第一步迁移远程 D1：`no such column: deleted_at at offset 57: SQLITE_ERROR`（生产库缺列，既有 schema 漂移）。本刀 diff 不含 `scripts/deploy.sh`、`schema.sql`、`scripts/migrate.py` 或任何生产校验改动，该失败与本修复无关，且超出本 lane「只修回测 mock 端口」的授权范围，未做处理。

## 7. 结论

回测 mock 端口修复完成并在本地与 CI 双重复验：本地回测 1005/1005、0 FAIL；`npm run test:unit` rc=0；CI `ci` job 全步骤绿（含「本地回测」）。整条 CI run 未全绿，唯一红灯为与本次改动无关的 production D1 部署迁移失败，故标记 PARTIAL 而非 DONE。

NEWAPI-BACKTEST-PORT-FIX-PARTIAL
