# Foresight 远程 MCP 接入执行端框架（2026-12-14）

**结论先说**

1. **框架接入已完成，离线全绿**：Foresight 的远程 MCP 现在是一个真正的 `mcp` 单元
   （`trading.foresight/mcp`），有 manifest、独立 `foresight` profile、UI 勾选/导入路径，
   并附带一个只依赖标准库的 **stdio↔HTTP 代理**；未授权时只降级本单元，不阻塞 bootstrap。
2. **在线验收卡在 OAuth 人工授权**，没有绕过：匿名请求 `POST /mcp` 仍返回 `401 invalid_token`；
   本 lane 未登录、未建 token、未读取任何凭据文件。`tools/list` 与 V4B5nKIx 回测要等主会话
   在云端浏览器完成一次授权（步骤见 §5），之后由本 lane 续跑或开后续 lane。
3. **还差一段控制面 broker 适配**（不是本 lane 能单独完成）：现有 API relay 会丢弃
   `Mcp-Session-Id` / `MCP-Protocol-Version` 请求头，MCP 会话会断；需把这两个头加入转发
   白名单（或给 MCP 条目专用通道），并把 refresh token 的续期放进 broker。

标记：`FORESIGHT-MCP-EXECUTOR-BLOCKED-OAUTH`（待批准；批准后可按 §6 续跑）。

---

## 1. 落地改动

| 文件 | 改动 |
|---|---|
| `harness/executor/manifests/mcp/foresight/server.json` | 新增单元：`trading.foresight/mcp@0.1.0`，`remotes=[{type:streamable-http,url:https://foresight.trading/mcp}]`，`packages=[]`；`enabled:false` + `enabled_when:explicit`（默认不装）；`bootstrap_fatal:false`；`auth` 记录 OAuth 元数据（issuer / resource_metadata / PKCE S256 / DCR / `client_auth:none` / scope `foresight:agent` / `holder:control-plane-broker` / `lease_form:capability`）；`proxy` 声明 stdio 代理 |
| `harness/colab_templates.py` | `install_mcp_unit` 远程分支：写注册文件时带 `auth`（无凭据取值）与 `stdio_proxy`；新增 `_mcp_proxy_registration()`，把代理源码落到 `<state>/bin/`（0700），源码随 bootstrap 嵌入，不在租约上下载；缺源码只记 `proxy-source-missing`，单元仍 `configured` |
| `harness/foresight_mcp_proxy.py` | 新增：stdio JSON-RPC ↔ Streamable HTTP 转发；`--probe`（initialize + `tools/list`）与 `--call TOOL --args JSON`；支持 broker capability 与内存 access token 两种模式，401 结构化报错且不回显请求头 |
| `harness/executor_lease.py` | bootstrap 渲染值新增 `MCP_PROXY_SOURCES`（代理源码文本），租约无需仓库 checkout |
| `harness/executor_loader.py` | `load_mcp_server_manifest` 保留 `auth` / `proxy` 元数据（仍走 `assert_no_credentials`，拒绝任何 `value/default` 等凭据字段） |
| `executor.yaml` | 新增 `foresight` profile：`pi` + `pi-acp-pkg` + `mcp: mcp/foresight/server.json`（`enabled:true`）；默认 profile 不变 |
| `tests/test_foresight_mcp_executor_20261214.py` | 10 个离线用例：manifest/profile、无凭据注册、代理落盘 0700、缺源码降级、单元失败不 fatal、bootstrap 嵌入、broker 探针、直连探针、无凭据 fail-closed、stdio 转发（含 SSE 与通知静默） |

**凭据边界**：manifest 与注册文件只出现 header **名**、URL、OAuth 元数据；不出现 token、
`Bearer` 值、`cba_` capability 值。租约侧环境变量只有
`FORESIGHT_MCP_BROKER_URL` / `FORESIGHT_MCP_CAPABILITY`。访问 token 的刷新与注入归控制面。

---

## 2. 离线验收证据（可复跑）

渲染真实 bootstrap（profile=`foresight`），用真实 `install_mcp_unit` 执行，得到：

