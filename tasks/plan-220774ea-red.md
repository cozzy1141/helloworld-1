phase: red
# plan-220774ea 部署竞态根治 red段
写测必读: 先读 ~/workspace/custom-skills/lane_fleet_dispatch/test-writing.md 全文
(工具库三语+十类参考+选类矩阵+场景表八类), 再写红测;
envelope 带 change_kind+test_types+coverage{scenarios八类(S1-S5必填,
S6 behavior ui/infra/deploy必填 Then写截图可指认物 PASS须snapshot/Playwright
文本断言截图单独不算, S7 lifecycle涉源必填四问, S8 presentation预期无数据
禁Error红字),diff_pct>=80,mutation>=90,property,true_row_keywords}
(R13 门, infra/deploy 免 mutation/property);
回执首行注明 test-writing 已读 + 本行 change_kind + 必需类清单。
change_kind=deploy 必需类 integration/acceptance/regression
base_sha: d5ec9d0fc358885eb7b53bb244c85f892a03ddd1 (feature-bridge)
then_hash: ee7318b3d4625aa93cdb5f4a2a4798fe0809cf54972672bd4898f964d7628f00
规格冻结: cred-lease先于broker admin.sock就绪致Restarting,旧绕行固定等25s;
根治=broker readiness有界等待+fail-fast入仓固化,禁固定sleep,逃生开关+回滚。
example mapping: rules=[readiness先于依赖启动,超时fail-fast,禁固定sleep];
examples=S1-S7; 未决=[] 红卡=0。
场景表(S1-S7,Then冻结绿/蓝禁改):
S1|happy|broker admin.sock已就绪|部署启动cred-lease|cred-lease首试成功,无Restarting,日志deploy_race_ok=true
S2|boundary|admin.sock在超时临界-1s/恰超时/+1s出现|readiness等待|临界内成功;超时fail-fast非零退出且不无限等
S3|error|admin.sock永不出现/路径不存在/权限错|部署启动|有界超时报错含sock路径与等待时长,无副作用不拉起半成品
S4|wiring|生产部署入口(compose/systemd顺序)|真入口部署|broker先就绪再cred-lease,caller命中readiness检查
S5|regression|旧竞态:cred-lease先于broker启动|原复现路径|不再Restarting循环,不依赖固定25s sleep
S6|behavior|部署后打开dash|用户查看服务状态|截图可指认:broker/cred-lease均healthy徽标,无Restarting红字
S7|lifecycle|broker数据源(sock)注册/移除/恢复|停broker再恢复|谁注册=broker进程;移除后cred-lease明确降级文案;恢复后自动重连healthy
任务: 只写红测(仓内_test.go或scripts/test_*.py按落点),断言readiness等待/fail-fast/
无固定25s/降级文案;禁改实现。运行测预期失败,回复列冻结清单+失败名单。
true_row_keywords: deploy_race_ok=true, broker_admin_sock_ready

attempt: 4 retrigger single-task push 2027-01-01
