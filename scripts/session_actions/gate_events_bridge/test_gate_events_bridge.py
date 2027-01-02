"""Red-phase frozen tests for scripts/session_actions/gate_events_bridge/gate_events_bridge.py.

phase: red
change_kind: infra
test_types: integration, acceptance, regression
required test types (infra): integration / acceptance / regression
scenarios_pointer: scenarios/gate-events-bridge-table.scenarios.json
then_hash: 30b6add39f56ee85e8479d085174706f41669906a1d11174174cb040c27b24f8
scenario_author: main-20270102 (author != owner 71218240)
scenario_count: 8
trace: 0/0 (bdd-trace.json is produced by CI; never hand-filled)
evidence_spec: {"component": "relay", "surface": "db", "keyword": "keeper_gate_events_bridge"}
example_mapping: {"rules": ["事件append-only", "同input_hash只判一次"], "examples": ["双写对账零差"], "open_questions": []}
true_row_keywords: keeper_gate_events_bridge
diff_pct: >=80
mutation: >=90 (infra exemption noted; boundary/idempotency assertions still cover it)
property: event_id/input_hash determinism + cache idempotency + SQLite append idempotency

Frozen API and contracts (green/blue must not edit these assertions):
  event_id(row_id, gate, transition, input_hash) ==
    sha256(f"{row_id}|{gate}|{transition}|{input_hash}").hexdigest()
  input_hash(row, transition) is deterministic for same row+transition and
    changes when then_hash/author/kinds/red_cards/evidence_spec changes.
  judge_once(store, row, transition, judge_fn):
    - store is a mutable dict; unique events are appended to store["events"];
      cache reuse does not append a second event.
    - judge_fn returns a decision dict with verdict/codes/input_refs/judge/revision.
    - first call writes an event with event_id/row_id/gate/transition/input_hash/
      verdict/codes/input_refs/judge/revision/keyword=
      "keeper_gate_events_bridge".
    - second call with same input_hash is a cache hit: judge_fn is not called and
      the cached verdict is returned.
    - store["summary"] is one line:
      "gate_events 判=<fresh> 复用=<hits> 过=<pass> 拦=<block> 豁免=<exempt> 总=<unique>"
      where 判 counts first-time judge_fn calls, 复用 counts cache hits, and 总 is
      the number of unique stored events.
  append_sqlite(path, events):
    - creates table keeper_gate_events;
    - INSERT OR IGNORE semantics; duplicate append inserts 0 new rows;
    - triggers reject UPDATE and DELETE (sqlite3.DatabaseError/IntegrityError);
    - rows retain the identifiable keyword keeper_gate_events_bridge.
    - returns inserted count (int, or a dict carrying inserted/new/count).
  reconcile_counts(local_ids, bridge_ids):
    - returns {local, bridge, matched, only_local, only_bridge, conflict, verdict}.
    - reachable zero diff: all only_*=0, conflict=[], verdict="OK".
    - reachable drift: conflict contains both sides' differing ids, verdict="DRIFT",
      with no automatic resolution.
    - bridge_ids=None: verdict="UNKNOWN", bridge/matched/only_* are None (never a
      fake 0), neutral text contains no "Error".
    - empty/empty is a neutral zero diff with no "Error".

Scenario coverage:
  S1 happy       : event_id formula/idempotency, complete judged event,
                   append_sqlite table+INSERT OR IGNORE+keyword, zero reconcile.
  S2 boundary    : every event_id field changes id; input_hash sensitive to
                   then_hash/author/kinds/red_cards/evidence_spec; same input_hash
                   judged once; empty reconcile zero.
  S3 error       : SQLite triggers reject UPDATE/DELETE; drift enters conflict
                   without auto-resolution; bridge unreachable isolates local
                   truth; redline/block verdict is never upgraded to pass.
  S4 wiring      : judge_once -> append_sqlite -> reconcile_counts integration
                   chain and keeper one-line summary are directly assertable.
  S5 regression  : pass/block/exempt verdicts and cache/replay accounting do not
                   regress; replay inserts zero and reconciles zero.
  S6 behavior    : the one-line keeper segment is text-assertable and exposes
                   gate_events 判/复用/过/拦/豁免/总.
  S7 lifecycle   : four questions covered in one flow: keeper table registration,
                   old truth file absent while SQLite survives, neutral degraded
                   UNKNOWN after removal/unreachable, epoch restore reconciles zero.
  S8 presentation: expected empty and bridge unreachable stay neutral with no
                   "Error" text; only drift is red/DRIFT and carries numeric
                   only_local/only_bridge + conflict ids.
"""
import copy
import hashlib
import json
import os
import sqlite3
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

