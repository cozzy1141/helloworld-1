phase: blue
# bdd-machine-keeper-20270102 blue段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
scenarios指针: scenarios/bdd-machine-keeper-20270102.scenarios.json
then_hash: 94c61f25fe381968cd2fc99b151cb1964aff4ed7fae54f933f9e96b4ebc2268a
scenario_author: main-20270102 (author!=owner 71218240, 盲写step)
scenario_count=8 追溯=0/0 (bdd-trace.json 由 CI 产出, 数字不手填)
example_mapping: {"rules": ["三数缺一不派"], "examples": ["bound<total R13"], "open_questions": []}
bdd-trace: trace_bound/trace_total 只认 CI bdd-trace.json, 不手填
红卡=0。冻结测已入仓且绿/蓝禁改测:
scripts/session_actions/bdd_machine/test_bdd_machine.py
sha256 c9190bee9c6ab7d2cb17df7d979f340c7f7baf52118f8ccbdf31ac3c5aaf1e84
green 实现已入仓: scripts/session_actions/bdd_machine/bdd_machine.py
sha256 1a2caf2a91782682391cd41f0e79cb1fa325a0481bc2c23cecfb751ce0980ac4
green run 53273663429 verdict=绿 artifact 18454854669 phase_violations=[]

任务: 蓝段重构 (更优实现, 测不改): 只改
scripts/session_actions/bdd_machine/bdd_machine.py 一个文件,
四函数 compute_then_hash/bdd_gate/migrate_exempt/pkg_pointer 对外口径不变:
- compute_then_hash: [{id,kind,then strip}] 规范 json sha256
- bdd_gate(row, today=None): 有效行精确返回 {"ok": True, "codes": []};
  bound<total / count=0或缺失 / author==owner或缺失 -> R13;
  then_hash 复算不一致 -> R11; 无指针但 bdd_exempt_until 未过期 ->
  ok=True exempt=True, 过期 -> R13
- migrate_exempt(rows, today=...): blue/red/ready (含中文 蓝/红) 无指针
  非 bdd_no_exempt 行标 bdd_exempt_until="2027-01-05" 返回 id 列表;
  有 scenario_ref / bdd_no_exempt=True 不标
- pkg_pointer(row): 一行含 scenario_ref + then_hash 前8位 + scenario_count,
  不含 scenarios 全文 Then 散文
重构方向: 抽共享 helper (如 _codes/_is_legacy/_count), 消重复分支,
保持行为等价; 若确无可重构点, 明示无蓝并只跑测验证 (不要为改而改)。
禁修改任何测试文件, 禁改其他文件。写完运行
python3 -m unittest discover -s scripts/session_actions/bdd_machine -v
预期全绿 (17 用例), 回复列测试结果 + 重构点 + 实现文件 sha256。

scenarios全文 (runner P0-4 任务书门要求随包; 指针为仓内契约路径):
| S1 | happy | 行带scenario_ref+then_hash对锚+追溯8/8+count8+author!=owner | bdd_gate判定+派发 | 门过,包带指针不带全文 |
| S2 | boundary | 存量行exempt至2027-01-05;过期2027-01-06 | bdd_gate判定 | 豁免期不卡在飞,过期拦派R13 |
| S3 | error | Then无绑定/count=0/author=owner/锚不对 | bdd_gate判定 | R13/R11拦 |
| S4 | wiring | keeper tick/harvest/validator | 真入口 | tick三数进一行,harvest同步bdd,validator R13 |
| S5 | regression | 红卡门/缺类R13/基线4红 | 全套回归 | 口径保留,基线不变 |
| S6 | behavior | owner看keeper一行 | 阅读一行 | 可指认BDD门三数 |
| S7 | lifecycle | lifecycle自动建行 | tick扫描 | 带指针+author!=owner |
| S8 | presentation | 派发包呈现 | 阅读包文 | 无scenarios全文散文 |
