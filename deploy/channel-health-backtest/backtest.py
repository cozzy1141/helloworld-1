#!/usr/bin/env python3
"""channel-health 切流后回测判据（§2.2，纯标准库，只读）。

格式对齐 deploy/channel-health-enable/verify.py 与 2148 文档，不造新格式：
decision log JSONL 行 action=summary|deny|shadow_would_deny，
时间戳字段 generated_at_ms（下文 ts 即此字段），summary 含
checked/denied/mode/cutover_at_ms/reason，deny 行含
channel/classification/reason/generated_at_ms。现有格式无
selected/filtered 字段：出现时才校验（selected 不含被 deny channel、
filtered 含全部被 deny channel），缺席时以 enforce 期 action=deny
（shadow 期只写 shadow_would_deny）+ summary denied>=1 为真过滤据。

四项判据（--mode）：
  shadow   ① decision log 双快照行数严格递增、新 summary ts 严格递增
             且新鲜、checked>=1、reason 空、mode=shadow 且 cutover 未过、
             新 deny/shadow_would_deny 行字段齐；+ ③ probe 双窗递增。
  enforce  ② 新鲜 summary mode=enforce、denied>=1、新鲜 action=deny
             真行一例（字段齐；selected/filtered 若有须自洽）；
             + ③ probe 双窗递增。
  escape   ④ 停 ticker / env 关后双快照 decision log 与 probe 均无新行
             才 PASS，仍增长 FAIL（回滚负例）。
  ③ probe  channel_probe_ticks/results 只读 sqlite，或导出 JSONL
             （行含 tick_id/finished_at_ms）：tick/results 计数与
             max(finished_at_ms) 双窗严格递增且新鲜。

防假 PASS：旧行重读（计数/ts 不递增）、计数回退、前缀被替换、
陈旧/未来 ts、summary reason 非空（config_error/state_error）一律
FAIL rc=1；缺文件/缺表/缺行 UNKNOWN rc=3，计数不填 0（打印 ?）。
PASS rc=0。合并≠部署≠启用：本工具只判给定快照证据，不证明已启用。
"""
import argparse, json, sqlite3, sys, time
from pathlib import Path
from urllib.parse import quote

FUTURE_TOL_MS = 60_000


def _ts(row):
    try:
        v = int(row.get("generated_at_ms") or 0)
    except (TypeError, ValueError, AttributeError):
        return None
    return v or None


def _summaries(rows):
    return [r for r in rows if isinstance(r, dict) and r.get("action") == "summary"]


def _deny_rows(rows, actions=("deny", "shadow_would_deny")):
    return [r for r in rows if isinstance(r, dict) and r.get("action") in actions]


def _deny_field_error(rows):
    for r in _deny_rows(rows):
        missing = [k for k in ("channel", "classification", "reason") if not r.get(k)]
        if missing:
            return f"deny 行缺字段 {missing} channel={r.get('channel')!r}"
        if _ts(r) is None:
            return f"deny 行 generated_at_ms 缺失/0 channel={r.get('channel')!r}"
    return ""


def _summary_error(last, now_ms, max_age_ms, expect_mode):
    """返回 '' 或 FAIL 原因。与 verify.py check_log 同语义。"""
    if str(last.get("reason") or "").strip():
        return f"summary reason={last.get('reason')} (gate 未真消费, UNKNOWN 放行中)"
    ts = _ts(last)
    if ts is None:
        return "summary generated_at_ms 缺失/0, 新鲜度不可证"
    if ts > now_ms + FUTURE_TOL_MS:
        return f"summary 时间戳在未来 {ts - now_ms}ms (时钟/伪造行)"
    if now_ms - ts > max_age_ms:
        return f"summary 行过期 {now_ms - ts}ms > {max_age_ms}ms"
    mode = str(last.get("mode") or "")
    if mode != expect_mode:
        return f"summary mode={mode!r} != 期望 {expect_mode}"
    try:
        cutover = int(last.get("cutover_at_ms") or 0)
    except (TypeError, ValueError):
        return "summary cutover_at_ms 非整数"
    if expect_mode == "shadow" and cutover and cutover <= now_ms:
        return "shadow cutover 已过, 实际已 enforce (canary 窗口已关)"
    try:
        checked = int(last.get("checked") or 0)
    except (TypeError, ValueError):
        return "summary checked 非整数"
    if checked < 1:
        return f"summary checked={last.get('checked')}, 无候选被检"
    return ""


