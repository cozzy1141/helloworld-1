# 免费号 T4 实测基线 — 2026-11-20

账号：`cozzy1146@gmail.com`（免费档）· 授权 scope 仅 `auth/colaboratory` + `profile` + `email` · **未创建任何 GCP 项目**
客户端：`mcp-server-colab-exec` 0.x（复用 Colab VS Code 扩展的公开 OAuth client）
执行端：一台无 GPU 的 ECS（Python 3.11.2 / 1.8 GB RAM）→ 全流程远端驱动

## 结论先行

| 问题 | 实测答案 |
|---|---|
| 免费号能不能用这套 internal API 拿 T4 | **能**，连续 4 次分配全部成功，无一次 `GPU quota exceeded` |
| 需要自建 GCP 项目 / OAuth client 吗 | **不需要**（只用 colaboratory scope） |
| L4 在免费号上什么表现 | HTTP **400 + 通用 HTML 错误页**，响应体里**没有任何** entitlement/quota 关键词 |
| 同时占两个 runtime | HTTP **412 Precondition Failed**（同样是通用 HTML 页） |
| `/tun/m/*` 挂在哪个域 | 只在 `colab.research.google.com`；`colab.pa.googleapis.com` 返回 **404** |
| 分配→执行→释放一轮耗时 | **13–20 s**（含 GPU 排队、kernel 启动、代码执行） |

## 环境证据（`env_report.remote.json`）

```
host          e2cb4985f558   x86_64, 2 vCPU, 12975 MiB RAM, cgroup None
python        3.13.16        torch 2.14.1+cu130
gpu           Tesla T4      cuda 13.0      （nvidia-smi 与 torch 双源一致）
runtime       /content 可写 · sudo=True · nvcc=True
network       出站 ~0.33 MiB/s（小文件测量，含 TLS/首包开销，仅作数量级参考）
verdict       usable=True
```

四次分配的 endpoint 落在四个不同区域，说明免费号是被调度到全局池里的空闲 T4：

```
gpu-t4-s-ass1c1-2nniwmmdzaamx   asia-southeast1
gpu-t4-s-usw4b1-1ub5gmlj8ii4k   us-west4
gpu-t4-s-usw1b0-13qd41826pb6x   us-west1
gpu-t4-s-euw4a0-1tu17t9xd1xyn   europe-west4
```

## 性能基线（两次独立运行，`bench_matmul.remote.json`）

| 项目 | run A | run B | 参考区间 | 判读 |
|---|---|---|---|---|
| 1024 fp16 | 16.76 | 13.98 TFLOP/s | — | 小块受 launch/规模限制，不必对比 |
| 2048 fp16 | 23.52 | 19.48 TFLOP/s | — | 同上 |
| 4096 fp16 | **28.58** | **23.48** TFLOP/s | 20–45 | ✓ 真 T4 水平（T4 fp16 峰值 65） |
| 4096 fp32 | 4.46 | 4.43 TFLOP/s | 5–9 | 略低于区间下沿，Turing 无 TF32，约 55% 峰值 |
| HBM copy | **242.6** | **241.5** GiB/s | 200–260 | ✓ 极稳，最强的一条"不是假卡/不是被降频"证据 |
| launch（warm） | 9.04 | 10.92 µs | 5–15 | ✓ 正常 |
| launch（首次调用） | 31.1 | 30.5 ms | — | 见下方"方法学陷阱" |

fp16 4096 两次差 18%（28.58 vs 23.48），HBM 只差 0.5%。说明**算力波动来自 MIG/邻居争用或时钟，内存带宽没有波动**。
单次 matmul 数字不可当结论，HBM 这类受干扰小的指标才适合做"是不是真卡"的判据。

## 两个方法学陷阱（都是这次踩出来的）

**1. 首次调用 op 有 30–50 ms 的 CUDA kernel module 懒加载**

第一版 launch 基准预热不足，把这一次开销均摊进 200 次循环，测出 `270 µs/launch` —— 高了 30 倍。
加预热后实测 `9–11 µs`，并把首调成本单列成 `first_call_ms`。
任何"每次迭代只花几微秒"的基准，都必须先把被测 op 跑热，否则测的是加载器。

**2. 免费号请求付费加速器没有结构化错误**

L4 的拒绝是 `HTTP 400` + Google 通用错误页（`<title>Error 400 (Bad Request)</title>`），
body 里搜不到 `quota` / `entitlement` / `not available` 任何关键词。同时占第二个 runtime 是 `HTTP 412`。
所以**只看 JSON 错误码或关键词的工具会把这两种情况都误报成"协议漂移/接口变更"**——
`probe_assign.py` 已按实测改成按状态码判定：`412 → TOO_MANY_ASSIGNMENTS`、`400+HTML → NOT_ENTITLED`。

## 复现步骤

```bash
# 1) 拿 token（免浏览器服务器：手工会话回跳）
python3 login_start.py                       # 打印授权链接
python3 login_finish.py 'http://localhost:8765/?...&code=4/0A...'
#    token 落在 ~/.config/colab-exec/token.json（600）

# 2) 只读探活（不占额度）
python3 harness/probe_assign.py --list-only  # 期望 AUTH_OK + entries=0

# 3) 远端执行（分配 → 跑 → 释放）
python3 run_remote.py harness/env_report.py   --out /tmp/env.json
python3 run_remote.py harness/bench_matmul.py --out /tmp/bench.json
```

`_run_on_colab()` 的 `finally` 里会 `unassign`，实测每次结束后 `assignments` 都回到 `entries=0`，没留孤儿 runtime。

## 还没测的

- 断线存活（关掉客户端 2 分钟后 runtime 是否还在）
- 50 MB 级文件上行（`mcp-server-colab-exec` 是 base64 挤在 stdout 里，这条大概率是它的短板）
- 长任务（> 1 小时）会不会被免费号回收
- 跨时段重复（配额是动态的，本文件 4 次都在同一时段）
