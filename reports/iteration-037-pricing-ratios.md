# 迭代 037 执行报告 — 定价与倍率 GAP-037

- 日期：2026-11-26
- 项目：newapi（Cloudflare Workers / D1）
- 对标上游：QuantumNous/new-api `185e1e5`
- 目标分支：`migration/colab-20261126`（要求起点 `5d934af`）
- 工作目录：`/work/newapi`（控制面路径 `/home/collin/newapi`）

## 1. 功能范围与上游对比

本轮实现 GAP-037 的完整定价运维链路：

| 能力 | 上游 new-api 185e1e5 | CF 版迭代前 | 本轮结果 |
| --- | --- | --- | --- |
| 公开倍率配置 | `GET /api/ratio_config`，受 `ExposeRatioEnabled` 控制 | 无 | 已实现，默认 403，开启后输出五张倍率 map |
| 可同步渠道列表 | `GET /api/ratio_sync/channels`（RootAuth） | 无 | 已实现，含官方预设与 models.dev 预设 |
| 拉取上游倍率 | `POST /api/ratio_sync/fetch`（RootAuth） | 无 | 已实现 differences / prices / test_results |
| 模型定价管理 | `/api/option/model_pricing` 的 GET/PATCH/issues/convert/preview | 仅手工 PUT 单张 map | 已实现完整快照、版本校验、问题检查、表达式转换与预览 |
| 缺失模型 | `GET /api/models/missing`（AdminAuth） | 无 | 已实现 |
| 分层表达式计费 | `billing_setting.billing_mode` + `billing_setting.billing_expr` | 无 | 已实现，严格禁用 `eval` |
| 违规扣费 | `service/violation_fee.go` + 统一计费入口 | 无 | 已实现，chat / responses / messages 最终失败路径均接入 |

## 2. 上游读取与 OSS 复用决策

### 2.1 上游读取

以 `/tmp/upstream-new-api`（185e1e5）为准读取并对照：

- `setting/ratio_setting/model_ratio.go`：模型倍率、补全倍率、固定价格、缓存倍率默认值。
- `controller/ratio_sync.go`：官方预设、models.dev、OpenRouter、差异与置信度规则。
- `relay/helper/price.go`、`service/text_quota.go`：ratio / price / 表达式三种结算语义。
- `service/violation_fee.go`、`relay/request_billing.go`：安全拒绝标记、退款后追加扣费、统一入口。
- `controller/relay.go`：错误规范化必须发生在重试判断之前。

### 2.2 复用与自研

| 依赖/方案 | 许可 | 决策 | 理由 |
| --- | --- | --- | --- |
| `jsep` | MIT | **采用**，源码固化在 `src/vendor/jsep.js` | 只做表达式解析，不执行代码；体积小、无网络/动态执行能力，适合 Worker |
| 自研递归求值器 | — | **自研** | 在 jsep AST 上实现白名单函数与数值语义，彻底禁用 `eval` / `Function` |
| `expr-eval` / `mathjs` | MIT/Apache | **拒绝** | 体积和依赖面明显更大；自带求值器仍需要审计动态语义，收益不足 |
| 上游 Go 规则 | — | **手工移植** | 差异置信度、预设 URL、违规标记、额度取整等属于业务规则，移植比引入第三方更可控 |

## 3. 实现内容

### 3.1 新增模块

- `src/billing_expr.js`：jsep AST + 自研求值器。
  - 支持 `tier(name, expr)`、`fixed(amount)`、`p` / `c` / `cc` / `cc12h` 等变量。
  - token 用量：表达式单位 `/1e6 * QUOTA_PER_DOLLAR`；任务用量：表达式单位 `* QUOTA_PER_DOLLAR`。
  - 四舍五入采用 half-away-from-zero，结果钳制到 int32 上限；非法表达式抛错后由调用方回退 ratio 计费。
