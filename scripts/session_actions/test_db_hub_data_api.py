"""Red-phase tests for db-hub-data-api (unittest, frozen Then).

test-writing 已读：工具库三语 + 十类参考 + 选类矩阵 + 场景表八类。
change_kind=api; required test types: unit / integration / contract / regression.
then_hash: 278b03650477b5731dc3c72e49f64a9145da12210ee7feb131cc807e372beab1
scenario_count=8
true_row_keywords: data_append_ok, data_backpressure_429
owner: b294c80a; phase: red; blind-written frozen tests (green/blue 禁改).

Frozen production module path:
  scripts/session_actions/db_hub_data_api/data_api.py
Frozen contract single source of truth:
  contracts/data-api/openapi.json
  contracts/data-api/schemas.json
  contracts/data-api/gate-matrix.json

Scenarios (each test docstring starts with S<n> and then_hash prefix 278b0365):
  S1 happy       : contracts field-by-field; six-op envelope full set; micro-batch
                   + audit same transaction -> evidence_events data_append_ok;
                   zstd >=8KiB; content-addressed dedup ref_count+1.
  S2 boundary    : max_rows/max_bytes +/-1; 429+Retry-After+backpressure event;
                   25s long-poll empty cursor unchanged / data immediate wake;
                   six stress scenarios all-or-nothing; overlimit strict edges +
                   data_bytes_in/out metrics.
  S3 error       : 400/409/403/429/507 typing; no cbd_ plaintext; audit failure
                   fail-closed; execution-side direct read zero-read deny.
  S4 wiring      : keeper claim->append->cursor->adjudicate->heartbeat real
                   entry; dash read-only sees persisted data_append_ok row;
                   gate-matrix every cell contract+runtime; keeper one line.
  S5 regression  : legacy task-table/envelope stream replay + dual-read
                   reconcile no fork; broker never adjudicates business gate.
  S6 behavior    : dash DB card text-assertable six-op recent calls + 429 badge
                   + byte counts + budget occupancy (Playwright text assertions;
                   screenshot only auxiliary, never sole evidence).
  S7 lifecycle   : writer register/keeper disable neutral empty history kept/
                   re-register+cbd_ renewal resumes append; three retention
                   layers + VM hidden_files sync + cold restore after removal.
  S8 presentation: expected empty/empty batch neutral and no Error red text;
                   only real fault/overlimit red with reason and numeric value.

Contract notes frozen for green:
  * max_bytes limit counts canonical batch JSON bytes:
    json.dumps(batch, sort_keys=True, separators=(",", ":")).encode("utf-8").
  * op adjudicate returns decision "deny" when payload.deny is true else "allow".
  * overlimit triggers strictly greater than df>70, blobcas>1e9, db>2e9,
    envelope_daily_new>500; equality never triggers.
"""
import hashlib
import json
import os
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
sys.path.insert(0, HERE)

_IMPORT_ERROR = None
try:
    from data_api import (  # noqa: E402
        APPEND_OK_EVENT,
        BACKPRESSURE_ERROR,
        DATA_API_OPS,
        RETENTION_SWEEP_DAYS,
        SCHEMA_VERSION,
        ZSTD_THRESHOLD_BYTES,
        DataApi,
        compress_payload,
        dash_db_card,
        grant_decision,
        hidden_files_retention_days,
        keeper_line,
        overlimit,
        presentation_state,
        reconcile_dual_read,
        retention_config,
        retention_layer,
        writer_lifecycle,
    )
except Exception as exc:  # missing data_api.py / missing frozen API -> per-test red
    _IMPORT_ERROR = exc

THEN_HASH = "278b03650477b5731dc3c72e49f64a9145da12210ee7feb131cc807e372beab1"
ROW_ID = "db-hub-data-api"
GATE_MATRIX_PATH = os.path.join(
    REPO_ROOT, "contracts", "data-api", "gate-matrix.json"
)
OPENAPI_PATH = os.path.join(REPO_ROOT, "contracts", "data-api", "openapi.json")
SCHEMAS_PATH = os.path.join(REPO_ROOT, "contracts", "data-api", "schemas.json")

EXPECTED_CALLERS = ("keeper", "dispatcher", "dash_readonly", "session")
EXPECTED_OPS = ("append", "query", "cursor", "adjudicate", "claim", "heartbeat")
EXPECTED_MATRIX = {
    "keeper": {
        "append": "allow",
        "query": "allow",
        "cursor": "allow",
        "adjudicate": "allow",
        "claim": "allow",
        "heartbeat": "allow",
    },
    "dispatcher": {
        "append": "allow",
        "query": "allow",
        "cursor": "allow",
        "adjudicate": "deny",
        "claim": "allow",
        "heartbeat": "allow",
    },
    "dash_readonly": {
        "append": "deny",
        "query": "allow",
        "cursor": "allow",
        "adjudicate": "deny",
        "claim": "deny",
        "heartbeat": "deny",
    },
    "session": {op: "deny" for op in EXPECTED_OPS},
}