_IMPORT_ERROR = None
try:
    from gate_events_bridge import event_id, input_hash, judge_once, append_sqlite, reconcile_counts
except Exception as exc:  # missing gate_events_bridge.py / frozen API -> red
    _IMPORT_ERROR = exc
    event_id = input_hash = judge_once = append_sqlite = reconcile_counts = None

ROW_ID = "gate-events-bridge-table"
THEN_HASH = "30b6add39f56ee85e8479d085174706f41669906a1d11174174cb040c27b24f8"
KEYWORD = "keeper_gate_events_bridge"
RECONCILE_KEYS = {"local", "bridge", "matched", "only_local", "only_bridge"}
ALL_RESULT_KEYS = RECONCILE_KEYS | {"conflict", "verdict"}


def _base_row(row_id=ROW_ID):
    return {
        "id": row_id,
        "gate": "green",
        "then_hash": THEN_HASH,
        "author": "main-20270102",
        "kinds": [
            "happy",
            "boundary",
            "error",
            "wiring",
            "regression",
            "behavior",
            "lifecycle",
            "presentation",
        ],
        "red_cards": 0,
        "evidence_spec": {
            "component": "relay",
            "surface": "db",
            "keyword": KEYWORD,
        },
    }


def _decision(verdict, codes=None, input_refs=None, judge="gate-judge", revision=1):
    return {
        "verdict": verdict,
        "codes": list(codes or []),
        "input_refs": list(input_refs or []),
        "judge": judge,
        "revision": revision,
    }


def _sample_event(row=None, transition="red->green", verdict="pass", revision=7):
    row = row or _base_row()
    value_hash = input_hash(row, transition)
    gate = row.get("gate") or "green"
    return {
        "event_id": event_id(row["id"], gate, transition, value_hash),
        "row_id": row["id"],
        "gate": gate,
        "transition": transition,
        "input_hash": value_hash,
        "verdict": verdict,
        "codes": ["R13"] if verdict == "block" else [],
        "input_refs": ["row:%s" % row["id"]],
        "judge": "gate-judge",
        "revision": revision,
        "keyword": KEYWORD,
    }


def _db_rows(path):
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    try:
        return [
            dict(row)
            for row in conn.execute("SELECT * FROM keeper_gate_events").fetchall()
        ]
    finally:
        conn.close()


def _db_row_count(path):
    conn = sqlite3.connect(path)
    try:
        return conn.execute("SELECT COUNT(*) FROM keeper_gate_events").fetchone()[0]
    finally:
        conn.close()


def _conflict_ids(items):
    found = set()
    for item in items or []:
        if isinstance(item, dict):
            for key in ("id", "event_id", "row_id"):
                if key in item:
                    found.add(str(item[key]))
                    break
            else:
                found.add(str(item))
        else:
            found.add(str(item))
    return found


class GateEventsBridgeRedTestBase(unittest.TestCase):
    def setUp(self):
        if _IMPORT_ERROR is not None:
            raise _IMPORT_ERROR

    def assert_inserted_count(self, result, expected):
        if isinstance(result, bool):
            self.fail("append_sqlite returned bool instead of inserted count: %r" % (result,))
        if isinstance(result, int):
            actual = result
        elif isinstance(result, dict):
            actual = None
            for key in ("inserted", "new_inserted", "new", "count"):
                value = result.get(key)
                if isinstance(value, int) and not isinstance(value, bool):
                    actual = value
                    break
            if actual is None:
                self.fail("append_sqlite result lacks numeric inserted count: %r" % (result,))
        elif isinstance(result, (tuple, list)) and result and isinstance(result[0], int):
            actual = result[0]
        else:
            self.fail("append_sqlite must return inserted count, got %r" % (result,))
        self.assertEqual(actual, expected, "inserted count mismatch: %r" % (result,))

    def assert_neutral_no_error(self, result):
        text = json.dumps(result, ensure_ascii=False, default=str, sort_keys=True)
        self.assertNotIn("Error", text)
        self.assertNotIn("ERROR", text)

    def assert_reconcile_shape(self, result):
        self.assertIsInstance(result, dict)
        self.assertTrue(
            ALL_RESULT_KEYS.issubset(result.keys()),
            "missing reconcile fields: %r" % (sorted(ALL_RESULT_KEYS - set(result.keys())),),
        )


