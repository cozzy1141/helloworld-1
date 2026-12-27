#!/usr/bin/python3
"""Shared implementation library for the single retention owner.

The owner/orchestrator is ``deploy/disk-retention.py``; this module only holds
the pieces that are easier to test in isolation:

  * codeg conversation-state evidence (read-only sqlite; ACTIVE is never a
    deletion candidate, UNKNOWN is keep-and-report, no DB falls back to the
    existing tail/merge evidence);
  * transcript tail shape hints (a silent ``length`` tail is terminal only
    when the codeg DB says the conversation already completed/cancelled);
  * deleted-open-file watermark breaker and apparent-size (du -sb) accounting;
  * dry-run and apply manifests, including per-source du reconciliation;
  * retention_audit rows in bridge.db (writer here, reader/dash in Go);
  * planners for the growth sources previously owned by the seven hand cron
    scripts: claude projects, audit log rotation, DB bak files, acp binaries
    and docker images/containers.

Nothing in this module is a second owner: it never runs a round, takes the
lock, or decides the tier.  All destructive execution stays in
``disk-retention.py`` with the same dry-run/apply plan.
"""
import gzip
import hashlib
import json
import os
import re
import shutil
import sqlite3
import stat as statmod
import subprocess
import time
import urllib.parse

GIB = 1 << 30
MANIFEST_SCHEMA = "bridge-retention-manifest/v1"
APPLY_MANIFEST_SCHEMA = "bridge-retention-apply-manifest/v1"
AUDIT_TABLE = "retention_audit"
AUDIT_TABLE_SQL = """
CREATE TABLE IF NOT EXISTS retention_audit (
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  ts_ms INTEGER NOT NULL,
  mode TEXT NOT NULL,
  tier TEXT NOT NULL,
  data_class TEXT NOT NULL,
  action TEXT NOT NULL,
  path TEXT NOT NULL DEFAULT '',
  bytes INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  manifest_sha256 TEXT NOT NULL DEFAULT '',
  host TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (run_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_retention_audit_ts
  ON retention_audit(ts_ms DESC);
"""

# codeg conversation states.  Anything in flight (including pending review)
# is never a candidate; terminal states may release a settled tail; anything
# else is UNKNOWN and kept (reported, not deleted).
ACTIVE_STATES = {
    "in_progress", "in-progress", "pending", "pending_review", "pending-review",
    "running", "active", "queued", "waiting", "created", "idle", "stalled",
    "interrupted", "paused", "blocked", "open",
}
TERMINAL_STATES = {
    "completed", "complete", "done", "finished", "success", "succeeded",
    "cancelled", "canceled", "cancel", "failed", "failure", "error",
    "archived", "closed", "expired", "aborted", "terminated",
}
DEFAULT_CODEG_TABLES = ["conversations", "sessions", "acp_sessions",
                        "codeg_sessions", "conversation"]
DEFAULT_ID_COLUMNS = ["id", "session_id", "sessionid", "conversation_id",
                     "conversationid", "external_id", "trace_id", "trace"]
DEFAULT_STATUS_COLUMNS = ["status", "state"]

_NO_DB = {"state": "no-db", "raw": "", "reason": "codeg-db-not-configured",
          "table": "", "session_id": ""}


def _truthy(raw):
    return str(raw or "").strip().lower() in ("1", "true", "yes", "on")


def limit_value(raw, default=None):
    """Class limit: 0 means unlimited (policy guards.zero_means_unlimited).

    A negative/invalid value falls back to the default; the caller decides
    whether the default is unlimited (None) or a number.
    """
    if isinstance(raw, bool):
        return default
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return default
    if val == 0:
        return None
    if val < 0:
        return default
    return val


def normalize_codeg_state(raw):
    val = str(raw or "").strip().lower()
    if not val:
        return "unknown"
    if val in ACTIVE_STATES:
        return "active"
    if val in TERMINAL_STATES:
        return "terminal"
    return "unknown"


