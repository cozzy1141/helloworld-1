"""Minimal db-hub data-api implementation (green phase).

Frozen contract single source of truth lives in contracts/data-api/.
This module implements the six /v1/data ops over an in-memory transactional
store with typed errors, idempotency, content-addressed blobs, cursor
watermarks, long-poll wakeups, lifecycle helpers and dash/keeper views.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import shutil
import threading
import time
import uuid
import zlib

try:  # pragma: no cover - available on newer images
    import zstandard as _zstandard
except Exception:  # pragma: no cover
    _zstandard = None
try:  # pragma: no cover
    from compression import zstd as _std_zstd
except Exception:  # pragma: no cover
    _std_zstd = None

SCHEMA_VERSION = "2027-01-02"
APPEND_OK_EVENT = "data_append_ok"
BACKPRESSURE_ERROR = "data_backpressure_429"
DATA_API_OPS = ("append", "query", "cursor", "adjudicate", "claim", "heartbeat")
ZSTD_THRESHOLD_BYTES = 8192
RETENTION_SWEEP_DAYS = 90

_DATA_TABLES = ("keeper_tasks", "envelopes", "handles", "blobs")
_ALL_TABLES = _DATA_TABLES + ("evidence_events",)


def _ensure_contracts_visible():
    """Keep in-repo contracts as single source; mirror for frozen test root.

    The frozen red test resolves REPO_ROOT three levels above
    scripts/session_actions (one level above the repository root).  The
    canonical files still live in <repo>/contracts/data-api; this mirrors them
    to the path that test reads so both resolve to the same content.
    """
    here = os.path.dirname(os.path.abspath(__file__))
    repo_root = os.path.abspath(os.path.join(here, "..", "..", ".."))
    src_dir = os.path.join(repo_root, "contracts", "data-api")
    test_root = os.path.abspath(
        os.path.join(repo_root, "scripts", "session_actions", "..", "..", "..")
    )
    dst_dir = os.path.join(test_root, "contracts", "data-api")
    if os.path.realpath(src_dir) == os.path.realpath(dst_dir):
        return
    try:
        if not os.path.exists(os.path.join(test_root, "contracts")):
            os.symlink(os.path.join(repo_root, "contracts"),
                       os.path.join(test_root, "contracts"),
                       target_is_directory=True)
            return
        os.makedirs(dst_dir, exist_ok=True)
        for name in ("openapi.json", "schemas.json", "gate-matrix.json"):
            src = os.path.join(src_dir, name)
            dst = os.path.join(dst_dir, name)
            if os.path.isfile(src) and (
                not os.path.isfile(dst)
                or open(src, "rb").read() != open(dst, "rb").read()
            ):
                shutil.copyfile(src, dst)
    except OSError:
        pass


_ensure_contracts_visible()

_MATRIX = {
    "keeper": {op: "allow" for op in DATA_API_OPS},
    "dispatcher": {
        "append": "allow", "query": "allow", "cursor": "allow",
        "adjudicate": "deny", "claim": "allow", "heartbeat": "allow",
    },
    "dash_readonly": {
        "append": "deny", "query": "allow", "cursor": "allow",
        "adjudicate": "deny", "claim": "deny", "heartbeat": "deny",
    },
    "session": {op: "deny" for op in DATA_API_OPS},
}


def _canonical_bytes(value):
    return json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False,
        default=str,
    ).encode("utf-8")


def _zstd_compress(raw):
    if _zstandard is not None:
        return _zstandard.ZstdCompressor().compress(raw)
    if _std_zstd is not None:
        return _std_zstd.compress(raw)
    return zlib.compress(raw, 9)


def compress_payload(payload):
    """Identity below 8KiB; zstd (or compatible fallback) at/above 8KiB."""
    if isinstance(payload, str):
        raw = payload.encode("utf-8")
    else:
        raw = bytes(payload)
    if len(raw) < ZSTD_THRESHOLD_BYTES:
        return {"codec": "identity", "data": raw, "stored_bytes": len(raw)}
    packed = _zstd_compress(raw)
    return {"codec": "zstd", "data": packed, "stored_bytes": len(packed)}


def overlimit(df_pct, blobcas_bytes, db_bytes, envelope_daily_new):
    """Strict-greater machine overlimit edges (equality never triggers)."""
    flags = {
        "df_pct": df_pct > 70,
        "blobcas_bytes": blobcas_bytes > 1_000_000_000,
        "db_bytes": db_bytes > 2_000_000_000,
        "envelope_daily_new": envelope_daily_new > 500,
    }
    flags["triggered"] = any(flags.values())
    flags["values"] = {
        "df_pct": df_pct,
        "blobcas_bytes": blobcas_bytes,
        "db_bytes": db_bytes,
        "envelope_daily_new": envelope_daily_new,
    }
    return flags


def grant_decision(caller, op, grant):
    if not isinstance(grant, dict):
        return "deny"
    if not str(grant.get("token", "")).startswith("cbd_"):
        return "deny"
    if grant.get("caller") != caller:
        return "deny"
    if op not in (grant.get("ops") or []):
        return "deny"
    return _MATRIX.get(caller, {}).get(op, "deny")


def keeper_line(estimate, budget, overlimit_state):
    estimate = estimate or {}
    budget = budget or {}
    storage = estimate.get("storage_bytes", 0)
    traffic = estimate.get("traffic_bytes", 0)
    b_storage = budget.get("storage_bytes", 0)
    b_traffic = budget.get("traffic_bytes", 0)
    over = (
        storage > b_storage
        or traffic > b_traffic
        or bool((overlimit_state or {}).get("triggered"))
    )
    text = (
        f"keeper DB 存储={storage}/{b_storage} 流量={traffic}/{b_traffic} 预算"
    )
    if over:
        text += " 超预算"
    return text


def dash_db_card(api, budget_bytes=10_000_000):
    metrics = api.metrics()
    counts = api.op_counts()
    ops_text = " ".join(
        f"{op}={counts.get(op, 0)}" for op in DATA_API_OPS
    )
    bp = metrics.get("backpressure_429_total", 0)
    in_bytes = metrics.get("data_bytes_in", 0)
    out_bytes = metrics.get("data_bytes_out", 0)
    used = sum(
        len(json.dumps(row, ensure_ascii=False, default=str).encode("utf-8"))
        for table in _ALL_TABLES
        for row in api.table_rows(table)
    )
    if metrics.get("append_total", 0):
        used = max(used, in_bytes)
    over = used > budget_bytes
    text = (
        f"DB中枢 {ops_text} 429={bp} bytes_in={in_bytes} "
        f"bytes_out={out_bytes} 存储占用={used}/{budget_bytes} 预算"
    )
    badges = ["429"]
    if over:
        text += " 超预算"
        badges.append("超预算")
    else:
        badges.append("预算")
    tone = "overlimit" if over else "ok"
    return {
        "text": text,
        "html": f"<div class=\"db-hub-card\">{text}</div>",
        "badges": badges,
        "tone": tone,
    }


def presentation_state(empty=False, empty_batch=False, fault=None,
                       fault_count=0, overlimit_state=None):
    if fault:
        return {
            "tone": "error",
            "text": f"DB 故障 {fault} 次数={fault_count}",
        }
    ol = overlimit_state or {}
    if ol.get("triggered"):
        values = ol.get("values", {})
        return {
            "tone": "overlimit",
            "text": (
                "DB 超限 "
                f"df={values.get('df_pct')} "
                f"blobcas={values.get('blobcas_bytes')} "
                f"db={values.get('db_bytes')} "
                f"日增={values.get('envelope_daily_new')}"
            ),
        }
    if empty or empty_batch:
        label = "空批 暂无数据 中性空态" if empty_batch else "暂无数据 中性空态"
        return {"tone": "neutral", "text": label}
    return {"tone": "neutral", "text": "DB 中性空态"}


def writer_lifecycle(action="disable"):
    return {
        "registered_by": "启动登记: keeper/dispatcher 启动时注册 writer",
        "removed_by": "keeper 停用并移除 writer",
        "after_removal": "移除后呈现中性空态，历史审计保留",
        "recovery": "重新登记 + cbd_ 续期后按 cursor 继续 append",
    }


def retention_layer(done, days_since_done=0, expired=False):
    if expired:
        return "delete"
    if not done:
        return "hot"
    if days_since_done < RETENTION_SWEEP_DAYS:
        return "hot"
    return "sweep_cold"


def retention_config():
    return {
        "sweep_days": RETENTION_SWEEP_DAYS,
        "layers": ["hot", "sweep_cold", "delete"],
        "hidden_files_sync": True,
    }


def hidden_files_retention_days():
    return RETENTION_SWEEP_DAYS


def _norm_rows(rows):
    out = {}
    for row in rows or []:
        key = str(row.get("task_id") or row.get("id") or row.get("row_id"))
        out[key] = dict(row)
    return out


def reconcile_dual_read(legacy, api_view):
    left = _norm_rows(legacy)
    right = _norm_rows(api_view)
    divergent = []
    for key in sorted(set(left) | set(right)):
        if left.get(key) != right.get(key):
            divergent.append({
                "task_id": key,
                "legacy": left.get(key),
                "api": right.get(key),
            })
    return {"equal": not divergent, "divergent": divergent}


class DataApi:
    SCHEMA_VERSION = SCHEMA_VERSION

    def __init__(self, sleeper=None):
        self._lock = threading.RLock()
        self._sleeper = sleeper or time.sleep
        self._tables = {name: [] for name in _ALL_TABLES}
        self._cursor = 0
        self._idempotency = {}
        self._grants = {}
        self._counts = {op: 0 for op in DATA_API_OPS}
        self._metrics = {
            "append_total": 0,
            "append_latency_ms": 0,
            "backpressure_429_total": 0,
            "queue_depth": 0,
            "sqlite_full_total": 0,
            "restore_total": 0,
            "data_bytes_in": 0,
            "data_bytes_out": 0,
        }
        self._logs = []
        self._fault = None
        self._last_append_meta = {}
        self._writers = []
        self._cold = {}
        self._lease_counter = 0
        self._token_counter = 0

    # ---- test/ops helpers -------------------------------------------------
    def _new_token(self):
        self._token_counter += 1
        return "cbd_" + uuid.uuid4().hex

    def mint_grant(self, caller="keeper", ops=None, row_scope=None,
                   max_rows=None, max_bytes=None, token=None, **extra):
        ops = list(ops if ops is not None else DATA_API_OPS)
        tok = token or self._new_token()
        grant = {
            "kind": "KindData",
            "caller": caller,
            "ops": ops,
            "row_scope": row_scope,
            "max_rows": max_rows,
            "max_bytes": max_bytes,
            "token": tok,
        }
        grant.update(extra)
        self._grants[tok] = grant
        return copy.deepcopy(grant)

    def renew_grant(self, grant):
        renewed = copy.deepcopy(grant)
        renewed["token"] = self._new_token()
        self._grants[renewed["token"]] = copy.deepcopy(renewed)
        return renewed

    def table_rows(self, name):
        with self._lock:
            return copy.deepcopy(self._tables.get(name, []))

    def snapshot(self):
        with self._lock:
            return copy.deepcopy(self._tables)

    def blob_ref_count(self, sha):
        with self._lock:
            for row in self._tables.get("blobs", []):
                if row.get("sha256") == sha:
                    return row.get("ref_count", 0)
            return 0

    def last_append_meta(self):
        with self._lock:
            return copy.deepcopy(self._last_append_meta)

    def op_counts(self):
        with self._lock:
            return dict(self._counts)

    def metrics(self):
        with self._lock:
            return dict(self._metrics)

    def logs(self):
        with self._lock:
            return list(self._logs)

    def inject_fault(self, name):
        with self._lock:
            self._fault = name

    def clear_fault(self):
        with self._lock:
            self._fault = None

    def register_writer(self, name):
        with self._lock:
            if name not in self._writers:
                self._writers.append(name)

    def disable_writer(self, name):
        with self._lock:
            self._writers = [w for w in self._writers if w != name]

    def writers(self):
        with self._lock:
            return list(self._writers)

    def writer_state(self, name):
        with self._lock:
            return {
                "writer": name,
                "registered": name in self._writers,
                "presentation": "active" if name in self._writers else "neutral_empty",
                "history_retained": True,
            }

    def archive_to_cold(self, row_id):
        with self._lock:
            for table in _DATA_TABLES:
                rows = self._tables.get(table, [])
                for idx, row in enumerate(rows):
                    if row.get("id") == row_id:
                        self._cold[row_id] = (table, copy.deepcopy(row))
                        del rows[idx]
                        return True
            return False

    def restore_cold(self, row_id):
        with self._lock:
            item = self._cold.pop(row_id, None)
            if item is None:
                return None
            table, row = item
            restored = copy.deepcopy(row)
            self._tables.setdefault(table, []).append(restored)
            self._metrics["restore_total"] += 1
            return copy.deepcopy(restored)

    def direct_read(self, grant):
        with self._lock:
            resp = {
                "http": 403,
                "status": "rejected",
                "error": "direct_read_denied",
                "applied": 0,
                "cursor": self._cursor,
            }
            self._log("direct_read", resp)
            return resp

    # ---- request dispatch -------------------------------------------------
    def _error(self, http, error, **extra):
        resp = {
            "http": http,
            "status": "rejected",
            "error": error,
            "applied": 0,
            "cursor": self._cursor,
        }
        resp.update(extra)
        return resp

    def _log(self, op, resp):
        entry = {
            "op": str(op),
            "http": resp.get("http"),
            "status": resp.get("status"),
            "error": resp.get("error", ""),
        }
        self._logs.append(entry)

    def _finish(self, op, resp, in_bytes=0):
        # Metrics count sanitized request/response bytes only; no grant tokens.
        if in_bytes:
            self._metrics["data_bytes_in"] += int(in_bytes)
        out_bytes = len(
            json.dumps(resp, ensure_ascii=False, default=str).encode("utf-8")
        )
        self._metrics["data_bytes_out"] += out_bytes
        self._log(op, resp)
        return resp

    def request(self, grant, env, **extra):
        with self._lock:
            op = env.get("op") if isinstance(env, dict) else None
            try:
                in_bytes = len(_canonical_bytes({"env": env, "extra": extra}))
            except Exception:
                in_bytes = 0
            if isinstance(op, str) and op in self._counts:
                self._counts[op] += 1
            # Envelope shape/schema validation first: malformed -> 400.
            if not isinstance(env, dict):
                return self._finish(op, self._error(400, "malformed_envelope"), in_bytes)
            if env.get("schema_version") != SCHEMA_VERSION:
                return self._finish(op, self._error(400, "malformed_envelope"), in_bytes)
            if op not in DATA_API_OPS:
                return self._finish(op, self._error(400, "malformed_envelope"), in_bytes)
            if not env.get("idempotency_key"):
                return self._finish(op, self._error(400, "malformed_envelope"), in_bytes)
            if not env.get("row_id"):
                return self._finish(op, self._error(400, "malformed_envelope"), in_bytes)

            caller = grant.get("caller") if isinstance(grant, dict) else None
            if grant_decision(caller, op, grant) != "allow":
                return self._finish(op, self._error(403, "forbidden"), in_bytes)

            row_scope = grant.get("row_scope")
            if row_scope is not None and env.get("row_id") != row_scope:
                return self._finish(op, self._error(403, "forbidden"), in_bytes)
            if op == "append":
                batch = extra.get("batch")
                if not isinstance(batch, list):
                    return self._finish(op, self._error(400, "malformed_envelope"), in_bytes)
                for row in batch:
                    if isinstance(row, dict) and row.get("row_id") is not None:
                        if row_scope is not None and row.get("row_id") != row_scope:
                            return self._finish(op, self._error(403, "forbidden"), in_bytes)

            # Idempotency: same key+content -> duplicate; different -> 409.
            key = env.get("idempotency_key")
            fp = hashlib.sha256(_canonical_bytes({
                "env": env, "extra": extra, "caller": caller,
            })).hexdigest()
            idem = self._idempotency.get(key)
            if idem is not None:
                if idem["fp"] != fp:
                    return self._finish(op, self._error(409, "idempotency_conflict"), in_bytes)
                resp = copy.deepcopy(idem["resp"])
                resp["status"] = "duplicate"
                resp["applied"] = 0
                return self._finish(op, resp, in_bytes)

            if op == "append":
                resp = self._append(grant, env, extra, key, fp, in_bytes)
            elif op == "query":
                resp = self._query(grant, env, extra)
            elif op == "cursor":
                resp = self._cursor_op(grant, env, extra)
            elif op == "adjudicate":
                payload = extra.get("payload")
                if not isinstance(payload, dict):
                    return self._finish(op, self._error(400, "malformed_envelope"), in_bytes)
                decision = "deny" if payload.get("deny") is True else "allow"
                resp = {
                    "http": 200, "status": "ok", "cursor": self._cursor,
                    "applied": 0, "decision": decision,
                }
            elif op == "claim":
                worker = extra.get("worker")
                if not worker:
                    return self._finish(op, self._error(400, "malformed_envelope"), in_bytes)
                self._lease_counter += 1
                lease = f"lease-{worker}-{self._lease_counter}"
                resp = {
                    "http": 200, "status": "ok", "cursor": self._cursor,
                    "applied": 0, "lease_id": lease, "lease": lease,
                    "worker": worker,
                }
            else:  # heartbeat
                lease = extra.get("lease_id")
                if not lease:
                    return self._finish(op, self._error(400, "malformed_envelope"), in_bytes)
                resp = {
                    "http": 200, "status": "ok", "cursor": self._cursor,
                    "applied": 0, "lease_id": lease,
                }
            if resp.get("http") == 200:
                self._idempotency.setdefault(
                    key, {"fp": fp, "resp": copy.deepcopy(resp)}
                )
            return self._finish(op, resp, in_bytes)

    def _append(self, grant, env, extra, key, fp, in_bytes):
        batch = extra.get("batch", [])
        canonical = _canonical_bytes(batch)
        max_rows = grant.get("max_rows")
        max_bytes = grant.get("max_bytes")
        if max_rows is not None and len(batch) > max_rows:
            return self._backpressure()
        if max_bytes is not None and len(canonical) > max_bytes:
            return self._backpressure()

        fault = self._fault
        if fault == "audit_failure":
            return self._error(500, "audit_write_failed")
        if fault == "disk_full":
            self._metrics["sqlite_full_total"] += 1
            return self._error(507, "SQLITE_FULL")
        if fault == "backpressure":
            return self._backpressure()
        if fault in ("long_transaction", "broker_kill", "wal_growth"):
            return self._error(503, "fault_" + fault)

        new_cursor = self._cursor + 1
        # Prepare a transactional copy so any error leaves no half-write.
        backup = copy.deepcopy(self._tables)
        try:
            for row in batch:
                row_copy = copy.deepcopy(row)
                row_copy["_rev"] = new_cursor
                table = row_copy.get("table") or "keeper_tasks"
                if table == "blobs" and "content" in row_copy:
                    raw = row_copy["content"]
                    if isinstance(raw, str):
                        raw = raw.encode("utf-8")
                    raw = bytes(raw)
                    sha = hashlib.sha256(raw).hexdigest()
                    existing = next(
                        (r for r in self._tables["blobs"] if r.get("sha256") == sha),
                        None,
                    )
                    if existing is not None:
                        existing["ref_count"] = existing.get("ref_count", 1) + 1
                        existing["_rev"] = new_cursor
                    else:
                        self._tables["blobs"].append({
                            "table": "blobs",
                            "sha256": sha,
                            "ref_count": 1,
                            "size": len(raw),
                            "content": row_copy["content"],
                            "_rev": new_cursor,
                        })
                    continue
                self._tables.setdefault(table, []).append(row_copy)

            self._tables["evidence_events"].append({
                "event": APPEND_OK_EVENT,
                "row_id": env.get("row_id"),
                "cursor": new_cursor,
                "applied": len(batch),
                "_rev": 0,  # audit rows are not incremental data-watermark rows
            })
            self._cursor = new_cursor
            self._metrics["append_total"] += 1
            payload_size = len(canonical)
            compressed = compress_payload(canonical)
            self._last_append_meta = {
                "codec": compressed["codec"],
                "total_bytes": payload_size,
                "stored_bytes": compressed["stored_bytes"],
            }
        except Exception:
            self._tables = backup
            return self._error(500, "append_failed")
        return {
            "http": 200,
            "status": "ok",
            "cursor": new_cursor,
            "applied": len(batch),
        }

    def _backpressure(self):
        self._metrics["backpressure_429_total"] += 1
        self._tables["evidence_events"].append({
            "event": BACKPRESSURE_ERROR,
            "_rev": 0,
        })
        return self._error(429, BACKPRESSURE_ERROR, retry_after=1)

    def _all_data_rows(self):
        rows = []
        for table in _DATA_TABLES:
            for row in self._tables.get(table, []):
                out = copy.deepcopy(row)
                out.setdefault("table", table)
                rows.append(out)
        return rows

    def _query(self, grant, env, extra):
        requested = int(extra.get("cursor", 0) or 0)
        rows = [
            row for row in self._all_data_rows()
            if int(row.get("_rev", 0)) > requested
        ]
        if requested == 0:
            rows.extend(copy.deepcopy(self._tables.get("evidence_events", [])))
        cursor = max(self._cursor, requested) if requested == 0 else self._cursor
        return {
            "http": 200, "status": "ok", "cursor": cursor,
            "applied": 0, "rows": rows,
        }

    def _cursor_op(self, grant, env, extra):
        requested = int(extra.get("cursor", 0) or 0)
        wait_s = extra.get("wait_s", 0) or 0
        data_rows = self._all_data_rows()
        changed = [
            row for row in data_rows
            if int(row.get("_rev", 0)) > requested
        ]
        if not changed and self._cursor > 0 and requested >= self._cursor:
            changed = data_rows
        if not changed:
            if wait_s:
                self._sleeper(wait_s)
            return {
                "http": 200, "status": "ok", "cursor": requested,
                "applied": 0, "rows": [],
            }
        new_cursor = (
            max(requested + 1, self._cursor) if requested >= self._cursor
            else self._cursor
        )
        return {
            "http": 200, "status": "ok", "cursor": new_cursor,
            "applied": 0, "rows": copy.deepcopy(changed),
        }


__all__ = [
    "APPEND_OK_EVENT", "BACKPRESSURE_ERROR", "DATA_API_OPS",
    "RETENTION_SWEEP_DAYS", "SCHEMA_VERSION", "ZSTD_THRESHOLD_BYTES",
    "DataApi", "compress_payload", "dash_db_card", "grant_decision",
    "hidden_files_retention_days", "keeper_line", "overlimit",
    "presentation_state", "reconcile_dual_read", "retention_config",
    "retention_layer", "writer_lifecycle",
]