- `src/vendor/jsep.js`：MIT 源码固化，仅做解析。
- `src/sha256.js`：定价版本指纹（Web Crypto 不可用场景的纯 JS 兜底）。
- `src/pricing_catalog_upstream.js`：由上游倍率表生成的可审计定价目录。
- `scripts/generate_pricing_catalog.py`：目录生成脚本，保证目录与上游默认值可复现。
- `src/model_pricing_admin.js`：
  - 快照 `entries/options/empty_version` 与看板兼容的 `data/defaults`。
  - 版本化 PATCH，版本不一致返回 409。
  - issues 检查、ratio → tier 表达式转换、预览（不落库）。
  - 缺失模型计算。
- `src/ratio_sync_gap037.js`：
  - 官方预设 `-100`、models.dev `-101`、OpenRouter 端点。
  - 上游 payload 规范化、有效定价优先级、差异/价格/test_results 构建。
  - URL 解析仅允许 http(s)，拒绝 userinfo 与非法协议。
- `src/violation_fee.js`：
  - 识别 `Failed check: SAFETY_CHECK_TYPE` 与 `Content violates usage guidelines`。
  - `$0.05` 默认费用、按分组倍率换算 quota、退款后追加扣费、写 “Violation fee charged” 日志。
  - `channels.used_quota` 采用 best-effort 更新，兼容缺少该列的旧 schema。

### 3.2 修改文件

- `src/index.js`
  - 新增路由：`/api/ratio_config`、`/api/ratio_sync/*`、`/api/option/model_pricing*`、`/api/models/missing`。
  - ratio_sync 使用 RootAuth，缺失模型使用 AdminAuth；旧 option 端点保持原权限。
  - `ExposeRatioEnabled` 与 `grok` 选项校验和持久化。
  - chat、responses、messages 的 transport / soft-error / 非 2xx 最终失败分支接入违规扣费。
  - chat 结算向 `computeQuota` 传递原始请求体，供表达式使用 request 字段。
- `src/model_pricing.js`
  - 加载 `billing_setting.billing_mode` / `billing_setting.billing_expr`。
  - `computeQuota` 优先走表达式计费；表达式无效时回退 ratio 计费，保持 relay 可用。
- `package.json`
  - 将 5 个 GAP-037 纯逻辑测试加入 `test:unit`。

### 3.3 表达式计费语义

- 表达式中的系数按“真实美元 / 100 万 token”解释。
- 示例：`tier("base", p * 3)` 对 1,000,000 prompt token：
  - 表达式单位 = 3,000,000
  - 结算 quota = 1,500,000（`3,000,000 / 1e6 * 500000`）
- `fixed(0.1)` 是固定 `$0.1`，按请求计费 50,000 quota。
- 分组倍率统一乘在最终 quota 上。

## 4. 安全设计

- **无动态执行**：不出现 `eval`、`new Function`；jsep 只产出 AST。
- **求值白名单**：未知函数、未知变量、非法 tier 结构直接失败并回退 ratio。
- **数值护栏**：模型数、倍率、模型价格、token、最终 quota 均有上限，避免 Infinity / int32 溢出。
- **SSRF 收敛**：同步源只允许 http(s)，拒绝 userinfo；响应 10MB 上限、请求超时与有限重试。
- **权限边界**：ratio_sync 为 RootAuth；model_pricing 版本冲突 409；ratio_config 默认关闭。
- **凭据**：未打印、未提交任何 token、密钥或凭据。

## 5. 验证结果

### 5.1 纯逻辑单测

| 测试 | 结果 |
| --- | --- |
| `tests/test_billing_expr_gap037.mjs` | 57/57 |
| `tests/test_violation_fee_gap037.mjs` | 18/18 |
| `tests/test_model_pricing_admin_gap037.mjs` | 21/21 |
| `tests/test_ratio_sync_gap037.mjs` | 30/30 |
| `tests/test_settlement_tiered_gap037.mjs` | 10/10 |
| 相关既有套件 `test_model_pricing` / `test_billing` / `test_pricing_sync` | 42/42、16/16、41/41 |

GAP-037 新增单测合计 **136/136**。

### 5.2 隔离运行时集成

隔离 worker：`127.0.0.1:8793`，独立 D1 `/tmp/wrf-037`，未占用 8787。