class CodegStateResolver:
    """Read-only codeg conversation-state lookup with conservative defaults."""

    def __init__(self, db_path, cfg=None):
        self.cfg = cfg or {}
        self.db_path = os.path.expanduser(db_path) if db_path else ""
        self._cache = {}
        self._conn = None
        self._discovered = None
        self.error = ""
        if not self.db_path:
            self.status = "no-db"
            self.reason = "codeg-db-not-configured"
        elif not os.path.isfile(self.db_path):
            self.status = "no-db"
            self.reason = "codeg-db-missing:%s" % self.db_path
        else:
            self.status = "ok"
            self.reason = ""

    @property
    def configured(self):
        return self.status == "ok"

    def _connect(self):
        if self._conn is not None:
            return self._conn
        uri = "file:%s?mode=ro" % urllib.parse.quote(
            os.path.abspath(self.db_path))
        self._conn = sqlite3.connect(uri, uri=True, timeout=2.0)
        self._conn.text_factory = str
        return self._conn

    def _discover(self):
        if self._discovered is not None:
            return self._discovered
        conn = self._connect()
        names = [r[0] for r in conn.execute(
            "SELECT name FROM sqlite_master WHERE type='table'")]
        lowered = {n.lower(): n for n in names}
        table = ""
        for cand in self.cfg.get("tables") or DEFAULT_CODEG_TABLES:
            if cand.lower() in lowered:
                table = lowered[cand.lower()]
                break
        if not table:
            for n in names:
                ln = n.lower()
                if "conversation" in ln or "session" in ln:
                    table = n
                    break
        if not table:
            self._discovered = {"table": "", "id_columns": [],
                                "status_columns": [], "reason": "no-table"}
            return self._discovered
        cols = [r[1] for r in conn.execute(
            'PRAGMA table_info("%s")' % table.replace('"', '""'))]
        id_cols = [c for c in cols
                   if c.lower() in {x.lower() for x in
                                    (self.cfg.get("id_columns")
                                     or DEFAULT_ID_COLUMNS)}]
        status_cols = [c for c in cols
                       if c.lower() in {x.lower() for x in
                                        (self.cfg.get("status_columns")
                                         or DEFAULT_STATUS_COLUMNS)}]
        if not id_cols or not status_cols:
            self._discovered = {"table": table, "id_columns": id_cols,
                                "status_columns": status_cols,
                                "reason": "no-id-or-status-column"}
        else:
            self._discovered = {"table": table, "id_columns": id_cols,
                                "status_columns": status_cols, "reason": ""}
        return self._discovered

    def lookup(self, session_id):
        sid = str(session_id or "").strip()
        if not sid:
            return dict(_NO_DB, state="unknown",
                        reason="empty-session-id")
        if self.status != "ok":
            return dict(_NO_DB, state=self.status, reason=self.reason,
                        session_id=sid)
        if sid in self._cache:
            return self._cache[sid]
        try:
            disc = self._discover()
        except sqlite3.Error as exc:
            self.error = str(exc)
            return dict(_NO_DB, state="unknown",
                        reason="codeg-db-error:%s" % exc, session_id=sid)
        if not disc["table"] or not disc["id_columns"] \
                or not disc["status_columns"]:
            res = {"state": "unknown", "raw": "",
                   "reason": "codeg-db-%s" % (disc.get("reason") or "schema"),
                   "table": disc.get("table") or "", "session_id": sid}
            self._cache[sid] = res
            return res
        table = disc["table"]
        id_cols = disc["id_columns"]
        status_cols = disc["status_columns"]
        where = " OR ".join('CAST("%s" AS TEXT)=?' % c.replace('"', '""')
                            for c in id_cols)
        select = ",".join('"%s"' % c.replace('"', '""')
                          for c in status_cols)
        sql = 'SELECT %s FROM "%s" WHERE %s LIMIT 50' % (
            select, table.replace('"', '""'), where)
        try:
            rows = self._connect().execute(sql, tuple([sid] * len(id_cols))
                                          ).fetchall()
        except sqlite3.Error as exc:
            self.error = str(exc)
            res = {"state": "unknown", "raw": "",
                   "reason": "codeg-db-error:%s" % exc, "table": table,
                   "session_id": sid}
            self._cache[sid] = res
            return res
        raw_states = [str(r[0]) if r else "" for r in rows]
        states = [normalize_codeg_state(v) for v in raw_states]
        if "active" in states:
            state = "active"
        elif "terminal" in states:
            state = "terminal"
        else:
            state = "unknown"
        res = {"state": state,
               "raw": ",".join(sorted(set(v for v in raw_states if v))),
               "reason": ("codeg-row" if rows else "codeg-no-row"),
               "table": table, "session_id": sid}
        self._cache[sid] = res
        return res

    def close(self):
        if self._conn is not None:
            try:
                self._conn.close()
            except sqlite3.Error:
                pass
            self._conn = None


def tail_terminal_hint(tail):
    """Return (hint, kind).  A hint is terminal-shaped, not authoritative."""
    kind = str((tail or {}).get("last_kind") or "")
    low = kind.lower()
    if "turn_end" in low:
        return True, kind
    for marker in ("length", "max_tokens", "end_turn", "stop", "cancelled",
                   "canceled", "failed", "error", "complete", "done"):
        if marker in low:
            return True, kind
    return False, kind or "unknown"


def transcript_decision(tail, db, age_hours, recent_guard_hours,
                        archive_after_hours):
    """Combine codeg DB state with the transcript tail (double evidence).

    Returns (state, reason) where state is candidate/skip.  ACTIVE always
    wins.  UNKNOWN keeps and reports.  A noisy tail such as ``length`` is
    only terminal when the DB already says completed/cancelled.
    """
    tail_settled = bool((tail or {}).get("settled"))
    tail_reason = str((tail or {}).get("reason") or "")
    hint, kind = tail_terminal_hint(tail)
    db_state = (db or {}).get("state") or "no-db"
    db_raw = (db or {}).get("raw") or ""
    window = max(float(recent_guard_hours or 0),
                 float(archive_after_hours or 0))
    if age_hours < window:
        return "skip", "in-flight-recent-mtime:age=%.2fh<%gh" % (
            age_hours, window)
    if db_state == "active":
        return "skip", "active:codeg=%s" % (db_raw or "in-flight")
    if db_state == "terminal":
        if tail_reason.startswith("tail-partial") \
                or tail_reason.startswith("tail-read-error"):
            return "skip", "uncertain-tail:%s:db=terminal" % tail_reason
        return "candidate", "settled-db-terminal:tail=%s:codeg=%s" % (
            kind, db_raw or "terminal")
    if db_state == "unknown":
        if tail_settled:
            # Strong tail evidence (explicit turn_end / assistant stop) without
            # a DB row is still usable; report the unknown DB state instead of
            # silently widening or blocking every pi transcript on a host
            # whose codeg DB does not know that session.
            return "candidate", "settled-tail:%s:db=unknown-reported" % kind
        return "skip", "uncertain-db-unknown:tail=%s" % kind
    # no-db: preserve the existing tail-only contract
    if tail_settled or hint:
        return "candidate", "settled-tail:%s" % kind
    return "skip", "skip-inflight:%s" % tail_reason