def _load_json(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def _env(op, key=None, row_id=ROW_ID, **extra):
    env = {
        "schema_version": SCHEMA_VERSION if _IMPORT_ERROR is None else "2027-01-02",
        "op": op,
        "idempotency_key": key or f"idem-{op}-{row_id}",
        "row_id": row_id,
    }
    env.update(extra)
    return env


def _batch(prefix="r", n=1, content=None, row_id=ROW_ID):
    rows = []
    for i in range(n):
        row = {
            "table": "keeper_tasks",
            "id": f"{prefix}-{i}",
            "row_id": row_id,
            "payload": f"payload-{prefix}-{i}",
        }
        if content is not None:
            row["content"] = content
        rows.append(row)
    return rows


def _canonical_batch_bytes(batch):
    return len(
        json.dumps(batch, sort_keys=True, separators=(",", ":")).encode("utf-8")
    )


def _assert_no_cbd_plaintext(testcase, *blobs):
    for blob in blobs:
        text = blob if isinstance(blob, str) else json.dumps(blob, ensure_ascii=False)
        testcase.assertNotIn("cbd_", text, f"cbd_ plaintext leaked: {text!r}")
        testcase.assertNotIn("TEST_SECRET", text, f"secret leaked: {text!r}")


class DataApiRedBase(unittest.TestCase):
    def setUp(self):
        if _IMPORT_ERROR is not None:
            raise _IMPORT_ERROR

    def assert_number_in_text(self, text, value):
        self.assertTrue(
            str(value) in text or f"{value:,}" in text,
            f"missing number {value!r} in text: {text!r}",
        )


class ContractFilesBase(unittest.TestCase):
    """Contract tests fail in red because contracts/data-api is not built yet."""

    def _require(self, path):
        self.assertTrue(
            os.path.isfile(path),
            f"missing contract single-source file: {path}",
        )
        return _load_json(path)


class TestS1Contracts(ContractFilesBase):
    def test_s1_openapi_six_ops_and_error_response_contract(self):
        """S1 happy then_hash=278b0365 openapi lists six ops + typed errors."""
        doc = self._require(OPENAPI_PATH)
        self.assertTrue(str(doc.get("openapi", "")).startswith("3."))
        self.assertTrue(doc.get("info", {}).get("title"))
        paths = doc.get("paths", {})
        for op in EXPECTED_OPS:
            path = f"/v1/data/{op}"
            self.assertIn(path, paths, f"openapi missing {path}")
            post = paths[path].get("post", {})
            self.assertIn("requestBody", post)
            responses = post.get("responses", {})
            for code in ("200", "400", "403", "409", "429", "507"):
                self.assertIn(code, responses, f"{path} missing {code}")
        schemas = doc.get("components", {}).get("schemas", {})
        self.assertIn("Envelope", schemas)
        self.assertIn("Response", schemas)
        self.assertIn("Error", schemas)
        self.assertIn("schema_version", schemas["Envelope"].get("required", []))
        self.assertIn("idempotency_key", schemas["Envelope"].get("required", []))
        for field in ("cursor", "applied"):
            self.assertIn(field, schemas["Response"].get("required", []))

    def test_s1_schemas_json_field_by_field_six_ops(self):
        """S1 happy then_hash=278b0365 schemas.json defines envelope+ops fields."""
        doc = self._require(SCHEMAS_PATH)
        self.assertEqual(doc.get("schema_version"), "2027-01-02")
        envelope = doc.get("envelope", {})
        required = envelope.get("required", [])
        for field in ("schema_version", "op", "idempotency_key", "row_id"):
            self.assertIn(field, required)
        self.assertIn("op", envelope.get("properties", {}))
        self.assertEqual(set(envelope["properties"]["op"].get("enum", [])), set(EXPECTED_OPS))
        ops = doc.get("ops", {})
        for op in EXPECTED_OPS:
            self.assertIn(op, ops, f"schemas missing op {op}")
            self.assertIsInstance(ops[op].get("required"), list)
        self.assertIn("batch", ops["append"]["required"])
        self.assertIn("cursor", ops["query"]["required"])
        self.assertIn("cursor", ops["cursor"]["required"])
        self.assertIn("payload", ops["adjudicate"]["required"])
        self.assertIn("worker", ops["claim"]["required"])
        self.assertIn("lease_id", ops["heartbeat"]["required"])
        response_required = doc.get("response", {}).get("required", [])
        for field in ("cursor", "applied"):
            self.assertIn(field, response_required)
        errors = doc.get("errors", {})
        for code in ("400", "403", "409", "429", "507"):
            self.assertIn(code, errors, f"schemas missing error {code}")

    def test_s1_gate_matrix_file_has_every_cell(self):
        """S1 happy then_hash=278b0365 gate-matrix file covers every caller x op."""
        doc = self._require(GATE_MATRIX_PATH)
        self.assertIs(doc.get("broker_checks_grant_only"), True)
        self.assertEqual(doc.get("business_gate_ops"), ["adjudicate"])
        self.assertEqual(set(doc.get("callers", [])), set(EXPECTED_CALLERS))
        self.assertEqual(set(doc.get("ops", [])), set(EXPECTED_OPS))
        cells = doc.get("cells", {})
        for caller in EXPECTED_CALLERS:
            self.assertIn(caller, cells)
            for op in EXPECTED_OPS:
                self.assertIn(op, cells[caller], f"missing gate cell {caller}/{op}")
                self.assertEqual(cells[caller][op], EXPECTED_MATRIX[caller][op])


class TestS1HappyContractIntegration(DataApiRedBase):
    def test_s1_six_ops_full_envelope_universe(self):
        """S1 happy then_hash=278b0365 six ops envelope schema_version+key+response."""
        api = DataApi()
        grant = api.mint_grant(
            caller="keeper",
            ops=list(EXPECTED_OPS),
            row_scope=ROW_ID,
            max_rows=10,
            max_bytes=1_000_000,
        )
        self.assertEqual(api.SCHEMA_VERSION if hasattr(api, "SCHEMA_VERSION") else SCHEMA_VERSION, "2027-01-02")
        self.assertEqual(set(DATA_API_OPS), set(EXPECTED_OPS))
        self.assertTrue(grant["token"].startswith("cbd_"))
        self.assertEqual(grant["kind"], "KindData")
        self.assertEqual(set(grant["ops"]), set(EXPECTED_OPS))
        self.assertEqual(grant["row_scope"], ROW_ID)
        self.assertIn("max_rows", grant)
        self.assertIn("max_bytes", grant)

        calls = [
            ("append", {"batch": _batch("s1", 1)}),
            ("query", {"cursor": 0}),
            ("cursor", {"cursor": 0}),
            ("adjudicate", {"payload": {"deny": False}}),
            ("claim", {"worker": "keeper-1"}),
            ("heartbeat", {"lease_id": "lease-1"}),
        ]
        for op, extra in calls:
            resp = api.request(grant, _env(op, key=f"k-{op}"), **extra)
            self.assertEqual(resp.get("http"), 200, f"{op} failed: {resp!r}")
            self.assertEqual(resp.get("status"), "ok", f"{op}: {resp!r}")
            self.assertIn("cursor", resp)
            self.assertIn("applied", resp)
            self.assertIsInstance(resp["cursor"], int)
            self.assertIsInstance(resp["applied"], int)

        # claim returns lease, heartbeat renews it, adjudicate returns decision.
        claim = api.request(grant, _env("claim", key="k-claim2"), worker="keeper-2")
        lease = claim.get("lease_id") or claim.get("lease")
        self.assertTrue(lease)
        hb = api.request(grant, _env("heartbeat", key="k-hb2"), lease_id=lease)
        self.assertEqual(hb.get("http"), 200)
        adjudicate_deny = api.request(
            grant, _env("adjudicate", key="k-adj-deny"), payload={"deny": True}
        )
        self.assertEqual(adjudicate_deny.get("decision"), "deny")
        op_counts = api.op_counts()
        for op in EXPECTED_OPS:
            self.assertGreaterEqual(op_counts.get(op, 0), 1, f"{op} not hit")

    def test_s1_micro_batch_transaction_and_audit_same_commit(self):
        """S1 happy then_hash=278b0365 micro-batch lands rows+data_append_ok together."""
        api = DataApi()
        grant = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        batch = [
            {"table": "keeper_tasks", "id": "task-1", "row_id": ROW_ID},
            {"table": "envelopes", "id": "env-1", "row_id": ROW_ID},
            {"table": "handles", "id": "handle-1", "row_id": ROW_ID},
            {"table": "blobs", "content": "small-blob-body-" * 4},
        ]
        resp = api.request(grant, _env("append", key="mb-1", row_id=ROW_ID), batch=batch)
        self.assertEqual(resp.get("http"), 200, resp)
        self.assertEqual(resp.get("applied"), 4)
        self.assertGreater(resp.get("cursor", 0), 0)
        self.assertTrue(api.table_rows("keeper_tasks"))
        self.assertTrue(api.table_rows("envelopes"))
        self.assertTrue(api.table_rows("handles"))
        self.assertTrue(api.table_rows("blobs"))
        events = api.table_rows("evidence_events")
        self.assertTrue(
            any(isinstance(ev, dict) and ev.get("event") == APPEND_OK_EVENT for ev in events),
            f"missing data_append_ok evidence row: {events!r}",
        )
        self.assertEqual(APPEND_OK_EVENT, "data_append_ok")

        before = api.snapshot()
        api.inject_fault("audit_failure")
        failed = api.request(
            grant,
            _env("append", key="mb-audit-fail"),
            batch=[{"table": "keeper_tasks", "id": "task-rollback", "row_id": ROW_ID}],
        )
        self.assertNotEqual(failed.get("http"), 200, f"audit failure must fail: {failed!r}")
        self.assertEqual(failed.get("applied"), 0)
        self.assertEqual(api.snapshot(), before, "failed audit must not half-write")
        api.clear_fault()

    def test_s1_zstd_threshold_and_micro_batch_compression(self):
        """S1 happy then_hash=278b0365 <8KiB identity, >=8KiB zstd batch compressed."""
        self.assertEqual(ZSTD_THRESHOLD_BYTES, 8192)
        small = b"A" * 8191
        edge = b"A" * 8192
        bigger = b"A" * 8193
        c_small = compress_payload(small)
        c_edge = compress_payload(edge)
        c_big = compress_payload(bigger)
        self.assertEqual(c_small.get("codec"), "identity")
        self.assertEqual(c_small.get("data"), small)
        self.assertEqual(c_small.get("stored_bytes"), 8191)
        self.assertEqual(c_edge.get("codec"), "zstd")
        self.assertLess(c_edge.get("stored_bytes"), 8192)
        self.assertEqual(c_big.get("codec"), "zstd")
        self.assertLess(c_big.get("stored_bytes"), 8193)

        api = DataApi()
        grant = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        big_batch = [
            {
                "table": "envelopes",
                "id": "big-env",
                "row_id": ROW_ID,
                "payload": "REPEAT-" * 2000,  # > 8KiB
            }
        ]
        resp = api.request(grant, _env("append", key="zstd-batch"), batch=big_batch)
        self.assertEqual(resp.get("http"), 200, resp)
        meta = api.last_append_meta()
        self.assertEqual(meta.get("codec"), "zstd")
        self.assertGreaterEqual(meta.get("total_bytes", 0), 8192)
        self.assertLess(meta.get("stored_bytes", 10 ** 9), meta.get("total_bytes"))

    def test_s1_content_addressed_dedup_ref_count(self):
        """S1 happy then_hash=278b0365 same hash stores once ref_count+1."""
        api = DataApi()
        grant = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        content = ("DEDUP-CONTENT-" * 20).encode("utf-8")
        sha = hashlib.sha256(content).hexdigest()
        self.assertLess(len(content), 8192)

        r1 = api.request(
            grant,
            _env("append", key="dedup-1"),
            batch=[{"table": "blobs", "content": content}],
        )
        self.assertEqual(r1.get("http"), 200, r1)
        self.assertEqual(api.blob_ref_count(sha), 1)

        r2 = api.request(
            grant,
            _env("append", key="dedup-2"),
            batch=[{"table": "blobs", "content": content}],
        )
        self.assertEqual(r2.get("http"), 200, r2)
        self.assertEqual(r2.get("applied"), 1)
        self.assertEqual(api.blob_ref_count(sha), 2)
        blob_rows = [
            row for row in api.table_rows("blobs")
            if row.get("sha256") == sha
        ]
        self.assertEqual(len(blob_rows), 1, "content-addressed blob must store one row")
        self.assertEqual(blob_rows[0].get("ref_count"), 2)

    def test_s1_incremental_cursor_only_changed_rows(self):
        """S1 happy then_hash=278b0365 incremental cursor revision watermark rows."""
        api = DataApi()
        grant = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        r1 = api.request(grant, _env("append", key="cur-1"), batch=_batch("a", 2))
        cursor1 = r1.get("cursor")
        self.assertEqual(r1.get("http"), 200)
        q1 = api.request(grant, _env("query", key="q-1"), cursor=0)
        self.assertEqual(q1.get("http"), 200, q1)
        rows1_text = json.dumps(q1.get("rows", []), ensure_ascii=False)
        self.assertIn("a-0", rows1_text)
        self.assertIn("a-1", rows1_text)
        self.assertEqual(q1.get("cursor"), cursor1)

        r2 = api.request(grant, _env("append", key="cur-2"), batch=_batch("b", 1))
        self.assertEqual(r2.get("http"), 200, r2)
        q2 = api.request(grant, _env("query", key="q-2"), cursor=cursor1)
        self.assertEqual(q2.get("http"), 200, q2)
        rows2 = q2.get("rows", [])
        self.assertEqual(len(rows2), 1, f"only changed row expected: {rows2!r}")
        self.assertIn("b-0", json.dumps(rows2, ensure_ascii=False))
        self.assertNotIn("a-0", json.dumps(rows2, ensure_ascii=False))
        self.assertGreater(q2.get("cursor"), cursor1)


class TestS2Boundary(DataApiRedBase):
    def test_s2_max_rows_boundary_minus_zero_plus(self):
        """S2 boundary then_hash=278b0365 max_rows == n accepted, n+1 whole 429."""
        api = DataApi()
        grant = api.mint_grant(
            caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID,
            max_rows=2, max_bytes=1_000_000,
        )
        ok_resp = api.request(
            grant, _env("append", key="rows-eq"), batch=_batch("eq", 2)
        )
        self.assertEqual(ok_resp.get("http"), 200, ok_resp)
        self.assertEqual(ok_resp.get("applied"), 2)
        before = api.snapshot()
        over = api.request(
            grant, _env("append", key="rows-plus"), batch=_batch("over", 3)
        )
        self.assertEqual(over.get("http"), 429, over)
        self.assertEqual(over.get("error"), BACKPRESSURE_ERROR)
        self.assertGreater(over.get("retry_after", 0), 0)
        self.assertEqual(api.snapshot()["keeper_tasks"], before["keeper_tasks"])

    def test_s2_max_bytes_boundary_minus_zero_plus(self):
        """S2 boundary then_hash=278b0365 max_bytes == size accepted, size-1 whole 429."""
        api = DataApi()
        batch = _batch("bytes", 1)
        size = _canonical_batch_bytes(batch)
        api_eq = DataApi()
        grant_eq = api_eq.mint_grant(
            caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID,
            max_rows=10, max_bytes=size,
        )
        ok_resp = api_eq.request(grant_eq, _env("append", key="bytes-eq"), batch=batch)
        self.assertEqual(ok_resp.get("http"), 200, ok_resp)

        api_over = DataApi()
        grant_over = api_over.mint_grant(
            caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID,
            max_rows=10, max_bytes=size - 1,
        )
        over = api_over.request(grant_over, _env("append", key="bytes-over"), batch=batch)
        self.assertEqual(over.get("http"), 429, over)
        self.assertEqual(over.get("error"), BACKPRESSURE_ERROR)
        self.assertGreater(over.get("retry_after", 0), 0)
        self.assertEqual(api_over.table_rows("keeper_tasks"), [])
        events = api_over.table_rows("evidence_events")
        self.assertTrue(
            any(
                isinstance(ev, dict) and ev.get("event") == BACKPRESSURE_ERROR
                for ev in events
            ),
            f"missing data_backpressure_429 evidence: {events!r}",
        )
        self.assertEqual(BACKPRESSURE_ERROR, "data_backpressure_429")
        self.assertGreaterEqual(api_over.metrics().get("backpressure_429_total", 0), 1)

    def test_s2_long_poll_25s_empty_keeps_cursor_and_wakes_immediately(self):
        """S2 boundary then_hash=278b0365 25s empty cursor same, data immediate wake."""
        slept = []
        api = DataApi(sleeper=lambda seconds: slept.append(seconds))
        grant = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        empty = api.request(grant, _env("cursor", key="lp-empty"), cursor=7, wait_s=25)
        self.assertEqual(empty.get("http"), 200, empty)
        self.assertEqual(empty.get("rows"), [])
        self.assertEqual(empty.get("cursor"), 7)
        self.assertIn(25, slept)

        api.request(grant, _env("append", key="lp-data"), batch=_batch("wake", 1))
        slept.clear()
        woke = api.request(grant, _env("cursor", key="lp-wake"), cursor=7, wait_s=25)
        self.assertEqual(woke.get("http"), 200, woke)
        self.assertTrue(woke.get("rows"))
        self.assertGreater(woke.get("cursor"), 7)
        self.assertEqual(slept, [], "data available must wake immediately without waiting")

    def test_s2_six_stress_scenarios_all_or_nothing(self):
        """S2 boundary then_hash=278b0365 six stress scenarios whole accept/reject."""
        scenarios = (
            "concurrent_append",
            "long_transaction",
            "broker_kill",
            "disk_full",
            "wal_growth",
            "backpressure",
        )
        for name in scenarios:
            with self.subTest(scenario=name):
                api = DataApi()
                grant = api.mint_grant(
                    caller="keeper", ops=list(EXPECTED_OPS),
                    row_scope=ROW_ID, max_rows=10, max_bytes=1_000_000,
                )
                ok = api.request(
                    grant, _env("append", key=f"{name}-seed"), batch=_batch(f"{name}-seed", 1)
                )
                self.assertEqual(ok.get("http"), 200, ok)
                before = api.snapshot()
                batch = _batch(f"{name}-stress", 3)
                env = _env("append", key=f"{name}-stress")
                if name == "concurrent_append":
                    def _one(i):
                        return api.request(
                            grant,
                            _env("append", key=f"{name}-c{i}", row_id=ROW_ID),
                            batch=_batch(f"{name}-c{i}", 1),
                        )
                    with ThreadPoolExecutor(max_workers=4) as pool:
                        results = list(pool.map(_one, range(8)))
                    for res in results:
                        self.assertEqual(res.get("http"), 200, res)
                    ids = [row.get("id") for row in api.table_rows("keeper_tasks")]
                    self.assertEqual(len(ids), len(set(ids)), "duplicate under concurrency")
                    self.assertGreaterEqual(len(ids), 9)
                    continue

                api.inject_fault(name)
                res = api.request(grant, env, batch=batch)
                if res.get("http") == 200:
                    self.assertEqual(res.get("applied"), len(batch))
                    after = api.snapshot()
                    for table in ("keeper_tasks", "envelopes", "handles", "blobs"):
                        self.assertGreaterEqual(
                            len(after[table]), len(before[table]),
                            f"{name} accepted but table {table} missing rows",
                        )
                else:
                    self.assertNotEqual(res.get("http"), 200)
                    self.assertEqual(res.get("applied"), 0, f"{name} half-write: {res!r}")
                    after = api.snapshot()
                    for table in ("keeper_tasks", "envelopes", "handles", "blobs"):
                        self.assertEqual(
                            after[table], before[table],
                            f"{name} rejected but {table} half-written",
                        )
                if name == "disk_full":
                    self.assertEqual(res.get("http"), 507, res)
                    self.assertGreaterEqual(api.metrics().get("sqlite_full_total", 0), 1)
                if name == "backpressure":
                    self.assertEqual(res.get("http"), 429, res)
                    self.assertGreater(res.get("retry_after", 0), 0)
                    self.assertTrue(
                        any(
                            ev.get("event") == BACKPRESSURE_ERROR
                            for ev in api.table_rows("evidence_events")
                            if isinstance(ev, dict)
                        )
                    )
                api.clear_fault()
                replay = api.request(grant, env, batch=batch)
                self.assertEqual(replay.get("http"), 200, f"{name} replay failed: {replay!r}")
                got = [
                    row for row in api.table_rows("keeper_tasks")
                    if str(row.get("id", "")).startswith(f"{name}-stress")
                ]
                self.assertEqual(len(got), 3, f"{name} lost/duplicated rows: {got!r}")

    def test_s2_overlimit_strict_edges_and_byte_metrics(self):
        """S2 boundary then_hash=278b0365 strict overlimit edges + byte metrics."""
        at_edge = overlimit(70, 1_000_000_000, 2_000_000_000, 500)
        self.assertIs(at_edge.get("triggered"), False)
        for key in ("df_pct", "blobcas_bytes", "db_bytes", "envelope_daily_new"):
            self.assertIs(at_edge.get(key), False, f"equality must not trigger {key}")

        self.assertIs(overlimit(70.1, 0, 0, 0).get("triggered"), True)
        self.assertIs(overlimit(0, 1_000_000_001, 0, 0).get("triggered"), True)
        self.assertIs(overlimit(0, 0, 2_000_000_001, 0).get("triggered"), True)
        self.assertIs(overlimit(0, 0, 0, 501).get("triggered"), True)

        api = DataApi()
        grant = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        m0 = api.metrics()
        for key in (
            "append_total", "append_latency_ms", "backpressure_429_total",
            "queue_depth", "sqlite_full_total", "restore_total",
            "data_bytes_in", "data_bytes_out",
        ):
            self.assertIn(key, m0, f"metrics missing {key}")
        batch = _batch("metric", 2)
        resp = api.request(grant, _env("append", key="metric-1"), batch=batch)
        self.assertEqual(resp.get("http"), 200, resp)
        api.request(grant, _env("query", key="metric-q"), cursor=0)
        m1 = api.metrics()
        self.assertGreater(m1["data_bytes_in"], m0["data_bytes_in"])
        self.assertGreater(m1["data_bytes_out"], m0["data_bytes_out"])
        self.assertGreaterEqual(m1["append_total"], m0["append_total"] + 1)

        neutral = overlimit(10, 4096, 8192, 12)
        line = keeper_line(
            {"storage_bytes": 4096, "traffic_bytes": 2048},
            {"storage_bytes": 100_000, "traffic_bytes": 50_000},
            neutral,
        )
        self.assertIsInstance(line, str)
        self.assertNotIn("\n", line)
        self.assertNotIn("Error", line)
        self.assert_number_in_text(line, 4096)
        poly = overlimit(75, 1_500_000_000, 100, 10)
        alert = keeper_line(
            {"storage_bytes": 1_500_000_000, "traffic_bytes": 2048},
            {"storage_bytes": 1_000_000_000, "traffic_bytes": 50_000},
            poly,
        )
        self.assertIn("超预算", alert)
        self.assert_number_in_text(alert, 1_500_000_000)


class TestS3Errors(DataApiRedBase):
    def _api_and_grant(self, token=None):
        api = DataApi()
        kwargs = dict(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        if token is not None:
            kwargs["token"] = token
        return api, api.mint_grant(**kwargs)

    def test_s3_malformed_and_unknown_schema_400(self):
        """S3 error then_hash=278b0365 malformed/unknown schema -> 400 typed."""
        api, grant = self._api_and_grant()
        missing = _env("append", key="bad-1")
        del missing["schema_version"]
        r1 = api.request(grant, missing, batch=_batch("bad", 1))
        self.assertEqual(r1.get("http"), 400, r1)
        self.assertTrue(r1.get("error"))
        r2 = api.request(
            grant,
            _env("append", key="bad-2", schema_version="unknown-999"),
            batch=_batch("bad", 1),
        )
        self.assertEqual(r2.get("http"), 400, r2)
        self.assertTrue(r2.get("error"))
        missing_key = _env("append", key="bad-3")
        del missing_key["idempotency_key"]
        r3 = api.request(grant, missing_key, batch=_batch("bad", 1))
        self.assertEqual(r3.get("http"), 400, r3)
        self.assertEqual(api.table_rows("keeper_tasks"), [])

    def test_s3_idempotency_conflict_409_same_key_diff_content(self):
        """S3 error then_hash=278b0365 same idempotency key diff content -> 409."""
        api, grant = self._api_and_grant()
        body = [{"table": "keeper_tasks", "id": "idem-a", "row_id": ROW_ID}]
        first = api.request(grant, _env("append", key="same-key"), batch=body)
        self.assertEqual(first.get("http"), 200, first)
        before = api.snapshot()
        conflict = api.request(
            grant,
            _env("append", key="same-key"),
            batch=[{"table": "keeper_tasks", "id": "idem-b", "row_id": ROW_ID}],
        )
        self.assertEqual(conflict.get("http"), 409, conflict)
        self.assertEqual(api.snapshot(), before)

    def test_s3_unauthorized_op_and_row_scope_403(self):
        """S3 error then_hash=278b0365 missing op grant / row outside scope -> 403."""
        api = DataApi()
        read_only_grant = api.mint_grant(
            caller="dash_readonly", ops=["query", "cursor"], row_scope=ROW_ID
        )
        denied = api.request(
            read_only_grant, _env("append", key="unauth"), batch=_batch("unauth", 1)
        )
        self.assertEqual(denied.get("http"), 403, denied)
        self.assertEqual(api.table_rows("keeper_tasks"), [])

        keeper = api.mint_grant(
            caller="keeper", ops=list(EXPECTED_OPS), row_scope="row-allowed"
        )
        out_scope = api.request(
            keeper,
            _env("append", key="scope-bad", row_id="row-forbidden"),
            batch=[{"table": "keeper_tasks", "id": "scope-row", "row_id": "row-forbidden"}],
        )
        self.assertEqual(out_scope.get("http"), 403, out_scope)
        self.assertEqual(api.table_rows("keeper_tasks"), [])

    def test_s3_sqlite_full_507_rollback_metric(self):
        """S3 error then_hash=278b0365 SQLITE_FULL -> 507 rollback + metric +1."""
        api, grant = self._api_and_grant()
        ok = api.request(grant, _env("append", key="full-seed"), batch=_batch("seed", 1))
        self.assertEqual(ok.get("http"), 200, ok)
        before = api.snapshot()
        api.inject_fault("disk_full")
        full = api.request(grant, _env("append", key="full-hit"), batch=_batch("full", 2))
        self.assertEqual(full.get("http"), 507, full)
        self.assertEqual(full.get("status"), "rejected")
        after = api.snapshot()
        for table in ("keeper_tasks", "envelopes", "handles", "blobs"):
            self.assertEqual(after[table], before[table])
        self.assertEqual(api.metrics().get("sqlite_full_total"), 1)
        api.clear_fault()
        retry = api.request(grant, _env("append", key="full-retry"), batch=_batch("retry", 1))
        self.assertEqual(retry.get("http"), 200, retry)

    def test_s3_audit_failure_fail_closed_no_data(self):
        """S3 error then_hash=278b0365 audit write failure -> fail-closed no rows."""
        api, grant = self._api_and_grant()
        api.inject_fault("audit_failure")
        resp = api.request(
            grant, _env("append", key="audit-fail"), batch=_batch("af", 2)
        )
        self.assertNotEqual(resp.get("http"), 200, resp)
        self.assertEqual(resp.get("applied"), 0)
        for table in ("keeper_tasks", "envelopes", "handles", "blobs"):
            self.assertEqual(api.table_rows(table), [], f"{table} must stay empty")
        self.assertFalse(
            any(
                isinstance(ev, dict) and ev.get("event") == APPEND_OK_EVENT
                for ev in api.table_rows("evidence_events")
            )
        )

    def test_s3_redaction_no_cbd_or_secret_plaintext(self):
        """S3 contract then_hash=278b0365 error/log responses redact cbd_ token."""
        secret = "cbd_TEST_SECRET_DO_NOT_ECHO"
        api = DataApi()
        grant = api.mint_grant(
            caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID,
            max_rows=2, max_bytes=1_000_000, token=secret,
        )
        responses = []
        bad = _env("append", key="redact-1")
        del bad["schema_version"]
        responses.append(api.request(grant, bad, batch=_batch("r", 1)))
        responses.append(
            api.request(
                grant, _env("append", key="redact-2"), batch=_batch("r", 100)
            )
        )
        api.inject_fault("disk_full")
        responses.append(
            api.request(grant, _env("append", key="redact-3"), batch=_batch("r2", 1))
        )
        logs = api.logs()
        _assert_no_cbd_plaintext(self, responses, logs)

    def test_s3_execution_side_direct_read_zero_read_denied(self):
        """S3 contract then_hash=278b0365 execution-side direct DB read denied 403."""
        api = DataApi()
        keeper = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        api.request(keeper, _env("append", key="direct-seed"), batch=_batch("d", 1))
        exec_grant = api.mint_grant(caller="session", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        direct = api.direct_read(exec_grant)
        self.assertEqual(direct.get("http"), 403, direct)
        self.assertNotIn("rows", direct)
        via_request = api.request(exec_grant, _env("query", key="direct-q"), cursor=0)
        self.assertEqual(via_request.get("http"), 403, via_request)
        _assert_no_cbd_plaintext(self, direct, via_request)


class TestS4Wiring(DataApiRedBase):
    def test_s4_keeper_claim_append_cursor_adjudicate_heartbeat_entry(self):
        """S4 wiring then_hash=278b0365 keeper true entry hits all five links."""
        api = DataApi()
        keeper = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        claimed = api.request(keeper, _env("claim", key="w-claim"), worker="keeper-a")
        self.assertEqual(claimed.get("http"), 200, claimed)
        lease = claimed.get("lease_id") or claimed.get("lease")
        self.assertTrue(lease, claimed)
        appended = api.request(
            keeper, _env("append", key="w-append"), batch=_batch("wiring", 2)
        )
        self.assertEqual(appended.get("http"), 200, appended)
        cursor = api.request(keeper, _env("cursor", key="w-cursor"), cursor=0)
        self.assertEqual(cursor.get("http"), 200, cursor)
        self.assertTrue(cursor.get("rows"))
        adj = api.request(
            keeper, _env("adjudicate", key="w-adj"), payload={"deny": False}
        )
        self.assertEqual(adj.get("http"), 200, adj)
        self.assertEqual(adj.get("decision"), "allow")
        hb = api.request(keeper, _env("heartbeat", key="w-hb"), lease_id=lease)
        self.assertEqual(hb.get("http"), 200, hb)
        self.assertIn(lease, json.dumps(hb, ensure_ascii=False))
        counts = api.op_counts()
        for op in ("claim", "append", "cursor", "adjudicate", "heartbeat"):
            self.assertGreaterEqual(counts.get(op, 0), 1, f"{op} not wired")

    def test_s4_dash_readonly_sees_persisted_data_append_ok(self):
        """S4 wiring then_hash=278b0365 dash read-only reads data_append_ok DB row."""
        api = DataApi()
        keeper = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        api.request(keeper, _env("append", key="dash-seed"), batch=_batch("dash", 1))
        dash = api.mint_grant(caller="dash_readonly", ops=["query", "cursor"], row_scope=ROW_ID)
        resp = api.request(dash, _env("query", key="dash-read"), cursor=0)
        self.assertEqual(resp.get("http"), 200, resp)
        rows = resp.get("rows", [])
        self.assertTrue(
            any(
                "data_append_ok" in json.dumps(row, ensure_ascii=False)
                for row in rows
            ),
            f"dash read missing persisted data_append_ok row: {rows!r}",
        )
        # read-only caller cannot write.
        denied = api.request(
            dash, _env("append", key="dash-write"), batch=_batch("dash-w", 1)
        )
        self.assertEqual(denied.get("http"), 403, denied)

    def test_s4_gate_matrix_every_cell_contract_matches_runtime(self):
        """S4 wiring then_hash=278b0365 gate-matrix every cell contract+runtime match."""
        api = DataApi()
        doc = _load_json(GATE_MATRIX_PATH)
        for caller in EXPECTED_CALLERS:
            grant = api.mint_grant(
                caller=caller,
                ops=list(EXPECTED_OPS),
                row_scope=ROW_ID,
            )
            for op in EXPECTED_OPS:
                expected = EXPECTED_MATRIX[caller][op]
                self.assertEqual(doc["cells"][caller][op], expected)
                self.assertEqual(
                    grant_decision(caller, op, grant), expected,
                    f"runtime gate mismatch {caller}/{op}",
                )
        self.assertEqual(grant_decision("keeper", "append", None), "deny")

    def test_s4_keeper_budget_line_identifies_over_budget_alarm(self):
        """S4 wiring then_hash=278b0365 keeper one line estimate vs budget alarm."""
        ok_state = overlimit(20, 1000, 2000, 10)
        ok_line = keeper_line(
            {"storage_bytes": 2000, "traffic_bytes": 100},
            {"storage_bytes": 10_000, "traffic_bytes": 1000},
            ok_state,
        )
        self.assertIsInstance(ok_line, str)
        self.assertNotIn("\n", ok_line)
        self.assertNotIn("超预算", ok_line)
        self.assert_number_in_text(ok_line, 2000)
        over_line = keeper_line(
            {"storage_bytes": 200_000, "traffic_bytes": 100},
            {"storage_bytes": 10_000, "traffic_bytes": 1000},
            overlimit(20, 1000, 2000, 10),
        )
        self.assertIn("超预算", over_line)
        self.assert_number_in_text(over_line, 200_000)


class TestS5Regression(DataApiRedBase):
    def test_s5_legacy_stream_replay_dual_read_reconcile_no_fork(self):
        """S5 regression then_hash=278b0365 replay legacy stream dual-read equal."""
        legacy = [
            {"task_id": "t1", "row_id": ROW_ID, "state": "done", "revision": 1},
            {"task_id": "t2", "row_id": ROW_ID, "state": "running", "revision": 2},
        ]
        api = DataApi()
        grant = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        batch = [
            {"table": "keeper_tasks", "id": row["task_id"], "row_id": row["row_id"],
             "state": row["state"], "revision": row["revision"]}
            for row in legacy
        ]
        first = api.request(grant, _env("append", key="legacy-1"), batch=batch)
        self.assertEqual(first.get("http"), 200, first)
        replay = api.request(grant, _env("append", key="legacy-1"), batch=batch)
        self.assertIn(replay.get("status"), ("duplicate", "ok"))
        rows = api.request(grant, _env("query", key="legacy-q"), cursor=0).get("rows", [])
        api_view = [
            {"task_id": row.get("id"), "row_id": row.get("row_id"),
             "state": row.get("state"), "revision": row.get("revision")}
            for row in rows
            if row.get("id") in ("t1", "t2")
        ]
        legacy_sorted = sorted(legacy, key=lambda r: r["task_id"])
        api_sorted = sorted(api_view, key=lambda r: r["task_id"])
        self.assertEqual(api_sorted, legacy_sorted, "legacy/new API double-read fork")
        result = reconcile_dual_read(legacy, api_view)
        self.assertIs(result.get("equal"), True)
        self.assertEqual(result.get("divergent"), [])

        # New API drift is surfaced, never silently reconciled away.
        drifted = reconcile_dual_read(
            legacy, [dict(legacy[0], state="blocked"), legacy[1]]
        )
        self.assertIs(drifted.get("equal"), False)
        self.assertTrue(drifted.get("divergent"))

    def test_s5_broker_does_not_adjudicate_business_gate(self):
        """S5 regression then_hash=278b0365 broker only checks grant, gate only adjudicate."""
        api = DataApi()
        keeper = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        doc = _load_json(GATE_MATRIX_PATH)
        self.assertIs(doc.get("broker_checks_grant_only"), True)
        self.assertEqual(doc.get("business_gate_ops"), ["adjudicate"])
        # Even payload requesting deny, append must persist; broker never judges it.
        resp = api.request(
            keeper,
            _env("append", key="no-business-gate"),
            batch=[
                {
                    "table": "envelopes",
                    "id": "business-row",
                    "row_id": ROW_ID,
                    "business_gate": "deny",
                }
            ],
        )
        self.assertEqual(resp.get("http"), 200, resp)
        self.assertEqual(resp.get("applied"), 1)
        self.assertNotIn("decision", resp)
        self.assertTrue(
            any(row.get("id") == "business-row" for row in api.table_rows("envelopes"))
        )
        adj = api.request(
            keeper,
            _env("adjudicate", key="business-gate-only"),
            payload={"deny": True},
        )
        self.assertEqual(adj.get("http"), 200, adj)
        self.assertEqual(adj.get("decision"), "deny")


class TestS6Behavior(DataApiRedBase):
    def _seed_card_api(self):
        api = DataApi()
        keeper = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        claimed = api.request(keeper, _env("claim", key="card-claim"), worker="keeper-card")
        lease = claimed.get("lease_id") or claimed.get("lease") or "lease-card"
        api.request(keeper, _env("append", key="card-append"), batch=_batch("card", 2))
        api.request(keeper, _env("query", key="card-query"), cursor=0)
        api.request(keeper, _env("cursor", key="card-cursor"), cursor=0)
        api.request(keeper, _env("adjudicate", key="card-adj"), payload={"deny": False})
        api.request(keeper, _env("heartbeat", key="card-hb"), lease_id=lease)
        # force one 429 for the badge
        small = api.mint_grant(
            caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID,
            max_rows=1, max_bytes=1_000_000,
        )
        api.request(small, _env("append", key="card-429"), batch=_batch("bp", 2))
        return api, keeper

    def test_s6_dash_card_text_assert_six_ops_429_bytes_budget(self):
        """S6 behavior then_hash=278b0365 dash card Playwright text-assertable objects."""
        api, keeper = self._seed_card_api()
        card = dash_db_card(api, budget_bytes=10_000_000)
        self.assertIsInstance(card, dict)
        self.assertIn("text", card)
        self.assertIn("html", card)
        text = card["text"]
        lower = text.lower()
        for op in EXPECTED_OPS:
            self.assertIn(op, lower, f"card text missing op {op}: {text!r}")
        self.assertIn("429", text, f"card missing 429 badge: {text!r}")
        self.assertGreaterEqual(card.get("badges", []).count("429") + text.count("429"), 1)
        metrics = api.metrics()
        self.assert_number_in_text(text, metrics["data_bytes_in"])
        self.assert_number_in_text(text, metrics["data_bytes_out"])
        self.assertIn("预算", text)
        self.assertNotEqual(card.get("tone"), "error")
        self.assertIn("<", card["html"], "html must be renderable text DOM")

    def test_s6_dash_card_over_budget_badge_alarm(self):
        """S6 behavior then_hash=278b0365 over-budget badge alarm text identifiable."""
        api, _keeper = self._seed_card_api()
        card = dash_db_card(api, budget_bytes=1)
        text = card["text"]
        self.assertIn("超预算", text)
        self.assertTrue(
            any("预算" in str(badge) or "OVERLIMIT" in str(badge)
                for badge in card.get("badges", [])),
            f"over-budget badge missing: {card!r}",
        )
        self.assertIn(card.get("tone"), ("overlimit", "error", "red"))


class TestS7Lifecycle(DataApiRedBase):
    def test_s7_writer_register_disable_neutral_history_restore_append(self):
        """S7 lifecycle then_hash=278b0365 register/remove/neutral history/restore."""
        info = writer_lifecycle("disable")
        for field in ("registered_by", "removed_by", "after_removal", "recovery"):
            self.assertTrue(info.get(field), f"lifecycle missing {field}")
        self.assertIn("启动", info["registered_by"])
        self.assertIn("keeper", info["removed_by"])
        self.assertIn("历史", info["after_removal"])
        self.assertTrue("中性" in info["after_removal"] or "空态" in info["after_removal"])
        self.assertIn("cursor", info["recovery"])
        self.assertIn("cbd_", info["recovery"])

        api = DataApi()
        api.register_writer("keeper")
        api.register_writer("dispatcher")
        self.assertIn("keeper", api.writers())
        self.assertIn("dispatcher", api.writers())
        grant = api.mint_grant(caller="keeper", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        first = api.request(grant, _env("append", key="life-1"), batch=_batch("life", 1))
        self.assertEqual(first.get("http"), 200, first)
        cursor_before = first.get("cursor")

        api.disable_writer("keeper")
        self.assertNotIn("keeper", api.writers())
        state = api.writer_state("keeper")
        self.assertEqual(state.get("presentation"), "neutral_empty")
        self.assertIs(state.get("history_retained"), True)
        self.assertTrue(
            any(
                isinstance(ev, dict) and ev.get("event") == APPEND_OK_EVENT
                for ev in api.table_rows("evidence_events")
            ),
            "history evidence must stay after writer removal",
        )

        # re-register + cbd_ renewal resumes append with cursor advance.
        api.register_writer("keeper")
        renewed = api.renew_grant(grant)
        self.assertTrue(renewed["token"].startswith("cbd_"))
        self.assertNotEqual(renewed["token"], grant["token"])
        second = api.request(
            renewed, _env("append", key="life-2"), batch=_batch("life2", 1)
        )
        self.assertEqual(second.get("http"), 200, second)
        self.assertGreater(second.get("cursor"), cursor_before)

    def test_s7_three_retention_layers_vm_sync_cold_restore(self):
        """S7 lifecycle then_hash=278b0365 hot/sweep_cold/delete + hidden sync + cold."""
        self.assertEqual(retention_layer(False, 0), "hot")
        self.assertEqual(retention_layer(True, 0), "hot")
        self.assertEqual(retention_layer(True, 89), "hot")
        self.assertEqual(retention_layer(True, 90), "sweep_cold")
        self.assertEqual(retention_layer(True, 120), "sweep_cold")
        self.assertEqual(retention_layer(True, 200, expired=True), "delete")
        self.assertEqual(RETENTION_SWEEP_DAYS, 90)
        cfg = retention_config()
        self.assertEqual(cfg.get("sweep_days"), 90)
        self.assertEqual(hidden_files_retention_days(), cfg.get("sweep_days"))

        api = DataApi()
        api.register_writer("dispatcher")
        grant = api.mint_grant(caller="dispatcher", ops=list(EXPECTED_OPS), row_scope=ROW_ID)
        row = {
            "table": "envelopes",
            "id": "cold-row",
            "row_id": ROW_ID,
            "payload": "COLD-PAYLOAD-VERIFY" * 8,
        }
        resp = api.request(grant, _env("append", key="cold-1"), batch=[row])
        self.assertEqual(resp.get("http"), 200, resp)
        archived = api.archive_to_cold("cold-row")
        self.assertTrue(archived)
        api.disable_writer("dispatcher")
        self.assertNotIn("dispatcher", api.writers())
        restored = api.restore_cold("cold-row")
        self.assertEqual(restored.get("id"), "cold-row")
        self.assertIn("COLD-PAYLOAD-VERIFY", str(restored.get("payload", "")))


class TestS8Presentation(DataApiRedBase):
    def test_s8_expected_empty_and_empty_batch_neutral_no_error_red(self):
        """S8 presentation then_hash=278b0365 no data/empty batch neutral no Error."""
        for kwargs in (
            {"empty": True},
            {"empty_batch": True},
            {"empty": True, "empty_batch": True},
        ):
            state = presentation_state(**kwargs)
            self.assertEqual(state.get("tone"), "neutral", state)
            text = state.get("text", "")
            self.assertNotIn("Error", text)
            self.assertNotIn("红", text)
            self.assertTrue("暂无" in text or "空" in text, text)
            self.assertNotEqual(state.get("tone"), "error")

    def test_s8_real_fault_red_with_reason_and_number(self):
        """S8 presentation then_hash=278b0365 real 429/SQLITE_FULL fault red+numbers."""
        sqlite_state = presentation_state(
            fault="SQLITE_FULL", fault_count=3,
            overlimit_state=overlimit(10, 0, 0, 0),
        )
        self.assertIn(sqlite_state.get("tone"), ("error", "red"))
        self.assertIn("SQLITE_FULL", sqlite_state["text"])
        self.assert_number_in_text(sqlite_state["text"], 3)

        storm_state = presentation_state(
            fault="data_backpressure_429", fault_count=42,
            overlimit_state=overlimit(10, 0, 0, 0),
        )
        self.assertIn(storm_state.get("tone"), ("error", "red"))
        self.assertIn("429", storm_state["text"])
        self.assert_number_in_text(storm_state["text"], 42)

    def test_s8_overlimit_only_strict_red_with_numeric_values(self):
        """S8 presentation then_hash=278b0365 overlimit strict red carries numbers."""
        neutral = presentation_state(
            empty=False,
            overlimit_state=overlimit(70, 1_000_000_000, 2_000_000_000, 500),
        )
        self.assertEqual(neutral.get("tone"), "neutral")
        self.assertNotIn("Error", neutral.get("text", ""))

        df_over = presentation_state(
            overlimit_state=overlimit(75, 1_000_000_000, 2_000_000_000, 500)
        )
        self.assertIn(df_over.get("tone"), ("overlimit", "error", "red"))
        self.assert_number_in_text(df_over["text"], 75)

        blob_over = presentation_state(
            overlimit_state=overlimit(10, 1_500_000_000, 2_000_000_000, 500)
        )
        self.assertIn(blob_over.get("tone"), ("overlimit", "error", "red"))
        self.assert_number_in_text(blob_over["text"], 1_500_000_000)


if __name__ == "__main__":
    unittest.main()


class TestMutationKillExact(DataApiRedBase):
    """S5 regression: exact-value assertions killing int/bool/default mutants."""

    def test_constants_and_defaults_exact(self):
        self.assertEqual(SCHEMA_VERSION, "2027-01-02")
        self.assertEqual(APPEND_OK_EVENT, "data_append_ok")
        self.assertEqual(BACKPRESSURE_ERROR, "data_backpressure_429")
        self.assertEqual(DATA_API_OPS, EXPECTED_OPS)
        self.assertEqual(ZSTD_THRESHOLD_BYTES, 8192)
        self.assertEqual(RETENTION_SWEEP_DAYS, 90)
        self.assertEqual(hidden_files_retention_days(), 90)
        self.assertEqual(retention_config(),
                         {"sweep_days": 90, "layers": ["hot", "sweep_cold", "delete"],
                          "hidden_files_sync": True})
        api = DataApi()
        self.assertEqual(api.metrics(), {
            "append_total": 0, "append_latency_ms": 0,
            "backpressure_429_total": 0, "queue_depth": 0,
            "sqlite_full_total": 0, "restore_total": 0,
            "data_bytes_in": 0, "data_bytes_out": 0})
        self.assertEqual(api.op_counts(), {op: 0 for op in EXPECTED_OPS})
        self.assertEqual(api.logs(), [])
        self.assertEqual(api.last_append_meta(), {})
        self.assertEqual(api.writers(), [])
        self.assertEqual(api.snapshot(), {
            "keeper_tasks": [], "envelopes": [], "handles": [],
            "blobs": [], "evidence_events": []})
        self.assertEqual(api.table_rows("nope"), [])
        self.assertEqual(api.blob_ref_count("missing"), 0)

    def test_compress_exact(self):
        self.assertEqual(compress_payload("abc"),
                         {"codec": "identity", "data": b"abc", "stored_bytes": 3})
        self.assertEqual(compress_payload(b""),
                         {"codec": "identity", "data": b"", "stored_bytes": 0})
        edge = compress_payload(b"x" * 8191)
        self.assertEqual((edge["codec"], edge["stored_bytes"]), ("identity", 8191))
        big = compress_payload(b"x" * 8192)
        self.assertEqual(big["codec"], "zstd")
        self.assertEqual(big["stored_bytes"], len(big["data"]))
        self.assertLess(big["stored_bytes"], 8192)

    def test_overlimit_exact(self):
        self.assertEqual(overlimit(70, 1_000_000_000, 2_000_000_000, 500), {
            "df_pct": False, "blobcas_bytes": False, "db_bytes": False,
            "envelope_daily_new": False, "triggered": False,
            "values": {"df_pct": 70, "blobcas_bytes": 1_000_000_000,
                       "db_bytes": 2_000_000_000, "envelope_daily_new": 500}})
        for args, key in [((71, 0, 0, 0), "df_pct"),
                          ((0, 1_000_000_001, 0, 0), "blobcas_bytes"),
                          ((0, 0, 2_000_000_001, 0), "db_bytes"),
                          ((0, 0, 0, 501), "envelope_daily_new")]:
            r = overlimit(*args)
            self.assertTrue(r[key], args)
            self.assertTrue(r["triggered"], args)
            self.assertEqual(sum(1 for k in
                                 ("df_pct", "blobcas_bytes", "db_bytes",
                                  "envelope_daily_new") if r[k]), 1)

    def test_grant_decision_matrix_exact(self):
        for caller, ops in EXPECTED_MATRIX.items():
            for op, want in ops.items():
                grant = {"token": "cbd_x", "caller": caller, "ops": list(EXPECTED_OPS)}
                self.assertEqual(grant_decision(caller, op, grant), want, (caller, op))
        base = {"token": "cbd_x", "caller": "keeper", "ops": ["append"]}
        self.assertEqual(grant_decision("keeper", "append", base), "allow")
        self.assertEqual(grant_decision("keeper", "query", base), "deny")
        self.assertEqual(grant_decision("keeper", "append", None), "deny")
        self.assertEqual(grant_decision("keeper", "append", "x"), "deny")
        self.assertEqual(grant_decision("keeper", "append", {}), "deny")
        self.assertEqual(grant_decision("keeper", "append",
                                        {"caller": "keeper", "ops": ["append"]}), "deny")
        self.assertEqual(grant_decision("keeper", "append",
                                        {"token": "nope", "caller": "keeper",
                                         "ops": ["append"]}), "deny")
        self.assertEqual(grant_decision("keeper", "append",
                                        {"token": 123, "caller": "keeper",
                                         "ops": ["append"]}), "deny")
        self.assertEqual(grant_decision("other", "append",
                                        {"token": "cbd_x", "caller": "keeper",
                                         "ops": ["append"]}), "deny")
        self.assertEqual(grant_decision("unknown", "append",
                                        {"token": "cbd_x", "caller": "unknown",
                                         "ops": ["append"]}), "deny")
        self.assertEqual(grant_decision("keeper", "append",
                                        {"token": "cbd_x", "caller": "keeper",
                                         "ops": None}), "deny")

    def test_keeper_line_exact(self):
        self.assertEqual(keeper_line(None, None, None),
                         "keeper DB 存储=0/0 流量=0/0 预算")
        self.assertEqual(keeper_line({}, {}, {}),
                         "keeper DB 存储=0/0 流量=0/0 预算")
        self.assertEqual(
            keeper_line({"storage_bytes": 5, "traffic_bytes": 6},
                        {"storage_bytes": 5, "traffic_bytes": 6}, None),
            "keeper DB 存储=5/5 流量=6/6 预算")
        self.assertEqual(
            keeper_line({"storage_bytes": 6}, {"storage_bytes": 5}, None),
            "keeper DB 存储=6/5 流量=0/0 预算 超预算")
        self.assertEqual(
            keeper_line({"traffic_bytes": 6}, {"traffic_bytes": 5}, None),
            "keeper DB 存储=0/0 流量=6/5 预算 超预算")
        self.assertEqual(
            keeper_line({}, {}, {"triggered": True}),
            "keeper DB 存储=0/0 流量=0/0 预算 超预算")
        self.assertEqual(
            keeper_line({}, {}, {"triggered": False}),
            "keeper DB 存储=0/0 流量=0/0 预算")

    def test_presentation_exact(self):
        self.assertEqual(presentation_state(),
                         {"tone": "neutral", "text": "DB 中性空态"})
        self.assertEqual(presentation_state(empty=True),
                         {"tone": "neutral", "text": "暂无数据 中性空态"})
        self.assertEqual(presentation_state(empty_batch=True),
                         {"tone": "neutral", "text": "空批 暂无数据 中性空态"})
        self.assertEqual(presentation_state(empty=True, empty_batch=True),
                         {"tone": "neutral", "text": "空批 暂无数据 中性空态"})
        self.assertEqual(presentation_state(fault="boom", fault_count=3),
                         {"tone": "error", "text": "DB 故障 boom 次数=3"})
        self.assertEqual(presentation_state(fault="boom"),
                         {"tone": "error", "text": "DB 故障 boom 次数=0"})
        ol = overlimit(71, 2, 3, 501)
        self.assertEqual(presentation_state(overlimit_state=ol),
                         {"tone": "overlimit",
                          "text": "DB 超限 df=71 blobcas=2 db=3 日增=501"})
        self.assertEqual(presentation_state(overlimit_state={"triggered": True}),
                         {"tone": "overlimit",
                          "text": "DB 超限 df=None blobcas=None db=None 日增=None"})
        # fault wins over overlimit and empty
        self.assertEqual(
            presentation_state(empty=True, fault="x", fault_count=1,
                               overlimit_state=ol)["tone"], "error")
        self.assertEqual(
            presentation_state(empty=True, overlimit_state=ol)["tone"], "overlimit")

    def test_writer_lifecycle_and_retention_exact(self):
        want = {
            "registered_by": "启动登记: keeper/dispatcher 启动时注册 writer",
            "removed_by": "keeper 停用并移除 writer",
            "after_removal": "移除后呈现中性空态，历史审计保留",
            "recovery": "重新登记 + cbd_ 续期后按 cursor 继续 append"}
        self.assertEqual(writer_lifecycle(), want)
        self.assertEqual(writer_lifecycle("enable"), want)
        self.assertEqual(retention_layer(False), "hot")
        self.assertEqual(retention_layer(False, 999), "hot")
        self.assertEqual(retention_layer(True, 0), "hot")
        self.assertEqual(retention_layer(True, 89), "hot")
        self.assertEqual(retention_layer(True, 90), "sweep_cold")
        self.assertEqual(retention_layer(True, 91), "sweep_cold")
        self.assertEqual(retention_layer(True, 0, expired=True), "delete")
        self.assertEqual(retention_layer(False, 0, expired=True), "delete")

    def test_reconcile_exact(self):
        self.assertEqual(reconcile_dual_read([], []),
                         {"equal": True, "divergent": []})
        self.assertEqual(reconcile_dual_read(None, None),
                         {"equal": True, "divergent": []})
        rows = [{"id": "a", "v": 1}, {"task_id": "b", "v": 2}, {"row_id": "c", "v": 3}]
        self.assertEqual(reconcile_dual_read(rows, list(rows)),
                         {"equal": True, "divergent": []})
        r = reconcile_dual_read([{"id": "a", "v": 1}], [{"id": "a", "v": 2},
                                                        {"id": "d", "v": 4}])
        self.assertEqual(r, {"equal": False, "divergent": [
            {"task_id": "a", "legacy": {"id": "a", "v": 1},
             "api": {"id": "a", "v": 2}},
            {"task_id": "d", "legacy": None, "api": {"id": "d", "v": 4}}]})
        r2 = reconcile_dual_read([{"id": "a"}], [])
        self.assertEqual(r2["divergent"],
                         [{"task_id": "a", "legacy": {"id": "a"}, "api": None}])

    def test_mint_and_renew_exact(self):
        api = DataApi()
        g = api.mint_grant()
        self.assertEqual(g["kind"], "KindData")
        self.assertEqual(g["caller"], "keeper")
        self.assertEqual(g["ops"], list(EXPECTED_OPS))
        self.assertIsNone(g["row_scope"])
        self.assertIsNone(g["max_rows"])
        self.assertIsNone(g["max_bytes"])
        self.assertTrue(g["token"].startswith("cbd_"))
        g2 = api.mint_grant(caller="dispatcher", ops=["append"], row_scope="r1",
                            max_rows=2, max_bytes=10, token="cbd_fixed", extra_flag=7)
        self.assertEqual(g2, {"kind": "KindData", "caller": "dispatcher",
                              "ops": ["append"], "row_scope": "r1", "max_rows": 2,
                              "max_bytes": 10, "token": "cbd_fixed", "extra_flag": 7})
        g3 = api.renew_grant(g2)
        self.assertNotEqual(g3["token"], "cbd_fixed")
        self.assertTrue(g3["token"].startswith("cbd_"))
        self.assertEqual({k: v for k, v in g3.items() if k != "token"},
                         {k: v for k, v in g2.items() if k != "token"})

    def test_writer_state_archive_restore_exact(self):
        api = DataApi()
        self.assertEqual(api.writer_state("w1"), {
            "writer": "w1", "registered": False,
            "presentation": "neutral_empty", "history_retained": True})
        api.register_writer("w1")
        api.register_writer("w1")
        api.register_writer("w2")
        self.assertEqual(api.writers(), ["w1", "w2"])
        self.assertEqual(api.writer_state("w1"), {
            "writer": "w1", "registered": True,
            "presentation": "active", "history_retained": True})
        api.disable_writer("w1")
        self.assertEqual(api.writers(), ["w2"])
        api.disable_writer("nope")
        self.assertEqual(api.writers(), ["w2"])
        self.assertFalse(api.archive_to_cold("missing"))
        self.assertIsNone(api.restore_cold("missing"))
        self.assertEqual(api.metrics()["restore_total"], 0)
        g = api.mint_grant()
        api.request(g, _env("append", key="a1"), batch=_batch("x", 2))
        self.assertTrue(api.archive_to_cold("x-0"))
        self.assertEqual([r["id"] for r in api.table_rows("keeper_tasks")], ["x-1"])
        restored = api.restore_cold("x-0")
        self.assertEqual(restored["id"], "x-0")
        self.assertEqual(api.metrics()["restore_total"], 1)
        self.assertIsNone(api.restore_cold("x-0"))
        self.assertEqual(api.metrics()["restore_total"], 1)

    def test_direct_read_exact(self):
        api = DataApi()
        resp = api.direct_read(api.mint_grant())
        self.assertEqual(resp, {"http": 403, "status": "rejected",
                                "error": "direct_read_denied", "applied": 0,
                                "cursor": 0})
        self.assertEqual(api.logs(), [{"op": "direct_read", "http": 403,
                                       "status": "rejected",
                                       "error": "direct_read_denied"}])

    def test_error_responses_exact(self):
        api = DataApi()
        g = api.mint_grant()
        malformed = {"http": 400, "status": "rejected",
                     "error": "malformed_envelope", "applied": 0, "cursor": 0}
        self.assertEqual(api.request(g, None), malformed)
        self.assertEqual(api.request(g, "x"), malformed)
        bad = _env("append", key="k1"); bad["schema_version"] = "old"
        self.assertEqual(api.request(g, bad, batch=[]), malformed)
        bad = _env("bogus", key="k2")
        self.assertEqual(api.request(g, bad), malformed)
        bad = _env("append", key="k3"); bad["idempotency_key"] = ""
        self.assertEqual(api.request(g, bad, batch=[]), malformed)
        bad = _env("append", key="k4"); bad["row_id"] = ""
        self.assertEqual(api.request(g, bad, batch=[]), malformed)
        self.assertEqual(api.request(g, _env("append", key="k5"), batch="no"),
                         malformed)
        self.assertEqual(api.request(g, _env("adjudicate", key="k6"),
                                     payload="no"), malformed)
        self.assertEqual(api.request(g, _env("claim", key="k7")), malformed)
        self.assertEqual(api.request(g, _env("heartbeat", key="k8")), malformed)
        forbidden = {"http": 403, "status": "rejected", "error": "forbidden",
                     "applied": 0, "cursor": 0}
        sess = api.mint_grant(caller="session")
        self.assertEqual(api.request(sess, _env("append", key="k9"), batch=[]),
                         forbidden)
        scoped = api.mint_grant(row_scope="other")
        self.assertEqual(api.request(scoped, _env("append", key="k10"), batch=[]),
                         forbidden)
        scoped2 = api.mint_grant(row_scope=ROW_ID)
        row = _batch("s", 1)[0]; row["row_id"] = "elsewhere"
        self.assertEqual(api.request(scoped2, _env("append", key="k11"),
                                     batch=[row]), forbidden)
        # op counts: only valid ops counted, each exactly once above
        self.assertEqual(api.op_counts(), {"append": 7, "query": 0, "cursor": 0,
                                           "adjudicate": 1, "claim": 1,
                                           "heartbeat": 1})

    def test_six_ops_exact_and_idempotency(self):
        api = DataApi()
        g = api.mint_grant()
        r = api.request(g, _env("append", key="a1"), batch=_batch("r", 2))
        self.assertEqual(r, {"http": 200, "status": "ok", "cursor": 1, "applied": 2})
        dup = api.request(g, _env("append", key="a1"), batch=_batch("r", 2))
        self.assertEqual(dup, {"http": 200, "status": "duplicate",
                               "cursor": 1, "applied": 0})
        self.assertEqual(api.metrics()["append_total"], 1)
        conflict = api.request(g, _env("append", key="a1"), batch=_batch("r", 1))
        self.assertEqual(conflict, {"http": 409, "status": "rejected",
                                    "error": "idempotency_conflict",
                                    "applied": 0, "cursor": 1})
        q = api.request(g, _env("query", key="q1"))
        self.assertEqual(q["http"], 200)
        self.assertEqual(q["cursor"], 1)
        self.assertEqual(q["applied"], 0)
        ids = [row.get("id") for row in q["rows"]]
        self.assertEqual(ids, ["r-0", "r-1", None])  # + evidence row
        ev = q["rows"][-1]
        self.assertEqual(ev, {"event": "data_append_ok", "row_id": ROW_ID,
                              "cursor": 1, "applied": 2, "_rev": 0})
        q2 = api.request(g, _env("query", key="q2"), cursor=1)
        self.assertEqual(q2["rows"], [])
        self.assertEqual(q2["cursor"], 1)
        adj = api.request(g, _env("adjudicate", key="j1"), payload={"deny": True})
        self.assertEqual(adj, {"http": 200, "status": "ok", "cursor": 1,
                               "applied": 0, "decision": "deny"})
        adj2 = api.request(g, _env("adjudicate", key="j2"), payload={"deny": 1})
        self.assertEqual(adj2["decision"], "allow")
        adj3 = api.request(g, _env("adjudicate", key="j3"), payload={})
        self.assertEqual(adj3["decision"], "allow")
        c1 = api.request(g, _env("claim", key="c1"), worker="w9")
        self.assertEqual(c1, {"http": 200, "status": "ok", "cursor": 1,
                              "applied": 0, "lease_id": "lease-w9-1",
                              "lease": "lease-w9-1", "worker": "w9"})
        c2 = api.request(g, _env("claim", key="c2"), worker="w9")
        self.assertEqual(c2["lease_id"], "lease-w9-2")
        hb = api.request(g, _env("heartbeat", key="h1"), lease_id="lease-w9-1")
        self.assertEqual(hb, {"http": 200, "status": "ok", "cursor": 1,
                              "applied": 0, "lease_id": "lease-w9-1"})
        self.assertEqual(api.op_counts(), {"append": 3, "query": 2, "cursor": 0,
                                           "adjudicate": 3, "claim": 2,
                                           "heartbeat": 1})
        m = api.metrics()
        self.assertGreater(m["data_bytes_in"], 0)
        self.assertGreater(m["data_bytes_out"], 0)
        self.assertEqual(m["backpressure_429_total"], 0)
        self.assertEqual(m["sqlite_full_total"], 0)
        logs = api.logs()
        self.assertEqual([e["op"] for e in logs],
                         ["append", "append", "append", "query", "query",
                          "adjudicate", "adjudicate", "adjudicate",
                          "claim", "claim", "heartbeat"])
        self.assertEqual(logs[2], {"op": "append", "http": 409,
                                   "status": "rejected",
                                   "error": "idempotency_conflict"})
        self.assertEqual(logs[0]["error"], "")

    def test_cursor_op_exact(self):
        slept = []
        api = DataApi(sleeper=slept.append)
        g = api.mint_grant()
        r = api.request(g, _env("cursor", key="cu1"), cursor=0, wait_s=25)
        self.assertEqual(r, {"http": 200, "status": "ok", "cursor": 0,
                             "applied": 0, "rows": []})
        self.assertEqual(slept, [25])
        r = api.request(g, _env("cursor", key="cu2"), cursor=5)
        self.assertEqual(r["cursor"], 5)
        self.assertEqual(r["rows"], [])
        self.assertEqual(slept, [25])
        api.request(g, _env("append", key="a1"), batch=_batch("r", 1))
        r = api.request(g, _env("cursor", key="cu3"), cursor=0)
        self.assertEqual(r["cursor"], 1)
        self.assertEqual([row["id"] for row in r["rows"]], ["r-0"])
        self.assertEqual(r["rows"][0]["_rev"], 1)
        r = api.request(g, _env("cursor", key="cu4"), cursor=1, wait_s=25)
        self.assertEqual(r["cursor"], 2)
        self.assertEqual([row["id"] for row in r["rows"]], ["r-0"])
        self.assertEqual(slept, [25])

    def test_append_meta_blob_and_tables_exact(self):
        api = DataApi()
        g = api.mint_grant()
        batch = [{"table": "blobs", "id": "b1", "row_id": ROW_ID,
                  "content": "hello"},
                 {"id": "t1", "row_id": ROW_ID, "payload": "p"}]
        r = api.request(g, _env("append", key="a1"), batch=batch)
        self.assertEqual(r["applied"], 2)
        sha = hashlib.sha256(b"hello").hexdigest()
        self.assertEqual(api.blob_ref_count(sha), 1)
        blobs = api.table_rows("blobs")
        self.assertEqual(blobs, [{"table": "blobs", "sha256": sha, "ref_count": 1,
                                  "size": 5, "content": "hello", "_rev": 1}])
        tasks = api.table_rows("keeper_tasks")
        self.assertEqual(tasks[0]["id"], "t1")
        self.assertEqual(tasks[0]["_rev"], 1)
        meta = api.last_append_meta()
        canon = json.dumps(batch, sort_keys=True, separators=(",", ":"),
                           ensure_ascii=False).encode("utf-8")
        self.assertEqual(meta, {"codec": "identity", "total_bytes": len(canon),
                                "stored_bytes": len(canon)})
        api.request(g, _env("append", key="a2"),
                    batch=[{"table": "blobs", "id": "b2", "row_id": ROW_ID,
                            "content": b"hello"}])
        self.assertEqual(api.blob_ref_count(sha), 2)
        self.assertEqual(len(api.table_rows("blobs")), 1)
        self.assertEqual(api.table_rows("blobs")[0]["_rev"], 2)
        # bytes content stored verbatim in meta accounting
        self.assertEqual(api.metrics()["append_total"], 2)

    def test_backpressure_and_faults_exact(self):
        api = DataApi()
        g = api.mint_grant(max_rows=1)
        r = api.request(g, _env("append", key="a1"), batch=_batch("r", 2))
        self.assertEqual(r, {"http": 429, "status": "rejected",
                             "error": "data_backpressure_429", "applied": 0,
                             "cursor": 0, "retry_after": 1})
        self.assertEqual(api.metrics()["backpressure_429_total"], 1)
        self.assertEqual(api.table_rows("evidence_events"),
                         [{"event": "data_backpressure_429", "_rev": 0}])
        self.assertEqual(api.table_rows("keeper_tasks"), [])
        g2 = api.mint_grant(max_bytes=1)
        r = api.request(g2, _env("append", key="a2"), batch=_batch("r", 1))
        self.assertEqual(r["http"], 429)
        self.assertEqual(api.metrics()["backpressure_429_total"], 2)
        # exact-limit passes
        batch = _batch("r", 1)
        g3 = api.mint_grant(max_rows=1, max_bytes=_canonical_batch_bytes(batch))
        r = api.request(g3, _env("append", key="a3"), batch=batch)
        self.assertEqual(r, {"http": 200, "status": "ok", "cursor": 1, "applied": 1})
        for fault, http, err in [
                ("audit_failure", 500, "audit_write_failed"),
                ("disk_full", 507, "SQLITE_FULL"),
                ("long_transaction", 503, "fault_long_transaction"),
                ("broker_kill", 503, "fault_broker_kill"),
                ("wal_growth", 503, "fault_wal_growth")]:
            api2 = DataApi()
            gg = api2.mint_grant()
            api2.inject_fault(fault)
            r = api2.request(gg, _env("append", key="f1"), batch=_batch("r", 1))
            self.assertEqual(r, {"http": http, "status": "rejected",
                                 "error": err, "applied": 0, "cursor": 0}, fault)
            self.assertEqual(api2.table_rows("keeper_tasks"), [])
            self.assertEqual(api2.metrics()["append_total"], 0)
            api2.clear_fault()
            r = api2.request(gg, _env("append", key="f2"), batch=_batch("r", 1))
            self.assertEqual(r["http"], 200, fault)
        api3 = DataApi()
        api3.inject_fault("disk_full")
        api3.request(api3.mint_grant(), _env("append", key="d1"),
                     batch=_batch("r", 1))
        self.assertEqual(api3.metrics()["sqlite_full_total"], 1)
        api4 = DataApi()
        api4.inject_fault("backpressure")
        r = api4.request(api4.mint_grant(), _env("append", key="d2"),
                         batch=_batch("r", 1))
        self.assertEqual(r["http"], 429)
        self.assertEqual(api4.metrics()["backpressure_429_total"], 1)

    def test_dash_card_exact(self):
        api = DataApi()
        card = dash_db_card(api)
        self.assertEqual(card["tone"], "ok")
        self.assertEqual(card["badges"], ["429", "预算"])
        self.assertIn("append=0", card["text"])
        self.assertIn("429=0", card["text"])
        self.assertIn("bytes_in=0", card["text"])
        self.assertIn("bytes_out=0", card["text"])
        self.assertIn("/10000000 预算", card["text"])
        self.assertEqual(card["html"],
                         f"<div class=\"db-hub-card\">{card['text']}</div>")
        over = dash_db_card(api, budget_bytes=-1)
        self.assertEqual(over["tone"], "overlimit")
        self.assertEqual(over["badges"], ["429", "超预算"])
        self.assertTrue(over["text"].endswith("超预算"))
        g = api.mint_grant()
        api.request(g, _env("append", key="a1"), batch=_batch("r", 1))
        card2 = dash_db_card(api, budget_bytes=10_000_000)
        self.assertIn("append=1", card2["text"])
        self.assertEqual(card2["tone"], "ok")
        # used >= bytes_in once append_total > 0
        self.assertGreaterEqual(
            int(card2["text"].split("存储占用=")[1].split("/")[0]),
            api.metrics()["data_bytes_in"])

    def test_query_cursor_defaults_and_rev_filter(self):
        api = DataApi()
        g = api.mint_grant()
        api.request(g, _env("append", key="a1"), batch=_batch("a", 1))
        api.request(g, _env("append", key="a2"), batch=_batch("b", 1))
        q = api.request(g, _env("query", key="q1"), cursor=1)
        self.assertEqual([r["id"] for r in q["rows"]], ["b-0"])
        self.assertEqual(q["cursor"], 2)
        q0 = api.request(g, _env("query", key="q2"), cursor=0)
        self.assertEqual([r.get("id") for r in q0["rows"]],
                         ["a-0", "b-0", None, None])
        self.assertEqual(q0["cursor"], 2)
        qn = api.request(g, _env("query", key="q3"), cursor=None)
        self.assertEqual(qn["cursor"], 2)
        self.assertEqual(len(qn["rows"]), 4)

    def test_dash_fake_api_defaults_and_nonascii_used(self):
        class Fake:
            def metrics(self):
                return {}
            def op_counts(self):
                return {}
            def table_rows(self, name):
                return [{"id": "中文行"}] if name == "keeper_tasks" else []
        used = len(json.dumps({"id": "中文行"}, ensure_ascii=False,
                              default=str).encode("utf-8"))
        card = dash_db_card(Fake(), budget_bytes=used)
        self.assertEqual(card["tone"], "ok")
        self.assertIn("append=0", card["text"])
        self.assertIn("heartbeat=0", card["text"])
        self.assertIn("429=0 bytes_in=0 bytes_out=0", card["text"])
        self.assertIn(f"存储占用={used}/{used}", card["text"])
        self.assertEqual(dash_db_card(Fake(), budget_bytes=used - 1)["tone"],
                         "overlimit")

    def test_blob_ref_defaults_and_content_table_gate(self):
        api = DataApi()
        g = api.mint_grant()
        api.request(g, _env("append", key="a1"), batch=[
            {"table": "blobs", "id": "b0", "row_id": ROW_ID, "sha256": "deadbeef"},
            {"table": "keeper_tasks", "id": "t0", "row_id": ROW_ID,
             "content": "keep-me"}])
        self.assertEqual(api.blob_ref_count("deadbeef"), 0)
        self.assertEqual([r["id"] for r in api.table_rows("keeper_tasks")], ["t0"])
        self.assertEqual(api.table_rows("keeper_tasks")[0]["content"], "keep-me")
        sha = hashlib.sha256(b"hello").hexdigest()
        api.request(g, _env("append", key="a2"), batch=[
            {"table": "blobs", "id": "b1", "row_id": ROW_ID, "sha256": sha}])
        api.request(g, _env("append", key="a3"), batch=[
            {"table": "blobs", "id": "b2", "row_id": ROW_ID, "content": "hello"}])
        self.assertEqual(api.blob_ref_count(sha), 2)

    def test_append_exception_500_rollback(self):
        api = DataApi()
        g = api.mint_grant()
        r = api.request(g, _env("append", key="a1"), batch=["not-a-row"])
        self.assertEqual(r, {"http": 500, "status": "rejected",
                             "error": "append_failed", "applied": 0, "cursor": 0})
        self.assertEqual(api.snapshot()["keeper_tasks"], [])
        self.assertEqual(api.metrics()["append_total"], 0)

    def test_query_cursor_edges_exact(self):
        api = DataApi()
        g = api.mint_grant()
        q = api.request(g, _env("query", key="q0"), cursor=1)
        self.assertEqual((q["cursor"], q["rows"]), (0, []))
        c = api.request(g, _env("cursor", key="c0"))
        self.assertEqual(c, {"http": 200, "status": "ok", "cursor": 0,
                             "applied": 0, "rows": []})
        api.request(g, _env("append", key="a1"), batch=_batch("a", 1))
        api.request(g, _env("append", key="a2"), batch=_batch("b", 1))
        q = api.request(g, _env("query", key="q1"), cursor=5)
        self.assertEqual((q["cursor"], q["rows"]), (2, []))
        api.archive_to_cold("b-0")
        c = api.request(g, _env("cursor", key="c1"), cursor=1)
        self.assertEqual(c, {"http": 200, "status": "ok", "cursor": 1,
                             "applied": 0, "rows": []})
        c = api.request(g, _env("cursor", key="c2"), cursor=0)
        self.assertEqual(c["applied"], 0)
        self.assertEqual(c["cursor"], 2)

    def test_nonascii_byte_metrics_exact(self):
        api = DataApi()
        g = api.mint_grant()
        env = _env("append", key="a1")
        batch = [{"table": "keeper_tasks", "id": "中文", "row_id": ROW_ID,
                  "payload": "中文载荷"}]
        resp = api.request(g, env, batch=batch)
        want_in = len(json.dumps({"env": env, "extra": {"batch": batch}},
                                 sort_keys=True, separators=(",", ":"),
                                 ensure_ascii=False,
                                 default=str).encode("utf-8"))
        want_out = len(json.dumps(resp, ensure_ascii=False,
                                  default=str).encode("utf-8"))
        self.assertEqual(api.metrics()["data_bytes_in"], want_in)
        self.assertEqual(api.metrics()["data_bytes_out"], want_out)
        self.assertEqual(retention_layer(True), "hot")
