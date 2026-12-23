#!/usr/bin/env python3
"""Executor real-lane canary acceptance (read-only, tri-state).

Why this lives in colab-lab: the executor lease / bridge serve process tree,
ACP session staging and the pi/acp transcripts are owned by this repository's
executor path.  This module only *observes* them (``/proc``, file names, JSONL
sizes) and never writes production state, kills a process, or claims a shadow
report as a real lane.

The canary has five stable stages:

``registration``
    a live ``bridge serve`` process with a ``-connect`` relay URL, a backend
    ``-name`` and an established remote TCP socket.
``spawn``
    the serve process has live descendant processes (not only zombies).
``external``
    spawned ACP agents carry an external session identity (the ``acp-<id>.env``
    staging name in argv, never the file contents), and an optional dispatch
    ledger records the same ``external_id``.
``transcript_growth``
    semantic JSONL growth (a placeholder/heartbeat-only file is not growth).
``reclaim``
    no orphan ACP env files, no zombie descendants, and every terminal lease
    record has ``reclaimed_at`` + ``reclaim_reason``.

Judgment is FAIL-first: a malformed or missing critical witness is FAIL, an
unobservable witness is UNKNOWN, and only positive evidence is PASS.
``UNKNOWN != PASS``.  Gate0 failures exit 3 with zero writes.

Usage::

    python3 harness/executor_canary.py --repo /work/colab-lab \
      --control-host hcss-ecs-47d5

    python3 harness/executor_canary.py --self-test
"""

from __future__ import annotations

import argparse
import ipaddress
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Iterable, Mapping, Sequence
from urllib.parse import urlsplit

PASS = "PASS"
FAIL = "FAIL"
UNKNOWN = "UNKNOWN"
BLOCKED = "BLOCKED"

#: Explicit indeterminate child exit (mirrors bridge's canary contract).
UNKNOWN_EXIT = 75
#: Read at most this many newly grown bytes from one JSONL transcript.
MAX_GROWTH_READ = 1 << 20
#: Default minimum free space for Gate0.
DEFAULT_MIN_FREE_GB = 20.0
#: Terminal lease states that must carry reclaim fields.
TERMINAL_LEASE_STATES = {
    "stopped",
    "lost",
    "failed",
    "cancelled",
    "canceled",
    "reclaimed",
    "expired",
}
#: Values that are not a real external id.
PLACEHOLDER_IDS = {"", "-", "none", "null", "nil", "unknown", "placeholder", "0"}
#: ACP env staging filename (only the name is used; contents are never read).
ACP_ENV_NAME_RE = re.compile(r"acp-[A-Za-z0-9_.-]+\.env")
#: The actual staging invocation, e.g. ``acp-env /tmp/.acp-env/acp-<id>.env``.
#: Deliberately strict: a random filename such as ``acp-remote.env.example``
#: in some other process's argv is not an external session identity.
ACP_ENV_RE = re.compile(r"(?:^|\s)acp-env\s+\S*/acp-([A-Za-z0-9_.-]+)\.env(?:\s|$)")
#: A real lane registers over a secure tunnel; plain ws:// is shadow/off-band.
TRUE_LANE_SCHEMES = {"wss"}


@dataclass(frozen=True)
class Check:
    """One canary check with a stable name and a tri-state result."""

    name: str
    status: str
    detail: str


@dataclass(frozen=True)
class ProcInfo:
    """Minimal read-only process witness from /proc."""

    pid: int
    ppid: int
    state: str
    cmdline: tuple[str, ...]
    start_ticks: int = 0

    @property
    def text(self) -> str:
        return " ".join(self.cmdline)

    @property
    def zombie(self) -> bool:
        return self.state == "Z"


@dataclass(frozen=True)
class ServeEvidence:
    """The parts of a bridge serve process the canary judges."""

    pid: int
    connect: str
    name: str
    established_remote: int | None
    children: int = 0


@dataclass(frozen=True)
class Gate0Evidence:
    hostname: str
    control_host: str
    repo: str
    repo_is_git: bool
    origin: str
    insteadof: str
    free_bytes: int
    min_free_bytes: int


# ---------------------------------------------------------------------------
# Gate0
# ---------------------------------------------------------------------------


def judge_gate0(ev: Gate0Evidence) -> list[Check]:
    """Judge the positive Gate0 conditions; any FAIL means BLOCKED (exit 3)."""

    out: list[Check] = []
    if ev.control_host and ev.hostname == ev.control_host:
        out.append(Check("gate0.host", FAIL, f"hostname={ev.hostname} is the control plane"))
    else:
        out.append(Check("gate0.host", PASS, f"hostname={ev.hostname}"))
    out.append(
        Check("gate0.repo", PASS if ev.repo_is_git else FAIL, ev.repo)
    )
    broker = "code.stickland.top" in (ev.origin or "")
    out.append(
        Check(
            "gate0.broker",
            PASS if broker else FAIL,
            f"origin={ev.origin or '<missing>'}",
        )
    )
    rewrite = "insteadof" in (ev.insteadof or "").lower() and "code.stickland.top" in (
        ev.insteadof or ""
    )
    out.append(
        Check(
            "gate0.insteadof",
            PASS if rewrite else FAIL,
            "broker rewrite present" if rewrite else "broker insteadOf missing",
        )
    )
    out.append(
        Check(
            "gate0.disk",
            PASS if ev.free_bytes >= ev.min_free_bytes else FAIL,
            f"free={ev.free_bytes / (1 << 30):.2f}GiB "
            f"min={ev.min_free_bytes / (1 << 30):.2f}GiB",
        )
    )
    return out


