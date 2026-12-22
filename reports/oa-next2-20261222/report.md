# OA-NEXT2 结算（fix/oa-next2-20261222）

- marker：`OA-NEXT2-DONE`
- 仓：`one-agent`；基线 `beta` = `d54c601`（`main` 基线 `3a8c244`）
- 范围：从 PLAN 取一个小项修一处 + 整树测试 + 真浏览器关键页冒烟。
- 只推本支；未合 `beta`/`main`；未部署（背压 / canary **UNKNOWN**）。

## 1. Gate0（正面核落点）

| 检查 | 结果 | 证据 |
|---|---|---|
| hostname ≠ 控制面 `hcss-ecs-47d5` | PASS | `1e48d5efc2f8`（12 位 hex 不单独证明沙箱，仅作判据之一） |
| `/work` 存在且目标仓是 git 仓 | PASS | `/work` 存在；`git rev-parse --show-toplevel` = `/work/one-agent` |
| remote 经 insteadOf 指向 broker | PASS | `url.https://code.stickland.top/.../github/.insteadof https://github.com/`；origin 为 broker 重写地址 |
| df 充足 | PASS | overlay 108G，Avail 107G |

未出现 `hcss-ecs-47d5`，`/work` 存在 → 继续，未触发零写停。

## 2. PLAN 的选择（含资源缺失处理）

仓库**没有独立 PLAN 文件**（`main`/`beta` 树、控制面工作区均核过）。仓库既有约定是：
欠账写在各结算报告的「PLAN（欠账）」节（见
`reports/oa-beta-verify41-20261221/report.md` §8：“仓库无独立 PLAN 文件，欠账记录于此节”）。

因此本次从 `reports/oa-dedup-repush-20261221/report.md` §6「PLAN（欠账）」领取第 1 条：

> **P1 · C5**：`capability-snapshot` 改 import `host-bridge` 的契约常量/类型，消除双份能力表；验收：两文件符号只剩一处定义 + typecheck。

这是「PLAN 已知小项」。独立 PLAN 缺失作为新问题记入 §8；因已有等价 PLAN 载体，不构成零写停条件。

## 3. 改动（单真相源）

分支 `fix/oa-next2-20261222`，基线 `d54c601`：

- `src/execution/host-bridge.ts`
  - 新增 `HOST_BRIDGE_REASON_CODES`（`as const` 运行时数组），
    `HostBridgeReasonCode` 改为由它派生（`(typeof ...)[number]`）。
- `src/execution/capability-snapshot.ts`
  - 删除本地复制的 `HOST_BRIDGE_CONTRACT_VERSION` / `HOST_CAPABILITIES` /
    `HostCapability` / reason-code 字面量联合 / `REASON_CODES` 数组；
  - 改为从 `./host-bridge.ts` import；为既有消费者保留同名 re-export；
  - `SnapshotReasonCode` 成为 `HostBridgeReasonCode` 的别名，校验用 host-bridge 数组。

单真相源核验（rc=0，无输出即无第二份定义）：

```console
$ rg -n 'webcontainer\.node|HOST_BRIDGE_CONTRACT_VERSION' src \
    --glob '!src/execution/host-bridge.ts' --glob '!src/execution/capability-snapshot.ts'
（无输出，rc=0）
```

diffstat：

```
 src/execution/capability-snapshot.ts | 75 ++++++++++--------------------------
 src/execution/host-bridge.ts         | 34 ++++++++--------
 2 files changed, 39 insertions(+), 70 deletions(-)
```

## 4. 类型检查与整树门

```console
$ npx tsc -p tsconfig.json
tsc-project-rc=0
$ npm run typecheck:app
typecheck-app-rc=0
$ bash tests/run_oa_wave3_full_suite.sh
full-suite-rc=0
# tests 697
# pass 696
# fail 0
# cancelled 0
# skipped 1
# todo 0
# duration_ms 604005.706137
```

（整树套件先 tsc emit 到 `/tmp/oa-full-build`，再 `node --test`；rc 原文如上。）

## 5. 修改模块冒烟（真接口调用）

不是只跑 unit/build：对编译产物做真实导出接口调用链
`createHostBridge → probe() → requireCapability() → invoke()`，再用 bridge 的真实
health 结果走 `takeCapabilitySnapshot() → isCapabilitySnapshot() → diffSnapshots()`。

```console
$ node /tmp/oa-next2-module-smoke.mjs
{
  "singleSource": { "capabilities": true, "contractVersion": true, "reasonCodes": 15 },
  "probe": { "status": "ready", "contractVersion": "oa-host-bridge/1", "checkedAt": 1700000000000 },
  "require": { "status": "available", "reasonCode": null },
  "invoke": { "ok": false, "errorCode": "HOST_CALL_FAILED", "capability": "codemode.js" },
  "snapshot": {
    "valid": true,
    "hostContractVersion": "oa-host-bridge/1",
    "nativeProcess": { "status": "unsupported", "reasonCode": "SERVER_EXEC_OUT_OF_SCOPE" },
    "diffSelf": 0
  },
  "reasonCodeInContract": true
}
smoke-rc=0
module-smoke-rc=0
```

`invoke` 的 `HOST_CALL_FAILED` 是 detected adapter 无真实运行时的**预期类型化拒绝**，
不是崩溃；`native.process` 恒为 `unsupported/SERVER_EXEC_OUT_OF_SCOPE`。