def deleted_open_scan(proc_root="/proc"):
    """Sum unique deleted-but-open regular files under a proc tree.

    Deduplicates hard-linked/multiple fds by (device, inode).  On the real
    /proc the fd magic link is stat-able even after unlink; in a fixture proc
    tree the symlink target text carries the `` (deleted)`` suffix.
    """
    total = 0
    files = 0
    seen = set()
    top = []
    try:
        pids = sorted(os.listdir(proc_root))
    except OSError as exc:
        return {"bytes": 0, "files": 0, "error": str(exc), "top": []}
    for pid in pids:
        if not pid.isdigit():
            continue
        fddir = os.path.join(proc_root, pid, "fd")
        try:
            names = os.listdir(fddir)
        except OSError:
            continue
        for name in names:
            fdpath = os.path.join(fddir, name)
            try:
                target = os.readlink(fdpath)
            except OSError:
                continue
            if not target.endswith(" (deleted)"):
                continue
            st = None
            try:
                st = os.stat(fdpath)
            except OSError:
                real = target[:-len(" (deleted)")]
                try:
                    st = os.stat(real)
                except OSError:
                    continue
            if st is None or not statmod.S_ISREG(st.st_mode):
                continue
            key = (st.st_dev, st.st_ino)
            if key in seen:
                continue
            seen.add(key)
            total += int(st.st_size)
            files += 1
            top.append({"dev": st.st_dev, "ino": st.st_ino,
                        "bytes": int(st.st_size), "pid": int(pid)})
    top.sort(key=lambda r: (-r["bytes"], r["pid"]))
    return {"bytes": total, "files": files, "top": top[:10], "error": ""}


def deleted_open_guard(scan, stop_bytes):
    """Watermark breaker: never dispatch new work over the deleted-open cap."""
    observed = int((scan or {}).get("bytes") or 0)
    stop = int(stop_bytes or 0)
    triggered = stop > 0 and observed > stop
    return {"state": "stop-new-dispatch" if triggered else "ok",
            "bytes": observed, "stop_bytes": stop,
            "files": int((scan or {}).get("files") or 0),
            "reason": ("deleted_open>%d" % stop) if triggered else ""}


def du_apparent(path):
    """GNU ``du -sb`` semantics: apparent regular-file bytes, no symlinks."""
    if not path or not os.path.lexists(path):
        return 0
    try:
        st = os.lstat(path)
    except OSError:
        return 0
    if statmod.S_ISLNK(st.st_mode):
        return 0
    if statmod.S_ISREG(st.st_mode):
        return int(st.st_size)
    if not statmod.S_ISDIR(st.st_mode):
        return 0
    total = 0
    stack = [path]
    while stack:
        cur = stack.pop()
        try:
            entries = os.scandir(cur)
        except OSError:
            continue
        with entries:
            for entry in entries:
                try:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(entry.path)
                    elif entry.is_file(follow_symlinks=False):
                        total += int(entry.stat(follow_symlinks=False).st_size)
                except OSError:
                    continue
    return total


def gzip_size(path):
    """Compressed size for the same gzip parameters without writing a file."""
    class _Count:
        def __init__(self):
            self.n = 0

        def write(self, data):
            self.n += len(data)
            return len(data)

        def flush(self):
            return None
    counter = _Count()
    with open(path, "rb") as src:
        with gzip.GzipFile(fileobj=counter, mode="wb", compresslevel=6,
                          mtime=0) as gz:
            shutil.copyfileobj(src, gz, 1 << 20)
    return counter.n


