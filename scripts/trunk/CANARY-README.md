# c-canary：canary 探针接线 + 双门判定器

本地产物，未 SSH、未推仓、未接任何生产源。接线时把模板里的
`disabled` 源逐个换成真实源即可，判定逻辑不动。

## 双门语义（不对称，故意如此）

| 门 | 检查 | 作用 |
|---|---|---|
| health | `healthy` / `true_rows` / `flag_readback` / `fatal_count=0` | **PASS 才允许 enable**；200/healthy 单独永不 PASS，四项须全测全绿 |
| effect | `eth_mib_per_min` / `broker_bytes_60m` / `frames` | enable **后**验收，永不作 enable 前置 |

`action` 输出：

- health FAIL → `do_not_enable_fix_health`
- health UNKNOWN → `do_not_enable_collect_health_evidence`
- health PASS + effect UNKNOWN → `enable_then_measure_effect`（overall=UNKNOWN，不是 PASS）
- health PASS + effect FAIL → `rollback_recommended`（只建议，不自动回滚）
- 双门 PASS → `enable_allowed_effect_pass`

证据层：healthy/flag=L1、true_rows=L2、fatal/eth/broker/frames=L3。
health PASS 必含 L1+L2，effect PASS 再加 L3，满足 P0 类 L2+L3 口径。

## UNKNOWN 不填 0

以下全部 UNKNOWN 且 `value=None`，不许当 0 或当 PASS：

- 信号缺失、探针报错/超时、源未接线（`not_wired`）
- 样本过期（`max_age_seconds`，可按信号覆盖）或时间戳在未来
- 类型不对（如 `healthy: "yes"`、计数为负）——不做强制转换
- **无分母**：true_rows 窗口内无 session 跑、broker `requests_60m=0`、
  frames 时 `agents=0`——分子是 0 也证明不了任何事
- 窗口太短：true_rows <10min、eth 采样 <5min（瞬时值不算 sustained）
- fatal 日志窗口未证明覆盖 canary 全程；flag 回读缺 key

反过来，**实测 0 是数据**：有 session 跑而 true_rows=0 → FAIL；
agents>0 而 frames=0 → FAIL。缺失≠0，0≠缺失。

阈值（模板可调）：eth <5 MiB/min、broker <1,000,000 bytes/60m
（≥ 即 FAIL，与流量门同口径）、fatal ≤0、true_rows ≥1、frames ≥1。

## 接线

`canary.config.example.json` 是模板：七个源全 `disabled`，
原样跑必然 UNKNOWN / `enable_allowed=false`（有测试钉死）。
每个源四种类型：`file_json` / `http_json` / `command_json`
（argv 数组、无 shell）/ `literal`，用 `value_path` 点路径取值，
`extra_paths` 带分母/窗口字段，`observed_at_path` 可带源侧时间戳。
模板每个源的 `_note` 写了该接什么、为什么。`expected_flags`
必须换成本次 release 真正要翻的 flag（回读值原样比对，
从运行进程/配置存储读，不是从刚编辑的文件读）。

```bash
# 接线后一键采+判
python3 canary_probe.py collect --config canary.config.json --format text
# 或判定外部已采信号 {"now": epoch, "signals": {...}}
python3 canary_probe.py judge --input signals.json --config canary.config.json
```

退出码：0=PASS、1=FAIL、2=UNKNOWN、3=配置/用法错误。
UNKNOWN 独立码，keeper 不会误当 PASS。keeper 侧只需读
`enable_allowed` 决定能否翻 flag，读 `action` 决定下一步；
effect 门在 enable 后按窗口复测，FAIL 走回滚认领单。

## 文件

- `canary_probe.py` — 判定器（纯函数 `judge`）+ 探针接线（`collect`）+ CLI
- `canary.config.example.json` — 配置模板（全 disabled，REPLACE_ME 占位）
- `test_canary_probe.py` — fail-first 测试 29 个，stdlib unittest，无网络

## 验收证据（2026-12-25 本地实跑）

- fail-first 红：实现前 `python3 -m unittest test_canary_probe`
  → `FAILED (errors=1)`（模块不存在）
- 绿：实现后 `Ran 29 tests ... OK`
- 冒烟：模板 `collect` → overall=UNKNOWN、exit=2、七项 value=None；
  全绿样例 `judge` → overall=PASS、layers=L1,L2,L3、exit=0

未做：未接真实 bridge/broker/eth 源（需生产侧句柄与单写窗口，
属 enable 认领单的最后一公里，不在本包内假装完成）。
