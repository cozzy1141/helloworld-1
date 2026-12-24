# artifact sha 一致性校验器（U2 §0:28，2026-12-25）

- 切片：artifact manifest sha 一致性机器门。kaggle artifact sha mismatch 曾致 spawn 失败、靠临时 override 绕行；本门防 override 静默常驻。
- 判定：embedded≠expected 无 override=FAIL rc1；有效 override（带 reason+未过期 expiry）=WARN rc2 单列；override 过期/缺 reason/expiry=FAIL；sha 格式非法/缺失/空 manifest=UNKNOWN rc3；全一致 PASS rc0。取最严 FAIL>UNKNOWN>WARN>PASS。
- 用法：`python3 artifact_sha_gate.py [manifest.json] [--now EPOCH]`，输入 JSON 行列表（artifact/embedded_sha/expected_sha/source/override[/override_reason/override_expiry]）。
- 验证：fail-first 红 rc1（red.log）→ 11/11 绿 rc0（green.log）；CLI mismatch 冒烟 FAIL rc1。
- 未做（owner 主会话）：真 manifest 导出喂门、现存 override 清理/续期裁决、接线 spawn 前置门。spawn P0 解除判据不变：合入部署+连续 20 session 零 cancelled 真行。