def plan_audit_log(root, files, now, cfg, add_item, plans):
    """Rotate over-size aged audit logs (copytruncate) and expire archives."""
    if not os.path.isdir(root):
        return
    max_bytes = limit_value(cfg.get("max_bytes"), None)
    max_age_days = float(cfg.get("max_age_days", 30))
    settle_min = float(cfg.get("settle_minutes", 10))
    keep_archives = limit_value(cfg.get("keep_archives"), None)
    prefix = str(cfg.get("archive_prefix") or "audit-")
    for name in files:
        path = os.path.join(root, name)
        try:
            st = os.lstat(path)
            if statmod.S_ISLNK(st.st_mode) or not statmod.S_ISREG(st.st_mode):
                continue
        except OSError:
            continue
        age_h = max(0.0, (now - st.st_mtime) / 3600.0)
        over_size = max_bytes is not None and st.st_size > max_bytes
        over_age = max_age_days > 0 and age_h > max_age_days * 24
        if not over_size and not over_age:
            add_item("audit-log", path, "skip", 0,
                     "within-limits:bytes=%d,age=%.1fh" % (st.st_size, age_h),
                     mtime_ns=st.st_mtime_ns)
            continue
        if age_h * 60 < settle_min:
            add_item("audit-log", path, "skip", 0,
                     "in-flight-recent-mtime:%.1fmin<%gmin"
                     % (age_h * 60, settle_min), mtime_ns=st.st_mtime_ns)
            continue
        try:
            gz = gzip_size(path)
        except OSError as exc:
            add_item("audit-log", path, "skip", 0,
                     "measure-error:%s" % exc, mtime_ns=st.st_mtime_ns)
            continue
        plans.append({"data_class": "audit-log", "path": path,
                      "action": "rotate-audit-log",
                      "bytes": max(0, int(st.st_size) - int(gz)),
                      "file_bytes": int(st.st_size),
                      "reason": "size-or-age:%d>%s or %.1fd>%g"
                                % (st.st_size, max_bytes, age_h / 24.0,
                                   max_age_days),
                      "op": "rotate_audit_log",
                      "meta": {"st": st, "archive_prefix": prefix},
                      "mtime_ns": st.st_mtime_ns})
    archives = []
    for entry in sorted(os.listdir(root)):
        if not entry.startswith(prefix) or not entry.endswith(".gz"):
            continue
        path = os.path.join(root, entry)
        try:
            st = os.lstat(path)
            if statmod.S_ISLNK(st.st_mode) or not statmod.S_ISREG(st.st_mode):
                continue
        except OSError:
            continue
        archives.append((st.st_mtime_ns, path, st))
    archives.sort(reverse=True)
    for idx, (mt, path, st) in enumerate(archives):
        if keep_archives is None or idx < keep_archives:
            add_item("audit-log", path, "skip", 0,
                     "keep-newest-archive:%s"
                     % ("unlimited" if keep_archives is None
                        else keep_archives), mtime_ns=mt)
            continue
        plans.append({"data_class": "audit-log", "path": path,
                      "action": "delete-audit-archive", "bytes": int(st.st_size),
                      "file_bytes": int(st.st_size),
                      "reason": "archive-excess:%d" % idx,
                      "op": "delete_audit_archive", "meta": {"st": st},
                      "mtime_ns": mt})


# codeg.db bak naming (2026-12-25 production evidence): hand-made
# pre-change copies beside ~/.local/share/codeg/codeg.db are named
# codeg.db.bak-20261223-1335-preunicom-mcpfix and
# codeg.db.bak-20261223-directfetch.  There is no codeg
# bak-pre<sha> evidence (that form is bridge.db-only, unchanged for
# the bridge family), so the codeg whitelist is exactly the two
# patterns below.  Any other codeg.db.bak* name is UNKNOWN and
# fail-closed: reported as a skip, never a deletion candidate, and
# never counted as the kept newest (it must not shield or shadow
# the verified family).
CODEG_BAK_NAME_PATTERNS = [
    r"^codeg\.db\.bak$",
    r"^codeg\.db\.bak-\d{8}(-\d{4})?(-[a-z0-9-]+)?$",
]
CODEG_LIVE_NAMES = ("codeg.db", "codeg.db-wal", "codeg.db-shm")
_integrity_cache = {}


def codeg_bak_name_ok(name, patterns=None):
    # Fail-closed intersection: policy patterns may narrow the
    # evidenced whitelist, never widen it (a stale bak-pre pattern
    # in policy/meta cannot resurrect that form for codeg).
    def _matches(pats):
        for pat in pats or []:
            try:
                if re.match(pat, name):
                    return True
            except (re.error, TypeError):
                continue
        return False
    if not _matches(CODEG_BAK_NAME_PATTERNS):
        return False
    return patterns is None or _matches(patterns)


def verify_sqlite_integrity(path, st=None):
    """(ok, detail): newest-bak gate mirroring bridgedb.verifyBackupFile.

    Regular non-symlink non-empty file, identity pinned to the planned
    stat when given, read-only immutable open, PRAGMA integrity_check
    must return exactly one row 'ok'.  Any doubt is not-ok (fail
    closed).  Results are cached per (path,dev,ino,mtime_ns,size) so a
    round with several candidates verifies the newest once.
    """
    try:
        cur = os.lstat(path)
    except OSError as exc:
        return False, "stat-error:%s" % exc
    if statmod.S_ISLNK(cur.st_mode) or not statmod.S_ISREG(cur.st_mode):
        return False, "not-regular-file"
    if cur.st_size == 0:
        return False, "empty-file"
    if st is not None and (cur.st_dev, cur.st_ino) != (st.st_dev, st.st_ino):
        return False, "changed-before-verify:inode"
    key = (os.path.abspath(path), cur.st_dev, cur.st_ino,
           cur.st_mtime_ns, cur.st_size)
    if key in _integrity_cache:
        return _integrity_cache[key]
    uri = "file:%s?mode=ro&immutable=1" % urllib.parse.quote(
        os.path.abspath(path))
    try:
        con = sqlite3.connect(uri, uri=True, timeout=2.0)
        try:
            rows = con.execute("PRAGMA integrity_check").fetchall()
        finally:
            con.close()
    except sqlite3.Error as exc:
        result = (False, "integrity-check-error:%s" % exc)
        _integrity_cache[key] = result
        return result
    if len(rows) == 1 and str(rows[0][0]).strip().lower() == "ok":
        result = (True, "ok")
    else:
        result = (False, "integrity-check:%r" % (rows[:3],))
    _integrity_cache[key] = result
    return result


