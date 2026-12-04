# Kaggle 控制器接班选号缺陷与 TTL 折回 — 修复报告（分支-only）

- 分支：`fix/kaggle-pick-ttl-foldback-20261205`（rebase 于 main e298551，原基点 fb149d8）
- 远端：https://github.com/stickland1101/colab-lab.git（凭据自 ~/.config/git/credentials，ls-remote 自证 rc=0）
- 范围：`harness/kaggle_lease.py` `_pick_account` any→all；TTL 默认折回 7200/7200/7200；回归单测；双侧全量对账。
- 明确排除：SNT-3 哨兵接线（`_sentinel_lease_id` 等哨兵代码不在本分支引入；main 新增的 `harness/sentinel.py` 属 SNT-3 合入，本分支仅 rebase 合入其存在、不修改）。

## 已跑数字（本回合实跑，可复核）

- 定向（`tests/test_kaggle_lease.py tests/test_claim.py`）：**81 passed**（rebase 后重跑，13.96s）。
- 双侧全量（同环境、同回合实跑）：
  - 分支 cb3e058：**25 failed / 1197 passed**（177.26s）
  - 基线 main e298551：**25 failed / 1193 passed**（204.95s）
  - 失败集逐行 diff：**对称差 = 0**（25 条 FAILED 完全一致；分支多出的 4 个 passed 为本修复新增单测）

## 1. 缺陷机制：接班选号 any 判据

`harness/kaggle_lease.py` 原 `_pick_account` 用 `any(...)` 判断槽位占用：

```python
if any(self._holding(account, slot) is not None for slot in range(account.max_concurrent)):
    continue  # 跳过该账号
```

语义是"**任一槽被占即跳过整账号**"。对 `max_concurrent=4` 的账号，slot0 退役（lost，`successor_needed=True`）后，slot1–3 仍 live，`any` 仍为真 → `_pick_account` 返回 None → `_start_successors` 走退避分支（`successor_attempts += 1`，下一次退避翻倍）。实证时间线（2026-12-05）：00:48 slot0 退役，直到 00:52:59 才接班成功——连续多次退避后才撞上窗口，接班反应被放大到分钟级。

正确语义应为"**全槽占用才跳过**"：任一槽空闲即可接班/补位。修复为 `all(...)`。

## 2. 宿主热修溯源

- 00:52:40 宿主侧对运行中的控制器热修 `any -> all`（不改仓库代码，仅改宿主进程内/热补丁文件）。
- 热修后重启控制器，接班反应恢复到 **16s**（同 tick 内 `_pick_account` 即选中该账号，slot 空闲当即 push 接班），与缺陷期 00:48→00:52:59（约 5 分钟）形成对照。
- 风险：仓库 main 在 fb149d8 仍为 `any`，宿主 TTL 7200（queue/register/claim）亦未折回仓库（仓库默认 3600/5400/5400）。任何"以仓库代码重启 / 重新发镜像"都会把缺陷和旧 TTL 落回去——这正是本分支要修掉的。

## 3. 修复内容（代码）

`harness/kaggle_lease.py`：

1. `_pick_account`：`any(...)` → `all(...)`，并加注释说明"全部槽位都被占用才跳过账号；任一槽空闲即可接班/补位"。
2. TTL 默认折回宿主值：
   - `DEFAULT_QUEUE_TIMEOUT_S` 3600 → **7200**
   - `DEFAULT_REGISTER_TIMEOUT_S` 5400 → **7200**
   - `DEFAULT_CLAIM_TTL_S` 5400 → **7200**
   - `harness/claim.py` 的 `MAX_TTL_S = 7200` 保持不变（上限不动，仅默认值折回）。

## 4. 回归测试

`tests/test_kaggle_lease.py`：

