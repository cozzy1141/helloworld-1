# 供给判定子路C：队列非空拉构建租约（2026-12-25）术语session，只本地不SSH不推仓

基于 `colab-build-queue-20261225/supply_pull.py`+`SUPPLY.md`（旧判定序保留：
镜像门 BLOCKED fail-closed、REGISTER 三句柄、双快照 frames），推进四件：
activated 句柄判定、1s 死/vault mirror 识别、预算退避、UNKNOWN 不填 0。
口径源：`INVESTIGATE-supply.md`（desired 公式、预算预扣、retry_after 下限、
release 查 refcount）、`INVESTIGATE-rotation.md` §3（activated 三者矛盾判红、
≤2s 同型死、error_code 缺失=FAIL 不降 UNKNOWN、缺数据 UNKNOWN 永不记 0）、
SPEC（预算 6/600s、退避 30s 起 cap 900s、max_leases=4）。

## 交付
- `supply_pull.py`：判定器（纯 stdlib，`python3 supply_pull.py <input.json>`，`-`=stdin）
- `test_supply_pull.py`：38 tests（20 fixture + 18 inline），fail-first RED_RC=1→GREEN_RC=0
- `fixtures/*.json`：20 件（good/blocked/hold/over-pull/should-pull/预算耗尽/
  退避/退避中 ensure/budget-unknown/queue-unknown/vault-1s/无码1s/
  activated-false-budget/activated-missing/inconsistent/bad-register/
  bad-frames/release-refcount/over-budget）

## 输入契约（新字段，缺失=NULL 语义）
`queue{depth,busy,active_leases,pending_creates,max_leases=4}`、
`budget{remaining|派生 max_creates_per_window-creates_in_window,
backoff_remaining_s|backoff_until_ts+now_ts,retry_after_s,
window_reset_after_s,fail_streak}`、`actions[]`（同旧）、
`activated{activated,endpoint_present,stage,backend,error_code,duration_s|duration_ms}`、
`events[{event,backend,ts,error_code}]`、`register/snapshots`（同旧）、
`release{session_refcount}`。别名容忍见脚本 docstring。

## 输出
`{verdict,decision,classification,counts,retry_after_s,backoff_next_s,steps[],successor}`
decision=pull|wait|hold|release|blocked|unknown；
counts 七键（queue_depth/busy/active_leases/pending_creates/desired/deficit/
budget_remaining）未测一律 null，实测 0 才是 0；retry_after_s 非 wait 为 null。

## 判定序（BLOCKED>FAIL>UNKNOWN>PASS）
1. 镜像不等/缺失/输入不可读 → BLOCKED/2，successor=部署镜像序，不发拉租约指令。
2. 确证死证据（1s 死/activated=false）→ FAIL/1 压过 UNKNOWN 计数：
   error_code/stage 含 vault|mirror→`vault_mirror`（successor：回读确认
   vault mirror fail-open 修复在部署镜像内、禁盲重试、退避、canary 一台）；
   有码→`one_second_death`；无码/占位→`unobservable_fast_fail`
   （死因不可观测=FAIL 不降 UNKNOWN）；budget 码→`budget_insufficient`。
   1s 死识别：同 backend onboard→offboard ≤2s、offboard duration≤2s、
   无 ts 相邻对（1s 型）；无 ts 非相邻对=UNKNOWN 不冒充。
3. queue 任一字段未测（null/bool/负数/字符串）→ UNKNOWN/3，counts null 不填 0。
   desired=depth>0?min(max_leases,busy+depth):busy；
   deficit=max(0,desired-(active+pending))，pending 计入 have 防重复拉台烧预算。
4. deficit=0：无 ensure→PASS hold；有 ensure→FAIL `over_pull`；
   release 须 depth=busy=0 且 session_refcount 实测：未测 UNKNOWN、>0 FAIL、=0 PASS。
5. deficit>0 预算退避：remaining=0→wait `budget_exhausted`，
   backoff>0→wait `backoff`，均 UNKNOWN/3，retry_after_s=max(实测提示)，
   全 0 时下限 30s 防 0 秒轮询空转；wait 中发 ensure→FAIL `ensure_during_wait`。
   预算未测：无 ensure→UNKNOWN（null 不填 0、不当无限），有 ensure→FAIL
   `budget_unmeasured_pull`。backoff_next_s=min(900,30·2^(streak-1))。
6. 预算 OK 未发 ensure→UNKNOWN decision=pull，successor 给
   `ensure_lease count=min(deficit,remaining)`（首台 canary 可封顶 1）；
   ensure 超 min(deficit,remaining)→FAIL `over_pull`；封顶内（含 canary 1）放行。
7. 已拉：activated 句柄（activated=true 须 endpoint_present=true、
   stage=activated、error_code="none"、backend 非空、存活>2s，矛盾 FAIL
   `activated_inconsistent`，null/占位码 UNKNOWN 禁 false 代替）+
   REGISTER 三句柄（缺失 UNKNOWN、在场错 FAIL、ack 名须与 activated
   backend 逐字一致、裸 OK 名不可验 UNKNOWN）+ 双快照 frames
   （缺失 UNKNOWN、平/回退 FAIL）。任一 FAIL→FAIL，任一 UNKNOWN→UNKNOWN，
   全过 PASS pull。

## 与旧契约差异（有意收紧）
旧 good 形状（无 queue/budget/activated）现判 UNKNOWN 不再 PASS——
activated 句柄无即供给未成立；register/frames 缺失由 FAIL 改 UNKNOWN
（在场错仍 FAIL，旧 bad-register/bad-frames fixture 迁移后仍 FAIL/1）；
旧 wait 形状仍 UNKNOWN/3、blocked 仍 BLOCKED/2。

## 现行二值
本件只本地判定器+测试，未接线、未部署、真行 UNKNOWN。镜像未部署回读前
现行输入仍应判 BLOCKED；部署后 successor 序不变：回读→canary ensure 一台→
activated 句柄→REGISTER 三句柄→双快照 frames→放开 reconciler 扩缩。
合并≠部署≠启用。