def evaluate_shadow(before, after, now_ms, max_age_ms):
    if not before or not after:
        return "UNKNOWN", (f"decision log 缺行 rows "
                           f"{len(before) if before else '?'}->"
                           f"{len(after) if after else '?'} (基线/后窗无行, 不填 0)")
    if len(after) < len(before):
        return "FAIL", f"行数回退 {len(before)}->{len(after)} (截断/轮转/回滚计数)"
    if len(after) == len(before):
        return "FAIL", f"行数未递增 {len(before)}->{len(after)} (旧行重读, 非新真行)"
    if after[:len(before)] != before:
        return "FAIL", "双快照前缀不一致 (旧行被替换/轮转, 递增不可证)"
    b_sum, a_sum = _summaries(before), _summaries(after)
    if not b_sum:
        return "UNKNOWN", "基线无 summary 行, summary ts 递增不可证 (等下一窗)"
    if not a_sum:
        return "UNKNOWN", "后窗无 summary 行 (router 尚未真消费)"
    new = after[len(before):]
    new_sum = _summaries(new)
    if not new_sum:
        return "FAIL", "新行无 summary (summary ts 未递增, 旧行重读面)"
    b_ts, a_ts = _ts(b_sum[-1]), _ts(a_sum[-1])
    if b_ts is None or a_ts is None or a_ts <= b_ts:
        return "FAIL", f"summary ts 未严格递增 {b_ts}->{a_ts}"
    err = _summary_error(a_sum[-1], now_ms, max_age_ms, "shadow")
    if err:
        return "FAIL", err
    err = _deny_field_error(new)
    if err:
        return "FAIL", err
    for r in new:
        ts = _ts(r)
        if ts is not None and ts > now_ms + FUTURE_TOL_MS:
            return "FAIL", f"新行时间戳在未来 {ts - now_ms}ms action={r.get('action')}"
    for r in _deny_rows(new):
        if now_ms - _ts(r) > max_age_ms:
            return "FAIL", (f"新 deny 行 ts 陈旧 {now_ms - _ts(r)}ms > {max_age_ms}ms "
                            f"channel={r.get('channel')!r} (旧行补写/伪造面)")
    return "PASS", (f"rows {len(before)}->{len(after)} summary ts {b_ts}->{a_ts} "
                    f"checked={a_sum[-1].get('checked')} denied={a_sum[-1].get('denied')} "
                    f"new_deny_rows={len(_deny_rows(new))}")


def evaluate_enforce(rows, now_ms, max_age_ms):
    if not rows:
        return "UNKNOWN", "decision log 缺行 rows=? (不填 0)"
    sums = _summaries(rows)
    if not sums:
        return "UNKNOWN", "decision log 无 summary 行 (router 尚未真消费)"
    last = sums[-1]
    err = _summary_error(last, now_ms, max_age_ms, "enforce")
    if err:
        return "FAIL", err
    try:
        denied = int(last.get("denied") or 0)
    except (TypeError, ValueError):
        return "FAIL", "summary denied 非整数"
    denies = _deny_rows(rows, ("deny",))
    shadows = _deny_rows(rows, ("shadow_would_deny",))
    if not denies:
        if shadows:
            return "FAIL", "只有 shadow_would_deny 无 action=deny (未真过滤/enforce 未生效)"
        if denied >= 1:
            return "FAIL", f"summary denied={denied} 但无 deny 真行 (计数与真行不一致)"
        return "UNKNOWN", "无 deny 真行一例 (denied=0, 尚无被过滤候选, 不填 0 冒充)"
    err = _deny_field_error(denies)
    if err:
        return "FAIL", err
    fresh = [r for r in denies
             if now_ms - max_age_ms <= _ts(r) <= now_ms + FUTURE_TOL_MS]
    if not fresh:
        newest = max(_ts(r) for r in denies)
        if newest > now_ms + FUTURE_TOL_MS:
            return "FAIL", f"deny 行时间戳在未来 {newest - now_ms}ms"
        return "FAIL", f"deny 行陈旧 {now_ms - newest}ms > {max_age_ms}ms (旧例不算切流后真行)"
    if denied < 1:
        return "FAIL", f"有 deny 真行但 summary denied={denied} (计数与真行不一致)"
    channels = sorted({str(r["channel"]) for r in fresh})
    evidence = "action=deny+summary denied"
    for holder in [last] + fresh:
        if "selected" in holder:
            sel = holder["selected"]
            if not isinstance(sel, list):
                return "FAIL", "selected 非列表 (格式与现有 decisionlog 不齐)"
            hit = [c for c in channels if c in sel]
            if hit:
                return "FAIL", f"selected 仍含被 deny channel {hit} (未真过滤)"
            evidence += "+selected 不含被 deny"
        if "filtered" in holder:
            fil = holder["filtered"]
            if not isinstance(fil, list):
                return "FAIL", "filtered 非列表 (格式与现有 decisionlog 不齐)"
            miss = [c for c in channels if c not in fil]
            if miss:
                return "FAIL", f"filtered 未含被 deny channel {miss} (过滤证据不自洽)"
            evidence += "+filtered 含被 deny"
    return "PASS", (f"deny 真行 {len(fresh)} 例 channels={channels} "
                    f"summary denied={denied} checked={last.get('checked')} "
                    f"证据={evidence}")