class TestS1HappyContractAndAppend(GateEventsBridgeRedTestBase):
    def test_s1_event_id_exact_sha256_formula_and_stability(self):
        """S1 happy: event_id is exact sha256(row|gate|transition|input_hash)."""
        row_id, gate, transition, value_hash = (
            ROW_ID,
            "green",
            "red->green",
            "a" * 64,
        )
        expected = hashlib.sha256(
            f"{row_id}|{gate}|{transition}|{value_hash}".encode("utf-8")
        ).hexdigest()
        actual = event_id(row_id, gate, transition, value_hash)
        self.assertEqual(actual, expected)
        self.assertRegex(actual, r"^[0-9a-f]{64}$")
        self.assertEqual(actual, event_id(row_id, gate, transition, value_hash))

    def test_s1_judge_once_writes_complete_event_and_reuses_keyword(self):
        """S1 happy: first judge writes complete event with evidence keyword."""
        row = _base_row()
        calls = []

        def judge_fn(*args, **kwargs):
            calls.append((args, kwargs))
            return _decision(
                "pass",
                codes=["fast_path"],
                input_refs=["envelope:then_hash", "row:%s" % ROW_ID],
                judge="gate-judge",
                revision=3,
            )

        store = {"events": []}
        event = judge_once(store, row, "red->green", judge_fn)
        self.assertEqual(len(calls), 1)
        self.assertIsInstance(event, dict)
        for field in (
            "event_id",
            "row_id",
            "gate",
            "transition",
            "input_hash",
            "verdict",
            "codes",
            "input_refs",
            "judge",
            "revision",
            "keyword",
        ):
            self.assertIn(field, event, "judged event missing field %s" % field)
        self.assertTrue(event.get("gate"), "gate must be identifiable")
        self.assertEqual(event["row_id"], ROW_ID)
        self.assertEqual(event["transition"], "red->green")
        expected_hash = input_hash(row, "red->green")
        self.assertEqual(event["input_hash"], expected_hash)
        self.assertEqual(
            event["event_id"],
            event_id(ROW_ID, event["gate"], "red->green", expected_hash),
        )
        self.assertEqual(event["verdict"], "pass")
        self.assertEqual(event["codes"], ["fast_path"])
        self.assertEqual(event["input_refs"], ["envelope:then_hash", "row:%s" % ROW_ID])
        self.assertEqual(event["judge"], "gate-judge")
        self.assertEqual(event["revision"], 3)
        self.assertEqual(event["keyword"], KEYWORD)
        self.assertEqual(len(store.get("events", [])), 1)

    def test_s1_append_sqlite_table_idempotent_and_keyword_identifiable(self):
        """S1 happy: table created, INSERT OR IGNORE idempotent, keyword visible."""
        event = _sample_event()
        with tempfile.TemporaryDirectory() as tmpdir:
            path = os.path.join(tmpdir, "gate-events.db")
            first = append_sqlite(path, [event])
            self.assert_inserted_count(first, 1)
            repeat = append_sqlite(path, [event])
            self.assert_inserted_count(repeat, 0)
            self.assertEqual(_db_row_count(path), 1)
            rows = _db_rows(path)
            self.assertEqual(len(rows), 1)
            row_text = json.dumps(rows, ensure_ascii=False, default=str, sort_keys=True)
            self.assertIn(KEYWORD, row_text)
            self.assertIn(event["event_id"], row_text)

    def test_s1_reconcile_same_ids_zero_diff_and_neutral(self):
        """S1 happy: dual-write reconciliation zero diff across five counts."""
        local_ids = ["evt-1", "evt-2", "evt-3"]
        result = reconcile_counts(local_ids, list(local_ids))
        self.assert_reconcile_shape(result)
        self.assertEqual(result["local"], 3)
        self.assertEqual(result["bridge"], 3)
        self.assertEqual(result["matched"], 3)
        self.assertEqual(result["only_local"], 0)
        self.assertEqual(result["only_bridge"], 0)
        self.assertEqual(result.get("conflict", []), [])
        self.assertEqual(result["verdict"], "OK")
        self.assert_neutral_no_error(result)