- 端点探针：**19/19** 通过。
  - ratio_config 默认 403、开启后五张 map、再次关闭 403。
  - ratio_sync channels 含 `-100/-101` 预设；fetch 返回 success/differences/prices；空源拒绝；未登录 401。
  - model_pricing 快照、preview、convert、版本化 PATCH、409、issues、reset、missing models。
- 计费探针：**8/8** 通过。
  - tiered 固定 `$0.1` 实际扣 50,000 quota。
  - CSAM 上游错误在退款后追扣 25,000 quota，并写入 “Violation fee charged” 日志。
- 追加 Anthropic/Responses 违规扣费探针：两者均只扣 25,000，无重复扣费。

### 5.3 全量回测

变基后（HEAD `5d934af`）在独立 D1 `/tmp/wrf-037-rebase` 与隔离端口 `8793` 重跑：

```bash
python3 tests/.backtest_037_tmp.py --mode local --base http://127.0.0.1:8793 --no-reseed
```

结果：**993/1003 passed**。

失败项与同步基线**完全一致**，无新增回归：

- 9 项 pxr：`previous_response_id` 原生透传、对象回显、链式计费、跨协议拒绝/无日志、协议化 soft error、未定价模型准入/计费。
- 1 项 gemini-stream：分片 `functionCall` 参数合并。

说明：仓库内 `tests/backtest.py:4108` 存在既有缺陷，引用了未定义的 `hdd`，直接运行会在该行 `NameError` 中断。为获得最终计数，仅在仓库 `tests/` 下临时放置补上缺失 `hdd` 取值的副本执行，跑完即删除；**仓库测试文件本身未修改**。该缺陷与 GAP-037 改动无关。

## 6. 变基、验证与限制

1. **变基过程**：原工作区位于旧基线且缺少 `.git`。本轮在 `/work/newapi` 初始化仓库、添加远端并检出 `migration/colab-20261126`（`5d934af`），将旧基线参考 diff 中**仅属于 GAP-037** 的 hunk 手工移植到当前 HEAD：`package.json` 测试入口、`src/index.js` 导入/路由/端点/计费接线、`src/model_pricing.js` 分层计费与 billing map 加载。参考 diff 随后删除，未提交。
2. **未引入回退**：逐 hunk 跳过删除 W10/B-BILL/GAP-030/GAP-038 的内容；保留 `safeQuota`（`src/billing/*`）、`UserCriticalRateLimit`、GAP-030 的 13 个 user 列与接线、GAP-038 的 `option_registry` / `request_policy` / `affinity_cache` / `passkey` 接线，以及 `schema.sql` / `scripts/migrate.py` 的 030a 内容。最终 `git diff` 的删除行审计仅包含 GAP-037 自身的旧签名与旧测试行。
3. **验证**：变基后 GAP-037 单测与相关既有套件全部通过（136/136 + 42/42、16/16、41/41）；隔离运行时全量回测 **993/1003**，失败集合与基线完全相同（9 pxr + 1 gemini-stream），零新增回归。
4. `npm run test:unit` 中 `tests/test_gap023_pat_wiring.mjs` 硬编码 `127.0.0.1:8787`；按约束未占用 8787，故该脚本无法在隔离端口运行。其之前的纯逻辑套件与 GAP-037 套件均已单独通过。
5. 回测测试文件 `hdd` 缺陷为既有问题，建议由测试维护方单独修复。
6. 违规扣费统一接入 chat / responses / messages；图片、音频、embeddings 等非安全拒绝常见路径未额外扩展，避免扩大改动面。

## 7. 结论

GAP-037 的端点、倍率目录、ratio_sync、缺失模型、分层表达式计费（无 `eval`）与违规扣费均已实现，并已完成向 `migration/colab-20261126` 当前 HEAD 的变基、单测与全量回测。全量回测保持基线 **993/1003**，失败集合与基线一致，无新增回归；改动仅包含 GAP-037 新模块、测试、报告与必要的 tracked 接线，未回退 W10/B-BILL/GAP-030/GAP-038。已按里程碑提交并推送至 `migration/colab-20261126`，未触碰 `main`，未打印或提交任何 token、密钥或凭据。

GAP-037-DONE