def plan_db_baks(root, now, cfg, add_item, plans, protected_paths=()):
    """Keep the newest bak per DB family; expire the rest after the canary.

    The codeg family (live DB ~/.local/share/codeg/codeg.db, baks beside
    it and/or in the legacy bridge root) additionally requires a strict
    evidenced name and a verified newest (integrity_check) before any
    older copy may be deleted; a corrupt/unreadable newest, an unknown
    name, a symlink, verify_latest disabled in policy, or the codeg
    escape switch all fail closed with zero codeg deletions.  The live
    codeg.db/-wal/-shm names never enter the plan.
    """
    if not os.path.isdir(root):
        return
    cfg = cfg or {}
    keep = limit_value(cfg.get("keep_per_family"), 1)
    canary_h = float(cfg.get("canary_hours", 24))
    patterns = cfg.get("patterns") or [".db.bak", ".bak-pre"]
    codeg_patterns = cfg.get("codeg_name_patterns") \
        or CODEG_BAK_NAME_PATTERNS
    codeg_enabled = cfg.get("codeg_enabled", True) is not False
    verify_codeg = cfg.get("verify_codeg_latest", True) is not False
    protected = {os.path.realpath(p) for p in protected_paths if p}
    families = {}
    try:
        entries = sorted(os.listdir(root))
    except OSError:
        return
    for name in entries:
        if name in CODEG_LIVE_NAMES:
            continue
        path = os.path.join(root, name)
        codegish = name.startswith("codeg.db") and "bak" in name
        if not codegish and not any(pat in name for pat in patterns):
            continue
        try:
            st = os.lstat(path)
        except OSError:
            continue
        if statmod.S_ISLNK(st.st_mode) or not statmod.S_ISREG(st.st_mode):
            if codegish:
                add_item("db-baks", path, "skip", 0,
                         "symlink-or-nonregular:fail-closed",
                         mtime_ns=st.st_mtime_ns)
            continue
        if codegish and not codeg_bak_name_ok(name, codeg_patterns):
            add_item("db-baks", path, "skip", 0,
                     "unknown-codeg-bak-name:fail-closed",
                     mtime_ns=st.st_mtime_ns)
            continue
        family = "codeg.db" if codegish else name.split(".bak", 1)[0]
        families.setdefault(family, []).append((st.st_mtime_ns, path, st))
    for family in sorted(families):
        rows = sorted(families[family], key=lambda r: (r[0], r[1]),
                      reverse=True)
        eff_keep = len(rows) if keep is None else keep
        is_codeg = family == "codeg.db"
        # Decide candidates first: codeg deletions additionally need the
        # newest verified, and only when something would actually go
        # (steady state keep=1 pays no integrity_check at all).
        verdicts = []
        for idx, (mt, path, st) in enumerate(rows):
            age_h = max(0.0, (now - st.st_mtime) / 3600.0)
            if idx < int(eff_keep or 0):
                verdicts.append(("skip", "keep-newest:%d"
                                 % int(eff_keep or 0)))
            elif os.path.realpath(path) in protected:
                verdicts.append(("skip", "protected-current-db"))
            elif age_h < canary_h:
                verdicts.append(("skip", "canary:%.1fh<%gh"
                                 % (age_h, canary_h)))
            elif is_codeg and not codeg_enabled:
                verdicts.append(("skip", "codeg-bak-retention-disabled"))
            elif is_codeg and not verify_codeg:
                verdicts.append(("skip",
                                 "verify-latest-disabled:fail-closed"))
            else:
                verdicts.append(("delete", "older-than-canary:%.1fh" % age_h))
        if is_codeg and any(v[0] == "delete" for v in verdicts):
            newest_mt, newest_path, newest_st = rows[0]
            ok, detail = verify_sqlite_integrity(newest_path, newest_st)
            if not ok:
                verdicts = [
                    ("skip", "newest-integrity-failed:fail-closed:%s"
                     % detail) if v[0] == "delete" else v
                    for v in verdicts]
        for (mt, path, st), (action, reason) in zip(rows, verdicts):
            if action == "skip":
                add_item("db-baks", path, "skip", 0, reason, mtime_ns=mt)
                continue
            meta = {"st": st, "family": family, "root": root,
                    "newest_path": rows[0][1], "newest_st": rows[0][2]}
            if is_codeg:
                meta["codeg_name_patterns"] = list(codeg_patterns)
                meta["verify_latest"] = True
            plans.append({"data_class": "db-baks", "path": path,
                          "action": "delete-db-bak", "bytes": int(st.st_size),
                          "file_bytes": int(st.st_size),
                          "reason": reason,
                          "op": "delete_db_bak", "meta": meta,
                          "mtime_ns": mt})