class TestS2BoundaryAndInputHash(GateEventsBridgeRedTestBase):
    def test_s2_event_id_changes_when_any_field_changes(self):
        """S2 boundary: changing any event_id component changes the id."""
        base_args = (ROW_ID, "green", "red->green", "b" * 64)
        base = event_id(*base_args)
        variants = [
            (ROW_ID + "-x", "green", "red->green", "b" * 64),
            (ROW_ID, "blue", "red->green", "b" * 64),
            (ROW_ID, "green", "green->blue", "b" * 64),
            (ROW_ID, "green", "red->green", "c" * 64),
        ]
        for args in variants:
            with self.subTest(args=args):
                self.assertNotEqual(event_id(*args), base)
        self.assertEqual(
            len({base, *(event_id(*args) for args in variants)}),
            len(variants) + 1,
        )

    def test_s2_input_hash_stable_and_sensitive_to_frozen_fields(self):
        """S2 boundary: same row+transition same hash; five frozen fields alter it."""
        row = _base_row()
        transition = "red->green"
        base_hash = input_hash(row, transition)
        self.assertRegex(base_hash, r"^[0-9a-f]{64}$")
        self.assertEqual(base_hash, input_hash(copy.deepcopy(row), transition))

        mutators = {
            "then_hash": lambda r: r.__setitem__("then_hash", "f" * 64),
            "author": lambda r: r.__setitem__("author", "other-author"),
            "kinds": lambda r: r["kinds"].append("extra_kind"),
            "red_cards": lambda r: r.__setitem__("red_cards", 1),
            "evidence_spec": lambda r: r["evidence_spec"].__setitem__(
                "keyword", "different_keyword"
            ),
        }
        for field, mutate in mutators.items():
            with self.subTest(field=field):
                candidate = copy.deepcopy(row)
                mutate(candidate)
                self.assertNotEqual(
                    input_hash(candidate, transition),
                    base_hash,
                    "%s change must change input_hash" % field,
                )
        self.assertNotEqual(input_hash(row, "green->blue"), base_hash)

    def test_s2_same_input_hash_judged_once_with_cached_verdict(self):
        """S2 boundary: duplicate input_hash does not judge twice."""
        row = _base_row()
        calls = []

        def first_judge(*args, **kwargs):
            calls.append(1)
            return _decision("pass", codes=[], input_refs=["in:1"], revision=1)

        store = {"events": []}
        first = judge_once(store, row, "red->green", first_judge)
        self.assertEqual(len(calls), 1)

        def forbidden_judge(*args, **kwargs):
            calls.append(2)
            raise AssertionError("judge_fn must not be called on cache hit")

        second = judge_once(
            store, copy.deepcopy(row), "red->green", forbidden_judge
        )
        self.assertEqual(len(calls), 1)
        self.assertEqual(len(store.get("events", [])), 1)
        self.assertEqual(second["event_id"], first["event_id"])
        self.assertEqual(second["input_hash"], first["input_hash"])
        self.assertEqual(second["verdict"], "pass")
        self.assertEqual(second["codes"], [])
        self.assertEqual(second["input_refs"], ["in:1"])
        self.assertEqual(second["judge"], "gate-judge")
        self.assertEqual(second["revision"], 1)

    def test_s2_empty_reconcile_is_zero_diff_neutral(self):
        """S2 boundary: empty/empty is a neutral zero reconciliation."""
        result = reconcile_counts([], [])
        self.assert_reconcile_shape(result)
        for key in RECONCILE_KEYS:
            self.assertEqual(result[key], 0, "%s must be 0 for empty sets" % key)
        self.assertEqual(result.get("conflict", []), [])
        self.assertEqual(result["verdict"], "OK")
        self.assert_neutral_no_error(result)


