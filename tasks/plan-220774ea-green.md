phase: green
# plan-220774ea 部署竞态根治 green段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=deploy 必需类 integration/acceptance/regression
then_hash: ee7318b3d4625aa93cdb5f4a2a4798fe0809cf54972672bd4898f964d7628f00
example mapping: rules=[readiness先于依赖启动,超时fail-fast,禁固定sleep]; examples=S1-S7; 未决=[] 红卡=0。
场景表(S1-S7,Then冻结禁改测):
S1|happy|broker admin.sock已就绪|部署启动cred-lease|首试成功无Restarting日志deploy_race_ok=true
S2|boundary|admin.sock临界-1s/恰超时/+1s|readiness等待|临界内成功;超时fail-fast非零不无限等
S3|error|sock永不出现/路径不存在/权限错|部署启动|有界报错含路径与时长无副作用
S4|wiring|生产部署入口compose/systemd|真入口|broker先就绪caller命中readiness
S5|regression|旧竞态cred-lease先于broker|原复现|不再Restarting不依赖固定25s
S6|behavior|部署后dash|查看状态|broker/cred-lease healthy徽标无Restarting红字(snapshot断言)
S7|lifecycle|broker sock注册/移除/恢复|停broker再恢复|broker注册;移除降级文案;恢复重连healthy
背景: 红段 run 53144117434 冻结测 scripts/test_deploy_readiness.py sha256 fd17c3bbaa7f082b2e35a04ed8fbfbd7c7f87875e75be0039b2edb82a48957b7, 11测 FAILED(failures=2,errors=9)。冻结测已入仓禁改一字。
任务: 实现 scripts/session_actions/deploy_readiness.py (wait_for_broker_admin_sock + deploy_cred_lease + dashboard snapshot + registry 降级/恢复, 以冻结测断言为准) + deploy/docker-compose.yml (broker/cred-lease/admin.sock, depends_on readiness) + deploy/cred-lease.service (ExecStartPre readiness admin.sock); 禁固定sleep 25; 有界超时fail-fast报错含sock路径与时长; 成功日志 deploy_race_ok=true broker_admin_sock_ready。
运行 python3 -m unittest scripts.test_deploy_readiness -v 或 discover 须全绿, 回复列文件清单+测试结果。不要提交 __pycache__。
true_row_keywords: deploy_race_ok=true, broker_admin_sock_ready