def plan_acp_binaries(root, now, cfg, add_item, plans):
    """Keep the current symlink target and the newest N versions."""
    if not os.path.isdir(root):
        return
    keep = limit_value(cfg.get("keep_versions"), 2)
    settled_h = float(cfg.get("settled_after_hours", 1))
    current_name = str(cfg.get("current_name") or "current")
    current = ""
    cur_path = os.path.join(root, current_name)
    try:
        if os.path.islink(cur_path):
            current = os.path.realpath(cur_path)
    except OSError:
        current = ""
    entries = []
    try:
        for entry in os.scandir(root):
            if entry.name == current_name or entry.is_symlink():
                continue
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            entries.append((st.st_mtime_ns, entry.path, st, entry.is_dir()))
    except OSError:
        return
    entries.sort(reverse=True)
    for idx, (mt, path, st, isdir) in enumerate(entries):
        age_h = max(0.0, (now - st.st_mtime) / 3600.0)
        if current and os.path.realpath(path) == current:
            add_item("acp-binaries", path, "skip", 0, "current-version",
                     mtime_ns=mt)
            continue
        if keep is None or idx < keep:
            add_item("acp-binaries", path, "skip", 0,
                     "keep-newest:%s" % ("unlimited" if keep is None
                                         else keep), mtime_ns=mt)
            continue
        if age_h < settled_h:
            add_item("acp-binaries", path, "skip", 0,
                     "uncertain-not-settled:%.1fh<%gh" % (age_h, settled_h),
                     mtime_ns=mt)
            continue
        size = dir_bytes(path) if isdir else int(st.st_size)
        plans.append({"data_class": "acp-binaries", "path": path,
                      "action": "delete-acp-binary", "bytes": size,
                      "file_bytes": size, "reason": "old-version:%.1fh" % age_h,
                      "op": "delete_acp_binary",
                      "meta": {"st": st, "isdir": isdir}, "mtime_ns": mt})


def dir_bytes(path):
    total = 0
    stack = [path]
    while stack:
        cur = stack.pop()
        try:
            entries = os.scandir(cur)
        except OSError:
            continue
        with entries:
            for entry in entries:
                try:
                    if entry.is_symlink():
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        stack.append(entry.path)
                    elif entry.is_file(follow_symlinks=False):
                        total += int(entry.stat(follow_symlinks=False).st_size)
                except OSError:
                    continue
    return total


def _run(cmd, timeout=60):
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True,
                              timeout=timeout, check=False)
        return proc.returncode, proc.stdout, proc.stderr
    except (OSError, subprocess.SubprocessError) as exc:
        return 127, "", str(exc)


def plan_docker(inventory_path, now, cfg, add_item, plans, image_module=None):
    """Plan old tagged bridge images and leftover -bak- containers."""
    prefix = str(cfg.get("image_repo_prefix") or "bridge")
    keep_rollbacks = int(cfg.get("keep_rollbacks", 1))
    settle_h = float(cfg.get("container_settle_hours", 24))
    doc = None
    if inventory_path and os.path.isfile(inventory_path):
        try:
            with open(inventory_path, "r", encoding="utf-8") as fh:
                doc = json.load(fh)
        except (OSError, ValueError) as exc:
            add_item("docker-images", inventory_path, "skip", 0,
                     "inventory-error:%s" % exc)
            return
    if doc is None:
        add_item("docker-images", inventory_path or "docker",
                 "skip", 0, "docker-inventory-unavailable:no-daemon-evidence")
        return
    if image_module is None:
        return
    running, live, records, errors = image_module.normalize_inventory(doc)
    containers = image_module.normalize_containers(doc)
    plan, skipped = image_module.plan_retention(
        records, running, live, prefix, keep_rollbacks, errors,
        container_protected_ids=image_module.protected_container_image_ids(
            containers))
    by_id = {}
    for rec in plan:
        by_id.setdefault(rec["id"], rec)
        if rec.get("decision") == "delete-candidate":
            size = 0
            for raw in doc.get("images") or []:
                if (raw.get("id") or raw.get("image_id")) == rec["id"]:
                    try:
                        size = int(raw.get("unique_bytes")
                                   or raw.get("size") or 0)
                    except (TypeError, ValueError):
                        size = 0
            plans.append({"data_class": "docker-images", "path": rec["id"],
                          "action": "delete-docker-image", "bytes": size,
                          "file_bytes": size,
                          "reason": "tagged-older-than-rollback:%s"
                                    % rec.get("repo", ""),
                          "op": "delete_docker_image",
                          "meta": {"image_id": rec["id"],
                                   "repo": rec.get("repo", "")},
                          "mtime_ns": 0})
        elif rec.get("decision") in ("keep-live", "keep-rollback", "keep-tied",
                                     "keep-label", "keep-container"):
            add_item("docker-images", rec["id"], "skip", 0,
                     rec["decision"], mtime_ns=0)
    for rec in doc.get("containers") or []:
        if not isinstance(rec, dict):
            continue
        name = str(rec.get("name") or "")
        cid = str(rec.get("id") or name)
        running = str(rec.get("state") or rec.get("status") or "").lower()
        if "-bak-" not in name and not rec.get("bak"):
            continue
        if "running" in running or running.startswith("up"):
            add_item("docker-containers", name, "skip", 0, "container-running")
            continue
        created = rec.get("created_ts")
        age_h = 1e9
        if isinstance(created, (int, float)):
            age_h = max(0.0, (now - float(created)) / 3600.0)
        if age_h < settle_h:
            add_item("docker-containers", name, "skip", 0,
                     "canary:%.1fh<%gh" % (age_h, settle_h))
            continue
        plans.append({"data_class": "docker-containers", "path": name,
                      "action": "delete-docker-container", "bytes": 0,
                      "file_bytes": 0, "reason": "bak-container-old",
                      "op": "delete_docker_container",
                      "meta": {"container_id": cid}, "mtime_ns": 0})