## 6. 真浏览器关键页冒烟

本地真 Worker + 本地 D1（`wrangler dev --local`，127.0.0.1:18846）：

```console
$ curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18846/
200
$ curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:18846/assets/wave3-app-Bv3O2v3X.js
200
# 初始 /api/logs/health = 503（D1_ERROR: no such table: logs）
$ ./node_modules/.bin/wrangler d1 execute one-agent-logs --local --file=schema.sql -y
d1-schema-rc=0
$ curl -s http://127.0.0.1:18846/api/logs/health
{"ok":true,"service":"one-agent-logs","schema":1,"d1":true,"kv":true,"query_key_required":false,...}
health-http=200
```

浏览器：本 lane 自行安装到 `/tmp/oa-next2-pw`（不碰其他 lane 目录）：

```console
$ pip3 install --target /tmp/oa-next2-pw/pylibs playwright==1.66.1
pip-rc=0
$ PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-next2-pw/ms-playwright python3 -m playwright install chromium
pw-install-rc=0
$ PYTHONPATH=/tmp/oa-next2-pw/pylibs PLAYWRIGHT_BROWSERS_PATH=/tmp/oa-next2-pw/ms-playwright \
    python3 /tmp/oa-next2-browser-smoke.py
{
  "pages": {
    "main": {
      "http": 200, "title": "one-agent", "composer": true, "configButton": true,
      "focusWhenBothMissing": { "placeholder": "粘贴你的 API key", "testid": "api-key" },
      "focusWhenOnlyGatewayMissing": { "placeholder": "https://your-provider.example/v1", "testid": "gateway-base" },
      "wave3Entry": 200, "errors": []
    },
    "logs": {
      "http": 200, "title": "one agent · 日志台", "queryVisible": true,
      "api": [[200, "http://127.0.0.1:18846/api/logs/stats"], [200, "http://127.0.0.1:18846/api/logs/query"]],
      "tableHasAccessRow": true, "errors": []
    }
  },
  "errors": []
}
smoke-rc=0
smoke-process-rc=0
```

关键页 `/` 与 `/logs.html` 都是真打开、真点击、真接口（`/api/logs/*` 200），
console/pageerror 为空。bundle 新鲜度门也真跑：

```console
$ bash scripts/build-wave3-release.sh --check
bundle-check-rc=0
wave3 bundle fresh: /assets/wave3-app-Bv3O2v3X.js
```

## 7. 推送与自核

- 15 分钟内先推 checkpoint 分支（`push-rc=0`），随后用 `fix/oa-next2-20261222` 持续 checkpoint。
- 最终提交（含本报告与 marker）：
  `git push origin fix/oa-next2-20261222` → `push-rc=0`。
- 推送后 `git ls-remote --heads origin fix/oa-next2-20261222` 自核：远端头 = 本报告所在提交，
  ≠ 基线 `d54c601`；`git rev-list --count d54c601..HEAD` = 2（>0）。
- 只推本支；`beta`/`main` 未写；未部署。

## 8. 新问题节

1. **独立 PLAN 文件不存在**：按仓库既有约定改用 `oa-dedup-repush` 报告 §6 的
   PLAN（欠账）；已记录，不阻塞。
2. **日志台的客户端门槛与服务端不一致**：本地 `/api/logs/health` 明确
   `query_key_required:false`，但 `/logs.html` 不填 Log Key 点「查询」不会发请求；
   冒烟时填入非凭据的 `local-smoke` 占位值后才发起查询。未在本 lane 修（C5 范围外），
   入 PLAN 欠账。
3. **npm install-scripts 警告**：`npm ci` rc=0，但 esbuild/workerd 等 4 个包的
   postinstall 未被 allowlist 执行；本轮 typecheck、整树套件、wrangler、vite 门仍全 rc=0，
   记为环境观察项。
4. 本地 D1 初次无 `logs` 表导致 health 503；执行 `schema.sql` 后 200，已闭环。

## 9. 全流程节（资源 / 不存在怎么办 / 欠账入 PLAN）

| 资源 | 本租约实测 | 不存在/异常时怎么办 |
|---|---|---|
| `/work/one-agent` checkout | 存在、git 仓 | 缺失先查 insteadOf → 隔离 clone 验证 → 仍不通则 blocked 零写停 |
| broker rewrite | 已存在（GitHub→`code.stickland.top`） | 缺失先补 rewrite 再隔离 clone 验证；仍不通 blocked |
| 独立 PLAN 文件 | 不存在 | 用仓库既有「报告 PLAN（欠账）节」约定；记新问题，不伪造 |
| `node_modules` | 缺失 | `npm ci` rc=0（registry 可用） |
| Playwright + Chromium | 缺失 | 本 lane 自行装到 `/tmp/oa-next2-pw` rc=0；若 CDN 不可用则如实 UNKNOWN，不冒充 PASS |
| `wrangler dev` + 本地 D1 | 可用；`logs` 表缺失 | 执行 `schema.sql` 后 health 200 |
| `/tmp/oa-full-build` | 不存在 | 由整树套件 tsc emit 建立 |

**欠账入 PLAN**：日志台 Log Key 客户端门槛（§8.2）；`beta/main` 合并、部署、canary
（本 lane 明确不做，背压/canary UNKNOWN）。未整读大文件/整仓，均用 `rg` 定位后小段读。
