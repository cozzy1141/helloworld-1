# colab-lab

免费号 Google Colab GPU 的**可举证测试台**：先拿到环境证据，再做性能基线，最后才评判"哪个 headless 控制工具能用"。

存在的理由：网上的 Colab 工具对比大多是二手转述（语言写错、仓库 404、免费档支持靠猜）。这里的原则是 —— **没有 `results/` 里的实测 JSON，就不下结论**。

## 目录

```
harness/env_report.py     # 采集环境/GPU/驱动/内存/磁盘/网络证据 -> JSON
harness/bench_matmul.py   # T4 基线：matmul / 显存带宽 / 端到端延迟
harness/probe_assign.py   # 只读探测 /tun/m/* 分配状态，区分"认证失败 / 未授权 / 配额耗尽 / 可分配"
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