def _git(repo: str, *args: str) -> tuple[int, str]:
    try:
        proc = subprocess.run(
            ["git", "-C", repo, *args],
            capture_output=True,
            text=True,
            timeout=30,
        )
    except (OSError, subprocess.SubprocessError) as exc:
        return 127, f"{type(exc).__name__}: {exc}"
    return proc.returncode, (proc.stdout or proc.stderr).strip()


def collect_gate0(
    repo: str, *, control_host: str = "", min_free_gb: float = DEFAULT_MIN_FREE_GB
) -> Gate0Evidence:
    repo_path = Path(repo).expanduser()
    rc, _ = _git(str(repo_path), "rev-parse", "--is-inside-work-tree")
    is_git = rc == 0
    origin = ""
    insteadof = ""
    if is_git:
        _rc, origin = _git(str(repo_path), "remote", "get-url", "origin")
        _rc, insteadof = _git(
            str(repo_path), "config", "--get-regexp", r"^url\..*\.insteadof$"
        )
    try:
        free = shutil.disk_usage(repo_path).free
    except OSError:
        free = 0
    return Gate0Evidence(
        hostname=socket.gethostname(),
        control_host=control_host,
        repo=str(repo_path),
        repo_is_git=is_git,
        origin=origin,
        insteadof=insteadof,
        free_bytes=free,
        min_free_bytes=int(min_free_gb * (1 << 30)),
    )


# ---------------------------------------------------------------------------
# /proc collectors
# ---------------------------------------------------------------------------


def _read_cmdline(path: Path) -> tuple[str, ...]:
    try:
        raw = path.read_bytes()
    except OSError:
        return ()
    return tuple(part.decode("utf-8", "replace") for part in raw.split(b"\0") if part)


def _read_stat(path: Path) -> tuple[str, int, int] | None:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    # comm may contain spaces/parentheses; everything after the last ') ' is
    # fixed-field.  state=field 3, ppid=field 4, starttime=field 22.
    try:
        tail = text.rsplit(") ", 1)[1].split()
        return tail[0], int(tail[1]), int(tail[19])
    except (IndexError, ValueError):
        return None


def scan_procs(proc_root: str | Path = "/proc") -> dict[int, ProcInfo]:
    """Read the process table without writing anything."""

    root = Path(proc_root)
    out: dict[int, ProcInfo] = {}
    try:
        entries = list(root.iterdir())
    except OSError:
        return out
    for entry in entries:
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        stat = _read_stat(entry / "stat")
        if stat is None:
            continue
        state, ppid, start = stat
        out[pid] = ProcInfo(
            pid=pid,
            ppid=ppid,
            state=state,
            cmdline=_read_cmdline(entry / "cmdline"),
            start_ticks=start,
        )
    return out


def _flag_value(cmd: Sequence[str], flag: str) -> str:
    for idx, arg in enumerate(cmd):
        if arg == flag and idx + 1 < len(cmd):
            return cmd[idx + 1]
        if arg.startswith(flag + "="):
            return arg.split("=", 1)[1]
    return ""


def find_serve(procs: Mapping[int, ProcInfo]) -> ProcInfo | None:
    """Find a live ``bridge serve`` process (prefer one with -connect)."""

    candidates: list[ProcInfo] = []
    for proc in procs.values():
        cmd = proc.cmdline
        if not cmd or proc.zombie:
            continue
        joined = " ".join(cmd)
        if "bridge" not in joined or "serve" not in cmd:
            continue
        if any(part.endswith("/bridge") or part == "bridge" for part in cmd):
            candidates.append(proc)
    if not candidates:
        return None
    candidates.sort(key=lambda p: (bool(_flag_value(p.cmdline, "-connect")), p.pid))
    return candidates[-1]


def established_remote_sockets(
    pid: int, proc_root: str | Path = "/proc"
) -> int | None:
    """Count established non-loopback TCP sockets owned by ``pid``.

    Returns ``None`` when /proc cannot be read (UNKNOWN), never 0 for an
    unreadable witness.
    """

    base = Path(proc_root) / str(pid)
    try:
        fd_links = list((base / "fd").iterdir())
    except OSError:
        return None
    inodes: set[str] = set()
    for link in fd_links:
        try:
            target = os.readlink(link)
        except OSError:
            continue
        if target.startswith("socket:[") and target.endswith("]"):
            inodes.add(target[8:-1])
    if not inodes:
        return 0
    count = 0
    for table in ("tcp", "tcp6"):
        try:
            lines = (base / "net" / table).read_text(encoding="utf-8").splitlines()
        except OSError:
            continue
        for line in lines[1:]:
            fields = line.split()
            if len(fields) < 10:
                continue
            local, remote, state, inode = fields[1], fields[2], fields[3], fields[9]
            if state != "01" or inode not in inodes:
                continue
            # A connected socket has a non-zero remote address/port.
            if remote.split(":")[0].strip("0") or remote.split(":")[-1] != "0000":
                # Exclude loopback (127.0.0.0/8 and ::1) to avoid counting a
                # local admin socket as a relay registration witness.
                host = remote.split(":")[0]
                if table == "tcp" and host.upper().endswith("0100007F"):
                    continue
                count += 1
    return count


