# SNT-4 V2/V4 修复独立复验接力报告

## 范围与 Gate0

- 任务：SNT-4 模型回填/再标定 V2 stale 契约、V4 shadow-only 契约的分支-only 复验。
- 显式远端：`https://github.com/stickland1101/colab-lab.git`。
- 工作分支：`feat/snt4-recalibration-20261204`。
- Gate0 远端实测：`main=168c5a9ccf3224051d6981b0954d0c4151f4f26a`。
- Gate0 远端目标分支：`d636214b19c1f20315160c1681fd8bca50646b07`。
- 凭据安装：从 `/work/credstage/.git-credentials` 复制到
  `~/.config/git/credentials`，仅核验 `size=397`、`mode=600`，未读取内容。
- `git ls-remote`：rc=0；未从租约文件推断远端。
- 落点工作树：`/work/colab-lab-snt4fix3`，`tree:0` 克隆并跟踪
  `origin/feat/snt4-recalibration-20261204`。
- 实际执行后端：本地 pi 工作树；未使用远端执行器。
- 抢救检查点已存在：`d636214`；本回合未重做已推检查点。

## V2/V4 修复证据

- V2 `recalibrate_phi([] , current_phi=x)` 返回 `stale=True`，并保留
  `current=x`、`new=x`。
- V2 `newsvendor_target` 在缺省有效时长分位数据时返回显式
  `stale=True`，基荷结果保持 `None`。
- V4 `result["items"]` 中 phi、RUL、接班、newsvendor 四项逐项带
  `shadow_only=True`。
- V4 `result["tau_matrix"]` 带 `shadow_only=True`，其 `matrix` 中每个
  provider 子对象逐项带 `shadow_only=True`。
- 生产参数、部署与 main 合并均未执行。

## 改动清单与定向测试

- `harness/recalibrate.py`：为空校准曲线的 Φ 输出增加 `stale=True`，并保留
  Φ 当前值/新值；再标定项、τ 矩阵容器及 provider 子项均显式标记
  `shadow_only=True`。
- `tests/test_recalibrate.py`：新增空 Φ stale 且保现值断言；新增四个
  `items`、τ 矩阵容器和各 provider 子项的逐项 shadow-only 断言；已有
  newsvendor 缺省分位数据 stale 断言保留并锁定。
- 提交并推送检查点：
  `725cb13482c62c5aa6b2f511146194c1edb9a5f6`（实现）、
  `f685837236cb48a47bf86ed291a8469ca6da0e4f`（定向断言）。
- 定向命令：`PYTHONPATH=harness python3 -m pytest tests/test_recalibrate.py -q`。
- 定向结果：**8 passed in 0.11s**，rc=0。

## 双侧全量对账

- 两侧同命令：`PYTHONPATH=harness python3 -m pytest -q -rf --tb=line -p no:cacheprovider`。
- 分支侧：`f685837236cb48a47bf86ed291a8469ca6da0e4f`，
  **25 failed, 1182 passed**，共 1207 项。
- 现 main 侧：`168c5a9ccf3224051d6981b0954d0c4151f4f26a`，
  **25 failed, 1236 passed**，共 1261 项。
- 失败节点集合：分支 25、main 25；分支独有 0，main 独有 0，
  **失败集对称差=0**。
- 共享失败为环境/宿主限制：缺少 `mcp_server_colab_exec` 的导入失败，
  以及 optional dependency、配置路径和 runtime host 断言；未出现 SNT-4
  独有失败。
- 基线迁移：旧记录曾以 `a9447b9` 为 main；本回合 Gate0 实测现 main
  已为 `168c5a9`（SNT-1 合入后），因此本报告以 `168c5a9` 双侧重跑
  数字为准。

## 限制项与收尾

- 本回合实际后端为本地 pi；远端执行器不可用，验证命令在两个隔离
  `tree:0` 工作树中本地执行。
- 执行落点租约为 `/work/colab-lab-snt4fix3` 分支工作树，main 对账落点为
  `/work/colab-lab-snt4fix3-main` detached 工作树；未使用或写入生产租约。
- 共享环境失败未被掩盖：由于失败集对称差为 0，未进行单侧隔离重跑。
- 本任务只推送 `feat/snt4-recalibration-20261204`，未合 main、未部署、
  未本地打包 Docker。
- 最终分支头将在本文件提交后复核，并与远端目标分支保持一致。

SNT4-V24FIX-DONE

