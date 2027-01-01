phase: green
# decouple-6-policy green段 (真行FAIL回红后绿)
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=infra 必需类 integration/acceptance/regression
then_hash: d03d89d7315792b1a58ad77e9a8087054d778e22b06a7e92b243480d82c2c536
example_mapping: {"rules": ["digest未在跑真行FAIL不得kw命中假done","200不算PASS"], "examples": ["deploy digest a2170a75 vs running a13892b4 -> FAIL"], "open_questions": []}
红卡=0, 可进绿。
scenarios全文:
| S1 | happy | 部署digest与dash镜像一致且dash/relay running | judge_digest | digest_running=True |
| S2 | boundary | digest为空或镜像截断 | judge_digest | digest_running=False不崩 |
| S3 | error | 部署digest sha256:a2170a75与在跑镜像 a13892b4不一致 | judge_digest+judge_true_row | verdict=FAIL reason含部署digest未在跑 successor点名持ssh部署窗 |
| S4 | wiring | keeper _tr_judge口径 digest[:19]in image+双running | 对照 | 模块判定与keeper口径一致 |
| S5 | regression | keyword_hits=[bridge_pin_mode,flag_audit]+ancestry=True+page_fail=[]但digest未在跑 | judge_true_row | 不得PASS |
| S6 | behavior | owner看keeper一行 | 阅读 | 可指认digest_running=False与FAIL原因 |
| S7 | lifecycle | 部署digest登记/supersede/回滚 | 状态迁移 | 新登记覆盖旧,旧digest不再PASS,恢复=重新部署登记digest |
| S8 | presentation | dash页面预期无数据 | 页面断言 | 无Error红字,FAIL只在keeper一行呈现 |

背景: decouple-6-policy attempt259蓝后真行FAIL: page_fail=[] absent_ok=True
ancestry=True healthz=200 keyword_hits=[bridge_pin_mode,flag_audit] 但
digest_running=False(a13892b43b28e53c8d2391461), deploy-state登记digest
sha256:a2170a75f405...(2027-01-01 23:08)未在跑。真实修复=持ssh部署窗把登记
digest部署到新端8.221.108.244后keeper复验, 本段禁SSH只冻结判定口径防假done。

任务: 创建 scripts/session_actions/decouple_policy/test_decouple_policy.py (unittest,
sys.path插入本目录, from decouple_policy import judge_digest, judge_true_row)
与实现 scripts/session_actions/decouple_policy/decouple_policy.py, 先写测跑红
(实现不存在时ModuleNotFoundError记失败名单)再最小实现跑绿, 禁改Then。
断言口径(Then冻结):
- judge_digest("sha256:a2170a75f405b4a2","ghcr.io/x@sha256:a2170a75f405b4a2","running","running") == {"digest_running": True, "reason": ""}
  口径: digest[:19] in image 且 dash/relay status均running (与keeper _tr_judge一致)
- judge_digest("sha256:a2170a75f405b4a2","ghcr.io/x@sha256:a13892b43b28e53c","running","running")["digest_running"] is False 且 reason含"部署digest未在跑"
- judge_digest("","img","running","running")["digest_running"] is False; dash或relay非running亦False
- judge_true_row(digest_running=False, keyword_hits=["bridge_pin_mode","flag_audit"], ancestry_ok=True, page_fail=[]) -> verdict=FAIL, successor含"ssh"
- judge_true_row(digest_running=True, keyword_hits=["bridge_pin_mode","flag_audit"], ancestry_ok=True, page_fail=[]) -> verdict=PASS
- judge_true_row(digest_running=True, keyword_hits=[], ancestry_ok=True, page_fail=[]) -> verdict=UNKNOWN
写完运行 python3 -m unittest discover -s scripts/session_actions/decouple_policy 须全绿,
回复列冻结清单+先红失败名单+绿结果。不要改其他文件。