```text
__EXECUTOR_UNITS__ {"profile": "foresight", "units": [
  {"name":"pi","kind":"agent","status":"cached","version":"1.8.0","required":true},
  {"name":"pi-acp-pkg","kind":"artifact","status":"ok","version":"1","required":true},
  {"name":"trading.foresight/mcp","kind":"mcp","installer":"mcp",
   "status":"ok","version":"0.1.0","required":false}
]}
__EXECUTOR_PROFILE__ foresight
```

注册文件（`<state>/mcp/trading.foresight_mcp.json`）关键字段：

```json
{
  "transport": "remote",
  "remotes": [{"type": "streamable-http", "url": "https://foresight.trading/mcp"}],
  "auth_mode": "broker-capability",
  "auth": {"holder": "control-plane-broker", "lease_form": "capability",
           "pkce": "S256", "registration": "dcr", "scopes": ["foresight:agent"]},
  "stdio_proxy": {"transport": "stdio", "command": ["python3", ".../bin/foresight_mcp_proxy.py"],
                  "env_names": ["FORESIGHT_MCP_BROKER_URL", "FORESIGHT_MCP_CAPABILITY"]}
}
```

代理：

```bash
# 无凭据：网络请求前 fail-closed（rc=3）
python3 harness/foresight_mcp_proxy.py --probe
# {"ok": false, "error": "缺少凭据：设置 FORESIGHT_MCP_CAPABILITY ..."}

# 对真实端点用无效 token 验证 401 路径（不是登录）
FORESIGHT_MCP_URL=https://foresight.trading/mcp FORESIGHT_ACCESS_TOKEN=invalid-probe \
  python3 harness/foresight_mcp_proxy.py --probe
# {"ok": false, "error": "上游 HTTP 401（OAuth 未授权/token 过期：先完成浏览器 consent...）"}
```

测试：

```bash
python3 -m pytest tests/test_foresight_mcp_executor_20261214.py -q          # 10 passed
python3 -m pytest tests/test_executor_units_phase5_20261212.py \
  tests/test_executor_loader_phase1_20261212.py \
  tests/test_executor_yaml_packaging_20261212.py -q                          # 34 passed
python3 -m pytest tests/test_executor_lease.py tests/test_executor_runtime_config_20261214.py \
  tests/test_bootstrap_credstage.py tests/test_codex_bootstrap_install_20261209.py -q  # 203 passed
```

---

## 3. 在线验收：卡在哪

匿名探测（2026-12-14，未带任何凭据）：

```text
POST https://foresight.trading/mcp  -> 401
WWW-Authenticate: Bearer resource_metadata="https://foresight.trading/.well-known/oauth-protected-resource/mcp", scope="foresight:agent"
{"error":"invalid_token"}

GET /.well-known/oauth-protected-resource/mcp
  -> resource=https://foresight.trading/mcp, scopes=["foresight:agent"]

GET /.well-known/oauth-authorization-server
  -> issuer=https://foresight.trading
     authorize/token/register/revoke 端点齐全
     grant_types=[authorization_code, refresh_token]，PKCE=S256
     token_endpoint_auth_methods_supported=["none"]，DCR 可用
```

所以：**`tools/list` 不是代码问题，是账号授权问题。** 没有 access token 就不可能通过 401。

---

## 4. UI 勾选路径（现在可用，两步）

1. 在 Bridge 执行端安装页导入 manifest（一次即可）：
   `https://raw.githubusercontent.com/stickland1101/colab-lab/beta/harness/executor/manifests/mcp/foresight/server.json`
   （分支未合入前用 `fix/foresight-mcp-executor-20261214` 替换 `beta`）。
2. 勾选 `trading.foresight/mcp`，或直接选 `foresight` profile，保存运行时配置。

说明：dash 的内置 catalog 还没有这一项，因此**未导入前**该单元会带一个
`overlay 里找不到该 manifest，按镜像默认解析` 的提示标签，但复选框仍可勾、保存后租约能加载
（§2 已证明镜像内解析正常）。要把提示也消掉，可在 Bridge 的 `defaultExecutorCatalog()`
补一行内置项；这是独立于本 lane 的小改动，未在本分支夹带。

---

## 5. 需要主会话在云端浏览器完成的批准（本 lane 不做）

一次做完，顺序如下：

1. **登录**：云端浏览器打开 `https://foresight.trading/`，用
   `kobayashi-muse-6807@muse.ai` 登录（口令在主会话 Secure Vault；不要发到本 lane）。