def rotate_audit_log(path, st, now, prefix):
    """copytruncate: verified gzip copy, then truncate the live inode."""
    cur = os.lstat(path)
    if (cur.st_dev, cur.st_ino) != (st.st_dev, st.st_ino):
        return False, 0, "changed-before-rotate"
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime(now))
    archive = os.path.join(os.path.dirname(path),
                           "%s%s.log.gz" % (prefix, stamp))
    if os.path.lexists(archive):
        return False, 0, "archive-exists"
    tmp = archive + ".tmp-%d" % os.getpid()
    total_in = total_out = 0
    try:
        with open(path, "rb") as src, open(tmp, "wb") as raw:
            with gzip.GzipFile(fileobj=raw, mode="wb", compresslevel=6,
                              mtime=0) as gz:
                while True:
                    chunk = src.read(1 << 20)
                    if not chunk:
                        break
                    total_in += len(chunk)
                    gz.write(chunk)
            raw.flush()
            os.fsync(raw.fileno())
            total_out = os.fstat(raw.fileno()).st_size
        os.replace(tmp, archive)
        with gzip.open(archive, "rb") as chk:
            seen = 0
            while True:
                chunk = chk.read(1 << 20)
                if not chunk:
                    break
                seen += len(chunk)
        if seen != total_in:
            os.unlink(archive)
            return False, 0, "verify-size-mismatch:%d!=%d" % (seen, total_in)
        cur2 = os.lstat(path)
        if (cur2.st_dev, cur2.st_ino) != (st.st_dev, st.st_ino) \
                or cur2.st_size != st.st_size:
            os.unlink(archive)
            return False, 0, "changed-before-truncate"
        os.truncate(path, 0)
        try:
            fd = os.open(os.path.dirname(path) or ".", os.O_RDONLY)
            os.fsync(fd)
            os.close(fd)
        except OSError:
            pass
    except OSError as exc:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        return False, 0, "rotate-error:%s" % exc
    return True, max(0, total_in - total_out), "rotated:%s" % archive


def delete_verified(path, st, isdir=False, root=None):
    try:
        cur = os.lstat(path)
    except OSError as exc:
        return False, 0, "stat-error:%s" % exc
    if statmod.S_ISLNK(cur.st_mode):
        return False, 0, "changed-before-delete:symlink"
    if (cur.st_dev, cur.st_ino) != (st.st_dev, st.st_ino):
        return False, 0, "changed-before-delete:inode"
    if isdir:
        if not statmod.S_ISDIR(cur.st_mode):
            return False, 0, "changed-before-delete:not-dir"
        if root:
            real = os.path.realpath(path)
            root_real = os.path.realpath(root)
            if real != root_real and not real.startswith(root_real + os.sep):
                return False, 0, "outside-root"
        size = dir_bytes(path)
        try:
            shutil.rmtree(path)
        except OSError as exc:
            return False, 0, "rmtree-error:%s" % exc
        return True, size, "deleted-dir"
    if not statmod.S_ISREG(cur.st_mode):
        return False, 0, "changed-before-delete:not-regular"
    size = int(cur.st_size)
    try:
        os.unlink(path)
    except OSError as exc:
        return False, 0, "unlink-error:%s" % exc
    return True, size, "deleted-file"


def _gzip_archive_record_bytes_out(path, snap):
    """Measure the archive size using the same gzip params as the real run."""
    counter = {"n": 0}

    class _Count:
        def write(self, data):
            counter["n"] += len(data)
            return len(data)

        def flush(self):
            return None
    with open(path, "rb") as src:
        with gzip.GzipFile(fileobj=_Count(), mode="wb", compresslevel=6,
                          mtime=int(snap.st_mtime)) as gz:
            shutil.copyfileobj(src, gz, 1 << 20)
    return counter["n"]


def plan_sha256(items):
    rows = []
    for it in items:
        if it.get("action") == "skip":
            continue
        rows.append([it.get("data_class") or "", it.get("path") or "",
                     it.get("action") or "", int(it.get("bytes") or 0),
                     int(it.get("mtime_ns") or 0)])
    rows.sort()
    blob = json.dumps(rows, sort_keys=True, separators=(",", ":")).encode()
    return hashlib.sha256(blob).hexdigest()