def descendants(procs: Mapping[int, ProcInfo], root_pid: int) -> list[ProcInfo]:
    children: dict[int, list[ProcInfo]] = {}
    for proc in procs.values():
        children.setdefault(proc.ppid, []).append(proc)
    out: list[ProcInfo] = []
    stack = [root_pid]
    seen: set[int] = set()
    while stack:
        pid = stack.pop()
        for child in children.get(pid, []):
            if child.pid in seen:
                continue
            seen.add(child.pid)
            out.append(child)
            stack.append(child.pid)
    return out


def collect_serve(procs: Mapping[int, ProcInfo], proc_root: str | Path = "/proc") -> ServeEvidence | None:
    serve = find_serve(procs)
    if serve is None:
        return None
    return ServeEvidence(
        pid=serve.pid,
        connect=_flag_value(serve.cmdline, "-connect"),
        name=_flag_value(serve.cmdline, "-name"),
        established_remote=established_remote_sockets(serve.pid, proc_root),
        children=len(descendants(procs, serve.pid)),
    )


def acp_env_ids(procs: Iterable[ProcInfo]) -> dict[str, list[int]]:
    """Map ``acp-<id>.env`` staging names to the pids whose argv names them."""

    out: dict[str, list[int]] = {}
    for proc in procs:
        for match in ACP_ENV_RE.finditer(proc.text):
            out.setdefault(match.group(1), []).append(proc.pid)
    return out


# ---------------------------------------------------------------------------
# Evidence loaders
# ---------------------------------------------------------------------------


def env_file_names(env_dir: str | Path) -> list[str]:
    """List ACP env staging files by name only (contents are never opened)."""

    root = Path(env_dir)
    try:
        return sorted(
            p.name
            for p in root.iterdir()
            if p.is_file() and ACP_ENV_NAME_RE.fullmatch(p.name)
        )
    except OSError:
        return []


def load_dispatch_ledger(path: str | Path) -> list[dict[str, Any]] | None:
    """Read dispatch ledger rows; ``None`` if unreadable."""

    p = Path(path)
    try:
        text = p.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    rows: list[Any] = []
    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rows.append(json.loads(line))
        except ValueError:
            continue
    if not rows:
        try:
            doc = json.loads(text)
        except ValueError:
            return []
        rows = doc if isinstance(doc, list) else [doc]
    return [dict(row) for row in rows if isinstance(row, Mapping)]


def load_terminal_leases(path: str | Path) -> list[dict[str, Any]] | None:
    """Return terminal lease records from a state document; ``None`` if unreadable."""

    try:
        doc = json.loads(Path(path).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if isinstance(doc, Mapping):
        rows = doc.get("leases")
        if rows is None:
            rows = doc.get("records")
        if rows is None and "status" in doc:
            rows = [doc]
    elif isinstance(doc, list):
        rows = doc
    else:
        rows = []
    out: list[dict[str, Any]] = []
    for row in rows or []:
        if isinstance(row, Mapping) and str(row.get("status") or "").lower() in TERMINAL_LEASE_STATES:
            out.append(dict(row))
    return out


def snapshot_jsonl(root: str | Path) -> dict[str, int] | None:
    base = Path(root)
    if not base.is_dir():
        return None
    snap: dict[str, int] = {}
    try:
        for path in base.rglob("*.jsonl"):
            try:
                if path.is_file():
                    snap[str(path)] = path.stat().st_size
            except OSError:
                continue
    except OSError:
        return None
    return snap


def useful_transcript_growth(path: Path, old_size: int, new_size: int) -> tuple[bool, str]:
    """Judge semantic JSONL growth; placeholder/heartbeat-only is not growth."""

    if new_size <= old_size:
        return False, "no byte growth"
    try:
        with open(path, "rb") as fh:
            fh.seek(old_size)
            raw = fh.read(min(new_size - old_size, MAX_GROWTH_READ))
    except OSError as exc:
        return False, f"growth unreadable: {type(exc).__name__}"
    semantic = 0
    generic = 0
    for line in raw.decode("utf-8", "replace").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict):
            continue
        if not any(key in rec for key in ("type", "k", "method")):
            continue
        blob = json.dumps(rec, ensure_ascii=False)
        if re.search(r"(placeholder|heartbeat|keepalive|noop)", blob, re.IGNORECASE) and not re.search(
            r"(turn_end|session/update|agent_message|tool_call|stopReason)", blob
        ):
            continue
        if re.search(
            r"(turn_end|session/update|agent_message_chunk|tool_call|stopReason|params|update|content|text|message)",
            blob,
        ):
            semantic += 1
        else:
            generic += 1
    if semantic > 0 or generic >= 2:
        return True, f"semantic_lines={semantic} generic_lines={generic}"
    return False, f"placeholder_or_non_event growth (semantic={semantic} generic={generic})"


# ---------------------------------------------------------------------------
# Judges (pure; used by both the live run and --self-test)
# ---------------------------------------------------------------------------


def _url_host(value: str) -> str:
    try:
        return urlsplit(value).hostname or ""
    except ValueError:
        return ""