- `test_pick_account_with_free_slot_succeeds_and_successor_same_tick`：max_concurrent=4、三槽 live 一槽退役 → `_pick_account` 返回该账号；同 tick 接班成功、接班落回退役槽位（slot=3、predecessor 正确）、`successor_attempts` 保持 **0**。
- `test_pick_account_none_and_backoff_when_all_slots_live`：全槽 live → pick 返回 None，待接班记录 `successor_attempts=1` 并进入退避（`successor_next_at` 按 backoff 推进），不再 push。
- `test_pick_account_none_when_budget_exhausted`：预算耗尽（槽位尚有空闲）→ pick 返回 None。
- `test_timeout_defaults_fold_back_to_host_7200`：断言三默认值均为 7200 且 `claim_ttl_s >= queue_timeout_s`、`register_timeout_s >= queue_timeout_s`。

`tests/test_claim.py`：

- `test_claim_ttl_probe_5400_passthrough_7201_capped`：claim 有效 TTL 探针——请求 5400 得 **5400**、请求 7201 得 **7200**（封顶）、请求 7200 得 7200，且 `MAX_TTL_S == 7200` 不变。

定向结果（本回合 rebase 后重跑）：`tests/test_kaggle_lease.py tests/test_claim.py` **81 passed**。

## 5. 双侧全量对账（同环境、本回合实跑）

| 侧 | 提交 | 结果 | 耗时 |
|---|---|---|---|
| 本分支 | cb3e058（rebase 于 main e298551） | 25 failed / **1197 passed** | 177.26s |
| 基线 main | e298551 | 25 failed / **1193 passed** | 204.95s |

- 失败集（25 条 FAILED）逐行 `diff`：**对称差 = 0**，无分支侧独有失败、无基线侧独有失败。
- 通过数差 +4 = 本修复新增的 4 个单测（3 个 pick 回归 + 1 个 claim TTL 探针），无任何既有测试被改坏。
- 说明：main 已由 fb149d8 前移到 e298551（SNT-3 合入 conv3132，仅新增 `harness/sentinel.py`、`tests/test_sentinel.py` 与 reports，**未触碰** `harness/kaggle_lease.py` / claim TTL 相关文件），故本分支已 rebase 到 e298551 并重跑定向与双侧全量，数字均为 rebase 后本回合实跑。

## 6. 合入与 GHCR 车任务书（本分支不执行，仅任务书）

1. 评审通过后将 `fix/kaggle-pick-ttl-foldback-20261205` 合入 main（Squash 或 merge 均可，保留本报告）。
2. 合入后以**仓库代码**重新构建控制器镜像并推送 GHCR（tag 按既有流水线规则，如 `kaggle-controller:<commit-sha>`）。
3. 部署侧以新镜像重启 Kaggle 控制器（替换宿主上的热修进程，使 `all(...)` 与 7200 TTL 从仓库代码生效，不再依赖热补丁）。
4. 冒烟（不启动新 Kaggle kernel，只观察既有接班链路）：
   - 制造一次槽位退役（既有 kernel 终态或手动 stop 一个槽位），观察接班反应应 **≤ 一个 tick（约 16s 量级）**，`successor_attempts` 不再连续累加；
   - 核对控制器日志/状态文件中 queue/register/claim 窗口均为 **7200s**，claim 签发 TTL 为 7200 且不超过 `MAX_TTL_S=7200`；
   - 冒烟通过标准：接班反应恢复热修后水平、TTL 三值 7200、定向测试在镜像内环境仍 81 passed。
5. 回滚预案：若冒烟异常，回滚到上一镜像 tag（彼时宿主热修仍在，`any->all` 不回归）；但 TTL 会随旧镜像回到 3600/5400/5400，需一并知晓。

## 7. 纪律与安全

- 全程只推 `fix/kaggle-pick-ttl-foldback-20261205` 分支；未合 main、未部署、未重启任何控制器、未启动 Kaggle kernel。
- 密钥/token/nonce 明文未进入代码、报告、提交或日志（既有 `_redact` 闸门保持有效；新增测试使用假 nonce 常量）。
- Gate0 复核（本回合）：凭据落位 `~/.config/git/credentials`（0600），`git ls-remote` rc=0，分支头推进 e6a4d49 → cb3e058（rebase）→ 报告提交。