class TestS3ErrorIsolationAndRedlines(GateEventsBridgeRedTestBase):
    def test_s3_append_sqlite_triggers_reject_update_and_delete(self):
        """S3 error: append-only triggers reject UPDATE and DELETE."""
        event = _sample_event(verdict="block")
        with tempfile.TemporaryDirectory() as tmpdir:
            path = os.path.join(tmpdir, "gate-events.db")
            self.assert_inserted_count(append_sqlite(path, [event]), 1)
            for label, sql in (
                ("update", "UPDATE keeper_gate_events SET event_id = 'tampered'"),
                ("delete", "DELETE FROM keeper_gate_events"),
            ):
                with self.subTest(operation=label):
                    conn = sqlite3.connect(path)
                    try:
                        with self.assertRaises(sqlite3.DatabaseError):
                            conn.execute(sql)
                            conn.commit()
                    finally:
                        conn.close()
                    self.assertEqual(_db_row_count(path), 1)
            rows = _db_rows(path)
            self.assertIn(event["event_id"], json.dumps(rows, default=str))

    def test_s3_reconcile_drift_conflict_list_without_auto_resolution(self):
        """S3 error: drift ids go to conflict list; counts are not auto-resolved."""
        local_ids = ["evt-1", "evt-2", "evt-3"]
        bridge_ids = ["evt-1", "evt-3", "evt-4"]
        result = reconcile_counts(local_ids, bridge_ids)
        self.assert_reconcile_shape(result)
        self.assertEqual(result["local"], 3)
        self.assertEqual(result["bridge"], 3)
        self.assertEqual(result["matched"], 2)
        self.assertEqual(result["only_local"], 1)
        self.assertEqual(result["only_bridge"], 1)
        self.assertEqual(result["verdict"], "DRIFT")
        self.assertEqual(_conflict_ids(result["conflict"]), {"evt-2", "evt-4"})
        # Neither side is rewritten or silently chosen as the winner.
        self.assertEqual(result["local"], len(local_ids))
        self.assertEqual(result["bridge"], len(bridge_ids))

    def test_s3_redline_block_is_not_upgraded_and_sqlite_local_truth_survives(self):
        """S3 error: redline block refused; unreachable bridge keeps local DB truth."""
        row = _base_row()
        redline_calls = []

        def redline_judge(*args, **kwargs):
            redline_calls.append(1)
            return _decision(
                "block",
                codes=["redline_reject"],
                input_refs=["policy:redline"],
                revision=2,
            )

        store = {"events": []}
        blocked = judge_once(store, row, "red->green", redline_judge)
        self.assertEqual(blocked["verdict"], "block")
        self.assertIn("redline_reject", blocked["codes"])
        self.assertEqual(len(redline_calls), 1)

        # A later pass-shaped judge must not override the cached redline verdict.
        cached = judge_once(
            store,
            copy.deepcopy(row),
            "red->green",
            lambda *a, **k: _decision("pass"),
        )
        self.assertEqual(cached["verdict"], "block")
        self.assertEqual(len(redline_calls), 1)

        with tempfile.TemporaryDirectory() as tmpdir:
            path = os.path.join(tmpdir, "gate-events.db")
            self.assert_inserted_count(append_sqlite(path, [blocked]), 1)
            rows = _db_rows(path)
            self.assertEqual(len(rows), 1)
            local_ids = [blocked["event_id"]]
            result = reconcile_counts(local_ids, None)
            self.assert_reconcile_shape(result)
            self.assertEqual(result["verdict"], "UNKNOWN")
            self.assert_neutral_no_error(result)
            # Local keeper truth remains present even when bridge is unreachable.
            self.assertEqual(_db_row_count(path), 1)


class TestS4WiringIntegrationChain(GateEventsBridgeRedTestBase):
    def test_s4_judge_append_reconcile_chain_reaches_zero_diff(self):
        """S4 wiring: judge_once -> append_sqlite -> reconcile_counts works end-to-end."""
        row = _base_row()
        store = {"events": []}

        def judge_fn(*args, **kwargs):
            return _decision(
                "pass",
                codes=["schema_ok"],
                input_refs=["row:%s" % ROW_ID],
                revision=4,
            )

        event = judge_once(store, row, "red->green", judge_fn)
        with tempfile.TemporaryDirectory() as tmpdir:
            path = os.path.join(tmpdir, "keeper-state", "gate-events.db")
            os.makedirs(os.path.dirname(path), exist_ok=True)
            self.assert_inserted_count(append_sqlite(path, [event]), 1)
            self.assert_inserted_count(append_sqlite(path, [event]), 0)
            rows = _db_rows(path)
            self.assertEqual(len(rows), 1)
            local_ids = [str(next(iter(rows[0].values())))]
            # Read the persisted event id by its frozen key when available.
            if "event_id" in rows[0]:
                local_ids = [rows[0]["event_id"]]
            self.assertIn(event["event_id"], local_ids)
            result = reconcile_counts(local_ids, list(local_ids))
            self.assert_reconcile_shape(result)
            self.assertEqual(result["only_local"], 0)
            self.assertEqual(result["only_bridge"], 0)
            self.assertEqual(result["matched"], 1)
            self.assertEqual(result["verdict"], "OK")
            self.assertIn(KEYWORD, json.dumps(rows, ensure_ascii=False, default=str))


