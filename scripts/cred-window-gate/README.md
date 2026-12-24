# cred 单窗向导状态机（PLAN §0:30，U2 本地切片）

纯逻辑校验器 `cred_window.py`：输入向导事件流，输出 verdict/rc/state/violations。
状态链 idle→manifest_issued→awaiting_github→code_received→key_stored→
install_pending→installation_discovered→canary→done/failed。

校验：state token 不符拒绝（CSRF）、code 过期/重放拒绝、事件含明文私钥
字段即违规（私钥只入 keystore 密文）、installation 未发现前 broker_enable
违规、canary 未 PASS 不 done、非法迁移拒绝。rc：PASS 0 / FAIL 1 /
INCOMPLETE 2 / UNKNOWN 3（空流）。

fail-first：red.log（实现前 rc1）→ green.log（10/10 rc0）。

## 未做（owner 主会话+用户）
- dash manifest 端点/callback 接线、state 签名、conversions 换钥入
  keystore、installation 轮询发现、canary 实跑。
- 真终验须用户在 GitHub 两次确认（建 App + 选仓 Install），全新账号
  ≤3 分钟零手工配置为验收口径（设计见
  hidden_files/cred-direct-single-window-20261222.md）。