2. **绑定标签页**：打开 `https://foresight.trading/app/`，点右下角 AI agent 徽标 →
   **Connect**，让这个浏览器标签页保持打开/已连接（研究结论：Web 触发必须有该标签页；
   MCP 触发是否完全不需要标签页尚未实测，先保持连接最稳）。
3. **MCP consent**：在任意 MCP 客户端（或 Foresight 的 connector 页面）添加
   `https://foresight.trading/mcp`，浏览器完成 OAuth 授权，确认 scope 为
   **`foresight:agent`**；如出现 `foresight:library` 可不勾（脚本默认留本机）。
4. **凭据落点**：把拿到的 `refresh_token` 放进 Secure Vault（命名建议
   `foresight-mcp-refresh`），**不要**贴进聊天、配置、commit 或租约。
5. **告知本 lane**：只回“已授权 + broker 入口/capability 怎么取”，不要回 token 明文。

> 条款提醒：走 MCP 时脚本内容会经 `foresight.trading/mcp` 中转，第三方 Pine 源码不得
> 二次分发；本次只用自有策略 V4B5nKIx。自动化按 1 并发、每轮 ≤5 条，等同人类节奏。

---

## 6. 批准后的续跑步骤（后续 lane）

前置：控制面 broker 增加 `foresight-mcp` 条目（`base=https://foresight.trading`，
固定路径 `/mcp`，注入 `Authorization: Bearer {secret}`，secret 来自 Vault 的短期 access
token，refresh 由 broker 负责），并在 `apiForwardedHeaders` 放行
`Mcp-Session-Id`、`MCP-Protocol-Version`（当前会被丢弃，MCP 会话会断）。

```bash
# 1) 租约内：代理探针 -> tools/list
export FORESIGHT_MCP_BROKER_URL=http://127.0.0.1:<broker-port>/v1/api/foresight-mcp/mcp
export FORESIGHT_MCP_CAPABILITY=cba_...
python3 "$EXECUTOR_STATE_DIR/bin/foresight_mcp_proxy.py" --probe | tee /tmp/foresight-tools.json

# 2) 按 tools/list 的实际工具名跑 V4B5nKIx（OKX BTCUSDT 4h）
python3 "$EXECUTOR_STATE_DIR/bin/foresight_mcp_proxy.py" \
  --call <backtest-tool> --args '{"strategy_id":"V4B5nKIx","exchange":"OKX","symbol":"BTCUSDT","timeframe":"4h"}'

# 3) 取结果：优先 structuredContent；没有就解析 content[].text 的 JSON
```

**回测验收口径（硬）**

- 策略 `V4B5nKIx`，OKX `BTCUSDT` 4h；
- 人工复测基准：**PF 1.87 / 收益 +40.87% / 121 笔**；
- MCP 结果须给出结构化 `trades / profit_factor / net_profit_pct`（或可换算字段），
  与基准逐项对照；允许差异，但需在报告里写清差异来源（手续费、滑点、数据区间、
  指标定义），不能只说“接近”。

---

## 7. 风险与未完成项

- **未完成**：真实 `tools/list`、V4B5nKIx MCP 回测、与人工结果的数值对照——全部 gated on §5。
- **broker 缺口**：请求头白名单（见上）与 refresh 续期；不做这两点，即使有 token，
  MCP 会话也可能在第二次请求断掉。
- **UI 缺口**：dash 内置 catalog 未含本单元，未导入 overlay 时显示提示标签（可勾、可跑）。
- **条款/合规**：脚本经第三方 MCP 中转；自动化频次限制；新账号不建议。
- 分支只 push、不合入、不部署；merge 目标 `beta` 由主会话执行。

---

## 8. 复现清单

```bash
# 离线全量
python3 -m pytest tests/test_foresight_mcp_executor_20261214.py \
  tests/test_executor_units_phase5_20261212.py \
  tests/test_executor_loader_phase1_20261212.py \
  tests/test_executor_yaml_packaging_20261212.py \
  tests/test_executor_lease.py tests/test_executor_runtime_config_20261214.py -q

# 单元证据（profile=foresight，真实 install_mcp_unit）
#   见 §2；脚本片段：build_bootstrap -> split assert_cpu -> exec -> loader.install(...)

# 真实端点 401（不登录）
curl -sS -i -X POST https://foresight.trading/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}' | head -20
```