class TestS5RegressionLegacyVerdicts(GateEventsBridgeRedTestBase):
    def test_s5_pass_block_exempt_and_cache_replay_zero_regression(self):
        """S5 regression: three old verdicts remain exact and replay-safe."""
        specs = [
            ("red->green", "pass", ["ok"], ["in:pass"], 11),
            ("green->blue", "block", ["R13"], ["in:block"], 12),
            ("blue->done", "exempt", ["legacy_exempt"], ["in:exempt"], 13),
        ]
        store = {"events": []}
        events = []
        for index, (transition, verdict, codes, refs, revision) in enumerate(specs):
            row = _base_row("legacy-row-%d" % index)
            calls = []

            def judge_fn(*args, **kwargs):
                calls.append(1)
                return _decision(verdict, codes, refs, "legacy-judge", revision)

            event = judge_once(store, row, transition, judge_fn)
            self.assertEqual(len(calls), 1)
            self.assertEqual(event["verdict"], verdict)
            self.assertEqual(event["codes"], codes)
            self.assertEqual(event["input_refs"], refs)
            self.assertEqual(event["judge"], "legacy-judge")
            self.assertEqual(event["revision"], revision)
            events.append(event)

            # Replaying each transition uses the cached verdict with no rejudge.
            replay = judge_once(
                store,
                copy.deepcopy(row),
                transition,
                lambda *a, **k: (_ for _ in ()).throw(AssertionError("rejudged")),
            )
            self.assertEqual(replay["verdict"], verdict)
            self.assertEqual(replay["revision"], revision)

        self.assertEqual(len(store.get("events", [])), 3)
        with tempfile.TemporaryDirectory() as tmpdir:
            path = os.path.join(tmpdir, "gate-events.db")
            self.assert_inserted_count(append_sqlite(path, events), 3)
            self.assert_inserted_count(append_sqlite(path, events), 0)
            self.assertEqual(_db_row_count(path), 3)
            ids = [event["event_id"] for event in events]
            result = reconcile_counts(ids, list(ids))
            self.assertEqual(result["only_local"], 0)
            self.assertEqual(result["only_bridge"], 0)
            self.assertEqual(result["verdict"], "OK")


class TestS6BehaviorKeeperOneLine(GateEventsBridgeRedTestBase):
    def test_s6_one_line_summary_identifies_gate_events_counts(self):
        """S6 behavior: keeper line exposes gate_events 判/复用/过/拦/豁免/总."""
        store = {"events": []}
        rows = [_base_row("summary-row-%d" % i) for i in range(3)]
        specs = [
            ("red->green", "pass"),
            ("green->blue", "block"),
            ("blue->done", "exempt"),
        ]
        for row, (transition, verdict) in zip(rows, specs):
            judge_once(
                store,
                row,
                transition,
                lambda *a, _v=verdict, **k: _decision(_v, input_refs=["in:" + _v]),
            )
        # One cache hit on the first pass event.
        judge_once(
            store,
            copy.deepcopy(rows[0]),
            "red->green",
            lambda *a, **k: (_ for _ in ()).throw(AssertionError("cache miss")),
        )
        line = store.get("summary")
        self.assertIsInstance(line, str)
        self.assertNotIn("\n", line.strip())
        for token in (
            "gate_events",
            "判=3",
            "复用=1",
            "过=1",
            "拦=1",
            "豁免=1",
            "总=3",
        ):
            self.assertIn(token, line, "keeper line missing %s: %r" % (token, line))
        self.assertNotIn("Error", line)
        self.assertEqual(len(store.get("events", [])), 3)


