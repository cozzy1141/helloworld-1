#!/usr/bin/env python3
"""DEPLOY_READY pointer: file-backed CAS advance / rollback (pure stdlib).

Shadow version: this only manipulates a JSON pointer file -- it deploys
nothing, flips no flag, and talks to no service.  It exists so the trunk
land -> build -> deploy chain can rehearse pointer discipline (single
writer, compare-and-swap, rollback-to-prev) before the pointer is wired
to a real deployer.  When wired, the same CAS contract should move into
bridge (single truth) rather than growing a second writer here.

Pointer file fields (schema "trunk.deploy-pointer/1"):
    target       pointer name, default "DEPLOY_READY"
    sha          currently pointed-at commit, or null when empty
    digest       image/artifact digest for sha, or null
    prev_sha     previous sha (rollback target), or null
    prev_digest  digest for prev_sha, or null
    state        EMPTY | SHADOW | READY | ROLLED_BACK
    epoch        monotonic integer, +1 on every successful mutation
    shadow       true (this file version never deploys)
    updated_at   UTC ISO-8601 of last mutation

CAS contract -- no blind writes:
  * advance/rollback REQUIRE --expect-sha and --expect-epoch matching the
    current pointer ("null" for an empty sha).  Mismatch = exit 3, file
    untouched.  A retry after a successful-but-unacknowledged advance
    therefore fails CAS; the caller re-reads with `show` and sees the
    desired state already reached.
  * Mutations hold an O_EXCL lockfile (<file>.lock) across
    read-check-write, write via temp file in the same directory +
    os.replace + fsync, so concurrent writers serialize and readers
    never see a torn pointer.  A stale lock is reported (exit 4), never
    stolen: in shadow, a human looks.
  * advance sets prev := current, sha/digest := new, epoch += 1.
    Advancing to the identical sha+digest is a NOOP (epoch unchanged).
  * rollback swaps sha/digest with prev_sha/prev_digest, epoch += 1,
    state := ROLLED_BACK.  Swap (not clear) keeps the rolled-back-from
    artifact reachable for a deliberate roll-forward; CAS expect-sha
    prevents an accidental double-rollback from toggling back.
  * Canary discipline, when the caller passes --health: advance requires
    health PASS, rollback requires health FAIL, and health UNKNOWN
    refuses BOTH ("UNKNOWN 不滚不推进").  Effect is post-enable
    acceptance and is deliberately not an input here.

Exit codes: 0 ok/NOOP; 2 usage/validation; 3 CAS conflict / not found /
nothing to roll back to; 4 lock timeout or I/O error.  Results are JSON
on stdout; errors are JSON on stderr.

Usage:
    deploy-pointer.py init     --file P [--target DEPLOY_READY]
                               [--sha S --digest D] [--state SHADOW|READY]
    deploy-pointer.py show     --file P
    deploy-pointer.py advance  --file P --expect-sha S|null --expect-epoch N
                               [--expect-digest D] --sha S --digest D
                               [--state SHADOW|READY] [--health PASS|FAIL|UNKNOWN]
    deploy-pointer.py rollback --file P --expect-sha S --expect-epoch N
                               [--health PASS|FAIL|UNKNOWN]
    deploy-pointer.py --selftest
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import sys
import tempfile
import time
import uuid

SCHEMA = "trunk.deploy-pointer/1"
STATES = ("EMPTY", "SHADOW", "READY", "ROLLED_BACK")
LOCK_TIMEOUT_S = 5.0


class PointerError(Exception):
    def __init__(self, code, message, exit_code=3):
        super().__init__(message)
        self.code = code
        self.exit_code = exit_code


def _now():
    return datetime.datetime.now(datetime.timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ")


def empty_pointer(target="DEPLOY_READY"):
    return {
        "schema": SCHEMA,
        "target": target,
        "sha": None,
        "digest": None,
        "prev_sha": None,
        "prev_digest": None,
        "state": "EMPTY",
        "epoch": 0,
        "shadow": True,
        "updated_at": None,
    }


def validate_token(value, field, allow_null=False):
    """sha/digest/target: single non-empty token, no whitespace."""
    if value is None:
        if allow_null:
            return None
        raise PointerError("VALIDATION", "%s is required" % field, 2)
    if isinstance(value, str) and value.lower() == "null" and allow_null:
        return None
    if not isinstance(value, str) or not value.strip() or \
            any(ch.isspace() for ch in value) or len(value) > 256:
        raise PointerError(
            "VALIDATION", "%s must be a single non-empty token" % field, 2)
    return value


def validate_pointer(data, path):
    if not isinstance(data, dict):
        raise PointerError("CORRUPT", "%s: top level is not an object" % path)
    for field in ("target", "sha", "digest", "prev_sha", "prev_digest",
                  "state", "epoch"):
        if field not in data:
            raise PointerError("CORRUPT", "%s: missing field %s" % (path, field))
    if data["state"] not in STATES:
        raise PointerError("CORRUPT", "%s: bad state %r" % (path, data["state"]))
    if isinstance(data["epoch"], bool) or not isinstance(data["epoch"], int) \
            or data["epoch"] < 0:
        raise PointerError("CORRUPT", "%s: bad epoch %r" % (path, data["epoch"]))
    for field in ("sha", "digest", "prev_sha", "prev_digest"):
        validate_token(data[field], field, allow_null=True)
    validate_token(data["target"], "target")
    if (data["sha"] is None) != (data["digest"] is None):
        raise PointerError("CORRUPT", "%s: sha/digest null mismatch" % path)
    if (data["prev_sha"] is None) != (data["prev_digest"] is None):
        raise PointerError("CORRUPT", "%s: prev sha/digest null mismatch" % path)
    return data


def read_pointer(path):
    """Return (pointer, exists).  Missing file = synthetic EMPTY, epoch 0."""
    if not os.path.exists(path):
        return empty_pointer(), False
    try:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except (OSError, ValueError) as exc:
        # Never overwrite a pointer we cannot parse: it might be the only
        # record of what is deployed.
        raise PointerError("CORRUPT", "%s: unparseable: %s" % (path, exc))
    return validate_pointer(data, path), True


class FileLock:
    """O_EXCL lockfile; reports stale locks instead of stealing them."""

    def __init__(self, path, timeout=LOCK_TIMEOUT_S):
        self.lock_path = path + ".lock"
        self.timeout = timeout
        self.token = uuid.uuid4().hex

    def __enter__(self):
        os.makedirs(os.path.dirname(os.path.abspath(self.lock_path)),
                    exist_ok=True)
        deadline = time.monotonic() + self.timeout
        while True:
            try:
                fd = os.open(self.lock_path,
                             os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o644)
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    fh.write(json.dumps(
                        {"pid": os.getpid(), "token": self.token,
                         "acquired_at": _now()}) + "\n")
                return self
            except FileExistsError:
                if time.monotonic() >= deadline:
                    raise PointerError(
                        "LOCKED",
                        "%s held >%.1fs (stale? inspect, do not steal blindly)"
                        % (self.lock_path, self.timeout), 4)
                time.sleep(0.02)
            except OSError as exc:
                raise PointerError("IO", "lock %s: %s" % (self.lock_path, exc), 4)

    def __exit__(self, *exc):
        try:
            with open(self.lock_path, "r", encoding="utf-8") as fh:
                held = json.load(fh)
            if held.get("token") == self.token:
                os.unlink(self.lock_path)
        except (OSError, ValueError):
            pass
        return False


def write_pointer(path, pointer):
    """Atomic replace: temp file in same dir + fsync + os.replace + dir fsync."""
    directory = os.path.dirname(os.path.abspath(path))
    os.makedirs(directory, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix=".deploy-pointer-",
                               suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(pointer, fh, indent=2, sort_keys=True)
            fh.write("\n")
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        dir_fd = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    except OSError as exc:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise PointerError("IO", "write %s: %s" % (path, exc), 4)


def check_health(action, health):
    """Canary gate: UNKNOWN refuses both directions; see module docstring."""
    if health is None:
        return
    health = health.strip().upper()
    if health not in ("PASS", "FAIL", "UNKNOWN"):
        raise PointerError("VALIDATION", "bad --health %r" % health, 2)
    if health == "UNKNOWN":
        raise PointerError(
            "HEALTH_UNKNOWN",
            "health UNKNOWN: neither advance nor rollback (UNKNOWN 不滚不推进)")
    if action == "advance" and health != "PASS":
        raise PointerError("HEALTH_FAIL", "advance requires health PASS")
    if action == "rollback" and health != "FAIL":
        raise PointerError(
            "HEALTH_PASS", "rollback requires health FAIL evidence")


def check_cas(current, expect_sha, expect_epoch, expect_digest=None):
    if current["sha"] != expect_sha or current["epoch"] != expect_epoch or \
            (expect_digest is not None and current["digest"] != expect_digest):
        raise PointerError(
            "CAS_CONFLICT",
            "expected sha=%r epoch=%r digest=%r, current sha=%r epoch=%r "
            "digest=%r; re-read with show"
            % (expect_sha, expect_epoch, expect_digest,
               current["sha"], current["epoch"], current["digest"]))


def do_init(path, target="DEPLOY_READY", sha=None, digest=None, state="SHADOW"):
    validate_token(target, "target")
    if (sha is None) != (digest is None):
        raise PointerError("VALIDATION", "--sha and --digest go together", 2)
    if sha is not None:
        validate_token(sha, "sha")
        validate_token(digest, "digest")
    if state not in ("SHADOW", "READY"):
        raise PointerError("VALIDATION", "init state must be SHADOW|READY", 2)
    with FileLock(path):
        _, exists = read_pointer(path)
        if exists:
            raise PointerError(
                "ALREADY_EXISTS", "%s already exists; use advance (CAS)" % path)
        pointer = empty_pointer(target)
        if sha is not None:
            pointer.update(sha=sha, digest=digest, state=state, epoch=1,
                           updated_at=_now())
        write_pointer(path, pointer)
        return {"ok": True, "action": "init", "pointer": pointer}


def do_show(path):
    pointer, exists = read_pointer(path)
    return {"ok": True, "action": "show", "exists": exists, "pointer": pointer}


def do_advance(path, expect_sha, expect_epoch, sha, digest,
               expect_digest=None, state="SHADOW", health=None):
    validate_token(sha, "sha")
    validate_token(digest, "digest")
    if state not in ("SHADOW", "READY"):
        raise PointerError("VALIDATION", "advance state must be SHADOW|READY", 2)
    check_health("advance", health)
    with FileLock(path):
        current, _ = read_pointer(path)
        check_cas(current, expect_sha, expect_epoch, expect_digest)
        if current["sha"] == sha and current["digest"] == digest:
            return {"ok": True, "action": "advance", "noop": True,
                    "pointer": current}
        pointer = dict(current)
        pointer.update(
            prev_sha=current["sha"], prev_digest=current["digest"],
            sha=sha, digest=digest, state=state,
            epoch=current["epoch"] + 1, shadow=True, updated_at=_now())
        write_pointer(path, pointer)
        return {"ok": True, "action": "advance", "noop": False,
                "previous": current, "pointer": pointer}


def do_rollback(path, expect_sha, expect_epoch, health=None):
    check_health("rollback", health)
    with FileLock(path):
        current, exists = read_pointer(path)
        if not exists:
            raise PointerError("NOT_FOUND", "%s does not exist" % path)
        check_cas(current, expect_sha, expect_epoch)
        if current["prev_sha"] is None:
            raise PointerError(
                "NO_PREV", "no prev_sha recorded; nothing to roll back to")
        pointer = dict(current)
        pointer.update(
            sha=current["prev_sha"], digest=current["prev_digest"],
            prev_sha=current["sha"], prev_digest=current["digest"],
            state="ROLLED_BACK", epoch=current["epoch"] + 1,
            shadow=True, updated_at=_now())
        write_pointer(path, pointer)
        return {"ok": True, "action": "rollback",
                "previous": current, "pointer": pointer}


# ---------------------------------------------------------------- selftest

def selftest():
    cases = []

    def check(name, fn):
        try:
            fn()
            cases.append((name, True, ""))
        except Exception as exc:  # noqa: BLE001 - selftest reports, not hides
            cases.append((name, False, "%s: %s" % (type(exc).__name__, exc)))

    def expect_error(code, fn):
        try:
            fn()
        except PointerError as exc:
            assert exc.code == code, "want %s got %s (%s)" % (code, exc.code, exc)
            return
        raise AssertionError("want PointerError %s, call succeeded" % code)

    with tempfile.TemporaryDirectory() as td:
        path = os.path.join(td, "DEPLOY_READY.json")

        def t_init_empty():
            r = do_init(path)
            p = r["pointer"]
            assert p["target"] == "DEPLOY_READY" and p["sha"] is None
            assert p["prev_sha"] is None and p["state"] == "EMPTY"
            assert p["epoch"] == 0 and p["shadow"] is True
            expect_error("ALREADY_EXISTS", lambda: do_init(path))
        check("init_empty_and_no_reinit", t_init_empty)

        def t_advance_cas():
            r = do_advance(path, None, 0, "aaa111", "sha256:d1",
                           health="PASS")
            p = r["pointer"]
            assert (p["sha"], p["digest"], p["epoch"], p["state"]) == \
                ("aaa111", "sha256:d1", 1, "SHADOW")
            assert p["prev_sha"] is None
            # Stale expect (retry of the same advance) must fail CAS.
            expect_error("CAS_CONFLICT",
                         lambda: do_advance(path, None, 0, "aaa111",
                                            "sha256:d1"))
            # Wrong epoch with right sha also fails.
            expect_error("CAS_CONFLICT",
                         lambda: do_advance(path, "aaa111", 0, "bbb222",
                                            "sha256:d2"))
            assert do_show(path)["pointer"]["epoch"] == 1  # untouched
        check("advance_cas_and_stale_rejected", t_advance_cas)

        def t_advance_noop_and_second():
            r = do_advance(path, "aaa111", 1, "aaa111", "sha256:d1")
            assert r["noop"] is True and r["pointer"]["epoch"] == 1
            r = do_advance(path, "aaa111", 1, "bbb222", "sha256:d2",
                           state="READY", health="PASS")
            p = r["pointer"]
            assert (p["sha"], p["prev_sha"], p["prev_digest"],
                    p["epoch"], p["state"]) == \
                ("bbb222", "aaa111", "sha256:d1", 2, "READY")
        check("advance_noop_then_second_sets_prev", t_advance_noop_and_second)

        def t_health_gates():
            # UNKNOWN refuses both directions; FAIL refuses advance;
            # PASS refuses rollback.  Pointer must not move.
            expect_error("HEALTH_UNKNOWN",
                         lambda: do_advance(path, "bbb222", 2, "ccc333",
                                            "sha256:d3", health="UNKNOWN"))
            expect_error("HEALTH_UNKNOWN",
                         lambda: do_rollback(path, "bbb222", 2,
                                             health="UNKNOWN"))
            expect_error("HEALTH_FAIL",
                         lambda: do_advance(path, "bbb222", 2, "ccc333",
                                            "sha256:d3", health="FAIL"))
            expect_error("HEALTH_PASS",
                         lambda: do_rollback(path, "bbb222", 2,
                                             health="PASS"))
            assert do_show(path)["pointer"]["epoch"] == 2
        check("health_unknown_no_advance_no_rollback", t_health_gates)

        def t_rollback_prev():
            r = do_rollback(path, "bbb222", 2, health="FAIL")
            p = r["pointer"]
            assert (p["sha"], p["digest"], p["prev_sha"], p["epoch"],
                    p["state"]) == \
                ("aaa111", "sha256:d1", "bbb222", 3, "ROLLED_BACK")
            # Double-rollback with the stale expect cannot toggle back.
            expect_error("CAS_CONFLICT",
                         lambda: do_rollback(path, "bbb222", 2, health="FAIL"))
        check("rollback_to_prev_cas", t_rollback_prev)

        def t_no_prev_and_corrupt():
            p2 = os.path.join(td, "fresh.json")
            do_init(p2, sha="only1", digest="sha256:only")
            expect_error("NO_PREV", lambda: do_rollback(p2, "only1", 1))
            with open(p2, "w", encoding="utf-8") as fh:
                fh.write("{not json")
            expect_error("CORRUPT", lambda: do_show(p2))
            expect_error("CORRUPT",
                         lambda: do_advance(p2, "only1", 1, "x", "sha256:x"))
            with open(p2, "r", encoding="utf-8") as fh:
                assert fh.read() == "{not json"  # never overwritten
        check("no_prev_and_corrupt_never_overwritten", t_no_prev_and_corrupt)

        def t_missing_show_and_bootstrap_advance():
            p3 = os.path.join(td, "sub", "DEPLOY_READY.json")
            r = do_show(p3)
            assert r["exists"] is False and r["pointer"]["epoch"] == 0
            r = do_advance(p3, None, 0, "boot1", "sha256:boot")
            assert r["pointer"]["epoch"] == 1 and os.path.exists(p3)
        check("missing_show_and_bootstrap_advance",
              t_missing_show_and_bootstrap_advance)

    failed = 0
    for name, ok, detail in cases:
        print("%s %s%s" % ("PASS" if ok else "FAIL", name,
                           (" -- " + detail) if detail else ""))
        failed += 0 if ok else 1
    print("selftest: %d/%d passed" % (len(cases) - failed, len(cases)))
    return 1 if failed else 0


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="DEPLOY_READY pointer CAS (file-backed shadow)")
    parser.add_argument("--selftest", action="store_true")
    sub = parser.add_subparsers(dest="command")

    def common(sp):
        sp.add_argument("--file", required=True, help="pointer JSON path")

    sp = sub.add_parser("init")
    common(sp)
    sp.add_argument("--target", default="DEPLOY_READY")
    sp.add_argument("--sha")
    sp.add_argument("--digest")
    sp.add_argument("--state", default="SHADOW", choices=("SHADOW", "READY"))

    sp = sub.add_parser("show")
    common(sp)

    sp = sub.add_parser("advance")
    common(sp)
    sp.add_argument("--expect-sha", required=True,
                    help="current sha, or 'null' when empty")
    sp.add_argument("--expect-epoch", required=True, type=int)
    sp.add_argument("--expect-digest")
    sp.add_argument("--sha", required=True)
    sp.add_argument("--digest", required=True)
    sp.add_argument("--state", default="SHADOW", choices=("SHADOW", "READY"))
    sp.add_argument("--health", choices=("PASS", "FAIL", "UNKNOWN"))

    sp = sub.add_parser("rollback")
    common(sp)
    sp.add_argument("--expect-sha", required=True)
    sp.add_argument("--expect-epoch", required=True, type=int)
    sp.add_argument("--health", choices=("PASS", "FAIL", "UNKNOWN"))

    args = parser.parse_args(argv)
    if args.selftest:
        return selftest()
    if not args.command:
        parser.error("command required: init|show|advance|rollback (or --selftest)")

    try:
        if args.command == "init":
            result = do_init(args.file, args.target, args.sha, args.digest,
                             args.state)
        elif args.command == "show":
            result = do_show(args.file)
        elif args.command == "advance":
            result = do_advance(
                args.file,
                validate_token(args.expect_sha, "expect-sha", allow_null=True),
                args.expect_epoch, args.sha, args.digest,
                expect_digest=args.expect_digest, state=args.state,
                health=args.health)
        else:  # rollback
            result = do_rollback(
                args.file,
                validate_token(args.expect_sha, "expect-sha", allow_null=True),
                args.expect_epoch, health=args.health)
    except PointerError as exc:
        print(json.dumps({"ok": False, "error": exc.code,
                          "detail": str(exc)}, sort_keys=True),
              file=sys.stderr)
        return exc.exit_code
    print(json.dumps(result, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
