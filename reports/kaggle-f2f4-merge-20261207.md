# Kaggle F2 + F4 合入报告（2026-12-07）

- lane：colab-lab 合入 lane（pi-remote 派发；本 lane 未再派发子任务）。
- 实际落点：Colab 内核容器 `hostname=b1fbb535b573`；`bridge serve -name colab-h`（roots=/work,/tmp,/content）；`BRIDGE_TASK_ID=BRIDGE_TRACE_ID=42570646`。
- 实际模型/provider：`PI_MODEL=hy-4-flash`、`PI_PROVIDER=gptload`、`PI_SESSION_ID=01a250f7-bc35-74b6-b990-a8997222de0b`；不采用题面默认模型。
- 远端：`https://github.com/stickland1101/colab-lab.git`；工作树 `/work/kaggle-f2f4-merge`（显式 fresh clone，不复用 `/work/colab-lab`）。
- 纪律：只写 colab-lab main 与证据分支 `merge/kaggle-f2f4-20261207`；未部署、未改控制器运行态、未碰 Kaggle/ModelScope 池或其他仓库主头；未打印凭据/token/nonce 明文。

## Seg0 Gate0 v3（先自证，rc=0）
- 凭据：`/work/credstage/.git-credentials`（0600，397 bytes）与 `/work/credstage/rclone.conf`（0600，7438 bytes）均存在且权限正确；按既往规范用 `git -c credential.helper='store --file=/work/credstage/.git-credentials'` 注入，凭据值未输出。
- `git ls-remote` 实测 rc=0，三锚点逐字一致：
  - `refs/heads/main e86ffc4eb7cbcb527842634aac33f452a4ec6ce6`
  - `refs/heads/fix/kaggle-f2-nonce-version-20261207 5ed9a50289b09b267725b3801a714d6fc80373d1`
  - `refs/heads/fix/kaggle-f4-input-listing-20261207 7fd759b5853a57020ee2087793608ad2b2aee895`
- 补充锚点：`refs/heads/verify/kaggle-f2-step6-20261207 cd86e1de558fdf99ffa5f65c06e6bebec0fc1585`，与题面一致；仅作证据，不代替本 lane 独立重验。
- fresh clone 后 `git rev-parse HEAD` = `e86ffc4eb7cbcb527842634aac33f452a4ec6ce6`；前提 main 与回滚点：`e86ffc4eb7cbcb527842634aac33f452a4ec6ce6`。
- Gate0 结论：PASS，未触发 KAGGLE-F2F4-MERGE-BLOCKED。

## Seg1 两路串行重放（按仓库惯例 --no-ff merge commit，0 冲突）
- 合入惯例：既往 F1/bootstrap 等均用 merge commit 入 main；两候选 merge-base 均为前提 main `e86ffc4...`，且 F2 与 F4 改动文件不相交，故采用等价 merge 而非 `rebase --onto`。
- 证据分支：`merge/kaggle-f2f4-20261207`，自前提 main `e86ffc4...` 切出，全程未 force。
- F2：`git merge --no-ff 5ed9a502...` → ort rc=0，`unmerged_paths=0`；合入提交 `0d36780af206be7e397e1cedef6d1b52f46e04f5`，父提交 `e86ffc4eb7cbcb527842634aac33f452a4ec6ce6` + `5ed9a50289b09b267725b3801a714d6fc80373d1`；4 文件（`harness/kaggle_lease.py`、`tests/test_claim.py`、`tests/test_kaggle_lease.py`、`reports/kaggle-f2-20261207.md`）。
- F4：基于新主头 `0d36780a...` 再 `git merge --no-ff 7fd759b5...` → ort rc=0，`unmerged_paths=0`；合入提交 `660e7f2cb7222355a33dd0b222ff2dd30cd32c36`，父提交 `0d36780af206be7e397e1cedef6d1b52f46e04f5` + `7fd759b5853a57020ee2087793608ad2b2aee895`；3 文件（`kaggle/bootstrap.py`、`tests/test_kaggle_f4_input_listing.py`、`reports/kaggle-f4-20261207.md`）。
- 候选尖（供 FF 推 main）= `660e7f2cb7222355a33dd0b222ff2dd30cd32c36`；`git merge-base --is-ancestor e86ffc4 660e7f2` rc=0。

## Seg2 定向与全量测试（本 lane 独立重验，不平移 step6 结论）
- 环境实测：Python 3.13.18 / pytest 8.4.2 / `HOME=/tmp` / `mcp_server_colab_exec` 与 `mcp` 均不可导入 / `rclone` 不在 PATH / `/content` 存在；与 F2 交付基线同类，未做环境归一化、未跳过、未放宽断言。
- F2 定向：`python3 -m pytest tests/test_claim.py tests/test_kaggle_lease.py -q -p no:cacheprovider -rf` → rc=0，**112 passed in 17.39s**（前提 106 → 合入 112，+6 全绿）。日志 `/tmp/kaggle-f2f4-merge/f2-target.log`。
- F4 定向：`python3 -m pytest tests/test_kaggle_f4_input_listing.py -q -p no:cacheprovider -rf` → rc=0，**5 passed in 0.08s**。日志 `/tmp/kaggle-f2f4-merge/f4-target.log`。
- 全量（仅跑一次）：`nohup setsid python3 -m pytest tests -q -p no:cacheprovider -rf` 后台完整收尾，rc=1，**25 failed, 1428 passed, 8 skipped in 383.62s**；passed = F2 全量基线 1423 + F4 新增 5，failed/skipped 未变。日志 `/tmp/kaggle-f2f4-merge/full.out`。
- 失败集提取：`grep '^FAILED ' full.out | sed 's/ - .*$//' | sort -u` → 25 行；基线 25 行取自 `reports/bootstrap-sha-hardfail-merge-20261207.md` Seg3（与题面指定基线同为 25 个节点）。
- 逐项比对：`diff -u baseline.failures merged.failures` 空输出（rc=0）；`comm -13` 新增 0、`comm -23` 缺失 0；25/25 完全一致，门禁通过。