class TestS7LifecycleStateToDbAndRestore(GateEventsBridgeRedTestBase):
    def test_s7_lifecycle_four_questions_zero_diff_restore(self):
        """S7 lifecycle: keeper registration, old truth removal, neutral degrade, epoch restore."""
        row = _base_row()
        event = _sample_event(row=row, transition="red->green", verdict="pass")
        with tempfile.TemporaryDirectory() as tmpdir:
            keeper_dir = os.path.join(tmpdir, "keeper-state")
            os.makedirs(keeper_dir, exist_ok=True)
            db_path = os.path.join(keeper_dir, "gate-events.db")
            old_truth_file = os.path.join(keeper_dir, "gate-events.json")

            # Q1 谁注册: keeper registers the local DB truth table + bridge keyword row.
            self.assertFalse(os.path.exists(old_truth_file))
            self.assert_inserted_count(append_sqlite(db_path, [event]), 1)
            first_rows = _db_rows(db_path)
            self.assertEqual(len(first_rows), 1)
            self.assertIn(KEYWORD, json.dumps(first_rows, ensure_ascii=False, default=str))

            # Q2 主会话移除旧真相: old JSON truth is absent; SQLite remains the authority.
            self.assertFalse(os.path.exists(old_truth_file))
            local_ids = [str(first_rows[0].get("event_id", event["event_id"]))]
            self.assertEqual(local_ids, [event["event_id"]])

            # Q3 移除/断开后中性降级: unreachable bridge is UNKNOWN, never fake zero/Error.
            degraded = reconcile_counts(local_ids, None)
            self.assert_reconcile_shape(degraded)
            self.assertEqual(degraded["verdict"], "UNKNOWN")
            self.assertIsNone(degraded["bridge"])
            self.assertIsNone(degraded["only_local"])
            self.assertIsNone(degraded["only_bridge"])
            self.assert_neutral_no_error(degraded)

            # Q4 epoch 恢复零差: reopening the DB keeps history; replay inserts 0; zero diff.
            restored_rows = _db_rows(db_path)
            self.assertEqual(len(restored_rows), 1)
            self.assert_inserted_count(append_sqlite(db_path, [event]), 0)
            restored_ids = [str(restored_rows[0].get("event_id", event["event_id"]))]
            restored = reconcile_counts(restored_ids, list(restored_ids))
            self.assert_reconcile_shape(restored)
            self.assertEqual(restored["matched"], 1)
            self.assertEqual(restored["only_local"], 0)
            self.assertEqual(restored["only_bridge"], 0)
            self.assertEqual(restored["verdict"], "OK")


class TestS8PresentationNeutralAndDrift(GateEventsBridgeRedTestBase):
    def test_s8_expected_empty_and_unreachable_are_neutral_no_error(self):
        """S8 presentation: expected empty and bridge None stay neutral, no Error text."""
        empty = reconcile_counts([], [])
        self.assert_reconcile_shape(empty)
        self.assertEqual(empty["verdict"], "OK")
        for key in RECONCILE_KEYS:
            self.assertEqual(empty[key], 0)
        self.assert_neutral_no_error(empty)

        unreachable = reconcile_counts(["evt-1", "evt-2"], None)
        self.assert_reconcile_shape(unreachable)
        self.assertEqual(unreachable["verdict"], "UNKNOWN")
        self.assertEqual(unreachable["local"], 2)
        self.assertIsNone(unreachable["bridge"])
        self.assertIsNone(unreachable["matched"])
        self.assertIsNone(unreachable["only_local"])
        self.assertIsNone(unreachable["only_bridge"])
        self.assert_neutral_no_error(unreachable)

    def test_s8_drift_is_red_with_numeric_gap_and_conflict_ids(self):
        """S8 presentation: only real drift is DRIFT/red and carries exact numbers."""
        local_ids = ["evt-a", "evt-b"]
        bridge_ids = ["evt-a", "evt-c"]
        result = reconcile_counts(local_ids, bridge_ids)
        self.assert_reconcile_shape(result)
        self.assertEqual(result["verdict"], "DRIFT")
        self.assertEqual(result["local"], 2)
        self.assertEqual(result["bridge"], 2)
        self.assertEqual(result["matched"], 1)
        self.assertEqual(result["only_local"], 1)
        self.assertEqual(result["only_bridge"], 1)
        self.assertEqual(_conflict_ids(result["conflict"]), {"evt-b", "evt-c"})
        self.assertNotEqual(result["only_local"], 0)
        self.assertNotEqual(result["only_bridge"], 0)


if __name__ == "__main__":
    unittest.main()