def _is_loopback_host(host: str) -> bool:
    """True for localhost/loopback literals; a shadow relay is not a lane."""

    if not host:
        return False
    if host.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(host).is_loopback
    except ValueError:
        return False


def _display_url(value: str) -> str:
    """Strip userinfo before a relay URL is printed."""

    try:
        parts = urlsplit(value)
    except ValueError:
        return "<unparseable-url>"
    if not (parts.username or parts.password):
        return value
    host = parts.hostname or ""
    if parts.port:
        host = f"{host}:{parts.port}"
    return f"{parts.scheme}://{host}{parts.path}"


def _normalize_tunnel(value: str) -> str:
    return value.strip().rstrip("/")


def judge_registration(
    serve: ServeEvidence | None,
    *,
    expected_names: Iterable[str] = (),
    expected_tunnels: Iterable[str] = (),
) -> Check:
    """Judge a *true lane* registration, not merely a live process.

    A serve process that exists but is not registered on the relay (no
    ``-connect``, plain ``ws://``, loopback relay) is shadow/off-band: it may
    still spawn agents, but its descendants must not be counted as real-lane
    evidence.  Optional expected identity comes from executor policy files.
    """

    if serve is None:
        return Check("registration", UNKNOWN, "no bridge serve process visible")
    if not serve.connect:
        return Check("registration", FAIL, f"serve pid={serve.pid} has no -connect relay URL")
    if not serve.name:
        return Check("registration", FAIL, f"serve pid={serve.pid} has no -name backend")
    if serve.established_remote is None:
        return Check(
            "registration",
            UNKNOWN,
            f"serve pid={serve.pid} socket table unreadable (connect={_display_url(serve.connect)})",
        )
    if serve.established_remote < 1:
        return Check(
            "registration",
            FAIL,
            f"serve pid={serve.pid} connect={_display_url(serve.connect)} "
            "has no established remote socket",
        )
    parts = urlsplit(serve.connect)
    host = parts.hostname or ""
    if parts.scheme not in TRUE_LANE_SCHEMES:
        return Check(
            "registration",
            FAIL,
            f"serve pid={serve.pid} name={serve.name} connect scheme={parts.scheme or '<missing>'} "
            "is not wss (shadow/off-band)",
        )
    if _is_loopback_host(host):
        return Check(
            "registration",
            FAIL,
            f"serve pid={serve.pid} name={serve.name} connect host={host} "
            "is loopback (shadow/off-band)",
        )
    names = {name for name in expected_names if name}
    if names and serve.name not in names:
        return Check(
            "registration",
            FAIL,
            f"serve pid={serve.pid} name={serve.name} not in executor policy "
            f"names={','.join(sorted(names))}",
        )
    tunnels = {_normalize_tunnel(tunnel) for tunnel in expected_tunnels if tunnel}
    if tunnels and _normalize_tunnel(serve.connect) not in tunnels:
        return Check(
            "registration",
            FAIL,
            f"serve pid={serve.pid} connect={_display_url(serve.connect)} "
            "is not declared by executor policy",
        )
    return Check(
        "registration",
        PASS,
        f"serve pid={serve.pid} name={serve.name} connect={_display_url(serve.connect)} "
        f"remote_sockets={serve.established_remote} children={serve.children}",
    )


def require_true_lane(check: Check, registration: Check) -> Check:
    """Never let a shadow/off-band executor contribute a real-lane PASS.

    FAIL/UNKNOWN evidence is kept as-is; only PASS is demoted to UNKNOWN when
    registration itself is not PASS.  No routing or traffic is switched.
    """

    if check.status == PASS and registration.status != PASS:
        return Check(
            check.name,
            UNKNOWN,
            f"not a true lane (registration={registration.status}); "
            f"PASS demoted to UNKNOWN: {check.detail}",
        )
    return check


def load_executor_policies(root: str | Path) -> tuple[list[dict[str, Any]], list[str]]:
    """Load executor policy JSON files read-only; return (docs, short errors)."""

    base = Path(root)
    docs: list[dict[str, Any]] = []
    errors: list[str] = []
    try:
        paths = sorted(base.glob("*.json"))
    except OSError as exc:
        return [], [f"{type(exc).__name__}"]
    for path in paths:
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            errors.append(f"{path.name}: {type(exc).__name__}")
            continue
        if not isinstance(doc, Mapping):
            errors.append(f"{path.name}: not-object")
            continue
        docs.append(dict(doc))
    return docs, errors


