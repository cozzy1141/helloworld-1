# 一次性 nonce 领取：Kaggle/魔搭执行端安全领取 relay 配置

- 日期：2026-12-02
- 分支：`nonce-claim-20261202`（基线 `origin/main` = `93d7de8`）
- 范围：控制面 nonce 签发/领取端点 + Kaggle bootstrap 领取路径 + 测试。**未合 main、未部署、未重建 relay、未改 rootfix/sched/backends。**

## 1. 背景

三池 P0 已过。P1 全流程验证（REGISTER→真会话→杀实例迁移）卡在凭据交付：relay token
不能进 Kaggle dataset、kernel 代码、魔搭空间文件等外部持久面。P0 的临时法是把 token 放进
私有 dataset 附件传递，这仍是外部持久面。本刀改为：**bootstrap 只带短时单次 nonce，凭 nonce
向控制面领取 relay token 与执行端配置；token 只进 serve 子进程环境/内存，不落盘、不进日志。**

## 2. 设计

### 2.1 nonce 签发（`harness/claim.py`）

- `NonceStore`：状态目录下 `claim-nonces.json`（默认 `COLAB_LAB_STATE`/`~/.local/state/colab-lab`），
  文件与目录权限 0600/0700。
- **存储只留**：`sha256(nonce)`（作为记录键）、`backend`、`expires_at`、`used`。明文 nonce
  不回写、不可反推。
- 签发：`secrets.token_urlsafe(32)`（≈256 bit），TTL 默认 600s，硬上限 3600s、下限 1s。
- 并发：签发（CLI 进程）与领取（admin 进程）用 sibling `*.lock` 文件的 `fcntl.flock` 串行化，
  主文件 `tmp + os.replace` 原子替换。
- CLI（明文只回给签发者一次）：

  ```bash
  python3 -m harness.claim issue --backend kaggle --ttl 600   # stdout 只打印 nonce 明文
  python3 -m harness.claim pending                            # 未用未过期条数（诊断）
  ```

### 2.2 领取端点 `POST /v1/executor/claim`（`harness/admin_app.py`）

公开面（执行端无登录态），但 nonce 门控。请求/响应：

```jsonc
// 请求
{"nonce": "<一次性明文>", "backend": "kaggle"}
// 200 响应
{
  "relay_token": "<共享 relay token>",
  "tunnel": "wss://kaggle-relay.stickland.top/v1/tunnel/register",
  "backend": "kaggle",
  "lease_expires_at": 1790000000,
  "bridge_url": "https://<host>/dl/bridge/<sha256>",
  "bridge_sha256": "<64 hex>"
}
```

校验顺序与语义：

1. 报文边界/大小（`Content-Length`，≤64 KiB），非法 JSON → 统一 403。
2. 同 IP 失败封顶（见 2.4）。
3. 控制面未配置 relay token → 503（不烧 nonce、不计失败）。
4. `NonceStore.consume(nonce, backend)`：**常数时间**逐条 `hmac.compare_digest` 比对哈希；
   命中后校验未过期、未使用、backend 一致，**成功后立即置 `used=True` 作废（单次有效）**。
5. 任何校验失败统一 `403 {"error_code":"claim_denied"}`，不区分「不存在/过期/复用/backend 不符」，
   不给爆破者区分信号。

`tunnel` 解析：先查 `harness/relay-backends/<backend>.json` 与 `harness/executor-<backend>.json`
的 `tunnel` 字段，缺失则回退 `lease_config.relay_url`（默认 colab-relay）。`bridge_url`/`bridge_sha256`
沿用现有 `/dl/bridge/<sha>` 口径（`App.bridge_url` / `_refresh_bridge_sha()`）。`relay_token` 在
返回前重读 `--relay-token-file`，兼容运行期轮换。

### 2.3 作废

单次有效：`consume()` 在返回成功前把记录 `used=True` 并落盘；重复领取在同一把锁内读到
`used=True` 直接拒绝。backend 不符/过期**不**作废（可在窗口内用正确 backend 重试）。

### 2.4 限流

`CLAIM_MAX_FAILS=10 / CLAIM_FAIL_WINDOW_S=600`：同 IP 600s 内累计失败达 10 次即返回
`429 {"error_code":"rate_limited"}` + `Retry-After`。检查只读；失败才计数。表按窗口清理，防公网撑大。

### 2.5 审计

每次领取写一条 `executor_claim`：`backend`（非法入参记为 `<invalid>`）、`result`
（`ok` / `denied` / `rate_limited` / `not_configured`）、`ip`、`ts`。**绝不写 nonce 明文与 token**；
成功响应体只走 socket，不进访问日志/审计。

