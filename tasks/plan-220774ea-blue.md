phase: blue
# plan-220774ea 部署竞态根治 blue段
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
S7|lifecycle|broker sock注册/移除/恢复|停broker再恢复|broker注册;移除降级文案;恢复重连healthy冻结测 scripts/test_deploy_readiness.py sha256 fd17c3bb 禁改一字。
背景: 红 run 53144117434 11测FAILED; 绿 run 53144671041 verdict绿 实现 deploy_readiness.py+deploy/docker-compose.yml+deploy/cred-lease.service 已入仓。
任务: 蓝重构更优实现 (抽 helper/删冗余/合并重复等待逻辑), 测不改全绿; 无可蓝则明示 no_blue 并只跑测确认。运行冻结测须全绿, 回复列文件清单+测试结果。不要提交 __pycache__。
true_row_keywords: deploy_race_ok=true, broker_admin_sock_ready