def judge_executor_policies(
    docs: Sequence[Mapping[str, Any]], errors: Sequence[str] = ()
) -> Check:
    """Validate the registration declarations that a true lane must match."""

    if errors:
        return Check("executor_policy", FAIL, "invalid policy files=" + ",".join(errors[:8]))
    if not docs:
        return Check("executor_policy", FAIL, "no executor policy *.json")
    problems: list[str] = []
    names: list[str] = []
    tunnels: set[str] = set()
    for doc in docs:
        name = str(doc.get("name") or "").strip()
        label = name or "?"
        if not name:
            problems.append("policy missing name")
        elif name in names:
            problems.append(f"duplicate name={name}")
        else:
            names.append(name)
        tunnel = str(doc.get("tunnel") or "").strip()
        parts = urlsplit(tunnel)
        if (
            parts.scheme not in TRUE_LANE_SCHEMES
            or not parts.hostname
            or _is_loopback_host(parts.hostname)
        ):
            problems.append(f"{label}: tunnel is not a non-loopback wss URL")
        else:
            tunnels.add(_normalize_tunnel(tunnel))
        listen = doc.get("listen")
        if not isinstance(listen, Mapping):
            problems.append(f"{label}: missing listen")
        else:
            for key in ("relay", "backend"):
                port = listen.get(key)
                if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
                    problems.append(f"{label}: bad listen.{key}")
        roots = doc.get("roots")
        if roots is not None and (
            not isinstance(roots, list)
            or not all(isinstance(root, str) and root.startswith("/") for root in roots)
        ):
            problems.append(f"{label}: bad roots")
        sessions = doc.get("sessions")
        if isinstance(sessions, Mapping) and "max" in sessions:
            maximum = sessions["max"]
            if isinstance(maximum, bool) or not isinstance(maximum, int) or maximum < 1:
                problems.append(f"{label}: bad sessions.max")
        concurrent = doc.get("max_concurrent")
        if concurrent is not None and (
            isinstance(concurrent, bool) or not isinstance(concurrent, int) or concurrent < 1
        ):
            problems.append(f"{label}: bad max_concurrent")
    if problems:
        return Check("executor_policy", FAIL, "; ".join(problems[:8]))
    return Check(
        "executor_policy",
        PASS,
        f"policies={len(docs)} names={','.join(sorted(names))} tunnels={len(tunnels)}",
    )


def policy_identity(
    docs: Sequence[Mapping[str, Any]],
) -> tuple[set[str], set[str]]:
    """Return declared backend names and tunnel URLs from valid policies."""

    names = {str(doc.get("name") or "").strip() for doc in docs} - {""}
    tunnels = {str(doc.get("tunnel") or "").strip() for doc in docs} - {""}
    return names, tunnels


def judge_spawn(children: Sequence[ProcInfo]) -> Check:
    live = [p for p in children if not p.zombie]
    zombies = [p for p in children if p.zombie]
    if live:
        return Check(
            "spawn",
            PASS,
            f"live_descendants={len(live)} zombies={len(zombies)} pids={','.join(str(p.pid) for p in live[:8])}",
        )
    if zombies:
        return Check(
            "spawn",
            FAIL,
            f"only zombie descendants={len(zombies)} (no live spawn)",
        )
    return Check("spawn", UNKNOWN, "serve has no descendant process (idle or not observable)")


def _is_real_id(value: str) -> bool:
    return value.strip().lower() not in PLACEHOLDER_IDS


def _row_field(row: Mapping[str, Any], key: str) -> str:
    value = row.get(key)
    if value is None and isinstance(row.get("data"), Mapping):
        value = row["data"].get(key)
    return str(value or "").strip()


def judge_external(
    ids: Mapping[str, Sequence[int]] | None,
    ledger_rows: Sequence[Mapping[str, Any]] | None,
    *,
    lane_id: str = "",
    trace: str = "",
) -> Check:
    if ids is None:
        return Check("external", UNKNOWN, "ACP session identity not observable")
    duplicates = sorted(key for key, pids in ids.items() if len(pids) > 1)
    if duplicates:
        return Check("external", FAIL, f"duplicate ACP external ids={','.join(duplicates)}")
    real = sorted(key for key in ids if _is_real_id(key))
    if not real:
        return Check("external", FAIL, "no non-placeholder ACP external id in descendant argv")
    identity = f"acp_ids={len(real)}"
    if ledger_rows is None:
        return Check("external", UNKNOWN, f"{identity}; dispatch ledger not provided")
    selected = list(ledger_rows)
    scope = ""
    if lane_id:
        selected = [row for row in selected if _row_field(row, "lane_id") == lane_id]
        scope += f" lane_id={lane_id}"
    if trace:
        selected = [row for row in selected if _row_field(row, "trace_id") == trace]
        scope += f" trace={trace}"
    ledger_ids = sorted({_row_field(row, "external_id") for row in selected})
    real_ledger = [value for value in ledger_ids if _is_real_id(value)]
    if not real_ledger:
        return Check(
            "external",
            FAIL,
            f"{identity}; dispatch ledger has no real external_id{scope}",
        )
    return Check(
        "external",
        PASS,
        f"{identity}; ledger_external_ids={len(real_ledger)}{scope}",
    )


def judge_transcript_growth(
    before: Mapping[str, int] | None,
    after: Mapping[str, int] | None,
    *,
    no_growth_status: str = FAIL,
) -> Check:
    if before is None or after is None:
        return Check("transcript_growth", UNKNOWN, "transcript root missing/unreadable")
    changed = 0
    grew = 0
    real = 0
    last_problem = "no changed transcript"
    for path, new_size in after.items():
        old_size = before.get(path, 0)
        if new_size <= old_size:
            continue
        changed += 1
        grew += new_size - old_size
        ok, detail = useful_transcript_growth(Path(path), old_size, new_size)
        if ok:
            real += 1
        else:
            last_problem = detail
    if changed == 0 or grew == 0:
        return Check(
            "transcript_growth",
            no_growth_status,
            f"transcripts={len(after)} changed=0 grew_bytes=0",
        )
    if real == 0:
        return Check(
            "transcript_growth",
            FAIL,
            f"changed={changed} grew_bytes={grew} placeholder: {last_problem}",
        )
    return Check(
        "transcript_growth",
        PASS,
        f"changed={changed} grew_bytes={grew} semantic_files={real}",
    )


