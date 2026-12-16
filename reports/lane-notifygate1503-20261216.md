# lane_notify done 门 + 幂等补写（lane-notifygate1503）

分支：`fix/lane-notify-done-gate-20261216`　基线：`origin/beta` @ `6e16ead`（派发时 `a7e1e60`，开工时 `ls-remote` 复核已前进，以现场为准）

LANE-NOTIFY-DONE-GATE-DONE

## 背景

`lane_notify kind=done` 本应在「分支已推 origin + marker」后才写，但多路结算
（laneqmvp / relaydrop / brokeranc 等）`turn_end` 后均已推分支却无 done inbox
事件，keeper 只能靠转录 + `ls-remote` 对账。

## 审计结论（beta 实现）

写入端 `deploy/codeg-mcp-workspace.py:lane_notify()` 只校验 `kind/lane_id/
external_id/seq`，对 `done` 的 `branch/commit/marker` **零校验**——空字段 done
照样落盘。读者 `deploy/lane_inbox.py:classify()` 只判 `branch/commit` 非空，
不查 `marker`、不查 commit 格式。且补写无按 commit 的去重键：无 seq 重发
done 会新增文件，结算侧想幂等补写只能自律带 seq/external_id（而 turn_end 时
这两者恰恰最可能不可靠）。

## 改动

1. **写时拒写（writer）** `deploy/codeg-mcp-workspace.py`
   - 新增 `validate_done_fields(branch, commit, marker)`：`branch`/`marker`
     非空（branch 无空白/控制字符、不以 `-` 开头）；`commit` 必须形似已推
     head——7–40 位 hex（大小写不敏感，落盘归一为小写）。**只做格式校验，
     不做网络 ls-remote**，不阻塞写入。
   - `kind=done` 且校验不过 ⇒ 写盘前直接拒写（`isError`），错误文本点名
     缺/坏字段，并给出补写调用形；一字不落（含不建 lane 目录）。
   - 工具描述/schema 同步注明 done 门。
2. **幂等补写去重（writer）**：锁内扫描既有事件，同 lane 已有同 `commit`
   的 `done`（大小写不敏感、与 external_id/seq 无关）⇒ 复用该文件原地
   覆盖，返回 `dedup=true` + `dedup_reason="same lane+commit done already
   recorded"`，不新增文件、不占限流配额。不同 commit 仍是新 done。
3. **读时同口径降级（reader）** `deploy/lane_inbox.py`
   - 新增同口径 `validate_done_fields()`（与 writer 逐字同规则）；
     `classify()` 对存量/手工 done 文件缺 `branch`/`commit`/`marker` 或
     commit 格式不对 ⇒ `unknown`，`reason` 点名坏字段。tasks.jsonl 的
     `blocked` 降级不变。
4. **结算侧补写接口** `deploy/lane_inbox.py --backfill-done`
   - 工具不可用（turn_end）时控制面直写：同一套校验、命名、锁、原子写与
     同 lane 同 commit 去重（重复补写返回原 seq/path、`dedup=true`）。
   - 例：`python3 deploy/lane_inbox.py --backfill-done --lane <id>
     --done-branch <已推分支> --done-commit <已推 head sha>
     --done-marker <marker> [--summary/--external-id/--trace]`
     （`--commit` 已被 keeper 游标占用，故补写参数带 `done-` 前缀。）
     成功 exit 0 JSON；缺字段/坏 commit ⇒ `{"ok":false,"error":"done
     requires ..."}`、exit 2、一字不落。
   - 亦可直接重调 `lane_notify(kind=done, ...)`（见下「补写路径」）。
5. **文档** `docs/lane-notify-inbox.md`：§3 去重键加 `(lane, done, commit)`，
   §5 写时/读时门，新增 §5.1 结算侧补写路径（两条路径 + keeper 仍须
   `ls-remote` 核 head 的提醒）。

### 给结算侧的补写路径（摘要，详见 docs §5.1）

```text
# 路径 A（首选）：lane_notify(kind="done", lane_id=..., branch="<已推分支>",
#   commit="<ls-remote 核到的 head sha>", marker="...", summary="...",
#   external_id="<可选>", trace="<可选>")   # seq 可省略，同 lane 同 commit 自动去重
# 路径 B（工具不可用）：python3 deploy/lane_inbox.py --backfill-done --lane ...
# 两条路重复执行均幂等；分支未推前不要补写（格式门拦不住「形似未推」的 sha）。
```

## 测试

`python3 deploy/test_lane_notify_inbox.py` —— **19 tests OK**，新增覆盖：

- `test_done_missing_fields_rejected_no_write`：缺 branch / 缺 marker /
  缺 commit / commit 太短 / 非 hex / 41 位超长等逐项拒写、可读错误点名字段、
  无文件落盘；非 done（start）不受此门影响。
- `test_done_valid_full_sha_lands_and_classifies_done`：合法 40 位 sha
  done 落盘，读者判 `done`，payload 字段齐。
- `test_done_same_lane_same_commit_deduped`：无 seq、换 external_id 重发
  同 commit ⇒ `dedup=true` 同 seq 单文件；大写 sha 同一 commit；不同
  commit 为新 done。
- `test_backfill_done_interface_idempotent_and_validated`：`write_done`
  缺字段抛可读 `ValueError` 且不建目录；合法补写落盘判 done；重复补写
  `dedup`；CLI 坏 commit exit 2 无新增。
- `test_reader_downgrades_legacy_done_bad_marker_or_commit`：存量文件缺
  marker / 坏 commit ⇒ `unknown` 且 reason 点名字段。

同时修正两处旧用例与新门冲突：限流用例改用合法 done 字段（否则会先撞
done 门）；篡改用例改为断言 writer 拒写 + 手工存量文件被读者降级。

相关回归（均通过）：

- `python3 deploy/test_codeg_mcp_workspace_socket.py`（28 tests OK）
- `python3 deploy/test_mcp_relay_override_persist.py`（17 tests OK，
  含 repo 聚合器含 lane_notify 的静态校验）
- `go test ./cmd/acp-remote/ -run 'LaneNotify|RewriteSessionLoad|RunTakeover' -count=1`（OK；本次未改 Go，仅确认 lane_notify 提供方相关测试无回归）
- CLI 冒烟：临时 inbox 下 backfill 首写 `dedup=false`、重写（大写 sha）
  `dedup=true` 同文件、坏 commit exit 2，扫描判 `done`。

## 新问题

无（未决阻塞性新问题）。

存量观察（非本次引入、不阻塞）：docs §9 的 acp-remote marker tap 仍未实现，
即「lane 忘了调工具」时仍靠本补写路径兜底；自动 tap 需先有可信 lane 身份
来源，留作单独 lane，本 lane 不越界。

## 边界

只动 bridge 仓的 `deploy/{codeg-mcp-workspace.py,lane_inbox.py,
test_lane_notify_inbox.py}`、`docs/lane-notify-inbox.md` 与本报告；
未碰 colab-lab、未直推 main、未部署/重启/改配置。合入 beta 并重建
mcp-relay/control 后由 keeper/supervisor 回测（旧控制面容器在回测前
仍是无 done 门的 writer，补写 CLI 在控制面 repo 更新后即可用）。
