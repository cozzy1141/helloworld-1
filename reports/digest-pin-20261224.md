DIGEST-PIN-DONE
# auto-claim 前置 A 最小片：digest 钉死（2026-12-24，本地实施，未推分支）

## 问题
请求载荷只有 sha；pull 按可变 tag `sha-<7>`；pull 后 inspect 记 digest；
layer1 只查 digest 非空不比对期望。tag 被重推即可静默换镜像，auto-claim
的「tested SHA = merged = build digest = canary digest」不变式无钉死点。

## 实现（只改 deploy/deploy_agent.py + deploy/test_deploy_agent.py）
- `normalize_expected_digest()`：接受 `sha256:<64hex>` 或
  `ghcr.io/stickland1101/bridge-control@sha256:<64hex>`，归一为裸
  `sha256:...`；错 repo/坏 hex/ tag 形式抛 AgentError 拒绝，绝不静默降级无钉。
- request：`cmd_request --expected-digest` 校验后写入载荷
  `expected_digest`；非法格式 REFUSED rc1 且不写请求行；已有
  DEPLOY_READY/CLAIMED 请求的 pin 不一致时 REFUSED（不静默保留/丢弃 pin），
  一致时 EXISTS。无 pin 时载荷带 `warning` 字段。
- trigger：`--expected-digest` 与请求载荷 pin 冲突 REFUSED；dry-run 计划
  显示 pin 后的 image_ref / warning。
- serve（auto-claim 路径）：claim 载荷 `expected_digest` 透传 execute_deploy。
- execute_deploy：pin 解析序 显式参数 > CLI > 存储请求载荷；非法格式在
  claim/pull/switch 前 REFUSED 并标记请求 REFUSED。有 pin 时 pull 与容器
  image_ref 均为 `repo@sha256:...`（不再拉可变 tag）；pull 后 inspect
  实际 digest 与 expected 不符（或缺失）→ FAILED stage=digest_mismatch，
  在 acp sync 与任何容器切换前拒绝，live 容器不动，请求标记 FAILED、
  receipt 落账、active_run 清空。无 pin 保持旧 tag 路径，report/active_run/
  current 记录 `warning` 字段（digest 只记录不钉死）。
- layer1：`evaluate_layer1(expected_digest=...)` per-container digest
  须等于期望，不符 FAIL（原仅查非空）；execute 与 resume 路径均传入，
  rollback 路径不传（旧镜像无 pin 语义）。
- state.current 记录 `expected_digest`（+无 pin 时 warning）。

## fail-first（红→绿）
新类 DigestPinTest 5 案，先写后实现：
- 红：5/5 失败（2 FAIL + 3 ERROR）——digest 不符不拒绝/非法格式被接受/
  无 warning 字段/execute_deploy 与 evaluate_layer1 无 pin 参数。
- 绿：5/5 OK。
三红案对应：① tag 重推/实际 digest 不符拒绝切换（断言 pull 用
repo@digest、无 stop/rename/run、旧容器仍 running/img-old）；
② expected 格式非法 request 拒绝（5 种坏形式 rc1 且无请求行，两种合法
形式归一存储）；③ 无 expected 旧路径 PASS_TO_PASS（tag pull、PASS、
warning 字段含 expected_digest）。另加 pin 正常 PASS 与 layer1 不符 FAIL。

## 测试
- 基线副本（tmp-capsfix）实测 22 tests OK（任务书「26 OK」口径与副本不符：
  26 是 tmp-claimfence 副本的计数，capsfix 为 22；wiring 2 FAIL 本片未复现、
  与本片无关）。
- 本片后全量：Ran 27 tests OK（22 基线 + 5 新），无回归。
- smoke（/tmp 脚本）：normalize 合法/非法形式、CLI main() request
  非法 rc1 / 合法 rc0 / 冲突 pin rc1 / 同 pin EXISTS rc0。

## 文件面与后续
- 改：deploy/deploy_agent.py、deploy/test_deploy_agent.py、本报告。
  FakeDocker 补 digest-ref inspect 语义（repo@sha256:X inspect 出 X，
  与真 docker 一致）。
- 未推分支（凭据失效中）：push 脚本 ~/workspace/tmp-digestpin/push_digestpin.py
  同 claimfence 式，含基线守卫——beta 上两代码文件须与 tmp-capsfix 基线
  逐字节一致才推，否则停下 rebase。注意 claimfence（auto-claim B）改同两
  文件且 execute_deploy 区重叠：若 B 先合 beta，本片须 rebase 到 B 之上
  再推（守卫会拦住直接覆盖），rebase 后重跑全量（预期 26+5=31）。
- auto-claim 仍关闭；本片只钉 digest，不启用 claim。生产者侧（发车时把
  build digest 写进 request）不在本片范围，无 pin 的旧请求走 warning 路径。