def judge_reclaim(
    env_orphans: int | None,
    zombies: int | None,
    terminal_leases: Sequence[Mapping[str, Any]] | None,
) -> Check:
    problems: list[str] = []
    unknown: list[str] = []
    oks: list[str] = []

    if env_orphans is None:
        unknown.append("env_orphans unobservable")
    elif env_orphans > 0:
        problems.append(f"orphan_acp_env={env_orphans}")
    else:
        oks.append("env_orphans=0")

    if zombies is None:
        unknown.append("zombies unobservable")
    elif zombies > 0:
        problems.append(f"zombie_descendants={zombies}")
    else:
        oks.append("zombies=0")

    if terminal_leases is None:
        unknown.append("terminal lease records not provided")
    elif not terminal_leases:
        unknown.append("no terminal lease record")
    else:
        missing = [
            str(row.get("id") or row.get("lease_id") or "?")
            for row in terminal_leases
            if not row.get("reclaimed_at") or not row.get("reclaim_reason")
        ]
        if missing:
            problems.append(f"terminal_without_reclaim_fields={','.join(missing[:5])}")
        else:
            oks.append(f"terminal_reclaimed={len(terminal_leases)}")

    detail = "; ".join(problems + unknown + oks) or "no evidence"
    if problems:
        return Check("reclaim", FAIL, detail)
    if unknown:
        return Check("reclaim", UNKNOWN, detail)
    return Check("reclaim", PASS, detail)


# ---------------------------------------------------------------------------
# Live run
# ---------------------------------------------------------------------------


def _observe_live_transcripts(root: str | Path, seconds: float) -> Check:
    before = snapshot_jsonl(root)
    if before is None:
        return Check("transcript_growth", UNKNOWN, f"transcript root missing: {root}")
    time.sleep(max(0.0, seconds))
    after = snapshot_jsonl(root)
    # Passive observation: no growth may simply mean an idle lane, so it is
    # UNKNOWN rather than FAIL.  A configured spawn command uses FAIL.
    return judge_transcript_growth(before, after, no_growth_status=UNKNOWN)


def _run_spawn_transcript(spawn_cmd: str, root: str | Path, timeout: float) -> Check:
    before = snapshot_jsonl(root)
    if before is None:
        return Check("transcript_growth", UNKNOWN, f"transcript root missing: {root}")
    try:
        proc = subprocess.run(
            spawn_cmd,
            shell=True,
            capture_output=True,
            text=True,
            timeout=timeout,
        )
    except subprocess.TimeoutExpired:
        return Check("transcript_growth", FAIL, f"spawn timed out after {timeout:g}s")
    except OSError as exc:
        return Check("transcript_growth", UNKNOWN, f"spawn not runnable: {type(exc).__name__}")
    if proc.returncode == UNKNOWN_EXIT:
        return Check("transcript_growth", UNKNOWN, f"spawn indeterminate exit={UNKNOWN_EXIT}")
    if proc.returncode != 0:
        return Check("transcript_growth", FAIL, f"spawn exit={proc.returncode}")
    after = snapshot_jsonl(root)
    return judge_transcript_growth(before, after, no_growth_status=FAIL)


def run_live(args: argparse.Namespace) -> int:
    gate = judge_gate0(
        collect_gate0(
            args.repo,
            control_host=args.control_host,
            min_free_gb=args.min_free_gb,
        )
    )
    for check in gate:
        print(f"{check.status:<7} {check.name:<28} {check.detail}")
    if any(check.status != PASS for check in gate):
        print("BLOCKED: Gate0 failed; zero writes performed")
        return 3

    print("MODE host-executor-witness (no shadow substitution; UNKNOWN != PASS)")
    procs = scan_procs(args.proc_root)
    serve = collect_serve(procs, args.proc_root)

    policy_check: Check | None = None
    expected_names: set[str] = set()
    expected_tunnels: set[str] = set()
    if args.executor_policy_dir:
        docs, errors = load_executor_policies(args.executor_policy_dir)
        policy_check = judge_executor_policies(docs, errors)
        if policy_check.status == PASS:
            expected_names, expected_tunnels = policy_identity(docs)

    registration = judge_registration(
        serve, expected_names=expected_names, expected_tunnels=expected_tunnels
    )
    checks: list[Check] = []
    if policy_check is not None:
        checks.append(policy_check)
    checks.append(registration)
    lane_gate = registration
    if policy_check is not None and policy_check.status != PASS:
        lane_gate = Check(
            "true_lane", policy_check.status, f"executor policy {policy_check.status}"
        )

    root_pid = serve.pid if serve is not None else 0
    kids = descendants(procs, root_pid) if root_pid else []
    checks.append(require_true_lane(judge_spawn(kids), lane_gate))

    ids = acp_env_ids(kids) if kids else {}
    ledger = load_dispatch_ledger(args.dispatch_ledger) if args.dispatch_ledger else None
    checks.append(
        require_true_lane(
            judge_external(ids, ledger, lane_id=args.lane_id, trace=args.trace), lane_gate
        )
    )

    transcript_root = args.transcript_dir or _default_transcript_root()
    if args.spawn_cmd:
        transcript = _run_spawn_transcript(args.spawn_cmd, transcript_root, args.spawn_timeout)
    else:
        transcript = _observe_live_transcripts(transcript_root, args.observe_s)
    checks.append(require_true_lane(transcript, lane_gate))

    env_names = env_file_names(args.env_dir) if args.env_dir else []
    env_orphans: int | None
    if args.env_dir and Path(args.env_dir).is_dir():
        live_names = {f"acp-{key}.env" for key in ids}
        env_orphans = len([name for name in env_names if name not in live_names])
    else:
        env_orphans = None
    zombies = len([p for p in kids if p.zombie]) if kids else 0
    terminal = load_terminal_leases(args.lease_state) if args.lease_state else None
    checks.append(judge_reclaim(env_orphans, zombies, terminal))

    for check in checks:
        print(f"{check.status:<7} {check.name:<28} {check.detail}")
    counts = {status: sum(1 for c in checks if c.status == status) for status in (PASS, FAIL, UNKNOWN)}
    if counts[FAIL]:
        overall = FAIL
        rc = 1
    elif counts[UNKNOWN]:
        overall = UNKNOWN
        rc = 2
    else:
        overall = PASS
        rc = 0
    print(
        f"SUMMARY pass={counts[PASS]} fail={counts[FAIL]} unknown={counts[UNKNOWN]} "
        f"overall={overall} rc={rc}"
    )
    return rc