def _read_db(path):
    """-> (snap dict|None, state, msg)。snap: ticks/results/max_finished/latest_results"""
    p = Path(path)
    if not p.exists():
        return None, "UNKNOWN", f"DB 不存在: {path}"
    try:
        con = sqlite3.connect(f"file:{quote(str(p))}?mode=ro", uri=True)
        try:
            tables = {r[0] for r in con.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name IN "
                "('channel_probe_ticks','channel_probe_results')")}
            if tables != {"channel_probe_ticks", "channel_probe_results"}:
                return None, "UNKNOWN", (
                    f"probe 表缺失 {sorted({'channel_probe_ticks', 'channel_probe_results'} - tables)}"
                    " (迁移未跑/旧镜像)")
            ticks = con.execute("SELECT COUNT(*) FROM channel_probe_ticks").fetchone()[0]
            results = con.execute("SELECT COUNT(*) FROM channel_probe_results").fetchone()[0]
            row = con.execute(
                "SELECT tick_id, finished_at_ms FROM channel_probe_ticks "
                "ORDER BY finished_at_ms DESC, tick_id DESC LIMIT 1").fetchone()
            if not row:
                return None, "UNKNOWN", "channel_probe_ticks 无行 ticks=? (ticker 未跑, 不填 0)"
            latest_results = con.execute(
                "SELECT COUNT(*) FROM channel_probe_results WHERE tick_id=?",
                (row[0],)).fetchone()[0]
            return {"ticks": ticks, "results": results,
                    "max_finished": int(row[1]), "latest_tick": row[0],
                    "latest_results": latest_results}, "", ""
        finally:
            con.close()
    except sqlite3.Error as e:
        return None, "UNKNOWN", f"DB 读取失败 {e}"


def evaluate_probe_db(before_path, after_path, now_ms, max_age_ms):
    b, st, msg = _read_db(before_path)
    if b is None:
        return st, f"基线 {msg}"
    a, st, msg = _read_db(after_path)
    if a is None:
        return st, f"后窗 {msg}"
    if a["ticks"] < b["ticks"] or a["results"] < b["results"]:
        return "FAIL", (f"probe 计数回退 ticks {b['ticks']}->{a['ticks']} "
                        f"results {b['results']}->{a['results']}")
    if not (a["ticks"] > b["ticks"] and a["results"] > b["results"]
            and a["max_finished"] > b["max_finished"]):
        return "FAIL", (f"probe 未严格递增 ticks {b['ticks']}->{a['ticks']} "
                        f"results {b['results']}->{a['results']} "
                        f"max_finished {b['max_finished']}->{a['max_finished']} (旧行重读)")
    if a["latest_results"] < 1:
        return "FAIL", f"最新 tick {a['latest_tick']} 无 results 行"
    if a["max_finished"] > now_ms + FUTURE_TOL_MS:
        return "FAIL", f"最新 tick 时间戳在未来 {a['max_finished'] - now_ms}ms"
    if now_ms - a["max_finished"] > max_age_ms:
        return "FAIL", (f"最新 tick 过期 {now_ms - a['max_finished']}ms > "
                        f"{max_age_ms}ms (ticker 停)")
    return "PASS", (f"ticks {b['ticks']}->{a['ticks']} results "
                    f"{b['results']}->{a['results']} max_finished "
                    f"{b['max_finished']}->{a['max_finished']}")


