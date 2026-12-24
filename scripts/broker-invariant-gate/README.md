# U2 §0:12 broker packfile 不变量机器门 2026-12-25 04:25 轮

- 切片：此前不变量只有 build-tag 后的 `packinvariant_test.go`（现树不成立）+ SLO 判定器绿包
  `u2-slo-gate-20261225-0340`，无可执行门把 broker pack 字节事件判 PASS/FAIL 并与 SLO 合并单 rc。
- 文件：`broker_invariant_gate.py` / `test_broker_invariant_gate.py`（10 测）/ `red.log` / `green.log`
- fail-first：红 = ModuleNotFound rc1（实现前）→ 绿 10/10 rc0。

## 口径
- fetch 经 broker 且 `pack_bytes>0` = **FAIL rc1**（直连闭环后 fetch pack 不该过 broker，出现即回归）。
- push 经 broker pack>0 = known_residual 单列计数 + `residual_bytes`，**不判 FAIL**
  （push 仍经 broker ref_allow、push-direct 未解；residual 清零才是 strict 不变量成立）。
- 直连 pack 不计入不变量（单列 `direct_pack_bytes` 供对账）。
- 空输入/缺字段/未知 op = **UNKNOWN rc3**，禁填 0、禁判 PASS。
- combined：输入带 `slo_decision`（allow/alert/stop_dispatch/unknown，来自 SLO 判定器），
  两门合并取最严（FAIL>UNKNOWN>ALERT>PASS），单 verdict+rc。不跨包 import，调用方跑两门喂入。

## 用法
```
echo '{"events":[{"op":"fetch","via_broker":true,"pack_bytes":0,"session_id":"s1","repo":"bridge","ts":"..."}],"slo_decision":"allow"}' \
  | python3 broker_invariant_gate.py; echo rc=$?
```

## 未做（owner 主会话 / cred 批）
- 真事件导出喂门：broker/cred_events 侧需导出 op/via_broker/pack_bytes/session/repo/ts 一窗真行跑门，
  residual_bytes 与 broker 60m 字节对账。
- strict 模式（push residual 也 FAIL）须 push-direct 落地后开，届时 residual 计数应先归零再翻 strict。
- 机器门接线进 keeper 轮次/发车门不在本包。
- 入仓建议：bridge `scripts/` 或 keeper-state 同级，与 slo_gate 同批。