def _default_transcript_root() -> str:
    candidates = [
        os.path.expanduser("~/.local/share/codeg/acp-transcripts"),
        "/tmp/.pi/agent/sessions",
    ]
    for candidate in candidates:
        if Path(candidate).is_dir():
            return candidate
    return candidates[0]


# ---------------------------------------------------------------------------
# Fail-first self-test
# ---------------------------------------------------------------------------


def _proc(pid: int, ppid: int, state: str, text: str) -> ProcInfo:
    return ProcInfo(pid=pid, ppid=ppid, state=state, cmdline=tuple(text.split()))


def run_self_test() -> int:
    """Prove each judge first rejects a bad witness, then accepts a good one."""

    cases: list[tuple[str, Check, str]] = []

    def add(name: str, got: Check, want: str) -> None:
        cases.append((name, got, want))

    add(
        "registration.missing_connect",
        judge_registration(ServeEvidence(1, "", "colab", 1)),
        FAIL,
    )
    add(
        "registration.no_remote_socket",
        judge_registration(ServeEvidence(1, "wss://relay/v1/tunnel/register", "colab", 0)),
        FAIL,
    )
    add(
        "registration.good",
        judge_registration(ServeEvidence(1, "wss://relay/v1/tunnel/register", "colab", 1, 2)),
        PASS,
    )

    add("spawn.zombie_only", judge_spawn([_proc(2, 1, "Z", "node acp")]), FAIL)
    add("spawn.none", judge_spawn([]), UNKNOWN)
    add("spawn.good", judge_spawn([_proc(2, 1, "S", "node acp")]), PASS)

    add("external.duplicate", judge_external({"abc": [2, 3]}, None), FAIL)
    add("external.no_id", judge_external({}, None), FAIL)
    add("external.identity_only", judge_external({"abc": [2]}, None), UNKNOWN)
    add(
        "external.ledger_empty",
        judge_external({"abc": [2]}, [{"external_id": ""}]),
        FAIL,
    )
    add(
        "external.ledger_lane_mismatch",
        judge_external(
            {"abc": [2]},
            [{"lane_id": "other-lane", "external_id": "def"}],
            lane_id="lane-a",
        ),
        FAIL,
    )
    add(
        "external.good",
        judge_external(
            {"abc": [2]},
            [{"lane_id": "lane-a", "external_id": "def"}],
            lane_id="lane-a",
        ),
        PASS,
    )

    with tempfile.TemporaryDirectory(prefix="executor-canary-selftest-") as tmp:
        base = Path(tmp)
        placeholder = base / "placeholder.jsonl"
        placeholder.write_text(
            json.dumps({"type": "heartbeat", "k": "placeholder"}) + "\n",
            encoding="utf-8",
        )
        good = base / "good.jsonl"
        good.write_text(
            json.dumps({"type": "session/update", "text": "real turn"}) + "\n",
            encoding="utf-8",
        )
        add(
            "transcript.placeholder",
            judge_transcript_growth({str(placeholder): 0}, {str(placeholder): placeholder.stat().st_size}),
            FAIL,
        )
        add(
            "transcript.good",
            judge_transcript_growth({str(good): 0}, {str(good): good.stat().st_size}),
            PASS,
        )
        add("transcript.missing_root", judge_transcript_growth(None, None), UNKNOWN)

    add("reclaim.orphan_env", judge_reclaim(1, 0, []), FAIL)
    add("reclaim.zombie", judge_reclaim(0, 1, []), FAIL)
    add(
        "reclaim.terminal_missing_fields",
        judge_reclaim(0, 0, [{"id": "lease-1", "status": "lost"}]),
        FAIL,
    )
    add("reclaim.no_terminal", judge_reclaim(0, 0, []), UNKNOWN)
    add(
        "reclaim.good",
        judge_reclaim(
            0,
            0,
            [{"id": "lease-1", "status": "lost", "reclaimed_at": 1, "reclaim_reason": "ttl"}],
        ),
        PASS,
    )

    add(
        "registration.plain_ws",
        judge_registration(ServeEvidence(1, "ws://relay/v1/tunnel/register", "colab", 1)),
        FAIL,
    )
    add(
        "registration.loopback_relay",
        judge_registration(ServeEvidence(1, "wss://127.0.0.1/v1/tunnel/register", "colab", 1)),
        FAIL,
    )
    add(
        "registration.name_not_declared",
        judge_registration(
            ServeEvidence(1, "wss://relay/v1/tunnel/register", "colab", 1),
            expected_names={"other"},
        ),
        FAIL,
    )
    add(
        "registration.tunnel_not_declared",
        judge_registration(
            ServeEvidence(1, "wss://relay/v1/tunnel/register", "colab", 1),
            expected_tunnels={"wss://relay/other"},
        ),
        FAIL,
    )
    add(
        "registration.identity_match",
        judge_registration(
            ServeEvidence(1, "wss://relay/v1/tunnel/register", "colab", 1),
            expected_names={"colab"},
            expected_tunnels={"wss://relay/v1/tunnel/register/"},
        ),
        PASS,
    )

    policy_good = {
        "name": "colab",
        "tunnel": "wss://colab.uglycat.cc/v1/tunnel/register",
        "listen": {"relay": 18881, "backend": 19002},
        "roots": ["/work", "/tmp"],
        "sessions": {"max": 5},
        "max_concurrent": 5,
    }
    add("policy.good", judge_executor_policies([policy_good]), PASS)
    add("policy.none", judge_executor_policies([]), FAIL)
    add("policy.load_error", judge_executor_policies([], ["bad.json: ValueError"]), FAIL)
    add(
        "policy.bad_tunnel",
        judge_executor_policies([{**policy_good, "tunnel": "ws://127.0.0.1/x"}]),
        FAIL,
    )
    add(
        "policy.bad_listen",
        judge_executor_policies([{**policy_good, "listen": {"relay": 0, "backend": 19002}}]),
        FAIL,
    )
    add(
        "policy.duplicate_name",
        judge_executor_policies([policy_good, dict(policy_good)]),
        FAIL,
    )

    shadow = Check("registration", FAIL, "no -connect")
    add(
        "true_lane.shadow_pass_demoted",
        require_true_lane(Check("spawn", PASS, "spawned"), shadow),
        UNKNOWN,
    )
    add(
        "true_lane.shadow_fail_kept",
        require_true_lane(Check("spawn", FAIL, "broken"), shadow),
        FAIL,
    )
    add(
        "true_lane.real_pass_kept",
        require_true_lane(Check("spawn", PASS, "spawned"), Check("registration", PASS, "ok")),
        PASS,
    )

    failed = 0
    for name, got, want in cases:
        ok = got.status == want
        failed += 0 if ok else 1
        print(f"CASE {name:<34} want={want:<7} got={got.status:<7} {'ok' if ok else 'MISMATCH'} {got.detail}")
    if failed:
        print(f"SELFTEST=FAIL cases={len(cases)} mismatches={failed}")
        return 1
    print(f"SELFTEST=PASS cases={len(cases)}")
    return 0


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="read-only executor real-lane canary acceptance")
    parser.add_argument("--repo", default="/work/colab-lab", help="Gate0 git repo")
    parser.add_argument(
        "--control-host",
        default=os.environ.get("BRIDGE_CONTROL_HOST", ""),
        help="control-plane hostname that Gate0 must reject",
    )
    parser.add_argument("--min-free-gb", type=float, default=DEFAULT_MIN_FREE_GB)
    parser.add_argument("--proc-root", default="/proc", help=argparse.SUPPRESS)
    parser.add_argument("--env-dir", default="/tmp/.acp-env", help="ACP env staging dir (names only)")
    parser.add_argument("--transcript-dir", default="", help="JSONL transcript root")
    parser.add_argument("--observe-s", type=float, default=3.0, help="passive growth window")
    parser.add_argument(
        "--spawn-cmd",
        default=os.environ.get("DEPLOY_CANARY_SPAWN_CMD", ""),
        help="external spawn command; enables FAIL on no growth",
    )
    parser.add_argument("--spawn-timeout", type=float, default=60.0)
    parser.add_argument(
        "--dispatch-ledger",
        default=os.environ.get("BRIDGE_DISPATCH_LEDGER", ""),
        help="optional dispatch ledger (external_id evidence)",
    )
    parser.add_argument(
        "--lane-id",
        default=os.environ.get("BRIDGE_LANE_ID", os.environ.get("LANE_ID", "")),
        help="filter dispatch ledger rows by lane_id",
    )
    parser.add_argument(
        "--trace",
        default=os.environ.get("BRIDGE_TRACE_ID", ""),
        help="filter dispatch ledger rows by trace_id",
    )
    parser.add_argument(
        "--lease-state",
        default="",
        help="optional lease state JSON (terminal reclaim fields)",
    )
    parser.add_argument(
        "--executor-policy-dir",
        default="",
        help="executor policy dir (*.json) for true-lane registration identity",
    )
    parser.add_argument("--self-test", action="store_true", help="run fail-first judge fixtures")
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    if args.self_test:
        return run_self_test()
    return run_live(args)


if __name__ == "__main__":
    raise SystemExit(main())