def evaluate_probe_rows(before, after, now_ms, max_age_ms):
    if not before or not after:
        return "UNKNOWN", (f"probe 导出缺行 rows "
                           f"{len(before) if before else '?'}->"
                           f"{len(after) if after else '?'} (不填 0)")
    if len(after) < len(before):
        return "FAIL", f"probe 导出行数回退 {len(before)}->{len(after)}"
    if len(after) == len(before):
        return "FAIL", f"probe 导出行数未递增 {len(before)}->{len(after)} (旧行重读)"
    if after[:len(before)] != before:
        return "FAIL", "probe 导出双快照前缀不一致 (旧行被替换)"
    def fins(rows):
        out = []
        for r in rows:
            if isinstance(r, dict) and r.get("finished_at_ms") is not None:
                try:
                    out.append(int(r["finished_at_ms"]))
                except (TypeError, ValueError):
                    pass
        return out
    b_fin, a_fin = fins(before), fins(after)
    if not b_fin or not a_fin:
        return "UNKNOWN", "probe 导出无 finished_at_ms, 新鲜度/递增不可证"
    if max(a_fin) <= max(b_fin):
        return "FAIL", f"probe max(finished_at_ms) 未递增 {max(b_fin)}->{max(a_fin)}"
    if max(a_fin) > now_ms + FUTURE_TOL_MS:
        return "FAIL", f"probe 最新 finished_at_ms 在未来 {max(a_fin) - now_ms}ms"
    if now_ms - max(a_fin) > max_age_ms:
        return "FAIL", f"probe 最新 finished_at_ms 过期 {now_ms - max(a_fin)}ms > {max_age_ms}ms"
    return "PASS", (f"probe rows {len(before)}->{len(after)} "
                    f"max_finished {max(b_fin)}->{max(a_fin)}")


def evaluate_escape_log(before, after):
    if not before or not after:
        return "UNKNOWN", (f"decision log 缺行 rows "
                           f"{len(before) if before else '?'}->"
                           f"{len(after) if after else '?'} (无基线不可证已停, 不填 0)")
    if len(after) > len(before):
        return "FAIL", (f"逃生后 decision log 仍增长 {len(before)}->{len(after)} "
                        "(env 未关/router 仍消费)")
    if len(after) < len(before):
        return "FAIL", f"decision log 行数回退 {len(before)}->{len(after)} (截断/轮转, 不可证已停)"
    if after != before:
        return "FAIL", "decision log 行数未变但内容被替换 (不可证已停)"
    return "PASS", f"decision log 无新行 rows {len(before)}->{len(after)}"


def evaluate_escape_db(before_path, after_path):
    b, st, msg = _read_db(before_path)
    if b is None:
        return st, f"基线 {msg}"
    a, st, msg = _read_db(after_path)
    if a is None:
        return st, f"后窗 {msg}"
    if a["ticks"] > b["ticks"] or a["results"] > b["results"] \
            or a["max_finished"] > b["max_finished"]:
        return "FAIL", (f"逃生后 probe 仍增长 ticks {b['ticks']}->{a['ticks']} "
                        f"results {b['results']}->{a['results']} "
                        f"max_finished {b['max_finished']}->{a['max_finished']} (ticker 未停)")
    if a["ticks"] < b["ticks"] or a["results"] < b["results"] \
            or a["max_finished"] < b["max_finished"]:
        return "FAIL", (f"probe 计数回退 ticks {b['ticks']}->{a['ticks']} "
                        f"results {b['results']}->{a['results']} (不可证已停)")
    return "PASS", (f"probe 无新行 ticks {b['ticks']}->{a['ticks']} "
                    f"results {b['results']}->{a['results']}")


def evaluate_escape_rows(before, after):
    if not before or not after:
        return "UNKNOWN", "probe 导出缺行 rows=? (无基线不可证已停, 不填 0)"
    if len(after) > len(before):
        return "FAIL", f"逃生后 probe 导出仍增长 {len(before)}->{len(after)} (ticker 未停)"
    if len(after) < len(before) or after != before:
        return "FAIL", f"probe 导出回退/被替换 {len(before)}->{len(after)} (不可证已停)"
    return "PASS", f"probe 导出无新行 rows {len(before)}->{len(after)}"


