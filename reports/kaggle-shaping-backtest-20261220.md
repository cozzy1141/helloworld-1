# KAGGLE-SHAPING-BACKTEST-20261220：shaping 代码祖先 / 自启接线 / 租约侧近端取证

- 任务 id：`fix/kaggle-shaping-backtest-20261220`
- marker：`KAGGLE-SHAPING-BT-DONE`
- 分支：`fix/kaggle-shaping-backtest-20261220`
- 性质：**纯报告**；未改代码、未改生产调度参数、未部署、未重启生产服务。
- 仓库：`stickland1101/colab-lab`
- 基线：`origin/main` @ `2f16d16886bf9765b53e27245c3e960fae5a104a`；`origin/beta` @ `1b8195d0bcf20964eb4f3f02aadb2fa9b21e87ca`
- 隔离 clone：`/work/colab-kaggle-20261219-211531`
- 会话临时目录：`/tmp/lane-colab-kaggle-20261219-211531/`

## 0. Gate0

| 检查 | 实测 |
|---|---|
| hostname | `ef216e68a7f1`（非 `hcss-ecs-47d5`） |
| `/work` | 存在；`git -C /work/colab-lab rev-parse --show-toplevel` = `/work/colab-lab`，branch=`main`，HEAD=`2f16d16`，仅未跟踪 `.bridge-preserve/` |
| 磁盘 | `overlay 108G 2.2G 106G 2% /`（可用 >20G） |
| insteadOf | `https://github.com/`、`git@github.com:`、`https://cnb.cool/`、`git@cnb.cool:` → broker 路径；clone 使用 rewrite 后远端，未走匿名私仓路径 |
| 隔离/凭据 | 独立 clone 与会话目录；只推本 lane 分支；报告不含任何凭据值 |

结论：Gate0 **PASS**，未 BLOCKED。

## 1. shaping 代码祖先核验（main / beta）

```
$ git rev-parse origin/main origin/beta HEAD
2f16d16886bf9765b53e27245c3e960fae5a104a
1b8195d0bcf20964eb4f3f02aadb2fa9b21e87ca
2f16d16886bf9765b53e27245c3e960fae5a104a
```

`git merge-base --is-ancestor <commit> origin/main` 与 `... origin/beta` 全部 rc=0：

| commit | full | main 祖先 | beta 祖先 |
|---|---|---|---|
| `f0392ae` | `f0392aed74aa616a69c0fad84513bbae9dd1bae1` | 是 | 是 |
| `9d4853c` | `9d4853c1576a8870bd4de2a7d81b3ef8fa0d2667` | 是 | 是 |
| `a1899e1` | `a1899e14c2d1ccfffe9b31adb65d83070f7855f1` | 是 | 是 |
| `abcd934` | `abcd9345e7df43acf2b4f49c9f47e53177662b75` | 是 | 是 |
| `afcef73` | `afcef7308b905ab0cc402f3bb26f83ba04d467ae` | 是 | 是 |
| `1234619` | `1234619fed8e63be41e74de9b91cb4c39f7cb051` | 是 | 是 |
| `1ae3378` | `1ae337862a64108bb282da2c39ca3ea0101c7847` | 是 | 是 |
| `7ceed32` | `7ceed323d4ccf4475a56cf99ea099fb568a5e5f9` | 是 | 是 |
| `443c88b` | `443c88ba7a7862ee36377587bca0d21061580a58` | 是 | 是 |
| `721a6d6` | `721a6d66239e0212f34b26e53395ad3bb66cef32` | 是 | 是 |

shaping 相关文件在 `origin/main..origin/beta` 间 `git diff --stat` 为空（以下文件两份 ref 无差异）：

`harness/kaggle_lease.py`、`harness/kaggle-accounts.json`、`harness/kaggle_autostart.py`、`harness/keepalive.sh`、`harness/kaggle_stagger_sim.py`、`scripts/kaggle_pipeline_backtest_20261218.py`、`tests/test_kaggle_stagger_sim.py`、`tests/test_kaggle_shaping_conflict_20261218.py`、`tests/test_kaggle_stagger_plan_20261218.py`。

当前代码/生产配置的错峰硬闸：

- `harness/kaggle_lease.py:136`：`DEFAULT_STAGGER_MIN_PUSH_GAP_S = 4 * 3600`
- `harness/kaggle_lease.py:572`：`stagger_min_push_gap_s` 配置字段；`:2812-2813` 等处有效间隔按 `max(相位间隔, 4h)` 取硬底
- `harness/kaggle-accounts.json:13`：`"stagger_min_push_gap_s": 14400`（生产账号配置同样为 4h）

## 2. 控制器自启接线核验（仓库内）

