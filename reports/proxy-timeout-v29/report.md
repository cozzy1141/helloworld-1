# v29 · /api/proxy TTFB 超时 + 客户端断连取消 · 回测报告

- 分支：`feat/proxy-timeout-cancel-20261118`
- 日期：2026-11-18
- 范围：`src/index.js` 的 `handleProxy` 生命周期；不改前端产物、依赖、路由语义。
- 环境：Node v24.22.3 / wrangler 4.162.0 / Python 3.11.2 / Cloudflare Workers 本地 workerd。

## 1. 改动

| 行为 | 改动前 | 改动后 |
|---|---|---|
| 上游迟迟不回响应头 | 无超时，可能悬挂到平台上限 | `PROXY_TTFB_TIMEOUT_MS`（默认 30s，夹取 1s–120s）→ 504 |
| 客户端点停止/关页 | 不通知上游，Worker 继续等 | `request.signal` 桥接到上游 `AbortController` → 499 |
| 响应头已到、body 很慢 | 正常流式 | 计时器立即清除，body 不受墙钟限制（回归验证通过） |
| 错误分类 | 全部 502 | 504 超时 / 499 客户端断 / 502 网络错误，日志分级 |
| 重试 | 无 | 仍无（由前端 `__piRetryCfg` 统一负责，避免双层放大） |

## 2. 强制回测（全部通过）

```bash
cp src/index.js /tmp/oa-index.mjs && node --check /tmp/oa-index.mjs
npx wrangler deploy --dry-run --outdir /tmp/dryrun-v29-final
python3 tests/proxy_timeout_backtest.py --src src/index.js
# 原有 12 套回测（CI 11 套 + deploy 45/45）
python3 tests/hook_backtest.py --js public/assets/index-104b65a7f1.js --out /tmp/f-hook
python3 tests/ext_conflict_backtest.py --js public/assets/index-104b65a7f1.js --out /tmp/f-ext
python3 tests/delivery_check_backtest.py --js public/assets/index-104b65a7f1.js --out /tmp/f-delivery
python3 tests/longtask_visible_backtest.py --js public/assets/index-104b65a7f1.js --out /tmp/f-longtask
python3 tests/compact_backtest.py --js public/assets/index-104b65a7f1.js
python3 tests/multisession_backtest.py --js public/assets/index-104b65a7f1.js
python3 tests/subagent_backtest.py --js public/assets/index-104b65a7f1.js
python3 tests/cache_backtest.py --js public/assets/index-104b65a7f1.js
python3 tests/multisession_ui_v27_backtest.py --js public/assets/index-104b65a7f1.js
python3 tests/catalog_resilience_v28_backtest.py --js public/assets/index-104b65a7f1.js
python3 tests/todo_v28_backtest.py --js public/assets/index-104b65a7f1.js
python3 tests/deploy_backtest.py --js public/assets/index-104b65a7f1.js --worker src/index.js --out /tmp/f-deploy
```

结果：

| 检查 | 结果 |
|---|---|
| `node --check` | PASS |
| `wrangler deploy --dry-run` | PASS（31 files / 123.89 KiB） |
| **新增 proxy 回测** | **32/32 + 7 项静态校验 PASS** |
| hook | 14/14 PASS |
| ext-conflict | 11/11 PASS |
| delivery-check | 10/10 PASS |
| longtask-visible | 7/7 PASS |
| compact | 21/21 PASS |
| multisession | 15/15 PASS |
| subagent | 21/21 PASS |
| cache | 9/9 + 4 静态 PASS |
| multisession-ui v27 | 23/23 PASS |
| catalog v28 | 11/11 + 7 静态 PASS |
| todo v28 | 30/30 + 14 静态 PASS |
| deploy | 45/45 PASS |

新增回测覆盖：正常透传、上游卡住 1s→504、客户端 60ms 断连→499、预中止、
响应头后慢 body 仍读完、网络错误只请求 1 次、配置缺省/非法/上下限夹取。

## 3. 端到端对比（真实 HTTP）

### 改动前（线上 `https://agent.stickland.top`）

| 场景 | 结果 |
|---|---|
| `POST /api/proxy` → example.com | 200，0.097s |
| → httpbin delay/5 | **200，5.95s**（无 TTFB 上限） |
| → httpbin drip 3s | 200，TTFB 0.05s / 总 3.87s（body 流式） |
| → moxuna chat/completions 无 Key | 401 原样透传（1.07s） |
| → 127.0.0.1 | 400 SSRF 拦截 |
| 非法 JSON | 400 |

### 改动后（本地 workerd，`PROXY_TTFB_TIMEOUT_MS=1000`）

| 场景 | 结果 |
|---|---|
| → httpbin delay/5 | **504，1.98s**；日志 `upstream ttfb timeout, timeout_ms=1000` |
| → example.com | 200，1.09s（冷启动） |
| → httpbin drip 3s | 200，TTFB 0.73s / 总 3.71s（**未缓冲**） |
| 5 并发 → delay/1 | 5×200，1.85–1.92s，5 个独立 trace |
| → 不存在域名 | 502，0.11s |
| >2MB body | 413 |
| 跨源 Origin | 403 |

### 改动后默认 30s（本地 workerd，不设 var）

| 场景 | 结果 |
|---|---|
| → httpbin delay/5 | **200，6.14s**（慢上游不被误杀） |

### 客户端断连（诚实标注）

- 单测：60ms abort → 61ms 返回 499，上游 signal 被 abort。
- 本地 workerd + `curl -m 0.4`：worker 未在 0.4s 收到 `request.signal` abort，
  最终按 1s TTFB 超时返回 504。说明 **workerd dev 不模拟客户端断连**；
  线上是否触发 499 需部署后观察日志（`msg=client aborted, status=499`）。
  本轮不把该分支宣称为已线上验证。

## 4. 模型 API 场景（受密钥缺失阻塞）

`$MOX_API_KEY` 未注入（长度 0），直接请求与经 `/api/proxy` 请求均返回
`401 Invalid token`。因此以下场景**未能验证**，不编造结果：
基础对话、多轮流式拼接、function calling、长上下文压缩、429 退避、
usage/成本核对、多步任务端到端、会话恢复。

已完成的真实证据：端点可达（401 于 0.4–1.1s）、代理 401 透传、并发隔离、
TTFB/断连/异常边界。