def load_jsonl(path):
    """-> (rows|None, bad, msg)。缺文件 rows=None。"""
    p = Path(path)
    if not p.exists():
        return None, 0, f"文件不存在: {path}"
    rows, bad = [], 0
    for line in p.read_text(errors="replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            r = json.loads(line)
        except json.JSONDecodeError:
            bad += 1; continue
        if not isinstance(r, dict):
            bad += 1; continue
        rows.append(r)
    return rows, bad, ""


def verdict(results):
    states = [s for s, _ in results]
    if "FAIL" in states:
        return "FAIL", 1
    if "UNKNOWN" in states:
        return "UNKNOWN", 3
    return "PASS", 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="channel-health 切流后回测判据")
    ap.add_argument("--mode", choices=["shadow", "enforce", "escape"], required=True)
    ap.add_argument("--decision-log", default="", help="live decision log (双快照)")
    ap.add_argument("--before-log", default="", help="回放: 基线 decision log 快照")
    ap.add_argument("--after-log", default="", help="回放: 后窗 decision log 快照")
    ap.add_argument("--db", default="", help="live bridge.db (只读 sqlite 双快照)")
    ap.add_argument("--before-db", default="")
    ap.add_argument("--after-db", default="")
    ap.add_argument("--probe-jsonl", default="", help="live probe 导出 JSONL (双快照)")
    ap.add_argument("--before-probe", default="")
    ap.add_argument("--after-probe", default="")
    ap.add_argument("--interval-s", type=float, default=None,
                    help="live 双快照间隔秒 (默认 240=2 ticker 周期; enforce 只查 deny 可 --interval-s 0 --skip-probe)")
    ap.add_argument("--max-age-min", type=float, default=10.0)
    ap.add_argument("--now-ms", type=int, default=0,
                    help="回放快照时注入判定时刻 (默认真实 now)")
    ap.add_argument("--skip-probe", action="store_true",
                    help="显式跳过 probe 项 (判据不完整, 汇报须注明)")
    a = ap.parse_args(argv)
    interval = a.interval_s if a.interval_s is not None else 240.0
    max_age = int(a.max_age_min * 60 * 1000)
    results = []  # (label, state, msg)

    # --- 取快照: 回放对优先, 否则 live 双读 ---
    log_pair = bool(a.before_log or a.after_log)
    db_pair = bool(a.before_db or a.after_db)
    probe_pair = bool(a.before_probe or a.after_probe)
    live = not (log_pair or db_pair or probe_pair)

    before_log = after_log = None
    before_probe = after_probe = None
    before_db = after_db = ""
    if live:
        if a.decision_log:
            before_log = load_jsonl(a.decision_log)
        if a.probe_jsonl:
            before_probe = load_jsonl(a.probe_jsonl)
        if a.db:
            before_db = a.db
            # live DB 双窗靠间隔后重读同一路径: 先记基线计数, 后窗再读
            snap, st, msg = _read_db(a.db)
            before_db_snap = (snap, st, msg)
        else:
            before_db_snap = None
        if interval > 0 and (a.decision_log or a.db or a.probe_jsonl):
            print(f"双快照间隔 {interval}s ...")
            time.sleep(interval)
        if a.decision_log:
            after_log = load_jsonl(a.decision_log)
        if a.probe_jsonl:
            after_probe = load_jsonl(a.probe_jsonl)
        if a.db:
            after_db = a.db
    else:
        if log_pair:
            before_log = load_jsonl(a.before_log) if a.before_log else (None, 0, "缺 --before-log")
            after_log = load_jsonl(a.after_log) if a.after_log else (None, 0, "缺 --after-log")
        if probe_pair:
            before_probe = load_jsonl(a.before_probe) if a.before_probe else (None, 0, "缺 --before-probe")
            after_probe = load_jsonl(a.after_probe) if a.after_probe else (None, 0, "缺 --after-probe")
        before_db, after_db = a.before_db, a.after_db
        before_db_snap = None

    now_ms = a.now_ms or int(time.time() * 1000)

    # --- decision log 项 ---
    if before_log is None and after_log is None:
        results.append(("decision-log", "UNKNOWN", "未给 --decision-log/--before-log+--after-log"))
    else:
        (b_rows, b_bad, b_msg), (a_rows, a_bad, a_msg) = before_log, after_log
        if b_rows is None or a_rows is None:
            results.append(("decision-log", "UNKNOWN",
                            f"基线 {b_msg or 'ok'}; 后窗 {a_msg or 'ok'} (缺文件不填 0)"))
        elif b_bad or a_bad:
            results.append(("decision-log", "FAIL",
                            f"坏行基线 {b_bad} 后窗 {a_bad} (JSON 坏/非对象行)"))
        elif a.mode == "shadow":
            results.append(("① shadow decision-log",) + evaluate_shadow(b_rows, a_rows, now_ms, max_age))
        elif a.mode == "enforce":
            results.append(("② enforce deny",) + evaluate_enforce(a_rows, now_ms, max_age))
        else:
            results.append(("④ escape decision-log",) + evaluate_escape_log(b_rows, a_rows))

    # --- probe 项 ---
    if a.skip_probe:
        print("probe: SKIP (--skip-probe 显式跳过, 判据不完整)")
    elif before_db or after_db:
        if live and before_db_snap is not None:
            # live 同路径: 用基线快照计数与后窗重读比对
            snap_b, st_b, msg_b = before_db_snap
            if snap_b is None:
                results.append(("③ probe-db", st_b, f"基线 {msg_b}"))
            else:
                # 临时把基线计数塞回 evaluate 路径: 直接内联比对
                snap_a, st_a, msg_a = _read_db(after_db)
                if snap_a is None:
                    results.append(("③ probe-db", st_a, f"后窗 {msg_a}"))
                elif a.mode == "escape":
                    grow = (snap_a["ticks"] > snap_b["ticks"]
                            or snap_a["results"] > snap_b["results"]
                            or snap_a["max_finished"] > snap_b["max_finished"])
                    back = (snap_a["ticks"] < snap_b["ticks"]
                            or snap_a["results"] < snap_b["results"]
                            or snap_a["max_finished"] < snap_b["max_finished"])
                    if grow:
                        results.append(("④ escape probe-db", "FAIL",
                                        f"逃生后 probe 仍增长 ticks {snap_b['ticks']}->{snap_a['ticks']} (ticker 未停)"))
                    elif back:
                        results.append(("④ escape probe-db", "FAIL", "probe 计数回退 (不可证已停)"))
                    else:
                        results.append(("④ escape probe-db", "PASS",
                                        f"probe 无新行 ticks {snap_b['ticks']}->{snap_a['ticks']}"))
                else:
                    # 复用 evaluate_probe_db 的判据需两路径; live 用计数等价判据
                    if snap_a["ticks"] < snap_b["ticks"] or snap_a["results"] < snap_b["results"]:
                        results.append(("③ probe-db", "FAIL", "probe 计数回退"))
                    elif not (snap_a["ticks"] > snap_b["ticks"]
                              and snap_a["results"] > snap_b["results"]
                              and snap_a["max_finished"] > snap_b["max_finished"]):
                        results.append(("③ probe-db", "FAIL",
                                        f"probe 未严格递增 ticks {snap_b['ticks']}->{snap_a['ticks']} (旧行重读)"))
                    elif snap_a["latest_results"] < 1:
                        results.append(("③ probe-db", "FAIL", "最新 tick 无 results 行"))
                    elif snap_a["max_finished"] > now_ms + FUTURE_TOL_MS:
                        results.append(("③ probe-db", "FAIL", "最新 tick 时间戳在未来"))
                    elif now_ms - snap_a["max_finished"] > max_age:
                        results.append(("③ probe-db", "FAIL", "最新 tick 过期 (ticker 停)"))
                    else:
                        results.append(("③ probe-db", "PASS",
                                        f"ticks {snap_b['ticks']}->{snap_a['ticks']} "
                                        f"results {snap_b['results']}->{snap_a['results']}"))
        elif not before_db or not after_db:
            results.append(("probe-db", "UNKNOWN", "缺 --before-db/--after-db 之一 (不填 0)"))
        elif a.mode == "escape":
            results.append(("④ escape probe-db",) + evaluate_escape_db(before_db, after_db))
        else:
            results.append(("③ probe-db",) + evaluate_probe_db(before_db, after_db, now_ms, max_age))
    elif before_probe is not None or after_probe is not None:
        (b_rows, b_bad, b_msg), (a_rows, a_bad, a_msg) = before_probe, after_probe
        if b_rows is None or a_rows is None:
            results.append(("probe-jsonl", "UNKNOWN",
                            f"基线 {b_msg or 'ok'}; 后窗 {a_msg or 'ok'} (缺文件不填 0)"))
        elif b_bad or a_bad:
            results.append(("probe-jsonl", "FAIL", f"坏行基线 {b_bad} 后窗 {a_bad}"))
        elif a.mode == "escape":
            results.append(("④ escape probe-jsonl",) + evaluate_escape_rows(b_rows, a_rows))
        else:
            results.append(("③ probe-jsonl",) + evaluate_probe_rows(b_rows, a_rows, now_ms, max_age))
    else:
        results.append(("probe", "UNKNOWN", "未给 --db/--probe-jsonl (或 --skip-probe 显式跳过)"))

    for label, state, msg in results:
        print(f"{label}: {state} {msg}")
    v, code = verdict([(s, m) for _, s, m in results])
    print(f"OVERALL: {v} mode={a.mode}")
    return code


if __name__ == "__main__":
    sys.exit(main())