- 唯一自启链：`cron -> harness/keepalive.sh -> harness/kaggle_autostart.py`（`harness/keepalive.sh:206` 注释明示）。
- `harness/keepalive.sh:211-217`：解析 `KAGGLE_LEASE_FILE="${KAGGLE_LEASE_FILE:-$HOME/.config/bridge/kaggle-lease.json}"`，调用 `python3 "$ROOT/harness/kaggle_autostart.py" --root "$ROOT" --lease-file "$KAGGLE_LEASE_FILE" --state-dir "$STATE" --log "$LOG_DIR/kaggle-controller.log"`，并 `9>&-` 避免继承 keepalive 的 flock fd 9。
- `harness/kaggle_autostart.py:38`：`STATE_FILE_NAME = "kaggle-autostart.json"`；`:380` 输出 `[kaggle-autostart <ts>] ALERT <kind>`；watchdog 负责进程缺失拉起、租约 mtime >15min 回收重启、60/120/300/600/900s 退避，且不修改错峰参数。
- `harness/__main__.py:38`：统一入口将 `kaggle-autostart` 映射到 `kaggle_autostart`。
- 测试覆盖：`tests/test_kaggle_autostart.py` 含 `test_keepalive_wires_kaggle_autostart_guard`、`test_stagger_defaults_not_regressed_for_single_account_five_slots`、缺失/过期/退避/健康重置/CLI dry-run 等用例。
- 文档：`docs/DEPLOY.md`「Kaggle 租约控制器自启/看门狗（2026-12-17）」给出部署清单（宿主机仓库切到含改动提交、crontab 单条 keepalive 入口、确认无双控制器、确认租约文件路径、`--dry-run --json` / `keepalive.sh` / 重启演练等），并明确“代码合并后才算部署完成，勿把本仓库改动当成已经上线”。

在隔离 clone 中只读复核测试：

```
$ python3 -m pytest -q -p no:cacheprovider tests/test_kaggle_autostart.py tests/test_kaggle_shaping_conflict_20261218.py tests/test_kaggle_stagger_plan_20261218.py
20 passed in 2.78s
rc=0
```

## 3. 近端日志/状态文件取证（租约侧可达范围）

本会话所在容器是 Colab/lease 侧容器（PID 1 为 `/datalab/run.sh`，存在 `bridge serve` 进程），不是控制面宿主机。仅检查本容器可达范围：

| 检查 | 实测 |
|---|---|
| 控制器进程 | 用 `kaggle_autostart.is_controller_cmdline` 扫描 `/proc`：`controller_processes= []`（无 `kaggle-lease run`） |
| cron | `command -v crontab` → `crontab_not_found`；`/etc/crontab`、`/var/spool/cron`、`/var/spool/cron/crontabs` 均不存在；未发现 cron/crond 进程 |
| 租约文件 | `/tmp/.config/bridge/kaggle-lease.json`、`/root/.config/bridge/kaggle-lease.json`、`/home/collin/.config/bridge/kaggle-lease.json` 均 ABSENT |
| 看门狗状态 | `/tmp/.local/state/colab-lab/kaggle-autostart.json`、`/root/.local/state/colab-lab/kaggle-autostart.json`、`/home/collin/.local/state/colab-lab/kaggle-autostart.json` 均 ABSENT |
| 日志/文件全盘搜索 | `find / -xdev` 搜索 `kaggle-lease*.json`、`kaggle-autostart.json`、`kaggle-controller.log`、`keepalive.log` → 无命中 |
| 相关环境变量 | `COLAB_LAB_STATE`、`KAGGLE_LEASE_FILE`、`KAGGLE_ACCOUNTS_FILE`、`BRIDGE_KAGGLE_LEASE` 均 unset |
| `/tmp/bridge-serve.log` | 搜索 `kaggle|stagger|错峰|kaggle-lease` 无命中（仅执行 trace） |
| `/work/bridge` | 是控制面 `bridge` 源码 clone，非宿主机运行时状态目录 |

结论：租约侧可达范围内**未观察到** Kaggle 控制器进程、cron 入口、租约文件、看门狗状态或控制器日志。控制面宿主机（文档所述 `/home/collin/colab-lab` + crontab 运行环境）不在本容器可达范围。

## 4. 三态判定：错峰是否真正运行

| 维度 | 判定 | 依据 |
|---|---|---|
| shaping 代码是否在 `main` / `beta` 祖先链 | **是（已验证）** | 10 个 shaping commit 双 ref `is-ancestor` rc=0；shaping 文件 main/beta 无差异 |
| 仓库内控制器自启接线是否完整 | **是（静态/测试已验证）** | keepalive → kaggle_autostart、状态/日志/退避/`9>&-`、20 个相关测试 PASS |
| 生产控制面是否已部署且 `kaggle-lease run` 在跑 | **UNKNOWN** | 宿主机不可达；docs/DEPLOY 明示合并≠部署；租约侧容器内无运行时证据 |
| 错峰是否正在生产实际生效（提交间隔/相位行为） | **UNKNOWN** | 无生产状态文件/日志/API 证据，不能凭仓库代码或仿真推断线上正在运行 |

**最终判定：`UNKNOWN`**（不是“运行中”，也不是“未运行”）。代码祖先与自启接线条件已具备，但本 lane 无法从租约侧证明控制面宿主机已部署并正在运行错峰控制器。未以仓库状态冒充线上运行证据。

## 5. 新问题

无。未发现新代码问题；运行时不可达是租约侧取证边界，已在判定中显式标为 `UNKNOWN`。

## 6. 冒烟

**纯文档/报告，无冒烟。** 本 lane 仅执行只读取证命令与相关 pytest 测试，未修改模块、未启动/调用生产控制器，未跑冒烟。

KAGGLE-SHAPING-BT-DONE
