# OA-OBS1 bundle 修复记录

## 段0：部署链路骨架（先证后改）

### 部署链路图

```text
main 源码
  -> CI 触发/checkout
  -> 前端依赖安装与 Vite 构建
  -> dist/assets 产物
  -> Wrangler/Workers 部署资产面
  -> CDN/浏览器缓存
  -> 生产 HTML 的 module script
  -> wave3-app bundle
```

### 已知起点

- 复验 conv 3228：PARTIAL @183aebc。
- 生产加载 `wave3-app-BZUnn3qe.js`，mcp-server-retry 计数为 0，retry 控件不存在，OBS-1 FAIL。
- main `e8ac70e` 源码计数为 1。
- 部署车 3202 未使前端 bundle 生效。
- OBS-2 成功面 PASS：`serverCount:2`、`origin:kv`。

### 待逐项证实的陈旧假设

1. CI 构建可能未使用包含修复的源码提交。
2. 构建产物可能未上传或部署仍引用旧产物目录。
3. Wrangler assets 面可能未随 Worker 发布，或绑定路径不一致。
4. HTML 入口可能被缓存，继续指向旧 hashed bundle。
5. bundle/HTML 的 Cache-Control 或 CDN purge 可能不足。
6. 部署脚本可能只发布 Worker/API，跳过前端资产。
7. 生产复测可能命中了旧 host、旧 deployment 或旧 route。

后续对每项假设记录命令、输出摘要、结论和最小修复依据。

## 根因段（实证 @97d9452）

- `src` 的 `mcp-server-retry` 计数为 1；仓内 `public/assets/wave3-app-BZUnn3qe.js` 计数为 0。
- `public/index.html` 仍固定引用 `/assets/wave3-app-BZUnn3qe.js`；入口 SHA-256 为 `be0e7cc5...d8429bb`。
- 旧 bundle SHA-256 为 `d371944c...4545369`，与源码计数不一致，复现了 OBS-1 生产证据。
- `.github/workflows/deploy.yml` 只执行 `npx wrangler deploy --dry-run`，没有 `npm run build:wave3`。
- `vite.config.ts` 输出内容 hash 到 `public/assets/`，并设置 `emptyOutDir: false`；注释明确不会改 `public/index.html`。
- `scripts/deploy-ci.sh` 直接运行 `npx wrangler deploy`，因此部署的是仓内旧静态文件。
- Wrangler `[assets] directory = "./public"` 与 `binding = "ASSETS"` 已配置，资产面会随部署读取 `public`；问题在构建/入口切换之前。
- `src/index.js` 对成功 `/assets/` 响应设置 `public, max-age=31536000, immutable`；HTML 为 `max-age=30, stale-while-revalidate=86400`。
- 因此陈旧根因是：CI 未重建 + Vite 不更新入口 + 旧 hashed bundle 仍被入口引用；immutable 头会放大旧入口指向的旧 bundle 生命周期。
- 最小修复必须在 CI 部署前构建并原子更新入口，且入口响应必须短缓存/可重新验证；hashed bundle 可继续 immutable。

## 构建检查单段（@8eeca58，分支-only）

- Gate0、`npm ci` 和 `timeout 300 bash scripts/build-wave3-release.sh` 均返回 `rc=0`。
- 入口为 `/assets/wave3-app-uJkBSp-g.js`，文件存在且入口引用一致。
- 旧 bundle SHA-256：`d371944c...4545369`；新 live bundle：`bdcdded8...132c8b1d`。
- `bundle_hash_changed=PASS`；新 bundle 的 `mcp-server-retry` 实现计数为 `1`（≥1）。
- 新 bundle retry/失败相关控制文案 token 计数为 `74`，用于本地静态面检查。
- `live_bundle_exists=PASS`；Vite 仅报告既有大 chunk warning，构建成功。
- 本块未执行部署、未写生产 KV。

## 终稿单块（分支-only，监督执行部署）

- 全量对账：`tests/run_oa_wave3_full_suite.sh` 为 `587/586/0/1`（tests/pass/fail/skip），与基线一致；新增 FAIL=`0`，rc=`0`。本终稿不重跑该套件。
- 发布前监督命令：`git checkout fix/oa-obs1-bundle-20261205`；`npm ci`；`bash scripts/build-wave3-release.sh`；核对 `public/index.html` 唯一引用与 `public/assets/wave3-app-*.js`；记录旧 Worker deployment version。
- 3202 路线：在修复分支工作树先执行 `npm ci && bash scripts/build-wave3-release.sh`，再以受控 CI secret 环境依次执行 `bash scripts/seed-mcp-kv.sh`、`bash scripts/deploy-ci.sh`；由监督在生产环境批准后运行，当前分支-only工作未执行。
- `deploy-ci.sh` 顺序为记录回滚版本、写 `LOG_QUERY_KEY`、`npx wrangler deploy`、记录新版本；凭据只来自 CI secrets，不写报告或仓库。
- 回滚：保存部署前 version id 到 `.secrets/rollback-version.txt`，执行 `CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... bash scripts/rollback.sh`；脚本已修正为回滚后抓取首页、动态解析 `/assets/wave3-app-*.js` 并探测资产。旧固定 `/assets/index-e293f269eb.js` 是已登记脚本缺陷。
- 回滚后若动态入口为空或资产非 2xx，立即停止并按 API 列出 deployments 后人工指定正确 version；不得猜测版本或改 KV。
- 部署后门 1：`curl -fsS https://agent.stickland.top/` 解析 live bundle，下载该 bundle，SHA-256 必须不同于 `d371944c...4545369`，且 bundle 内 `mcp-server-retry` 计数 `>=1`。
- 部署后门 2：生产页面必须出现 OBS-1 retry 控件；执行一次真实 MCP retry 任务，确认失败态控件出现、retry 计数 `>=1`，浏览器 console error 为 `0`。
- 部署后门 3：运行 `python3 scripts/verify_mcp_online.py https://agent.stickland.top`，要求 `_servers` 为 `serverCount=2, origin=kv`，deepwiki/context7 均完成 initialize + tools/list；从 `tools/list` 取一个真实工具名后，对同一 MCP endpoint POST `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"<listed-tool>","arguments":{}}}`，记录 HTTP 200 和 RPC result 成功证据。
- 任一门失败：停止扩大流量，记录实际 HTML/bundle hash、Worker version 和失败响应，按回滚步骤恢复并复测 OBS-1/OBS-2。
- 本分支只推修复分支；未写 `main`、未部署、未写生产 KV。

OA-OBS1-BUNDLEFIX-DONE