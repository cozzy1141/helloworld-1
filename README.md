# colab-lab

免费号 Google Colab GPU 的**可举证测试台**：先拿到环境证据，再做性能基线，最后才评判"哪个 headless 控制工具能用"。

存在的理由：网上的 Colab 工具对比大多是二手转述（语言写错、仓库 404、免费档支持靠猜）。这里的原则是 —— **没有 `results/` 里的实测 JSON，就不下结论**。

## 目录

```
harness/env_report.py     # 采集环境/GPU/驱动/内存/磁盘/网络证据 -> JSON
harness/bench_matmul.py   # T4 基线：matmul / 显存带宽 / 端到端延迟
harness/probe_assign.py   # 只读探测 /tun/m/* 分配状态，区分"认证失败 / 未授权 / 配额耗尽 / 可分配"
harness/run_remote.py     # 远端执行：分配 -> 跑脚本 -> 回传产物 -> 释放
harness/cred.py           # 凭证库：AES-256-GCM 逐条加密，替代明文 token.json
harness/colab_auth.py     # 把 mcp-server-colab-exec 的取 token 路径接到凭证库
tests/test_cred.py        # 凭证库行为测试（含"密钥/密文被动过必须失败"）
notebooks/00_env_report.ipynb
notebooks/01_bench_matmul.ipynb
docs/TESTPLAN.md          # 三工具 × 四维度的判定矩阵与 pass/fail 标准
results/TEMPLATE.md       # 结果记录格式（一次运行一份）
```

## 快速用法

### 1. 在 Colab 里（免费 T4）

```python
!git clone https://github.com/stickland1101/colab-lab.git /content/colab-lab
%run /content/colab-lab/harness/env_report.py
%run /content/colab-lab/harness/bench_matmul.py
```

或者直接开 `notebooks/00_env_report.ipynb`。

### 2. 在本地（不占 Colab，纯静态）

```bash
python3 harness/env_report.py --out results/env-local.json   # 无 GPU 也能跑，验证脚本自身
python3 harness/probe_assign.py --list-only                  # 只读：看当前有没有分配中的 runtime
```

### 3. 用官方 CLI 跑（Linux/macOS，需 `google-colab-cli`）

```bash
colab run harness/bench_matmul.py --gpu T4
```

### 4. 用 colabctl 跑（需 Python 3.12+）

```bash
uv tool install "colabctl[cli,sdk]"
colabctl auth status
colabctl run harness/bench_matmul.py --gpu T4
```

## 平台限制（写在这里避免重复踩）

| 工具链 | 本机 Python 3.11 能否用 | 备注 |
|---|---|---|
| `harness/*.py`（本仓库） | 能，stdlib + 可选 torch | 3.9+ 即可 |
| 官方 `google-colab-cli` | 能（仅 Linux/macOS） | Windows 不支持 |
| `colabctl` | **不能**，硬要求 3.12+ | 因依赖 `google-colab-cli>=0.6` |
| `mcp-server-colab-exec` | 能（3.10+） | OAuth 走 VS Code 扩展公有 client |
| `Replicant` | 需 Rust toolchain | 另需自建 GCP OAuth client |

## 判定纪律

1. `env_report.py` 必须显示 `gpu_name` 非空，否则这次运行作废（说明拿到的不是 GPU runtime）。
2. `probe_assign.py` 的输出要能落到明确的四选一结论，而不是"报错了"。
3. 每个工具的结果都写进 `results/<日期>-<工具>.md`，附 JSON 路径。
4. 免费号额度是动态的：**单次失败不等于不支持**，同一工具至少重复 3 次、跨 2 个时段。

## 凭证存储（`harness/cred.py`）

OAuth 拿到的 `refresh_token` 原来明文躺在 `~/.config/colab-exec/token.json`。这个库把它换成加密仓库：

```bash
python3 harness/cred.py init                     # 生成 32 字节密钥 + 空仓库（均 0600，目录 0700）
python3 harness/cred.py put colab/oauth --from-file ~/.config/colab-exec/token.json --meta account=me@x
python3 harness/cred.py get colab/oauth --field token --mask
python3 harness/cred.py list                     # 只列条目名/时间/元数据，不打印秘密
python3 harness/cred.py doctor [--strict]        # 权限 / KDF / 逐条解密自检 / 明文残留
python3 harness/cred.py rotate                   # 换密钥并重加密全部条目
python3 harness/cred.py rm colab/oauth
```

存储位置：`~/.config/colab-lab/{vault.json,master.key}`（可用 `COLAB_LAB_CONFIG` 改前缀）。

### 设计取舍

| 点 | 做法 | 理由 |
|---|---|---|
| 加密 | AES-256-GCM，**每条独立 nonce** | 一条被改不会连累其他条 |
| 绑定 | AAD = `name + 格式版本` | 把 A 的密文改名成 B 会解密失败，不是静默成功 |
| KDF | 默认 keyfile；`COLAB_LAB_PASS` 时用 `hashlib.scrypt` | 不自己发明密码学 |
| 写入 | 临时文件 + `os.replace` + `fsync` | 崩在中途不会留下半个仓库 |
| 权限 | 密钥/仓库 0600，目录 0700，**每次读都检查** | 权限被放宽就拒绝服务，而不是继续用 |
| 换密钥 | 全部条目先解一遍再重加密，任一条解不开就中止 | 避免把损坏状态固化 |

**它防什么**：仓库文件被误提交/被日志打包/被同步到云盘、备份泄漏、同机其他用户读取。
**它不防**：能读你 home 的 root、能读进程内存的本地攻击者、键盘记录。密钥文件与仓库同机，这是「简单」的代价；要更高的门槛就把 `master.key` 挪到别处（`--key-file`）或改用口令模式（`COLAB_LAB_PASS`，密钥不落盘）。

### 接进工具链

`harness/run_remote.py` 开头会 `colab_auth.install()`，把 `mcp-server-colab-exec` 的
`get_credentials()` 换成「从仓库取 → 过期就刷新 → 刷新结果写回仓库」。
实测：删掉明文 `token.json` 后整条链路仍能分配 T4 并跑完基准 —— 明文不再需要存在。

## 自测

```bash
python3 -m unittest discover -s tests -v     # 14 项，覆盖密钥错误/密文篡改/改名/AAD/换密钥/口令模式
```
