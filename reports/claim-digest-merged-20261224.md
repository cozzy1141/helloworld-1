CLAIM-DIGEST-MERGED-DONE
# auto-claim A+B 本地叠合：digest pin + claim CAS/fencing（2026-12-24，未推分支）

基线 `~/workspace/tmp-capsfix/bridge`（22 tests）复制到
`~/workspace/tmp-claimdigest/bridge`；先应用 B
（`tmp-claimfence`，claim CAS + epoch fencing，26 tests），再以三方合并
（`git merge-file`，current=B / base=capsfix / other=A）应用 A
（`tmp-digestpin`，expected_digest 钉死，27 tests）。
原两份报告保留：`reports/claim-fencing-20261224.md`、
`reports/digest-pin-20261224.md`（逐字节未改）。
PIPELINE_ENABLED / auto-claim 未启用。

## 冲突点（deploy_agent.py 4 处，test 文件 0 处自动合并）

1. `execute_deploy` 签名：B 加 `force_manual_claim`、A 加
   `request_expected_digest` → 两参并存。
2. claim 区：B 的 `claim_request` CAS 取代 A 的无条件
   `set_request_state(CLAIMED)` / 缺行自建。A 的 pin 语义经新增
   `claim_request(..., expected_digest=)` 保留（见下）。
3. pull 后 digest 比对区：A 的 `digest_mismatch` 切换前拒绝块保留，
   其两处 `save_state` 改带 B 的 `lock=lock` fencing（此处持锁）。
4. `cmd_trigger` 调用：`force_manual_claim=True` 与
   `request_expected_digest=norm_cli or norm_req` 同传。
   serve/auto 路径自动合并已正确：透传 claim 载荷 pin、
   `force_manual_claim` 默认 False。

## 语义两全（叠合胶水，仅 claim_request 一处增参）

- claim CAS 拒绝不改写：非 DEPLOY_READY / 终态 / 缺行（auto）一律
  REFUSED、payload 逐字节不动；force_manual 只许显式手工自建缺行，
  永不覆盖存量非 READY 行。
- digest 不符拒绝：非法格式 claim/pull/switch 前 REFUSED
  （终态行经 `set_request_state` 终态守卫不改写）；pull 后实际
  digest 不符在 acp sync 与任何容器切换前 FAILED
  stage=digest_mismatch，live 容器不动；layer1 per-container
  digest 须等于期望。
- 交叉点：`claim_request` 成功时把已解析 pin 盖入 CLAIMED 载荷
  （手工自建行与 A 原语义一致、审计可见实际执行的 pin）；pin 与
  存量载荷 pin 冲突时 CAS 拒绝且不改写（关掉 resolve→claim 间的
  re-request 竞态，与 cmd_request/cmd_trigger 的 pin 冲突 REFUSED
  同口径）。直接 API 传与存量不同的显式 pin 由此改为拒绝，不再
  静默覆盖。
- 测试适配：A 的 3 个 digest deploy 测试无请求行直调
  `execute_deploy(request_sha=...)`（基线自建 CLAIMED 语义），B 下
  auto 路径必拒；按 B 适配基线测试的先例改传
  `force_manual_claim=True`（手工 trigger 场景），断言未改。
- 残余（继承 A，未在本片扩围）：非法 pin 的早期 REFUSED 路径在取锁
  前写 `last_refusal`（`save_state` 无 fencing，仅该字段 + alert；
  请求行标记受终态守卫）。后续如收紧应把校验移入持锁区。

## 验收

- `python3 -m unittest deploy.test_deploy_agent`：Ran 31 tests OK
  （22 基线 + 4 ClaimFencing + 5 DigestPin）。
- wiring（test_deploy_agent_wiring + test_pipeline_enabled_wiring +
  test_install_deploy_agent）：9/11 OK；2 FAIL
  （`test_on_state_claims_*`、`test_auto_claim_alias_*`，
  GATE_REFUSED≠CLAIMED）与未改基线 capsfix 同样复现，非回归，不计。
- 冒烟：真 CLI `serve --once`，`PIPELINE_ENABLED=0` +
  AUTO_CLAIM=1 + 带 pin 的 DEPLOY_READY 请求：rc=0、claimed=None、
  请求保持 DEPLOY_READY。不认领。
- A×B 交叉 ad-hoc（不入套件，套件保持 31）：4/4 PASS——
  DONE+合法 pin → CLAIM_REFUSED 载荷不变；DONE+非法 pin → REFUSED
  载荷不变；DEPLOY_READY 存量 pin X + 显式 pin Y → CLAIM_REFUSED
  载荷不变；缺行 auto+pin → CLAIM_REFUSED 且不建行。

## 文件面

- 改：`deploy/deploy_agent.py`、`deploy/test_deploy_agent.py`
  （与基线 diff 行数 346 / 366，含 A+B 全部增量 + 上述胶水）。
- 新增报告：本文件；保留 `claim-fencing-20261224.md`、
  `digest-pin-20261224.md`。其余文件与基线一致（__pycache__ 除外）。
- 未推分支（凭据失效）：push 脚本
  `~/workspace/tmp-claimdigest/push_claimdigest.py`，含基线守卫——
  beta 上两代码文件须与 tmp-capsfix 基线逐字节一致才推，否则停下
  rebase（任一片已先合 beta 时守卫会拦，须以新 beta 为基线重叠）；
  分支 `fix/claim-digest-20261224`，推后 merge beta 并逐文件回读
  比对（2 代码 + 3 报告）。
- auto-claim 仍关闭；本片只叠合 A+B 前置，不启用 claim。生产者侧
  （发车时把 build digest 写进 request）不在范围，无 pin 旧请求走
  warning 路径。