## 3. token 作用域结论

**relay 校验的是共享 token，不是 per-backend/per-executor token。** 证据（colab-lab 侧）：

- `harness/executor_lease.py:546`：`relay_token 是 bridge relay 的共享密钥（与 relay 的 RELAY_TOKEN 一致）`；
  `create()` 缺 `relay_token` 直接 `relay_token_missing`（873 行附近）。
- `build_bootstrap()` 把同一 `relay_token` 渲染进 `BRIDGE_TOKEN`；`colab_templates.py:582`
  `env["BRIDGE_TOKEN"] = RELAY_TOKEN`；`test_admin_lease_routes.py` 断言 `BRIDGE_TOKEN` 必须是
  relay 共享密钥。
- 各 backend 的 `token_file`（如 `~/.config/bridge/kaggle.token`）只是同值写入位置，relay 不按 backend 区分。

因此本刀 **claim 返回共享 token**；响应带 `backend` 仅用于绑定 nonce 与选择隧道。
per-executor token（relay 侧按 backend 校验不同密钥）改动面在 relay 容器与 bridge 二进制，
不在本刀范围，登记为后续项。

## 4. Bootstrap 领取（`kaggle/bootstrap.py`，取自 `origin/kaggle-p0-20261202`）

来源优先级：

1. **nonce 领取（P1 默认）**：`BRIDGE_CLAIM_URL` + `BRIDGE_CLAIM_NONCE`（可加
   `BRIDGE_CLAIM_BACKEND`，默认 `kaggle`）→ `claim_config()` 领取后 `_apply_claim()` 覆盖
   `RELAY_URL`/`BRIDGE_URL`/`BRIDGE_SHA256`/`CLAIM_LEASE_EXPIRES_AT`，再启动 serve。
2. **env 注入**：`BRIDGE_RELAY_TOKEN`（领取后注入/手填都走这里）。
3. **私有 dataset 附件（P0 法，默认关闭）**：仅 `BRIDGE_ALLOW_DATASET_TOKEN=1` 才读磁盘路径。

`claim_config(url, nonce, backend)` 是**可复用函数**（标准库 urllib，单文件无依赖）；失败抛
`ClaimError`，消息只含状态码/异常类型，不含 nonce/token。领取失败 **fail-closed**：`main()`
捕获后 `fail()` 退出，错误行不含秘密；不回退到 dataset。

**dataset 路径默认关闭的理由**：它是 P0 的持久面传递法，正是本刀要消灭的泄露面；默认关闭可
防止回归时无意识又把 token 落到外部持久面。需要时显式 opt-in，并在报告中留痕。

token 只进 serve 子进程环境 `BRIDGE_TOKEN`（`start_bridge` 前 `env.pop(BRIDGE_RELAY_TOKEN)`，
不让 dataset/父进程变量漏给孙进程）；不写文件、不进 argv、不打印。

## 5. 魔搭复用片段（本刀不改魔搭探针脚本）

魔搭 docker 空间 `server.py` 直接复用同一领取语义（伪代码/可直接落地的标准库片段）：

```python
import json, os, urllib.request, urllib.error

def claim_config(url: str, nonce: str, backend: str, timeout: int = 20) -> dict:
    body = json.dumps({"nonce": nonce, "backend": backend}).encode()
    req = urllib.request.Request(
        url, data=body, method="POST",
        headers={"Content-Type": "application/json", "User-Agent": "bridge-executor/2.0"},
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            doc = json.loads(resp.read(65536))
    except urllib.error.HTTPError as exc:
        raise RuntimeError("claim HTTP %s" % exc.code)          # 不含 nonce/token
    except Exception as exc:  # noqa: BLE001
        raise RuntimeError("claim 连接失败: %s" % type(exc).__name__)
    if not isinstance(doc, dict) or not doc.get("relay_token"):
        raise RuntimeError("claim 响应缺少 relay_token")
    return doc

# 在启动 bridge serve 前：
cfg = claim_config(os.environ["BRIDGE_CLAIM_URL"],
                   os.environ["BRIDGE_CLAIM_NONCE"],
                   os.environ.get("BRIDGE_CLAIM_BACKEND", "modelscope"))
env = os.environ.copy()
env.pop("BRIDGE_CLAIM_NONCE", None)
env["BRIDGE_TOKEN"] = cfg["relay_token"]                       # 只进子进程环境
env["BRIDGE_LEASE_EXPIRES_AT"] = str(int(cfg.get("lease_expires_at") or 0))
subprocess.Popen(["/usr/local/bin/bridge", "serve",
                  "-connect", cfg.get("tunnel") or "wss://colab-relay.stickland.top/v1/tunnel/register",
                  "-name", "modelscope"], env=env)              # token 不落盘、不进 argv/日志
```

