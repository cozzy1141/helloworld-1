# 测试计划：免费号 T4 能不能用，以及三个工具各自卡在哪

原则：**先分层，再横评。** 免费号失败的原因有五个完全不同的层次，混在一起讨论就会得出"XX 工具不支持免费号"这种错结论。

```
L0 账号档位     免费号 / Pro / Pro+        —— 决定有没有 L4、A100、高内存、TPU
L1 认证         有没有 token、scope 对不对  —— 决定 "401 / SCOPE_MISSING"
L2 权限/资格    该加速器是否向该档位开放     —— 决定 "NOT_ENTITLED"（L4 免费号必失败）
L3 配额         此刻能不能分到               —— 决定 "QUOTA_EXCEEDED"（会随时间恢复）
L4 协议         分配成功后能不能落 kernel    —— 决定工具自身实现质量
```

`harness/probe_assign.py` 就是用来把 L1–L3 分离出来的；L4 只能靠工具自己跑通。

## 判定矩阵

每个工具都按同一组维度填，**只有拿到实测证据才写 ✅/❌**，没测就写 `未测`。

| 维度 | 观测方式 | pass 标准 |
|---|---|---|
| 认证摩擦 | 从零到有 token 要几步 | 记录步数：只需浏览器点一下 / 要装 gcloud / 要建 GCP 项目 |
| 免费 T4 分配 | `probe_assign.py --allocate --accelerator T4` 或工具自身分配 | 拿到 endpoint + proxy，且 `env_report` 的 `gpu_name` 非空 |
| 免费 L4/A100 | 同上传 `--accelerator L4` | **预期失败**；失败信息必须是 `NOT_ENTITLED` 而不是崩溃/超时 |
| 多 runtime | 连续分配第二个 | 免费号预期 `TOO_MANY`；工具必须能干净 teardown 后重来 |
| 执行 | 跑 `bench_matmul.py --quick` | 退出码 0 且拿到 TFLOP/s 数字 |
| 文件传输 | 上传 ~50 MB、下载回来校验 md5 | 无截断；记录耗时与方式（chunk / base64 / Drive） |
| 断线存活 | 执行中杀掉客户端，等 2 分钟再 attach | 记录：任务还在跑吗？日志还在吗？（这是三工具差异最大的一维） |
| 干净退出 | 结束操作 | 账号上不留 runtime（否则免费号被自己锁死） |

## 候选工具与各自的前置条件

### A. mcp-server-colab-exec（Python, MCP）

```bash
uvx mcp-server-colab-exec        # 首次会开浏览器授权
python3 harness/probe_assign.py  # 复用它的 token 缓存：~/.config/colab-exec/token.json
```

- 前置：Python 3.10+、一个 Google 账号、能开浏览器。
- 已知设计：一次调用 = 分配 + 执行 + 释放，无持久化。
- 关注点：**每次调用都重新分配**，在免费号配额吃紧时更容易撞 `QUOTA_EXCEEDED`。连跑 3 次记录失败率。

### B. Replicant（Rust, MCP）

```bash
cargo build --release
./target/release/replicant-mcp-client runtime_check
```

- 前置：Rust toolchain + **自己的 GCP OAuth client（Drive scope）**。
- 已知限制（作者自述）：免费档一次只能一个 runtime；`runtime_push` 走 base64 过 kernel stdout，>几 MB 必挂；`exec_cancel` 不真打断 kernel。
- 关注点：验证"会话持久化在 Drive"在免费号上到底能不能跨 runtime 恢复。

### C. colabctl（Python 3.12+, 默认调官方 CLI）

```bash
uv tool install "colabctl[cli,sdk]"
colabctl auth status
colabctl run harness/bench_matmul.py --gpu T4
```

- 前置：Python **3.12+**（本机 3.11 装不上，`pip index` 只能看到 0.3.5）、gcloud ADC + `colaboratory` scope。
- 已知事实：作者的 live 验证全在 **Colab Pro** 账号；`spend.py` 在拿不到 compute-unit 信息时（免费号必然如此）直接放行，不阻塞也不保证。
- 关注点：这是唯一"默认链路合规"的选项（调 Google 官方 CLI）。若它在免费号跑通，它的合规优势就有实际价值。

### D. 对照组：官方 `google-colab-cli`

```bash
uv tool install google-colab-cli
colab new --gpu T4 && colab exec -f harness/bench_matmul.py && colab stop
```

不放对照组，就看不出 A/B/C 加的价值是"能力"还是"换个写法"。**官方能做的，A/B/C 做不到的部分才是它们的存在理由。**

## 执行顺序（省配额）

免费号配额宝贵，按"信息量/成本"排序：

1. 本地静态验证：`env_report.py --skip-net`（CPU 上跑通脚本自身，0 成本）。
2. `probe_assign.py --list-only`（只读，0 runtime）。
3. 官方 CLI 跑一次 `env_report` + `bench_matmul --quick`（1 个 runtime，拿到锚点）。
4. 依次跑 A / B / C，每个都先 `probe_assign.py --list-only` 确认账号干净。
5. 每个工具跑满 3 次、跨 2 个时段，才算"支持免费号"。

## 结果记录

每次运行复制 `results/TEMPLATE.md` → `results/YYYYMMDD-HHMM-<tool>.md`，附上对应 JSON 的相对路径。
跨时段结果进 `results/SUMMARY.md`（由人汇总，不要自动化猜）。
