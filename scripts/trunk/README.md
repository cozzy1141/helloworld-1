# scripts/trunk — trunk successor shadow 判定器（2026-12-25）

术语 session。纯 Python stdlib、shadow-only：只判定/建议，不执行 FF、不 enable、不回滚。
接线（merge queue / broker / 真实探针源）不在本目录范围，合入≠接线≠真行。

| 文件 | 作用 |
|---|---|
| `combination_gate.py` | 组合门：候选前缀整树门 + 红二分 eject + 绿 FF 建议（`applied/ff_executed` 恒 false） |
| `COMBINATION-GATE-SPEC.md` | 组合门输入/判定/输出规格 |
| `examples/{green,red-eject,red-bisect}.json` | 组合门 CLI 示例输入 |
| `canary_probe.py` | canary 双门探针：health PASS 才允许 enable，effect 为 enable 后验收 |
| `CANARY-README.md` | 双门语义、UNKNOWN 口径、接线说明 |
| `canary.config.example.json` | 七源全 `disabled` 模板，原样跑必然 UNKNOWN（防假 PASS） |
| `test_combination_gate.py` / `test_canary_probe.py` | 22 + 29 测 |
| `run-backtest.sh` | 两包测试 + CLI 冒烟一键回测 |

口径：UNKNOWN≠红、缺失≠0、无分母不 PASS、200/healthy 单独永不 PASS、非 shadow 模式拒绝。

回测：`sh scripts/trunk/run-backtest.sh` → `TRUNK-SUCCESSOR-BACKTEST-OK`。

与前任 successor（`scripts/trunk-combination-gate.py` / `scripts/trunk-canary-probe.py`
平铺小脚本）的关系：本目录是其加厚 successor；旧平铺文件如已在基线树中，本分支不删、
不覆盖，待接线切换时另行清理，避免无 caller 期间误删。
设计背景见 `docs/investigations/trunk-*-20261225.md`。