def build_manifest(mode, run_id, tier, now, policy_path, policy,
                   source_roots, plans, cap, cap_source, plan_sha,
                   guards=None, watermark=None):
    sources = {}
    for cls, roots in sorted((source_roots or {}).items()):
        roots = [r for r in (roots or []) if r]
        observed = sum(du_apparent(r) for r in roots)
        sources[cls] = {
            "roots": roots,
            "present": any(os.path.lexists(r) for r in roots),
            "observed_bytes": int(observed),
            "candidates": {"count": 0, "reclaim_bytes": 0,
                           "file_bytes": 0},
            "skipped": {"count": 0, "reasons": {}},
            "oldest_age_hours": None,
            "reconcile": {},
        }
    for it in plans:
        cls = it.get("data_class") or "unknown"
        src = sources.setdefault(cls, {
            "roots": [], "present": False, "observed_bytes": 0,
            "candidates": {"count": 0, "reclaim_bytes": 0,
                           "file_bytes": 0},
            "skipped": {"count": 0, "reasons": {}}, "oldest_age_hours": None,
            "reconcile": {}})
        if it.get("action") == "skip":
            src["skipped"]["count"] += 1
            reason = str(it.get("reason") or "skip").split(":", 1)[0]
            src["skipped"]["reasons"][reason] = \
                src["skipped"]["reasons"].get(reason, 0) + 1
            continue
        src["candidates"]["count"] += 1
        src["candidates"]["reclaim_bytes"] += int(it.get("bytes") or 0)
        fbytes = it.get("file_bytes")
        if fbytes is None and it.get("meta", {}).get("st") is not None:
            try:
                fbytes = int(it["meta"]["st"].st_size)
            except (TypeError, ValueError, OSError):
                fbytes = None
        src["candidates"]["file_bytes"] += int(fbytes or 0)
        if it.get("mtime_ns"):
            age_h = max(0.0, (now - it["mtime_ns"] / 1e9) / 3600.0)
            if src["oldest_age_hours"] is None \
                    or age_h > src["oldest_age_hours"]:
                src["oldest_age_hours"] = round(age_h, 3)
    for cls, src in sources.items():
        observed = int(src["observed_bytes"])
        cand = int(src["candidates"]["file_bytes"])
        # Top-level aliases kept for the manifest consumer schema.
        src["candidate_bytes"] = int(src["candidates"]["reclaim_bytes"])
        src["candidate_file_bytes"] = cand
        retained = max(0, observed - cand)
        src["reconcile"] = {
            "observed_bytes": observed,
            "candidate_file_bytes": cand,
            "retained_bytes": retained,
            "delta": observed - cand - retained,
            "explain": "retained=observed-candidate_file_bytes "
                       "(protected/newest/in-flight/uncertain/skipped); "
                       "delta is 0 by construction unless stat raced",
        }
    cand_total = {
        "count": sum(v["candidates"]["count"] for v in sources.values()),
        "reclaim_bytes": sum(v["candidates"]["reclaim_bytes"]
                             for v in sources.values()),
        "file_bytes": sum(v["candidates"]["file_bytes"]
                          for v in sources.values()),
    }
    return {
        "schema": MANIFEST_SCHEMA,
        "run_id": run_id,
        "mode": mode,
        "tier": tier,
        "ts": int(now),
        "ts_iso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
        "host": os.uname().nodename,
        "policy": {"path": policy_path,
                   "schema": (policy or {}).get("schema"),
                   "revision": (policy or {}).get("policy_revision")},
        "limit": {"cap_bytes": int(cap), "cap_source": cap_source,
                  "zero_means_unlimited": True},
        "watermark": watermark or {},
        "guards": guards or {},
        "plan_sha256": plan_sha,
        "sources": sources,
        "candidates_total": cand_total,
    }


def write_json_atomic(path, doc):
    parent = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(parent, exist_ok=True)
    tmp = "%s.tmp-%d" % (path, os.getpid())
    data = json.dumps(doc, ensure_ascii=False, sort_keys=True,
                      indent=2) + "\n"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        try:
            dfd = os.open(parent, os.O_RDONLY)
            os.fsync(dfd)
            os.close(dfd)
        except OSError:
            pass
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def audit_table_exists(db_path):
    if not db_path or not os.path.isfile(db_path):
        return False
    try:
        con = sqlite3.connect("file:%s?mode=ro"
                             % urllib.parse.quote(os.path.abspath(db_path)),
                             uri=True, timeout=2.0)
        try:
            row = con.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name=?",
                (AUDIT_TABLE,)).fetchone()
            return bool(row)
        finally:
            con.close()
    except sqlite3.Error:
        return False


def write_audit_rows(db_path, run_id, ts_ms, mode, tier, manifest_sha,
                     records):
    """Insert real audit rows; caller has already checked the table exists."""
    host = os.uname().nodename
    con = sqlite3.connect(os.path.abspath(db_path), timeout=5.0)
    try:
        con.execute("PRAGMA busy_timeout=5000")
        with con:
            seq = 0
            for rec in records:
                con.execute(
                    "INSERT OR REPLACE INTO retention_audit("
                    "run_id,seq,ts_ms,mode,tier,data_class,action,path,"
                    "bytes,reason,manifest_sha256,host) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (run_id, seq, int(ts_ms), mode, tier,
                     str(rec.get("data_class") or ""),
                     str(rec.get("action") or ""),
                     str(rec.get("path") or "")[:4096],
                     int(rec.get("bytes") or 0),
                     str(rec.get("reason") or "")[:1024],
                     manifest_sha, host))
                seq += 1
        return seq
    finally:
        con.close()