`backend=modelscope` 的隧道：在控制面放 `harness/executor-modelscope.json`（`{"tunnel": ...}`）
即可让 claim 自动返回对应隧道；否则回退默认 relay。

## 6. 测试

- 基线（打改动前，`origin/main` 工作树）：`25 failed, 893 passed`（288s）。失败集全部为环境/依赖类
  （缺 `mcp_server_colab_exec`/`google_auth_oauthlib`、`test_config` 干净环境断言、`test_env_report`
  主机字段断言等），与本刀无关。
- 新增 `tests/test_claim.py`（26 项，全绿）：签发→领取成功、重复领取被拒、过期被拒、backend 不符被拒、
  backend 不符不作废可重试、限流触发、审计/存储不含 nonce 明文与 token、存储 0600 且只留哈希、
  CLI `python3 -m harness.claim issue` 往返、bootstrap `claim_config` 解析 / HTTP 失败 fail-closed /
  不回落 dataset / `_apply_claim` 覆盖全局。
- 同步更新 `tests/test_admin_app.py::RoutesTableTest`：路由数 48→49，公开路由集合加入
  `POST /v1/executor/claim`。
- 改动后全量：见下方「全量结果」。失败集须与基线一致。

全量结果（改动后）：`25 failed, 919 passed`（294s）。失败集与基线**逐条一致**（`diff` 为空；
893+26=919，新增 26 项即 `test_claim.py`）。

## 7. P1 验证使用手册

1. **签发 nonce**（控制面）：
   ```bash
   NONCE=$(python3 -m harness.claim --state-dir "$COLAB_LAB_STATE" issue --backend kaggle --ttl 600)
   # 或默认状态目录：python3 -m harness.claim issue --backend kaggle --ttl 600
   ```
2. **推送 kernel/空间**：把 `kaggle/bootstrap.py` 作为 script kernel 的 `script.py`；nonce 经
   Kaggle Secrets/环境变量注入（**不要**把 nonce 写进公开 dataset/kernel 元数据），并设置
   - `BRIDGE_CLAIM_URL=https://<控制面公开地址>/v1/executor/claim`
   - `BRIDGE_CLAIM_NONCE=$NONCE`
   - `BRIDGE_CLAIM_BACKEND=kaggle`
   - （可选）`BRIDGE_NAME`、`BRIDGE_ROOTS` 等既有配置
3. **领取**：bootstrap 启动即 `POST /v1/executor/claim`，成功打印 `__KAGGLE_TOKEN__ source=claim len=N`
   （仅长度），随后 `__BRIDGE_STATE__`、`__BRIDGE_PID__`、`__BRIDGE_LEASE__`。
4. **REGISTER**：`bridge serve -connect <tunnel>` 自行拨号注册到 relay；控制面/relay 侧确认
   `reverse: connected`。nonce 已被单次消费，无法重放。
5. **失败排查**：领取失败打印 `__KAGGLE_ERROR__ claim 失败：claim HTTP 403`（不含秘密）；核对 nonce 是否
   过期/已用/backend 是否一致、控制面是否配置 relay token。`429` 表示同 IP 失败过多，10 分钟后重试。

## 8. 残留风险与后续项

**风险**

- 共享 relay token：任一 nonce 领取者拿到的都是同一 token，泄露面等同于 relay 共享密钥。缓解：nonce
  短时（默认 10min）、单次、绑定 backend、按 IP 限失败；token 只在 serve 子进程环境。
- nonce 经 Kaggle Secrets/环境变量注入的通道若被镜像/日志采集，仍有短窗泄露风险；依赖平台 secrets 的
  隔离性，且 nonce 单次短时。
- 公开端点按 IP 限失败可被分布式绕过；nonce 为 256bit 随机 + 单次，爆破不可行，限流主要防噪。

**后续项**

- **per-executor / per-backend token**：relay 侧按 backend 校验不同密钥，需改 relay 容器与 bridge 二进制，
  届时 claim 可按 backend 返回对应 `token_file` 内容（本次已确认当前为共享 token）。
- 领取成功回执/使用追踪（`used` 记录保留到过期后 prune；可加 Prometheus/审计聚合）。
- `tunnel` 的 `backend→配置` 目前走仓库内 JSON 文件；若配置移到 sched/backends 生成逻辑，需同步解析路径
  （本刀未动 sched/backends）。
- 魔搭探针脚本接入 claim（本刀只给片段，未改探针脚本）。
- `harness/admin_ui.html` 可加「签发 nonce」按钮（本次仅 CLI，避免扩大公开面）。
