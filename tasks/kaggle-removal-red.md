phase: red
# kaggle-removal red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=ui 必需类 unit/snapshot/E2E/regression
scenarios指针: hidden_files/task-table-split-20270102.md#kaggle-removal (S1-S8, 未入仓指针 exempt至2027-01-05)
then_hash: 4db31f7c1235bdbb744e8057c13b59497973d22937700fc51e69d6519823b72f
scenario_author: split-20270102 (author!=owner 1e2d4922, 盲写step)
scenario_count=8 追溯=0/8 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["页面/state/配置三面kaggle=0", "历史DB只兼容读不产生新行", "残留配置不静默复活池", "恢复须新决策建行"], "examples": ["概览无kaggle卡片", "state JSON无kaggle键值", "env残留kaggle被拒或忽略留日志"], "open_questions": []}
红卡=0, 可进红。

背景: 用户2027-01-02 16:02令Kaggle彻底移除, 独立行 kaggle-removal
(拆行 hidden_files/task-table-split-20270102.md, 截止2027-01-03 23:59,
优先级 provider-fallback 之后)。dash-overview-clean PR#5 已去概览卡片,
本行是全仓逐处处置: UI/明细/池定义/pool modes/枚举/snapshot字段/配置。
红段只写测+失败名单, 禁创建/修改任何实现文件, 禁改 Then。

任务: 只创建 scripts/session_actions/kaggle_removal/test_kaggle_removal.py
一个测试文件, 用 unittest, sys.path 插入本目录后
from kaggle_removal import scan_surfaces, check_pool_modes, check_config_residue, check_history_compat, render_overview
断言口径 (Then 冻结, 绿/蓝禁改测):
- S1 scan_surfaces(page_text, state_json_text): 大小写不敏感; 两面均无
  kaggle -> {"ok": True, "hits": []}; 任一面含 Kaggle/KAGGLE -> ok=False
  且 hits 含来源面名 (page/state)
- S2 check_history_compat(rows): rows 含 {"pool": "kaggle", "historical": True}
  -> ok=True 且 new_rows=[] (兼容读不崩不产生新行); 含非 historical 的
  kaggle 行 -> ok=False
- S3 check_config_residue(config): config 含 kaggle 值 (如 {"pool": "kaggle"}
  或 {"KAGGLE_ENABLED": "1"}) -> {"ok": False, "action": "rejected_or_ignored",
  "logged": True} 且不含复活池的 pool_modes; 无残留 -> ok=True
- S4 check_pool_modes(modes, source_hits): modes 含 kaggle -> ok=False;
  source_hits 仅历史迁移注释 (每条带说明) -> ok=True; 含生产 caller 分支
  (kind="caller") -> ok=False
- S5 render_overview(pools): pools=[colab cold_standby, device disabled,
  local ok] -> 文本含 cold_standby/disabled/local 且不含 Error/NoData/kaggle
- S6 render_overview 输出 snapshot 断言: 无 kaggle 卡片、无 "kaggle 0" 明细,
  冷备/停用以灰字标记 (文本含 cold_standby 与 disabled)
- S7 scan_surfaces + check_config_residue 组合: 移除后页面/API/配置三面
  kaggle=0; 配置再注入 kaggle 不自动复活 (S3 口径), 恢复须新决策建行
  (断言 check_config_residue 返回含 requires_new_decision=True)
- S8 render_overview 空 pools=[] -> 中性空态文本, 不含 Error/NoData 红字标记;
  真故障 pools=None -> 含 Error
写完运行 python3 -m unittest discover -s scripts/session_actions/kaggle_removal
预期失败 (kaggle_removal.py 不存在), 回复列冻结清单+失败名单。不要改其他文件。

scenarios全文 (runner 任务书门要求随包; 指针见上):
| S1 | happy | 生产dash已部署移除版 | 打开概览及全站页面并请求/api/state | 页面文本与state JSON大小写不敏感grep kaggle=0,截图无kaggle字样 |
| S2 | boundary | 历史DB含kaggle旧行 | 启动并读历史数据 | 兼容读不崩,不产生新kaggle行,迁移说明写清 |
| S3 | error | 配置/flag/env仍残留kaggle值 | 启动dash/broker | 残留被拒或忽略并留日志,不静默复活kaggle池 |
| S4 | wiring | 池定义/pool modes/枚举/snapshot字段全链 | 全仓grep -ri kaggle | 仅剩历史迁移注释且逐条说明,生产caller无kaggle分支 |
| S5 | regression | colab脚本运行cold_standby/device disabled/local ok池 | 部署后打开概览 | 其余池标注与聚合不变,无Error/NoData残留 |
| S6 | behavior | 用户打开生产dash概览 | 查看池卡片与registry/relay明细 | 截图可指认:无kaggle卡片无kaggle 0明细,冷备/停用灰字 |
| S7 | lifecycle | 运营决策移除Kaggle数据源 | 移除后观察页面/API/配置三面 | 四问齐:谁移除/何时/移除后三面无残留/恢复须新决策建行不自动复活 |
| S8 | presentation | 预期无kaggle数据 | 打开概览 | 不显Error/NoData红字,中性呈现;真故障才红 |
