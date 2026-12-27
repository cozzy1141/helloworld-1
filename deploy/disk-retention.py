#!/usr/bin/python3
"""Unified, tiered, dry-run-first disk retention policy runner.

Reuses the existing per-class governors as libraries instead of duplicating
their mechanics:
  * deploy/session-archive-retention.py: transcript settle/tail classifier,
    atomic verified gzip archive, index writer/reader, gzip size meter;
  * deploy/session-backups-retention.py: backup planner, migration gate,
    safe-candidate revalidation and directory size walk;
  * session-git retained-file rules mirror internal/branchcleanup semantics
    (merge-base ancestor against integration refs; uncertain => keep).

Single source of truth: deploy/disk-retention-policy.json (tier actions,
measured-df thresholds, archive retention, class limits, round cap).
Default is dry-run inventory. --apply performs the same selected plan.

Safety rails:
  * in-flight/uncertain transcripts are never compressed or deleted;
  * settled transcripts are archived+verified+indexed before plain unlink;
  * expired archives are deleted only at critical tier after both gzip
    decompress verification and archive-index lookup;
  * session-backups and session-git are reclaimed only when the configured
    tier allows it; session-git requires settled + clean + pushed/merged;
  * flock concurrency lock; per-round reclaim cap; escape switch halts all
    actions and writes nothing; structured JSON-line events to stdout.
"""
import argparse
import calendar
import fcntl
import gzip
import hashlib
import importlib.util
import io
import json
import os
import re
import shutil
import stat as statmod
import subprocess
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_POLICY = os.path.join(HERE, "disk-retention-policy.json")
GIB = 1 << 30
DEFAULT_ESCAPE_ENV = "BRIDGE_DISK_RETENTION_DISABLED"
DEFAULT_ESCAPE_FILE = "~/.local/state/bridge/disk-retention.disabled"
DEFAULT_CAP_ENV = "BRIDGE_DISK_RETENTION_MAX_RECLAIM_BYTES"
DEFAULT_APPLY_ACK_ENV = "BRIDGE_DISK_RETENTION_APPLY_ACK"
DEFAULT_ALERT_COOLDOWN_SECONDS = 3600
DEFAULT_LANE_INBOX_ROOT = "~/.local/state/bridge/lane-inbox"
DEFAULT_SESSION_GIT_HISTORY_MAX_BYTES = 64 << 20
# session-git 历史：旧明文 .json 与新 zstd .json.zst 并存（读取端兼容）。
SNAPSHOT_NAME_RE = re.compile(r"^snapshot-[0-9]+\.json(\.zst)?$")
# 全局 CAS（§2.3 v3）：<session-git>/objects/<sha256>.json.zst 为跨
# session 去重对象，<session-git>/packs/pack-*.{pack,idx.json} 为打包
# 段；两者都不是 session 目录。live 集来自 root latest *.json 与各
# session snapshot-*.json 的 v3 引用（镜像 Go parseSnapshotRef /
# scanSnapshotRefs 口径）。删除 fail-closed，见 _plan_session_git_cas。
CAS_OBJECTS_DIRNAME = "objects"
CAS_PACKS_DIRNAME = "packs"
CAS_LOOSE_RE = re.compile(r"^([0-9a-f]{64})\.json\.zst$")
CAS_REF_RE = re.compile(r"^[0-9a-f]{64}$")
# v3 dedup+zstd per-session objects: payload in <sid>/objects/<ref>.json.zst,
# ref is exactly 64 lowercase hex (Go validSnapshotRefHash).
V3_REF_RE = re.compile(r"^[0-9a-f]{64}$")
V3_OBJECT_NAME_RE = re.compile(r"^([0-9a-f]{64})\.json\.zst$")
V3_OBJECT_MAX_PLAIN_BYTES = 256 << 20
try:  # 可选依赖：缺失时压缩历史按 uncertain 保守保留，绝不当成坏文件删除。
    import zstandard as _zstandard
except Exception:  # pragma: no cover - 环境相关
    _zstandard = None
HEX_RE = re.compile(r"^[0-9a-fA-F]{7,64}$")
APPLY_MANIFEST_SCHEMA = "bridge-disk-retention-apply-manifest/v1"
APPLY_MANIFEST_NAME = "disk-retention-apply-manifest.json"
# Central fail-closed allowlist for every destructive apply op.  Dry-run and
# apply are both filtered through this table so the preview cannot advertise
# an op/path/data-class that apply would refuse to delete.
APPLY_RULES = {
    "transcript_archive": {
        "action": "archive", "data_class": "transcripts",
        "root_keys": ("transcripts", "pi"), "kind": "file",
        "regenerable": True, "rollback_kind": "restore-archive",
    },
    "delete_archive": {
        "action": "delete-expired-archive", "data_class": "transcripts",
        "root_keys": ("transcripts", "pi"), "kind": "file",
        "regenerable": True, "rollback_kind": "restore-expired-archive",
    },
    "delete_backup": {
        "action": "delete-backup", "data_class": "session-backups",
        "root_keys": ("backups",), "kind": "dir",
        "regenerable": True, "rollback_kind": "restore-backup",
    },
    "delete_session_git": {
        "action": "reclaim-session-git", "data_class": "session-git",
        "root_keys": ("session_git",), "kind": "file",
        "regenerable": True, "rollback_kind": "restore-session-git",
    },
    "delete_lane_inbox": {
        "action": "delete-lane-inbox", "data_class": "lane-inbox",
        "root_keys": ("lane_inbox",), "kind": "dir",
        "regenerable": True, "rollback_kind": "restore-lane-inbox",
    },
    "prune_lane_events": {
        "action": "prune-lane-events",
        "data_class": "bridge-db-lane-events",
        "root_keys": ("bridge_db",), "kind": "db",
        "regenerable": True, "rollback_kind": "restore-bridge-db-backup",
    },
    "prune_lane_inbox": {
        "action": "prune-lane-inbox",
        "data_class": "bridge-db-lane-inbox",
        "root_keys": ("bridge_db",), "kind": "db",
        "regenerable": True, "rollback_kind": "restore-bridge-db-backup",
    },
    "prune_telemetry_history": {
        "action": "prune-telemetry-history",
        "data_class": "bridge-db-telemetry-history",
        "root_keys": ("bridge_db",), "kind": "db",
        "regenerable": True, "rollback_kind": "restore-bridge-db-backup",
    },
    "checkpoint_wal": {
        "action": "checkpoint-wal", "data_class": "bridge-db-wal",
        "root_keys": ("bridge_db",), "kind": "db",
        "regenerable": True, "rollback_kind": "verify-bridge-db",
    },
}
# Unified-retention ops are owned by deploy/retention_unified.py: each has a
# verified archive/delete helper and is recorded in the unified manifest and
# retention_audit.  They are deliberately not part of the regenerable-only
# apply-manifest allowlist above, but they are known ops (not a bypass for
# arbitrary names), so apply still fails closed for anything else.
UNIFIED_APPLY_OPS = {
    "claude_archive", "rotate_audit_log", "delete_audit_archive",
    "delete_db_bak", "delete_acp_binary", "delete_docker_image",
    "delete_docker_container", "delete_executor_telemetry_segment",
}


def _load_module(name, filename):
    spec = importlib.util.spec_from_file_location(name,
                                                  os.path.join(HERE, filename))
    if spec is None or spec.loader is None:
        raise RuntimeError("cannot load %s" % filename)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


SA = _load_module("bridge_session_archive_retention",
                  "session-archive-retention.py")
SB = _load_module("bridge_session_backups_retention",
                  "session-backups-retention.py")
# Reuse the disk-watermark governor's lane-inbox writer/format instead of
# keeping a second alert implementation.
WM = _load_module("bridge_disk_watermark_governor",
                  "disk-watermark-governor.py")
LI = _load_module("bridge_lane_inbox", "lane_inbox.py")
RU = _load_module("bridge_retention_unified", "retention_unified.py")


def _truthy(raw):
    return str(raw or "").strip().lower() in ("1", "true", "yes", "on")


def _emit(out, event, **fields):
    rec = {"event": event}
    rec.update(fields)
    out(json.dumps(rec, ensure_ascii=False, sort_keys=True))


def _load_policy(path):
    if not os.path.exists(path):
        return None, "missing"
    try:
        with open(path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
    except Exception as exc:
        return None, "invalid:%s" % exc
    if not isinstance(doc, dict):
        return None, "invalid:not-object"
    return doc, ""


def _expand(path):
    return os.path.expanduser(path) if isinstance(path, str) else path


def _protected_allowlist(policy, policy_path):
    prot = policy.get("protection", {}) if isinstance(policy, dict) else {}
    if not isinstance(prot, dict):
        prot = {}
    codeg_paths = []
    for raw in prot.get("codeg_data_paths") or []:
        if isinstance(raw, str) and raw.strip():
            codeg_paths.append(os.path.abspath(_expand(raw.strip())))
    images = prot.get("rollback_images") or {}
    if not isinstance(images, dict):
        images = {}
    try:
        keep_rollbacks = int(images.get("keep_rollbacks", 2))
    except (TypeError, ValueError):
        keep_rollbacks = 2
    if keep_rollbacks < 2:
        keep_rollbacks = 2
    return {
        "source": "policy:%s:protection" % policy_path,
        "codeg_data_paths": sorted(set(codeg_paths)),
        "rollback_images": {
            "handled_by": images.get("handled_by", "deploy/image-retention.py"),
            "keep_live": bool(images.get("keep_live", True)),
            "keep_rollbacks": keep_rollbacks,
            "source": "policy:%s:protection.rollback_images" % policy_path,
        },
    }


def _is_protected_path(path, protection):
    if not isinstance(path, str) or not path:
        return ""
    norm = os.path.abspath(path)
    for root in protection.get("codeg_data_paths", []):
        if norm == root or norm.startswith(root + os.sep):
            return root
    return ""

def _safe_root_for_scan(root):
    if not root:
        return False, "empty-root"
    if os.path.abspath(root) == os.sep:
        return False, "unsafe-root-slash"
    if os.path.islink(root):
        return False, "unsafe-root-symlink"
    if not os.path.exists(root):
        return False, "missing"
    if not os.path.isdir(root):
        return False, "not-directory"
    return True, ""


def _resolve_roots(policy, args):
    tr = policy.get("transcripts", {}) if policy else {}
    sb = policy.get("session_backups", {}) if policy else {}
    sg = policy.get("session_git", {}) if policy else {}
    base = _expand(args.root) if args.root else None
    acp = args.transcripts_root or (
        os.path.join(base, "acp-transcripts") if base else _expand(
            tr.get("acp_root", "~/.local/share/codeg/acp-transcripts")))
    pi = args.pi_root or (
        os.path.join(base, "pi-sessions") if base else _expand(
            tr.get("pi_root", "~/.pi/agent/sessions")))
    backups = args.backups_root or (
        os.path.join(base, "session-backups") if base else _expand(
            sb.get("root", "~/.local/state/colab-lab/session-backups")))
    git = args.session_git_root or (
        os.path.join(base, "session-git") if base else _expand(
            sg.get("root", "~/.local/state/bridge/session-git")))
    li = policy.get("lane_inbox", {}) if policy else {}
    db = policy.get("bridge_db", {}) if policy else {}
    lane_inbox = (os.path.join(base, "lane-inbox") if base else
                  _expand(li.get("root", DEFAULT_LANE_INBOX_ROOT)))
    bridge_db = (os.path.join(base, "bridge.db") if base else
                 _expand(db.get("path", "~/.local/state/bridge/bridge.db")))
    index = args.index or _expand(
        tr.get("index_path", "~/.local/state/bridge/session-archive-index.jsonl"))
    lock = args.lock or _expand("~/.local/state/bridge/disk-retention.lock")
    state = args.state or _expand("~/.local/state/bridge/disk-retention-state.json")
    manifest = _expand(args.manifest) if getattr(args, "manifest", None) else (
        os.path.join(os.path.dirname(os.path.abspath(state)),
                     APPLY_MANIFEST_NAME))
    cl = policy.get("claude_projects", {}) if policy else {}
    al = policy.get("audit_log", {}) if policy else {}
    dbk = policy.get("db_baks", {}) if policy else {}
    ab = policy.get("acp_binaries", {}) if policy else {}
    dk = policy.get("docker", {}) if policy else {}
    et = policy.get("executor_telemetry", {}) if policy else {}
    claude = (os.path.join(base, "claude-projects") if base else
              _expand(cl.get("root", "~/.claude/projects")))
    audit_root = (os.path.join(base, "audit-log") if base else
                  _expand(al.get("root", "~/.local/state/bridge")))
    db_bak_root = (os.path.join(base, "db-baks") if base else
                   _expand(dbk.get("root", "~/.local/state/bridge")))
    # codeg baks live beside the live DB (~/.local/share/codeg/codeg.db
    # per systemd/compose/mount-codeg evidence), outside the legacy
    # bridge root; scan that root too, same db_baks class semantics.
    codeg_db_bak_root = (getattr(args, "codeg_db_baks_root", None)
                         or (os.path.join(base, "codeg-db-baks") if base
                             else _expand(dbk.get(
                                 "codeg_root", "~/.local/share/codeg"))))
    binaries = (os.path.join(base, "acp-binaries") if base else
                _expand(ab.get("root", "~/.local/share/codeg/acp-binaries")))
    docker_inventory = (os.path.join(base, "docker-images.json") if base else
                        _expand(dk.get("inventory_path", "")))
    executor_telemetry = (os.path.join(base, "executor-telemetry")
                          if base else _expand(
                              et.get("root", "~/.local/state/colab-lab")))
    return {"transcripts": acp, "pi": pi, "backups": backups,
            "session_git": git, "lane_inbox": lane_inbox,
            "bridge_db": bridge_db, "claude_projects": claude,
            "audit_log": audit_root, "db_baks": db_bak_root,
            "codeg_db_baks": _expand(codeg_db_bak_root),
            "acp_binaries": binaries, "docker_inventory": docker_inventory,
            "executor_telemetry": executor_telemetry,
            "index": index, "lock": lock, "state": state,
            "manifest": manifest}


def _resolve_tier(policy, args):
    wm = policy.get("watermark", {}) if policy else {}
    if args.disk_free_bytes is not None:
        free = int(args.disk_free_bytes)
        source = "injected-bytes"
    elif args.disk_free_gib is not None:
        free = int(float(args.disk_free_gib) * GIB)
        source = "injected-gib"
    else:
        path = args.disk_path or wm.get("measure_path") or "/"
        try:
            st = os.statvfs(path)
            free = int(st.f_bavail * st.f_frsize)
            source = "statvfs:%s" % path
        except OSError as exc:
            return "unknown", None, "probe-error:%s" % exc
    low = float(wm.get("low_below_gib", 9.5)) * GIB
    crit = float(wm.get("critical_below_gib", 8.5)) * GIB
    if free < crit:
        tier = "critical"
    elif free < low:
        tier = "low"
    else:
        tier = "normal"
    return tier, free, source


def _tier_actions(policy, tier):
    tiers = policy.get("watermark", {}).get("tiers", {}) if policy else {}
    base = tiers.get(tier) if isinstance(tiers, dict) else None
    if not isinstance(base, dict):
        return {"transcripts_archive": False, "trim_backups": False,
                "reclaim_session_git": False,
                "delete_expired_archives": False,
                "lane_inbox_cleanup": False,
                "bridge_db_maintenance": False}
    return {
        "transcripts_archive": bool(base.get("transcripts_archive", False)),
        "trim_backups": bool(base.get("trim_backups", False)),
        "reclaim_session_git": bool(base.get("reclaim_session_git", False)),
        "delete_expired_archives": bool(
            base.get("delete_expired_archives", False)),
        "lane_inbox_cleanup": bool(base.get("lane_inbox_cleanup", False)),
        "bridge_db_maintenance": bool(
            base.get("bridge_db_maintenance", False)),
    }


def _actions_log(actions, escape_on, tier):
    return ("tier=%s archive=%s trim_backups=%s reclaim_session_git=%s "
            "delete_expired_archives=%s lane_inbox_cleanup=%s "
            "bridge_db_maintenance=%s escape=%s"
            % (tier, actions["transcripts_archive"], actions["trim_backups"],
               actions["reclaim_session_git"],
               actions["delete_expired_archives"],
               actions["lane_inbox_cleanup"],
               actions["bridge_db_maintenance"],
               "on" if escape_on else "off"))


def _add_item(plans, data_class, path, action, reclaim_bytes, reason,
              op=None, meta=None, mtime_ns=0):
    plans.append({
        "data_class": data_class,
        "path": path,
        "action": action,
        "bytes": int(reclaim_bytes),
        "reason": reason,
        "op": op,
        "meta": meta or {},
        "mtime_ns": mtime_ns,
    })


def _load_index_records(index_path):
    by_archive = {}
    if not index_path or os.path.islink(index_path) or not os.path.isfile(index_path):
        return by_archive
    try:
        with open(index_path, "r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    rec = json.loads(line)
                except Exception:
                    continue
                if isinstance(rec, dict) and rec.get("action") == "archive" \
                        and isinstance(rec.get("archive_path"), str):
                    by_archive[rec["archive_path"]] = rec
    except OSError:
        pass
    return by_archive


def _verify_gzip_matches_index(path, rec):
    try:
        expected = int(rec.get("bytes_in"))
    except Exception:
        return False
    if expected < 0:
        return False
    seen = 0
    try:
        with gzip.open(path, "rb") as fh:
            while True:
                chunk = fh.read(1 << 20)
                if not chunk:
                    break
                seen += len(chunk)
    except Exception:
        return False
    return seen == expected


def _walk_regular(root, suffix):
    found = []
    stack = [root]
    while stack:
        cur = stack.pop()
        try:
            entries = sorted(os.scandir(cur), key=lambda e: e.name)
        except OSError:
            continue
        for entry in entries:
            try:
                if entry.is_symlink():
                    continue
                if entry.is_dir(follow_symlinks=False):
                    stack.append(entry.path)
                elif entry.is_file(follow_symlinks=False) \
                        and entry.name.endswith(suffix):
                    found.append(entry.path)
            except OSError:
                continue
    return sorted(found)


def _accel_hours(policy, tier, key):
    """Low-watermark acceleration; 0/absent means no acceleration override."""
    guards = policy.get("guards", {}) if isinstance(policy, dict) else {}
    accel = guards.get("watermark_accel", {}) if isinstance(guards, dict) else {}
    if not isinstance(accel, dict) or not accel.get("enabled", True):
        return None
    tiers = accel.get("tiers") or ["low", "critical"]
    if tier not in tiers:
        return None
    raw = accel.get(key)
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return None
    return val if val > 0 else None


def _plan_transcripts(policy, roots, now, tier, actions, plans, summary,
                      codeg=None):
    tcfg = policy.get("transcripts", {})
    days = int(tcfg.get("archive_after_days", 14))
    settle = float(tcfg.get("settle_seconds", 1.0))
    retention_days = float(tcfg.get("archive_retention_days", 90))
    rg_raw = tcfg.get("recent_guard_hours")
    recent_guard_h = float(rg_raw) if rg_raw is not None else days * 24.0
    accel = _accel_hours(policy, tier, "transcripts_recent_guard_hours")
    if accel is not None:
        recent_guard_h = min(recent_guard_h, accel)
    if codeg is None:
        codeg = RU.CodegStateResolver("")
    index_records = _load_index_records(roots["index"])
    old_archives = []
    archive_jobs = []
    for source, key in (("transcripts", "transcripts"), ("pi", "pi")):
        root = roots[key]
        ok, why = _safe_root_for_scan(root)
        if not ok:
            if why == "missing":
                summary["missing_roots"] += 1
            else:
                summary["errors"] += 1
                _emit(SA_OUT, "error", data_class="transcripts", root=root,
                      error=why)
            continue
        summary["roots_scanned"] += 1
        try:
            files, _ = SA.discover_plain(root)
        except ValueError as exc:
            summary["errors"] += 1
            _emit(SA_OUT, "error", data_class="transcripts", root=root,
                  error=str(exc))
            continue
        for path in files:
            try:
                st = os.lstat(path)
            except OSError:
                continue
            meta = SA._header_meta(path)
            sid = (meta.get("conversation_id")
                   or os.path.splitext(os.path.basename(path))[0])
            db = codeg.lookup(sid)
            tail = SA._tail_state(path, source)
            age_h = (now - st.st_mtime) / 3600.0
            decision, why = RU.transcript_decision(
                tail, db, age_h, recent_guard_h, recent_guard_h)
            if decision == "candidate":
                try:
                    snap = SA.snapshot(path)
                    gz_size = SA.measure_gzip_size(path, st.st_mtime)
                    reclaimed = st.st_size - gz_size
                except Exception as exc:
                    _add_item(plans, "transcripts", path, "skip", 0,
                              "measure-error:%s" % exc,
                              mtime_ns=st.st_mtime_ns)
                    continue
                item_action = "archive" if actions["transcripts_archive"] \
                    else "skip"
                item_reason = why if actions["transcripts_archive"] else \
                    "defer-tier-%s-archive-disabled:%s" % (tier, why)
                # fill bytes later after cap using temp var
                archive_jobs.append({
                    "data_class": "transcripts", "path": path,
                    "action": item_action, "bytes": int(reclaimed),
                    "file_bytes": int(st.st_size),
                    "reason": item_reason, "op": "transcript_archive",
                    "meta": {"source": source, "root": root, "snap": snap,
                             "st": st, "tail": tail or {},
                             "codeg": db},
                    "mtime_ns": st.st_mtime_ns,
                })
            else:
                _add_item(plans, "transcripts", path, "skip", 0,
                          why, mtime_ns=st.st_mtime_ns)
        # already-archived expired .gz files
        for path in _walk_regular(root, ".jsonl.gz"):
            try:
                st = os.lstat(path)
                if statmod.S_ISLNK(st.st_mode) or not statmod.S_ISREG(st.st_mode):
                    continue
            except OSError:
                continue
            age_days = (now - st.st_mtime) / 86400.0
            if age_days < retention_days:
                _add_item(plans, "transcripts", path, "skip", 0,
                          "archive-retention-not-expired:age=%.2fd<%gd"
                          % (age_days, retention_days),
                          mtime_ns=st.st_mtime_ns)
                continue
            rec = index_records.get(path)
            if rec is None:
                _add_item(plans, "transcripts", path, "skip", 0,
                          "archive-index-missing:uncertain-keep",
                          mtime_ns=st.st_mtime_ns)
                continue
            if not _verify_gzip_matches_index(path, rec):
                _add_item(plans, "transcripts", path, "skip", 0,
                          "archive-verify-failed:uncertain-keep",
                          mtime_ns=st.st_mtime_ns)
                continue
            if not actions["delete_expired_archives"]:
                _add_item(plans, "transcripts", path, "skip", 0,
                          "defer-tier-%s-delete-expired-archives" % tier,
                          mtime_ns=st.st_mtime_ns)
                continue
            old_archives.append({
                "data_class": "transcripts", "path": path,
                "action": "delete-expired-archive", "bytes": int(st.st_size),
                "reason": "critical-expired-archive-verified",
                "op": "delete_archive",
                "meta": {"st": st, "root": root, "source": source},
                "mtime_ns": st.st_mtime_ns,
            })
    archive_jobs.sort(key=lambda x: (x["mtime_ns"], x["path"]))
    old_archives.sort(key=lambda x: (x["mtime_ns"], x["path"]))
    plans.extend(old_archives)
    plans.extend(archive_jobs)


def _plan_backups(policy, roots, now, tier, actions, plans, summary):
    bcfg = policy.get("session_backups", {})
    root = roots["backups"]
    ok, why = _safe_root_for_scan(root)
    if not ok:
        if why == "missing":
            summary["missing_roots"] += 1
        else:
            summary["errors"] += 1
            _emit(SA_OUT, "error", data_class="session-backups", root=root,
                  error=why)
        return
    summary["roots_scanned"] += 1
    cfg = SB.Config(
        max_count=int(bcfg.get("max_count", 6)),
        max_age_hours=float(bcfg.get("max_age_hours", 24)),
        max_total_bytes=int(bcfg.get("max_total_bytes", 1 << 30)),
        warnings=[])
    p = SB.plan(root, cfg, now=now)
    gate = p["summary"].get("gate", "blocked")
    gate_reason = p["summary"].get("gate_reason", "unknown")
    planned = {r["path"]: r for r in p["planned"]}
    for rec in p["records"]:
        if rec["path"] in planned:
            detail = planned[rec["path"]].get("reason") or "candidate"
            if gate != "open":
                _add_item(plans, "session-backups", rec["path"], "skip", 0,
                          "gate-blocked:%s:would-delete-backup" % gate_reason,
                          mtime_ns=rec["mtime_ns"])
            elif not actions["trim_backups"]:
                _add_item(plans, "session-backups", rec["path"], "skip", 0,
                          "defer-tier-%s-would-delete-backup:%s"
                          % (tier, detail),
                          mtime_ns=rec["mtime_ns"])
            else:
                plans.append({
                    "data_class": "session-backups", "path": rec["path"],
                    "action": "delete-backup", "bytes": int(rec["size"]),
                    "reason": detail, "op": "delete_backup",
                    "meta": {"rec": rec, "real_root": p["real_root"]},
                    "mtime_ns": rec["mtime_ns"],
                })
        else:
            reason = rec.get("reason") or "keep"
            if rec.get("protected"):
                reason = "protected-newest-or-latest"
            _add_item(plans, "session-backups", rec["path"], "skip", 0,
                      reason, mtime_ns=rec["mtime_ns"])


def _git(repo, *args):
    try:
        return subprocess.run(
            ["git", "-C", repo] + list(args), stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, text=True, timeout=8,
            env=dict(os.environ, GIT_TERMINAL_PROMPT="0"), check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        return type("R", (), {"returncode": 127, "stdout": "",
                              "stderr": str(exc)})()


def _ref_exists(repo, ref):
    return _git(repo, "rev-parse", "--verify", "--quiet", ref).returncode == 0


def _is_ancestor(repo, head, ref):
    return _git(repo, "merge-base", "--is-ancestor", head, ref).returncode == 0


def _repo_pushed_or_merged(repo_path, head, branch, integration_refs):
    """Mirror internal/branchcleanup: verify ancestry, fail-closed on doubt."""
    if not repo_path or not os.path.isdir(repo_path):
        return False, "uncertain-repo-missing"
    if not head or not HEX_RE.match(str(head)):
        return False, "uncertain-head-invalid"
    if not _ref_exists(repo_path, "%s^{commit}" % head):
        return False, "uncertain-head-missing"
    for ref in integration_refs:
        if _ref_exists(repo_path, ref) and _is_ancestor(repo_path, head, ref):
            return True, "merged:%s" % ref
    branch = str(branch or "").strip()
    if branch and not branch.startswith("-") and ".." not in branch:
        remote_ref = "refs/remotes/origin/%s" % branch
        if _ref_exists(repo_path, remote_ref) \
                and _is_ancestor(repo_path, head, remote_ref):
            return True, "pushed:%s" % remote_ref
    res = _git(repo_path, "branch", "-r", "--contains", head)
    if res.returncode == 0 and res.stdout.strip():
        return True, "pushed:remote-contains"
    return False, "uncertain-not-pushed-or-merged"


def _snapshot_repos(doc):
    repos = doc.get("repos")
    if isinstance(repos, list) and repos:
        return repos, ""
    if isinstance(doc.get("root"), str) and isinstance(doc.get("head"), str):
        return [{"path": doc.get("root"), "head": doc.get("head"),
                 "branch": doc.get("branch", ""),
                 "dirty": bool(doc.get("dirty", False))}], ""
    return [], "uncertain-no-repo-metadata"


def _zstd_decompress(raw):
    """Decompress one zstd frame; None when no decoder exists here.

    Decoder order mirrors deploy/claude-transcript-sync.py capability
    probing: the zstandard module when installed, else the zstd CLI
    (``zstd -q -d -c``).  With neither, callers keep the file as
    uncertain-zstd-unavailable instead of guessing.  Raises ValueError on
    malformed input or output beyond the Go reader's 256MiB cap.
    """
    if _zstandard is not None:
        reader = _zstandard.ZstdDecompressor().stream_reader(
            io.BytesIO(raw))
        plain = reader.read(V3_OBJECT_MAX_PLAIN_BYTES + 1)
        if len(plain) > V3_OBJECT_MAX_PLAIN_BYTES:
            raise ValueError("zstd-output-too-large")
        return plain
    cli = shutil.which("zstd")
    if not cli:
        return None
    proc = subprocess.Popen([cli, "-q", "-d", "-c"],
                            stdin=subprocess.PIPE,
                            stdout=subprocess.PIPE,
                            stderr=subprocess.DEVNULL)

    def feed():
        try:
            proc.stdin.write(raw)
            proc.stdin.close()
        except (BrokenPipeError, OSError):
            pass

    writer = threading.Thread(target=feed, daemon=True)
    writer.start()
    killer = threading.Timer(60, proc.kill)
    killer.start()
    try:
        plain = proc.stdout.read(V3_OBJECT_MAX_PLAIN_BYTES + 1)
    finally:
        killer.cancel()
    if len(plain) > V3_OBJECT_MAX_PLAIN_BYTES:
        proc.kill()
        proc.wait()
        raise ValueError("zstd-output-too-large")
    proc.stdout.close()
    writer.join(timeout=30)
    if proc.wait(timeout=30) != 0:
        raise ValueError("zstd-cli-decompress-failed")
    return plain


def _v3_ref_hash(doc):
    """Ref hash when doc is a v3 dedup+zstd reference, else None.

    Same acceptance as Go parseSnapshotRef: v==3, enc=="zstd", ref is
    exactly 64 lowercase hex chars.  Anything else is treated as a plain
    snapshot doc (and will classify uncertain if it has no repos).
    """
    if not isinstance(doc, dict):
        return None
    if doc.get("v") != 3 or isinstance(doc.get("v"), bool):
        return None
    if doc.get("enc") != "zstd":
        return None
    ref = doc.get("ref")
    if not isinstance(ref, str) or not V3_REF_RE.match(ref):
        return None
    return ref


def _sanitize_hist_key(name):
    # Mirrors Go sanitizeTraceForPath.
    name = str(name or "").strip()
    if not name:
        return "unknown"
    return name.replace("/", "_").replace("\\", "_").replace(" ", "_")


def _hist_key(sid, trace):
    # Mirrors Go sessionSnapshotHistoryKey: sid dir wins, else trace.
    if sid:
        return _sanitize_hist_key(sid)
    return _sanitize_hist_key(trace or sid)


def _v3_ref_info_of_file(path):
    """(ref_hash, sid, trace) from a raw ref file, or None.

    Cheap parse without touching the object: used for refcounting and
    the history byte budget, where even an undecodable object's ref must
    still count as a surviving reference.
    """
    try:
        with open(path, "rb") as fh:
            doc = json.loads(fh.read())
    except Exception:
        return None
    ref = _v3_ref_hash(doc)
    if ref is None:
        return None
    sid = doc.get("sid") if isinstance(doc.get("sid"), str) else ""
    trace = doc.get("trace") if isinstance(doc.get("trace"), str) else ""
    return ref, sid, trace


def _ref_file_uncertain(path):
    """True when a .json history file might be a broken v3 ref.

    Unparseable JSON, a non-object, or v3-shaped-but-invalid fields mean
    we cannot prove which object (if any) it names, so objects in that
    session dir stay pinned.  A parseable plain snapshot is certain.
    """
    try:
        with open(path, "rb") as fh:
            doc = json.loads(fh.read())
    except Exception:
        return True
    if not isinstance(doc, dict):
        return True
    if _v3_ref_hash(doc) is not None:
        return False
    return doc.get("v") == 3 or doc.get("enc") == "zstd" \
        or "ref" in doc


_V3_OBJECT_DOC_CACHE = {}


def _read_v3_object_doc(path, ref):
    """Decode objects/<ref>.json.zst; (doc, why) like _read_session_git_doc.

    The payload hash must match the ref (Go canonicalSnapshotPayload is
    sha256 of the stored plain JSON): a mismatch means the object is not
    the snapshot the ref names, so it stays uncertain and is never
    classified for deletion through this ref.
    """
    try:
        st = os.lstat(path)
    except OSError:
        return None, "uncertain-v3-object-missing"
    if statmod.S_ISLNK(st.st_mode) or not statmod.S_ISREG(st.st_mode):
        return None, "uncertain-v3-object-missing"
    cache_key = (path, st.st_mtime_ns, st.st_size)
    cached = _V3_OBJECT_DOC_CACHE.get(cache_key)
    if cached is not None:
        return cached, ""
    try:
        with open(path, "rb") as fh:
            raw = fh.read()
        plain = _zstd_decompress(raw)
    except Exception as exc:
        return None, "uncertain-v3-object-malformed:%s" % exc
    if plain is None:
        return None, "uncertain-zstd-unavailable"
    if hashlib.sha256(plain).hexdigest() != ref:
        return None, "uncertain-v3-object-hash-mismatch"
    try:
        doc = json.loads(plain)
    except Exception as exc:
        return None, "uncertain-v3-object-malformed:%s" % exc
    if not isinstance(doc, dict):
        return None, "uncertain-v3-object-malformed:not-object"
    if len(_V3_OBJECT_DOC_CACHE) > 512:
        _V3_OBJECT_DOC_CACHE.clear()
    _V3_OBJECT_DOC_CACHE[cache_key] = doc
    return doc, ""


def _locate_v3_object(path, doc, ref):
    """Object path for a ref file, or None when absent.

    History refs sit beside objects/ in the session dir.  The root latest
    ref points into the session history dir (sid key, else trace key),
    exactly like Go latestControlPlaneSnapshot; the trace key and the
    latest filename stem are existence-checked fallbacks.
    """
    parent = os.path.dirname(path)
    candidates = [os.path.join(parent, "objects", ref + ".json.zst")]
    if not SNAPSHOT_NAME_RE.match(os.path.basename(path)):
        sid = doc.get("sid") if isinstance(doc.get("sid"), str) else ""
        trace = doc.get("trace") if isinstance(doc.get("trace"), str) \
            else ""
        keys = [_hist_key(sid, trace), _sanitize_hist_key(trace),
                os.path.basename(path)[:-5]]
        for key in keys:
            if key:
                candidates.append(os.path.join(
                    parent, key, "objects", ref + ".json.zst"))
    for cand in candidates:
        try:
            st = os.lstat(cand)
        except OSError:
            continue
        if statmod.S_ISREG(st.st_mode) and not statmod.S_ISLNK(st.st_mode):
            return cand
    return None


def _read_session_git_doc(path):
    try:
        with open(path, "rb") as fh:
            raw = fh.read()
        if path.endswith(".zst"):
            plain = _zstd_decompress(raw)
            if plain is None:
                return None, "uncertain-zstd-unavailable"
            raw = plain
        doc = json.loads(raw)
    except Exception as exc:
        return None, "uncertain-malformed-json:%s" % exc
    if not isinstance(doc, dict):
        return None, "uncertain-malformed-json:not-object"
    ref = _v3_ref_hash(doc)
    if ref is None:
        return doc, ""
    # v3 ref: classify through the decoded object with the same rules as
    # a plain snapshot.  The payload's at is zeroed for dedup, so the
    # ref's at/sid/trace overlay it (Go reader does the same for at).
    obj_path = _locate_v3_object(path, doc, ref)
    if obj_path is None:
        return None, "uncertain-v3-object-missing"
    odoc, why = _read_v3_object_doc(obj_path, ref)
    if why:
        return None, why
    merged = dict(odoc)
    for key in ("at", "sid", "trace"):
        if doc.get(key):
            merged[key] = doc[key]
    merged["_v3_ref"] = ref
    return merged, ""


def _snapshot_meta(doc):
    sid = doc.get("sid") if isinstance(doc.get("sid"), str) else ""
    trace = doc.get("trace") if isinstance(doc.get("trace"), str) else ""
    try:
        at = int(doc.get("at") or 0)
    except (TypeError, ValueError):
        at = 0
    return sid, trace, at


def _snapshot_age_hours(doc, st, now):
    """Conservative age: the younger of file mtime and the snapshot stamp."""
    age = max(0.0, (now - st.st_mtime) / 3600.0)
    if isinstance(doc, dict):
        try:
            at = float(doc.get("at") or 0)
        except (TypeError, ValueError):
            at = 0.0
        if at > 0:
            age = min(age, max(0.0, (now - at) / 3600.0))
    return age


def _snapshot_repo_problem(repo):
    """Reason a repo row is not provably clean/source-gone, or ''."""
    if not isinstance(repo, dict):
        return "uncertain-malformed-repo"
    if repo.get("dirty") is True:
        return "uncertain-dirty-worktree"
    path = repo.get("path")
    if not isinstance(path, str) or not path:
        return "uncertain-repo-path-missing"
    head = repo.get("head")
    if not isinstance(head, str) or not HEX_RE.match(head.strip()):
        return "uncertain-head-invalid"
    return ""


def _snapshot_source_gone(doc):
    """True when every recorded repo path is absent and every row is sane.

    Production shape: snapshots record executor isolation dirs such as
    /tmp/lane-* or /work/<lane>-*, which no longer exist on the control
    plane after the lease ends.  The snapshot itself is complete and clean;
    this is different from an unreadable/dirty worktree.  A missing repo path
    is only accepted when the row is clean and carries a well-formed head;
    otherwise the snapshot stays an uncertain recovery point.
    """
    if doc.get("dirty") is True:
        return False
    repos, why = _snapshot_repos(doc)
    if why or not repos:
        return False
    for repo in repos:
        if _snapshot_repo_problem(repo):
            return False
        if os.path.exists(repo["path"]):
            return False
    return True


def _classify_session_git_doc(doc, age_hours, cfg, integration_refs):
    if doc.get("dirty") is True:
        return "skip", "uncertain-dirty-worktree"
    repos, why = _snapshot_repos(doc)
    if why:
        return "skip", why
    missing = []
    for repo in repos:
        problem = _snapshot_repo_problem(repo)
        if problem:
            return "skip", problem
        path = repo["path"]
        if not os.path.isdir(path):
            missing.append(path)
            continue
        ok, detail = _repo_pushed_or_merged(
            path, repo.get("head"), repo.get("branch"), integration_refs)
        if not ok:
            return "skip", "%s:[%s]" % (detail, path)
    if age_hours < cfg["settled_after_hours"]:
        return "skip", "uncertain-not-settled:age=%.2fh<%gh" % (
            age_hours, cfg["settled_after_hours"])
    if missing:
        if len(missing) != len(repos):
            return "skip", "uncertain-partial-source-gone:[%s]" % (
                ",".join(missing[:3]))
        if not _snapshot_source_gone(doc):
            return "skip", "uncertain-source-gone"
        grace = float(cfg["source_gone_after_hours"])
        if age_hours < grace:
            return "skip", "uncertain-source-gone-grace:age=%.2fh<%gh" % (
                age_hours, grace)
        return "source-gone", "settled-source-gone:age=%.2fh>=%gh" % (
            age_hours, grace)
    return "candidate", "settled-clean-pushed-or-merged"


def _classify_session_git_file(path, now, cfg, integration_refs):
    st = os.lstat(path)
    age_hours = _snapshot_age_hours(None, st, now)
    doc, why = _read_session_git_doc(path)
    if why:
        return "skip", why, st, age_hours
    age_hours = _snapshot_age_hours(doc, st, now)
    state, reason = _classify_session_git_doc(
        doc, age_hours, cfg, integration_refs)
    return state, reason, st, age_hours


def _session_git_history_max_bytes(cfg):
    raw = cfg.get("history_max_bytes", DEFAULT_SESSION_GIT_HISTORY_MAX_BYTES)
    if isinstance(raw, bool):
        return DEFAULT_SESSION_GIT_HISTORY_MAX_BYTES
    try:
        val = int(raw)
    except (TypeError, ValueError):
        return DEFAULT_SESSION_GIT_HISTORY_MAX_BYTES
    if val < 0:
        return DEFAULT_SESSION_GIT_HISTORY_MAX_BYTES
    return val


def _session_git_limits(cfg):
    """Normalize every session-git policy key in one place.

    Callers (planner, classifier config, summary retention block) must all
    read policy through this function so a key has exactly one interpretation
    and one default.
    """
    cfg = cfg if isinstance(cfg, dict) else {}

    def number(key, default):
        raw = cfg.get(key, default)
        if isinstance(raw, bool):
            return float(default)
        try:
            return max(0.0, float(raw))
        except (TypeError, ValueError):
            return float(default)

    def integer(key, default, minimum=None):
        raw = cfg.get(key, default)
        if isinstance(raw, bool):
            val = int(default)
        else:
            try:
                val = int(raw)
            except (TypeError, ValueError):
                val = int(default)
        if minimum is not None and val < minimum:
            val = minimum
        return val

    refs = cfg.get("integration_refs")
    if not isinstance(refs, list) or not refs:
        refs = ["refs/remotes/origin/main", "refs/remotes/origin/beta",
                "refs/heads/main", "refs/heads/beta"]
    refs = [r for r in refs if isinstance(r, str) and r]
    if not refs:
        refs = ["refs/remotes/origin/main", "refs/remotes/origin/beta",
                "refs/heads/main", "refs/heads/beta"]
    return {
        "keep_per_session": integer("keep_per_session", 8, 0),
        "history_max_bytes": _session_git_history_max_bytes(cfg),
        "settled_after_hours": number("settled_after_hours", 3),
        "sidecar_settled_after_hours": number(
            "sidecar_settled_after_hours", 3),
        "latest_max_age_hours": number("latest_max_age_hours", 72),
        "source_gone_after_hours": number("source_gone_after_hours", 168),
        "source_gone_keep_per_session": integer(
            "source_gone_keep_per_session", 1, 1),
        "session_max_age_hours": number("session_max_age_hours", 720),
        "integration_refs": refs,
        # 全局 CAS loose orphan 删除默认关（只报不删）：显式 true 且
        # tier reclaim_session_git 开、过宽限期、引用零解析错误才候选。
        # 与 Go casSweepEnableCheck(retentionRecognizesV3=true) 对齐：
        # 本识别落地即 retention 认 v3，翻此开关/开 sweep 真删仍须
        # dry-run 孤儿清单核过（启用认领方动作，非默认）。
        "cas_delete_enabled": cfg.get("cas_delete_enabled") is True,
        "cas_orphan_grace_hours": number("cas_orphan_grace_hours", 24),
    }


def _codeg_session_gate(codeg, keys):
    """Return (active|terminal|unknown|no-db, evidence) for session keys.

    ACTIVE always wins.  This is evidence, not a merge decision: an unknown
    session still goes through the existing merged/pushed/uncertain-keep
    classifier, so a missing codeg row can never widen deletion.
    """
    if codeg is None:
        return "no-db", {}
    best = "no-db"
    hit = {}
    for key in keys:
        if not key:
            continue
        res = codeg.lookup(key)
        state = res.get("state") or "unknown"
        if state == "active":
            return "active", res
        if state == "terminal":
            best = "terminal"
            hit = hit or res
        elif state == "unknown" and best != "terminal":
            best = "unknown"
            hit = hit or res
    return best, hit


def _cas_ref_from_raw(raw):
    """v3 引用解析，镜像 Go parseSnapshotRef；非 v3 返回 None。"""
    try:
        doc = json.loads(raw)
    except Exception:
        return None
    if not isinstance(doc, dict):
        return None
    ref = doc.get("ref")
    if doc.get("v") != 3 or doc.get("enc") != "zstd" \
            or not isinstance(ref, str) or not CAS_REF_RE.match(ref):
        return None
    return ref


def _scan_cas_refs(root, session_names, latest_files):
    """live 集：root latest *.json + 各 session snapshot-*.json 的 v3 引用。

    疑似 v3（原文含 "v":3）解析失败、或引用文件读不到 => parse_errors
    计数，调用方 fail-closed 零删除（宁可不回收，不可误删他人引用）。
    本轮计划删除的引用文件仍计入 live：引用与对象同轮删会在引用删除
    失败/被 cap 时留下悬空引用，对象须等下一轮引用真消失后才成孤儿。
    """
    refs = set()
    parse_errors = 0

    def add(path):
        nonlocal parse_errors
        try:
            with open(path, "rb") as fh:
                raw = fh.read()
        except OSError:
            parse_errors += 1
            return
        ref = _cas_ref_from_raw(raw)
        if ref:
            refs.add(ref)
        elif b'"v":3' in raw or b'"v": 3' in raw:
            parse_errors += 1
        # 其余为 legacy 明文快照，无 CAS 引用。

    for _name, path, _st in latest_files:
        add(path)
    for name in session_names:
        sdir = os.path.join(root, name)
        try:
            names = sorted(os.listdir(sdir))
        except OSError:
            parse_errors += 1
            continue
        for fname in names:
            if fname.startswith("snapshot-") and fname.endswith(".json"):
                add(os.path.join(sdir, fname))
    return refs, parse_errors


def _plan_session_git_cas(root, session_names, latest_files, now, actions,
                          limits, plans, candidates, sg):
    """全局 CAS 识别与 orphan 计数/候选（§2.3，retention 认 v3）。

    loose orphan 候选三门齐才成立：policy cas_delete_enabled=true
    （默认关，只报不删）+ tier reclaim_session_git + mtime 过宽限期；
    引用/段索引任一解析错误整体零候选。pack 段内 orphan 只计数：
    压缩回收归 Go sweepSnapshotCAS，retention 删 .pack 会误杀段内
    live 对象，永不候选。候选复用 delete_session_git op（同 root/
    data_class/kind，apply 前 inode 复核不变）。
    """
    grace_hours = limits["cas_orphan_grace_hours"]
    delete_enabled = limits["cas_delete_enabled"]
    for key in ("cas_referenced", "cas_loose_live", "cas_loose_live_bytes",
                "cas_loose_orphan", "cas_loose_orphan_bytes",
                "cas_loose_orphan_young", "cas_pack_live",
                "cas_pack_live_bytes", "cas_pack_orphan",
                "cas_pack_orphan_bytes", "cas_parse_errors",
                "cas_unknown_files", "cas_candidates"):
        sg[key] = 0
    sg["cas_delete_enabled"] = delete_enabled
    sg["cas_orphan_grace_hours"] = grace_hours
    refs, parse_errors = _scan_cas_refs(root, session_names, latest_files)
    sg["cas_referenced"] = len(refs)

    objects_dir = os.path.join(root, CAS_OBJECTS_DIRNAME)
    if os.path.islink(objects_dir):
        parse_errors += 1
    elif os.path.isdir(objects_dir):
        try:
            entries = sorted(os.scandir(objects_dir), key=lambda e: e.name)
        except OSError:
            entries = []
            parse_errors += 1
        for entry in entries:
            if entry.name == "sweep-audit.jsonl":
                continue
            m = CAS_LOOSE_RE.match(entry.name)
            try:
                st = os.lstat(entry.path)
            except OSError:
                parse_errors += 1
                continue
            if not m or statmod.S_ISLNK(st.st_mode) \
                    or not statmod.S_ISREG(st.st_mode):
                sg["cas_unknown_files"] += 1
                continue
            ref = m.group(1)
            if ref in refs:
                sg["cas_loose_live"] += 1
                sg["cas_loose_live_bytes"] += int(st.st_size)
                continue
            sg["cas_loose_orphan"] += 1
            sg["cas_loose_orphan_bytes"] += int(st.st_size)
            age_hours = max(0.0, (now - st.st_mtime) / 3600.0)
            young = age_hours < grace_hours
            if young:
                sg["cas_loose_orphan_young"] += 1
            if parse_errors:
                _add_item(plans, "session-git", entry.path, "skip", 0,
                          "cas-ref-parse-failed:orphan-held",
                          mtime_ns=st.st_mtime_ns)
            elif young:
                _add_item(plans, "session-git", entry.path, "skip", 0,
                          "cas-orphan-young:age=%.2fh<grace%gh"
                          % (age_hours, grace_hours),
                          mtime_ns=st.st_mtime_ns)
            elif not delete_enabled:
                _add_item(plans, "session-git", entry.path, "skip", 0,
                          "cas-orphan-report-only:delete-disabled",
                          mtime_ns=st.st_mtime_ns)
            elif not actions["reclaim_session_git"]:
                _add_item(plans, "session-git", entry.path, "skip", 0,
                          "cas-orphan-report-only:tier-reclaim-off",
                          mtime_ns=st.st_mtime_ns)
            else:
                sg["cas_candidates"] += 1
                candidates.append({
                    "data_class": "session-git", "path": entry.path,
                    "action": "reclaim-session-git",
                    "bytes": int(st.st_size),
                    "reason": "cas-orphan:loose-unreferenced",
                    "op": "delete_session_git",
                    "meta": {"st": st}, "mtime_ns": st.st_mtime_ns,
                })

    packs_dir = os.path.join(root, CAS_PACKS_DIRNAME)
    if os.path.islink(packs_dir):
        parse_errors += 1
    elif os.path.isdir(packs_dir):
        try:
            names = sorted(os.listdir(packs_dir))
        except OSError:
            names = []
            parse_errors += 1
        idx_names = [n for n in names if n.endswith(".idx.json")]
        pack_names = {n for n in names if n.endswith(".pack")}
        indexed_packs = set()
        for name in idx_names:
            try:
                with open(os.path.join(packs_dir, name), "rb") as fh:
                    idx = json.loads(fh.read())
                pack_name = idx["pack"]
                idx_entries = idx["entries"]
                if not isinstance(pack_name, str) \
                        or os.path.basename(pack_name) != pack_name \
                        or pack_name not in pack_names \
                        or not isinstance(idx_entries, list):
                    raise ValueError("bad pack index shape")
                parsed = []
                for en in idx_entries:
                    ref = en["ref"]
                    stored = int(en["stored_bytes"])
                    if not isinstance(ref, str) \
                            or not CAS_REF_RE.match(ref) or stored < 0:
                        raise ValueError("bad pack index entry")
                    parsed.append((ref, stored))
            except Exception:
                parse_errors += 1
                continue
            indexed_packs.add(pack_name)
            for ref, stored in parsed:
                if ref in refs:
                    sg["cas_pack_live"] += 1
                    sg["cas_pack_live_bytes"] += stored
                else:
                    sg["cas_pack_orphan"] += 1
                    sg["cas_pack_orphan_bytes"] += stored
        sg["cas_unknown_files"] += len(pack_names - indexed_packs)
    sg["cas_parse_errors"] = parse_errors
    if parse_errors and sg["cas_candidates"]:
        # pack 索引错误在 loose 候选之后才发现：整体 fail-closed，
        # 已生成的 CAS 候选全部降级为 skip（零删除）。
        kept = []
        for cand in candidates:
            if str(cand.get("reason", "")).startswith("cas-orphan:"):
                _add_item(plans, "session-git", cand["path"], "skip", 0,
                          "cas-ref-parse-failed:orphan-held",
                          mtime_ns=cand["mtime_ns"])
            else:
                kept.append(cand)
        candidates[:] = kept
        sg["cas_candidates"] = 0


def _plan_session_git(policy, roots, now, tier, actions, plans, summary,
                      codeg=None):
    cfg = policy.get("session_git", {})
    limits = _session_git_limits(cfg)
    keep = limits["keep_per_session"]
    history_max_bytes = limits["history_max_bytes"]
    settled_hours = limits["settled_after_hours"]
    accel = _accel_hours(policy, tier, "session_git_settled_hours")
    if accel is not None:
        settled_hours = min(settled_hours, accel)
    sidecar_hours = limits["sidecar_settled_after_hours"]
    latest_hours = limits["latest_max_age_hours"]
    source_gone_keep = limits["source_gone_keep_per_session"]
    session_max_age_hours = limits["session_max_age_hours"]
    integration_refs = limits["integration_refs"]
    c = {
        "settled_after_hours": settled_hours,
        "source_gone_after_hours": limits["source_gone_after_hours"],
    }
    root = roots["session_git"]
    ok, why = _safe_root_for_scan(root)
    if not ok:
        if why == "missing":
            summary["missing_roots"] += 1
        else:
            summary["errors"] += 1
            _emit(SA_OUT, "error", data_class="session-git", root=root,
                  error=why)
        return
    summary["roots_scanned"] += 1
    sg = summary.setdefault("session_git", {})
    for key in ("files", "bytes", "protected_files", "protected_bytes",
                "candidate_files", "candidate_bytes", "deferred_files",
                "source_gone_files", "source_gone_bytes",
                "source_gone_candidate_files", "source_gone_candidate_bytes",
                "v3_object_files", "v3_object_bytes",
                "v3_object_candidate_files", "v3_object_candidate_bytes",
                "v3_orphan_object_candidate_files"):
        sg.setdefault(key, 0)
    sg.setdefault("skip_reasons", {})
    sg.update({
        "keep_per_session": keep,
        "history_max_bytes": history_max_bytes,
        "settled_after_hours": settled_hours,
        "sidecar_settled_after_hours": sidecar_hours,
        "latest_max_age_hours": latest_hours,
        "source_gone_after_hours": limits["source_gone_after_hours"],
        "source_gone_keep_per_session": source_gone_keep,
        "session_max_age_hours": session_max_age_hours,
    })

    def count_file(st, source_gone, protected, candidate):
        sg["files"] += 1
        sg["bytes"] += int(st.st_size)
        if source_gone:
            sg["source_gone_files"] += 1
            sg["source_gone_bytes"] += int(st.st_size)
        if protected:
            sg["protected_files"] += 1
            sg["protected_bytes"] += int(st.st_size)
        if candidate:
            sg["candidate_files"] += 1
            sg["candidate_bytes"] += int(st.st_size)
            if source_gone:
                sg["source_gone_candidate_files"] += 1
                sg["source_gone_candidate_bytes"] += int(st.st_size)

    def count_skip(reason):
        key = str(reason).split(":", 1)[0]
        sg["skip_reasons"][key] = sg["skip_reasons"].get(key, 0) + 1

    candidates = []
    try:
        entries = sorted(os.scandir(root), key=lambda e: e.name)
    except OSError as exc:
        summary["errors"] += 1
        _emit(SA_OUT, "error", data_class="session-git", root=root,
              error=str(exc))
        return

    sessions = {}
    session_objects = {}
    latest_files = []
    for entry in entries:
        try:
            if entry.is_symlink():
                continue
            if entry.name in (CAS_OBJECTS_DIRNAME, CAS_PACKS_DIRNAME) \
                    and entry.is_dir(follow_symlinks=False):
                # 全局 CAS 目录不是 session，见 _plan_session_git_cas。
                continue
            if entry.is_dir(follow_symlinks=False):
                try:
                    names = sorted(os.listdir(entry.path))
                except OSError:
                    continue
                hist_entries = []
                for name in names:
                    if not SNAPSHOT_NAME_RE.match(name):
                        continue
                    path = os.path.join(entry.path, name)
                    try:
                        st = os.lstat(path)
                    except OSError:
                        continue
                    if statmod.S_ISLNK(st.st_mode) \
                            or not statmod.S_ISREG(st.st_mode):
                        continue
                    hist_entries.append((name, path, st))
                sessions[entry.name] = hist_entries
                # v3 payload objects: <sid>/objects/<sha256>.json.zst.
                # Only well-formed object names enter the scan; anything
                # else in objects/ is unknown and left untouched.
                objects = {}
                objects_dir = os.path.join(entry.path, "objects")
                try:
                    odst = os.lstat(objects_dir)
                    if statmod.S_ISDIR(odst.st_mode) \
                            and not statmod.S_ISLNK(odst.st_mode):
                        for oname in sorted(os.listdir(objects_dir)):
                            m = V3_OBJECT_NAME_RE.match(oname)
                            if not m:
                                continue
                            opath = os.path.join(objects_dir, oname)
                            try:
                                ost = os.lstat(opath)
                            except OSError:
                                continue
                            if statmod.S_ISLNK(ost.st_mode) \
                                    or not statmod.S_ISREG(ost.st_mode):
                                continue
                            objects[m.group(1)] = (opath, ost)
                except OSError:
                    pass
                session_objects[entry.name] = objects
            elif entry.is_file(follow_symlinks=False) \
                    and entry.name.endswith(".json") \
                    and not entry.name.startswith("."):
                latest_files.append((entry.name, entry.path,
                                     os.lstat(entry.path)))
        except OSError:
            continue

    # Root latest files are rewritten every sync cycle; a fresh one marks
    # the session in-flight even when its history dir was not touched.
    recent_keys = set()
    # v3 latest references pin their object for this round: latest and its
    # object are never deleted together (if the latest sidecar itself is
    # reclaimed as redundant/orphan, the object becomes an orphan and is
    # judged on its own next round).  A latest ref without sid/trace
    # cannot be attributed to one session dir, so it pins that hash in
    # every dir (uncertain => keep).
    latest_refs_by_dir = {}
    latest_refs_global = set()
    for name, path, st in latest_files:
        info = _v3_ref_info_of_file(path)
        if info is not None:
            ref, sid, trace = info
            if sid or trace:
                latest_refs_by_dir.setdefault(
                    _hist_key(sid, trace), set()).add(ref)
            else:
                latest_refs_global.add(ref)
        if (now - st.st_mtime) / 3600.0 >= settled_hours:
            continue
        doc, _ = _read_session_git_doc(path)
        if doc is None:
            # Fresh v3 latest whose object is missing/undecodable still
            # proves a live writer for its session.
            if info is not None:
                for key in (info[1], info[2], name[:-5]):
                    if key:
                        recent_keys.add(key)
            continue
        sid, trace, _ = _snapshot_meta(doc)
        for key in (sid, trace, name[:-5]):
            if key:
                recent_keys.add(key)

    for name, hist_entries in sorted(sessions.items()):
        objects = session_objects.get(name) or {}
        if not hist_entries and not objects:
            continue
        session_dir = os.path.join(root, name)
        # Raw v3 ref hash per history entry (None for plain/.zst history):
        # drives the byte budget and object refcounting without decoding.
        ref_hash_by_name = {}
        uncertain_ref_present = False
        for n, path, _st in hist_entries:
            info = _v3_ref_info_of_file(path)
            ref_hash_by_name[n] = info[0] if info else None
            if info is None and not n.endswith(".zst") \
                    and _ref_file_uncertain(path):
                uncertain_ref_present = True
        if hist_entries:
            newest_name, newest_path, newest_st = hist_entries[-1]
            newest_doc, newest_why = _read_session_git_doc(newest_path)
            newest_age_h = _snapshot_age_hours(
                None if newest_why else newest_doc, newest_st, now)
        else:
            # Objects without any history ref: no newest recovery point
            # in this dir; orphans are judged below, latest/active still
            # pin them.
            newest_name, newest_doc, newest_why = "", None, ""
            newest_age_h = float("inf")
        newest_sid, newest_trace, _ = _snapshot_meta(newest_doc or {})
        gate_state, gate = _codeg_session_gate(
            codeg, [newest_sid, newest_trace, name])
        inflight = ""
        if gate_state == "active":
            inflight = "active:codeg=%s" % (gate.get("raw") or "in-flight")
        elif hist_entries and newest_age_h < settled_hours:
            inflight = "keep-inflight-session:newest-age=%.2fh<%gh" % (
                newest_age_h, settled_hours)
        elif name in recent_keys:
            inflight = "keep-inflight-session:latest-writer-recent"
        elif newest_why:
            inflight = "keep-inflight-session:newest-%s" % newest_why
        elif newest_doc is not None and newest_doc.get("dirty") is True:
            inflight = "keep-inflight-session:dirty"
        expired = (not inflight and bool(hist_entries)
                   and newest_age_h >= session_max_age_hours)
        source_gone = (newest_doc is not None
                       and _snapshot_source_gone(newest_doc))
        protected = set()
        if inflight:
            protected = {n for n, _, _ in hist_entries}
        elif source_gone:
            for n, _, _ in hist_entries[-source_gone_keep:]:
                protected.add(n)
        elif expired:
            # Expiry may shorten history but never removes the newest
            # recovery point: one snapshot per session always survives.
            protected.add(newest_name)
        else:
            # keep_per_session=0 means no count cap (0=unlimited); the byte
            # budget still applies, and 0 history_max_bytes means unlimited.
            # A v3 ref's marginal cost includes its object bytes (counted
            # once when several kept refs dedup to the same object), so
            # history_max_bytes bounds real on-disk history, not ref files.
            kept = 0
            kept_bytes = 0
            counted_objects = set()
            for n, _, st in reversed(hist_entries):
                if keep > 0 and kept >= keep:
                    break
                cost = int(st.st_size)
                ref = ref_hash_by_name.get(n)
                if ref and ref not in counted_objects \
                        and ref in objects:
                    cost += int(objects[ref][1].st_size)
                if kept > 0 and history_max_bytes > 0 \
                        and kept_bytes + cost > history_max_bytes:
                    break
                protected.add(n)
                kept += 1
                kept_bytes += cost
                if ref:
                    counted_objects.add(ref)
        if hist_entries and not protected:
            # keep_per_session=0 disables the count cap, not the recovery
            # point: the newest snapshot always survives.
            protected.add(newest_name)
        reclaimable_ref_names = set()
        for n, path, st in hist_entries:
            if n in protected:
                if inflight:
                    reason = inflight
                elif source_gone:
                    reason = "keep-newest-source-gone:%d" % source_gone_keep
                elif expired:
                    reason = "keep-newest-expired-session"
                else:
                    reason = "keep-newest-per-session:%d" % keep
                count_file(st, source_gone, True, False)
                _add_item(plans, "session-git", path, "skip", 0, reason,
                          mtime_ns=st.st_mtime_ns)
                continue
            state, reason, st, _ = _classify_session_git_file(
                path, now, c, integration_refs)
            mtime_ns = st.st_mtime_ns
            file_source_gone = (state == "source-gone"
                                or reason.startswith("uncertain-source-gone"))
            if state in ("candidate", "source-gone"):
                reclaimable_ref_names.add(n)
                count_file(st, file_source_gone, False, True)
                if actions["reclaim_session_git"]:
                    candidates.append({
                        "data_class": "session-git", "path": path,
                        "action": "reclaim-session-git",
                        "bytes": int(st.st_size), "reason": reason,
                        "op": "delete_session_git",
                        "meta": {"st": st}, "mtime_ns": mtime_ns,
                    })
                else:
                    sg["deferred_files"] += 1
                    _add_item(plans, "session-git", path, "skip", 0,
                              "defer-tier-%s-would-reclaim-session-git"
                              % tier, mtime_ns=mtime_ns)
            else:
                count_file(st, file_source_gone, False, False)
                count_skip(reason)
                _add_item(plans, "session-git", path, "skip", 0,
                          reason, mtime_ns=mtime_ns)

        # v3 objects: an object is reclaimable only when every history
        # ref naming it is itself reclaimable this round and no root
        # latest pins it.  Orphans (no ref at all) are decoded and run
        # through the same settled/clean/source-gone classifier as a
        # plain snapshot, with age from the object mtime (payload at=0).
        # Apply re-validates the refcount, so cap truncation or a fresh
        # dedup-hit ref can never leave a dangling reference.
        refs_by_hash = {}
        for n, _path, _st in hist_entries:
            ref = ref_hash_by_name.get(n)
            if ref:
                refs_by_hash.setdefault(ref, []).append(n)
        latest_pinned = latest_refs_by_dir.get(name, set()) \
            | latest_refs_global
        for ref in sorted(objects):
            opath, ost = objects[ref]
            sg["v3_object_files"] += 1
            sg["v3_object_bytes"] += int(ost.st_size)
            referencing = refs_by_hash.get(ref, [])
            surviving = [n for n in referencing
                         if n not in reclaimable_ref_names]
            orphan = not referencing and ref not in latest_pinned
            if inflight:
                count_file(ost, source_gone, True, False)
                _add_item(plans, "session-git", opath, "skip", 0, inflight,
                          mtime_ns=ost.st_mtime_ns)
                continue
            if uncertain_ref_present:
                count_file(ost, source_gone, True, False)
                _add_item(plans, "session-git", opath, "skip", 0,
                          "keep-v3-object-uncertain-ref-present",
                          mtime_ns=ost.st_mtime_ns)
                continue
            if surviving or ref in latest_pinned:
                count_file(ost, source_gone, True, False)
                _add_item(
                    plans, "session-git", opath, "skip", 0,
                    "keep-v3-object-referenced:refs=%d:latest=%s" % (
                        len(surviving),
                        "yes" if ref in latest_pinned else "no"),
                    mtime_ns=ost.st_mtime_ns)
                continue
            obj_age_h = max(0.0, (now - ost.st_mtime) / 3600.0)
            if orphan:
                odoc, owhy = _read_v3_object_doc(opath, ref)
                if owhy:
                    count_file(ost, False, False, False)
                    count_skip(owhy)
                    _add_item(plans, "session-git", opath, "skip", 0, owhy,
                              mtime_ns=ost.st_mtime_ns)
                    continue
                state, reason = _classify_session_git_doc(
                    odoc, obj_age_h, c, integration_refs)
                if state not in ("candidate", "source-gone"):
                    count_file(
                        ost, reason.startswith("uncertain-source-gone"),
                        False, False)
                    count_skip(reason)
                    _add_item(plans, "session-git", opath, "skip", 0,
                              reason, mtime_ns=ost.st_mtime_ns)
                    continue
                reason = "settled-orphan-v3-object:%s" % reason
                obj_source_gone = state == "source-gone"
            else:
                if obj_age_h < settled_hours:
                    reason = ("keep-v3-object-recent:age=%.2fh<%gh"
                              % (obj_age_h, settled_hours))
                    count_file(ost, source_gone, False, False)
                    count_skip(reason)
                    _add_item(plans, "session-git", opath, "skip", 0,
                              reason, mtime_ns=ost.st_mtime_ns)
                    continue
                reason = "settled-v3-object-refcount-zero:refs=%d" % (
                    len(referencing),)
                obj_source_gone = source_gone
            count_file(ost, obj_source_gone, False, True)
            sg["v3_object_candidate_files"] += 1
            sg["v3_object_candidate_bytes"] += int(ost.st_size)
            if orphan:
                sg["v3_orphan_object_candidate_files"] += 1
            if actions["reclaim_session_git"]:
                candidates.append({
                    "data_class": "session-git", "path": opath,
                    "action": "reclaim-session-git",
                    "bytes": int(ost.st_size), "reason": reason,
                    "op": "delete_session_git",
                    "meta": {"st": ost, "v3_object_ref": ref,
                             "session_dir": session_dir},
                    "mtime_ns": ost.st_mtime_ns,
                })
            else:
                sg["deferred_files"] += 1
                _add_item(plans, "session-git", opath, "skip", 0,
                          "defer-tier-%s-would-reclaim-session-git" % tier,
                          mtime_ns=ost.st_mtime_ns)

    for name, path, st in latest_files:
        age_hours = _snapshot_age_hours(None, st, now)
        doc, why = _read_session_git_doc(path)
        sid, trace, at = _snapshot_meta(doc or {})
        gate_state, gate = _codeg_session_gate(
            codeg, [sid, trace, name[:-5]])
        if gate_state == "active":
            count_file(st, False, True, False)
            _add_item(plans, "session-git", path, "skip", 0,
                      "active:codeg=%s" % (gate.get("raw") or "in-flight"),
                      mtime_ns=st.st_mtime_ns)
            continue
        if age_hours < min(latest_hours, sidecar_hours):
            count_file(st, False, True, False)
            _add_item(plans, "session-git", path, "skip", 0,
                      "keep-latest:age=%.2fh<%gh"
                      % (age_hours, min(latest_hours, sidecar_hours)),
                      mtime_ns=st.st_mtime_ns)
            continue
        if why:
            count_file(st, False, False, False)
            count_skip(why)
            _add_item(plans, "session-git", path, "skip", 0, why,
                      mtime_ns=st.st_mtime_ns)
            continue
        age_hours = _snapshot_age_hours(doc, st, now)
        if doc.get("dirty") is True:
            count_file(st, False, False, False)
            count_skip("uncertain-dirty-worktree")
            _add_item(plans, "session-git", path, "skip", 0,
                      "uncertain-dirty-worktree", mtime_ns=st.st_mtime_ns)
            continue
        sid, trace, at = _snapshot_meta(doc)
        hist_entries = (sessions.get(sid) or sessions.get(trace)
                        or sessions.get(name[:-5]) or [])
        redundant = False
        if hist_entries:
            newest_doc, newest_why = _read_session_git_doc(
                hist_entries[-1][1])
            if newest_why or newest_doc is None \
                    or newest_doc.get("dirty") is True:
                count_file(st, False, True, False)
                _add_item(plans, "session-git", path, "skip", 0,
                          "keep-latest-session:newest-uncertain",
                          mtime_ns=st.st_mtime_ns)
                continue
            _, _, newest_at = _snapshot_meta(newest_doc)
            if at > 0 and newest_at > 0:
                redundant = newest_at >= at
            else:
                # Legacy snapshots may omit "at": compare mtimes instead.
                redundant = hist_entries[-1][2].st_mtime >= st.st_mtime
            if not redundant:
                # The root latest is newer than history: it is the recovery
                # point, so age alone never makes it a deletion candidate.
                count_file(st, _snapshot_source_gone(doc), True, False)
                _add_item(plans, "session-git", path, "skip", 0,
                          "keep-latest-session:newest-recovery-point",
                          mtime_ns=st.st_mtime_ns)
                continue
        else:
            matching_dir = (sessions.get(sid) is not None
                            or sessions.get(trace) is not None
                            or sessions.get(name[:-5]) is not None)
            if matching_dir:
                count_file(st, False, True, False)
                _add_item(plans, "session-git", path, "skip", 0,
                          "keep-latest-session:history-dir-present",
                          mtime_ns=st.st_mtime_ns)
                continue
            if age_hours < sidecar_hours:
                count_file(st, _snapshot_source_gone(doc), True, False)
                _add_item(plans, "session-git", path, "skip", 0,
                          "keep-latest-orphan:age=%.2fh<%gh"
                          % (age_hours, sidecar_hours),
                          mtime_ns=st.st_mtime_ns)
                continue
            state, reason, st2, _ = _classify_session_git_file(
                path, now, c, integration_refs)
            if state not in ("candidate", "source-gone"):
                count_file(st, False, False, False)
                _add_item(plans, "session-git", path, "skip", 0, reason,
                          mtime_ns=st.st_mtime_ns)
                continue
            # A sidecar is a pointer: repo commits are the recovery payload.
            # Settled orphan metadata is reclaimable; ACTIVE DB still blocks.
            count_file(st, False, False, True)
            reason = "%s:orphan-sidecar:db=%s" % (reason, gate_state)
            if actions["reclaim_session_git"]:
                candidates.append({
                    "data_class": "session-git", "path": path,
                    "action": "reclaim-session-git",
                    "bytes": int(st.st_size), "reason": reason,
                    "op": "delete_session_git",
                    "meta": {"st": st}, "mtime_ns": st.st_mtime_ns,
                })
            else:
                sg["deferred_files"] += 1
                _add_item(plans, "session-git", path, "skip", 0,
                          "defer-tier-%s-would-reclaim-session-git" % tier,
                          mtime_ns=st.st_mtime_ns)
            continue
        state, reason, st, _ = _classify_session_git_file(
            path, now, c, integration_refs)
        file_source_gone = state == "source-gone"
        if state in ("candidate", "source-gone"):
            count_file(st, file_source_gone, False, True)
            if redundant:
                reason = "%s:latest-redundant-history-newer" % reason
            if actions["reclaim_session_git"]:
                candidates.append({
                    "data_class": "session-git", "path": path,
                    "action": "reclaim-session-git",
                    "bytes": int(st.st_size), "reason": reason,
                    "op": "delete_session_git",
                    "meta": {"st": st}, "mtime_ns": st.st_mtime_ns,
                })
            else:
                sg["deferred_files"] += 1
                _add_item(plans, "session-git", path, "skip", 0,
                          "defer-tier-%s-would-reclaim-session-git"
                          % tier, mtime_ns=st.st_mtime_ns)
        else:
            count_file(st, file_source_gone, False, False)
            count_skip(reason)
            _add_item(plans, "session-git", path, "skip", 0, reason,
                      mtime_ns=st.st_mtime_ns)

    _plan_session_git_cas(root, sorted(sessions.keys()), latest_files,
                          now, actions, limits, plans, candidates, sg)
    # v3 objects after refs: apply deletes refs first, then the object
    # refcount re-validation can prove nothing surviving names it.
    candidates.sort(key=lambda x: (
        1 if (x.get("meta") or {}).get("v3_object_ref") else 0,
        x["mtime_ns"], x["path"]))
    plans.extend(candidates)


def _claude_tail_state(path):
    """Tail settle for claude project transcripts; unknown => unsettled."""
    try:
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            size = fh.tell()
            fh.seek(max(0, size - SA.TAIL_WINDOW))
            text = fh.read().decode("utf-8", "replace")
    except OSError as exc:
        return {"settled": False, "reason": "tail-read-error:%s" % exc,
                "last_kind": ""}
    lines = [ln for ln in text.splitlines() if ln.strip()]
    if not lines:
        return {"settled": False, "reason": "tail-empty", "last_kind": ""}
    last = None
    last_kind = ""
    for raw in reversed(lines):
        try:
            rec = json.loads(raw)
        except ValueError:
            return {"settled": False, "reason": "tail-partial",
                    "last_kind": last_kind}
        if not isinstance(rec, dict):
            continue
        kind = str(rec.get("type") or "")
        if kind in ("summary", "file-history-snapshot", "queue-operation"):
            continue
        last = rec
        last_kind = kind
        break
    if last is None:
        return {"settled": False, "reason": "tail-metadata-only",
                "last_kind": ""}
    if last_kind == "assistant":
        stop = str((last.get("message") or {}).get("stop_reason") or "")
        if stop in ("end_turn", "stop_sequence"):
            return {"settled": True, "reason": "claude-assistant:%s" % stop,
                    "last_kind": "assistant:%s" % stop}
        return {"settled": False, "reason": "claude-assistant:%s"
                % (stop or "tool-or-unknown"),
                "last_kind": "assistant:%s" % (stop or "?")}
    if last_kind == "user":
        return {"settled": False, "reason": "claude-user-tail",
                "last_kind": "user"}
    return {"settled": False, "reason": "claude-tail:%s" % last_kind,
            "last_kind": last_kind}


def _plan_claude_projects(policy, roots, now, tier, actions, plans, summary):
    cfg = policy.get("claude_projects", {})
    root = roots["claude_projects"]
    ok, why = _safe_root_for_scan(root)
    if not ok:
        if why == "missing":
            # Optional unified source: absence is reported by the manifest
            # (present=false), not counted against the legacy root budget.
            _emit(SA_OUT, "source_missing", data_class="claude-projects",
                  root=root)
        else:
            summary["errors"] += 1
            _emit(SA_OUT, "error", data_class="claude-projects", root=root,
                  error=why)
        return
    summary["roots_scanned"] += 1
    recent_h = float(cfg.get("recent_guard_hours", 24))
    archive_after_h = float(cfg.get("archive_after_hours", 24))
    retention_days = float(cfg.get("archive_retention_days", 90))
    window = max(recent_h, archive_after_h)
    for path in _walk_regular(root, ".jsonl"):
        try:
            st = os.lstat(path)
        except OSError:
            continue
        age_h = (now - st.st_mtime) / 3600.0
        tail = _claude_tail_state(path)
        if age_h < window:
            _add_item(plans, "claude-projects", path, "skip", 0,
                      "in-flight-recent-mtime:age=%.2fh<%gh" % (age_h, window),
                      mtime_ns=st.st_mtime_ns)
            continue
        if not tail["settled"]:
            _add_item(plans, "claude-projects", path, "skip", 0,
                      "skip-inflight:%s" % tail["reason"],
                      mtime_ns=st.st_mtime_ns)
            continue
        try:
            gz_size = SA.measure_gzip_size(path, st.st_mtime)
            snap = SA.snapshot(path)
        except Exception as exc:
            _add_item(plans, "claude-projects", path, "skip", 0,
                      "measure-error:%s" % exc, mtime_ns=st.st_mtime_ns)
            continue
        if actions["transcripts_archive"]:
            plans.append({
                "data_class": "claude-projects", "path": path,
                "action": "archive-claude", "bytes": int(st.st_size - gz_size),
                "file_bytes": int(st.st_size),
                "reason": "settled-expired-archive:%s" % tail["reason"],
                "op": "claude_archive",
                "meta": {"source": "claude", "root": root, "snap": snap,
                         "st": st, "tail": tail},
                "mtime_ns": st.st_mtime_ns})
        else:
            _add_item(plans, "claude-projects", path, "skip", 0,
                      "defer-tier-%s-archive-disabled" % tier,
                      mtime_ns=st.st_mtime_ns)
    for path in _walk_regular(root, ".jsonl.gz"):
        try:
            st = os.lstat(path)
        except OSError:
            continue
        age_days = (now - st.st_mtime) / 86400.0
        if age_days < retention_days:
            _add_item(plans, "claude-projects", path, "skip", 0,
                      "archive-retention-not-expired:%.2fd<%gd"
                      % (age_days, retention_days), mtime_ns=st.st_mtime_ns)
            continue
        if not actions["delete_expired_archives"]:
            _add_item(plans, "claude-projects", path, "skip", 0,
                      "defer-tier-%s-delete-expired-archives" % tier,
                      mtime_ns=st.st_mtime_ns)
            continue
        plans.append({
            "data_class": "claude-projects", "path": path,
            "action": "delete-expired-archive", "bytes": int(st.st_size),
            "file_bytes": int(st.st_size),
            "reason": "critical-expired-claude-archive",
            "op": "delete_archive", "meta": {"st": st},
            "mtime_ns": st.st_mtime_ns})


def _executor_telemetry_patterns(cfg):
    """Compiled rotated-segment name patterns; invalid regex => no match.

    Fail-closed: a broken policy pattern must never widen deletion, so an
    uncompilable pattern is dropped (and if none survive, nothing is a
    candidate) rather than falling back to a substring match.
    """
    raw = cfg.get("segment_patterns") if isinstance(cfg, dict) else None
    if not isinstance(raw, list) or not raw:
        raw = [r"^executor-telemetry\.[0-9]+\.jsonl(\.gz)?$",
               r"^executor-telemetry\.jsonl\.[0-9]+(\.gz)?$",
               r"^executor-telemetry\.jsonl-[0-9]{8}([-.][0-9]+)?(\.gz)?$"]
    pats = []
    for pat in raw:
        if not isinstance(pat, str) or not pat:
            continue
        try:
            pats.append(re.compile(pat))
        except re.error:
            continue
    return pats


def _plan_executor_telemetry(policy, roots, now, tier, actions, plans,
                             summary):
    """Cap executor-telemetry segments under the colab-lab state root.

    The active segment (policy executor_telemetry.active_file) is never a
    candidate: the colab-lab writer appends to it.  Rotated segments are
    matched by exact name patterns only (non-recursive; the root holds
    unrelated colab-lab state), ordered oldest-first by mtime -- segment
    index order is not a safe common order (rotation.go indices grow with
    age, logrotate indices shrink with age).  A segment younger than
    settle_minutes is in-flight and kept.  Oldest settled segments are
    planned for deletion until both keep_segments (newest rotated kept)
    and max_total_bytes (active + rotated apparent bytes) hold; 0 means
    unlimited for either.  The byte cap may trim into the keep window
    down to the newest settled segment, but never deletes the active
    segment, an unsettled segment, or that newest settled segment;
    residual over-cap is reported, not forced.  Runs at every tier like
    the other unified cap classes (audit_log/db_baks): it enforces a
    configured cap, it is not watermark-driven reclamation.
    """
    cfg = policy.get("executor_telemetry", {}) if isinstance(policy, dict) \
        else {}
    if not isinstance(cfg, dict):
        cfg = {}
    root = (roots or {}).get("executor_telemetry") or _expand(
        cfg.get("root", "~/.local/state/colab-lab"))
    active_name = str(cfg.get("active_file") or "executor-telemetry.jsonl")
    keep = RU.limit_value(cfg.get("keep_segments"), 5)
    max_total = RU.limit_value(cfg.get("max_total_bytes"), 60 << 20)
    try:
        settle_min = float(cfg.get("settle_minutes", 10))
    except (TypeError, ValueError):
        settle_min = 10.0
    tel = {"present": False, "root": root, "segments": 0,
           "active_bytes": 0, "total_bytes": 0, "planned_delete": 0,
           "planned_bytes": 0, "keep_segments": keep,
           "max_total_bytes": max_total, "over_cap_bytes_after_plan": 0}
    summary["executor_telemetry"] = tel
    ok, why = _safe_root_for_scan(root)
    if not ok:
        # Optional unified source (cf. claude-projects): absence is
        # reported via summary.executor_telemetry.present=false, not
        # counted against the legacy missing-root budget; an unsafe root
        # is an error and plans nothing.
        if why != "missing":
            summary["errors"] += 1
            tel["error"] = why
        return
    tel["present"] = True
    summary["roots_scanned"] += 1
    pats = _executor_telemetry_patterns(cfg)
    active = None
    segments = []
    try:
        entries = sorted(os.scandir(root), key=lambda e: e.name)
    except OSError as exc:
        summary["errors"] += 1
        tel["error"] = "scandir:%s" % exc
        return
    for entry in entries:
        if entry.name != active_name and not any(
                p.match(entry.name) for p in pats):
            continue
        try:
            if entry.is_symlink():
                continue
            st = entry.stat(follow_symlinks=False)
        except OSError:
            continue
        if not statmod.S_ISREG(st.st_mode):
            continue
        row = {"path": entry.path, "name": entry.name, "st": st,
               "bytes": int(st.st_size), "mtime_ns": st.st_mtime_ns,
               "age_min": max(0.0, (now - st.st_mtime) / 60.0)}
        if entry.name == active_name:
            active = row
        else:
            segments.append(row)
    segments.sort(key=lambda r: (r["mtime_ns"], r["name"]))
    tel["segments"] = len(segments)
    tel["active_bytes"] = active["bytes"] if active else 0
    tel["total_bytes"] = tel["active_bytes"] + sum(
        r["bytes"] for r in segments)
    if active is not None:
        _add_item(plans, "executor-telemetry", active["path"], "skip", 0,
                  "active-segment-never-deleted:bytes=%d" % active["bytes"],
                  mtime_ns=active["mtime_ns"])
    # Deletion floor: newest settled segment always survives; unsettled
    # segments are in-flight wherever they sit in the order.
    settled = [r for r in segments if r["age_min"] >= settle_min]
    floor_path = settled[-1]["path"] if settled else None
    remaining_count = len(segments)
    remaining_bytes = tel["total_bytes"]
    for row in segments:  # oldest first
        over_count = keep is not None and remaining_count > keep
        over_bytes = max_total is not None and remaining_bytes > max_total
        if not over_count and not over_bytes:
            _add_item(plans, "executor-telemetry", row["path"], "skip", 0,
                      "within-limits:keep_segments=%s,max_total_bytes=%s"
                      % (keep, max_total), mtime_ns=row["mtime_ns"])
            continue
        if row["age_min"] < settle_min:
            _add_item(plans, "executor-telemetry", row["path"], "skip", 0,
                      "in-flight-recent-mtime:%.1fmin<%gmin"
                      % (row["age_min"], settle_min),
                      mtime_ns=row["mtime_ns"])
            continue
        if row["path"] == floor_path:
            _add_item(plans, "executor-telemetry", row["path"], "skip", 0,
                      "keep-newest-settled-segment",
                      mtime_ns=row["mtime_ns"])
            continue
        plans.append({
            "data_class": "executor-telemetry", "path": row["path"],
            "action": "delete-executor-telemetry-segment",
            "bytes": row["bytes"], "file_bytes": row["bytes"],
            "reason": "segment-cap:count=%d>keep=%s or total=%d>max=%s"
                      % (remaining_count, keep, remaining_bytes, max_total),
            "op": "delete_executor_telemetry_segment",
            "meta": {"st": row["st"], "root": root,
                     "active_file": active_name,
                     "segment_patterns": cfg.get("segment_patterns")},
            "mtime_ns": row["mtime_ns"]})
        remaining_count -= 1
        remaining_bytes -= row["bytes"]
        tel["planned_delete"] += 1
        tel["planned_bytes"] += row["bytes"]
    if max_total is not None and remaining_bytes > max_total:
        tel["over_cap_bytes_after_plan"] = remaining_bytes - max_total


def _plan_unified_sources(policy, roots, now, tier, actions, plans, summary):
    """Plan the sources formerly owned by the seven hand cron scripts."""
    def add(data_class, path, action, reclaim, reason, mtime_ns=0):
        _add_item(plans, data_class, path, action, reclaim, reason,
                  mtime_ns=mtime_ns)

    _plan_claude_projects(policy, roots, now, tier, actions, plans, summary)
    _plan_executor_telemetry(policy, roots, now, tier, actions, plans,
                             summary)
    acfg = policy.get("audit_log", {})
    RU.plan_audit_log(roots["audit_log"], acfg.get("files") or ["audit.log"],
                      now, acfg, add, plans)
    dbk_cfg = dict(policy.get("db_baks", {}) or {})
    # codeg-specific escape hatch, on top of the global
    # BRIDGE_DISK_RETENTION_DISABLED halt: stops codeg-family deletions
    # only, legacy families keep their existing semantics.
    codeg_disable_env = str(dbk_cfg.get("codeg_disable_env")
                            or "BRIDGE_CODEG_DB_BAK_RETENTION_DISABLED")
    if _truthy(os.environ.get(codeg_disable_env)):
        dbk_cfg["codeg_enabled"] = False
    bak_roots = []
    for bak_root in (roots["db_baks"], roots.get("codeg_db_baks")):
        if bak_root and os.path.realpath(bak_root) not in [
                os.path.realpath(r) for r in bak_roots]:
            bak_roots.append(bak_root)
    protected = [roots["bridge_db"]]
    for bak_root in bak_roots:
        for live_name in RU.CODEG_LIVE_NAMES:
            protected.append(os.path.join(bak_root, live_name))
    for bak_root in bak_roots:
        RU.plan_db_baks(bak_root, now, dbk_cfg, add, plans,
                        protected_paths=tuple(protected))
    RU.plan_acp_binaries(roots["acp_binaries"], now,
                        policy.get("acp_binaries", {}), add, plans)
    dcfg = policy.get("docker", {})
    docker_source = roots.get("docker_inventory") or ""
    if dcfg.get("enabled", True) and (os.path.isfile(docker_source)
                                      or shutil.which("docker")):
        try:
            IR = _load_module("bridge_image_retention", "image-retention.py")
        except Exception as exc:
            summary["errors"] += 1
            _emit(SA_OUT, "error", data_class="docker-images",
                  error="image-retention-load:%s" % exc)
            IR = None
        RU.plan_docker(roots.get("docker_inventory"), now, dcfg, add, plans,
                       image_module=IR)


def _resolve_bridge_bin(policy, args):
    dbcfg = policy.get("bridge_db", {}) if isinstance(policy, dict) else {}
    env_name = str(dbcfg.get("bridge_bin_env") or "BRIDGE_BIN")
    for cand in (args.bridge_bin, os.environ.get(env_name),
                 dbcfg.get("bridge_bin"), shutil.which("bridge"),
                 _expand("~/.local/bin/bridge")):
        if isinstance(cand, str) and cand.strip():
            cand = _expand(cand.strip())
            if os.path.isabs(cand) or os.path.sep in cand:
                if os.path.isfile(cand) and os.access(cand, os.X_OK):
                    return cand
            else:
                found = shutil.which(cand)
                if found:
                    return found
    return ""


def _run_bridge_db_json(bridge_bin, db_path, subargs, timeout=90):
    if not bridge_bin:
        return None, "bridge-bin-missing"
    cmd = [bridge_bin, "db", "-db", db_path] + list(subargs)
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True,
                              timeout=timeout, check=False)
    except (OSError, subprocess.SubprocessError) as exc:
        return None, "cli-exec-error:%s" % exc
    if proc.returncode != 0:
        detail = (proc.stderr or proc.stdout or "").strip().splitlines()
        return None, "cli-rc=%d:%s" % (
            proc.returncode, detail[-1] if detail else "no-output")
    try:
        doc = json.loads(proc.stdout)
    except Exception as exc:
        return None, "cli-json-error:%s" % exc
    if not isinstance(doc, dict) or not doc.get("ok", False):
        return None, "cli-not-ok"
    return doc, ""


def _lane_inbox_entries(lane_dir):
    """Fail-closed snapshot of one lane directory; (ok, reason, files, bytes)."""
    try:
        names = sorted(os.listdir(lane_dir))
    except OSError as exc:
        return False, "dir-read-error:%s" % exc, [], 0
    files, total = [], 0
    for name in names:
        path = os.path.join(lane_dir, name)
        try:
            st = os.lstat(path)
        except OSError as exc:
            return False, "stat-error:%s" % exc, [], 0
        if name.startswith("."):
            if not statmod.S_ISREG(st.st_mode):
                return False, "uncertain-hidden-non-regular:%s" % name, [], 0
            files.append({"name": name, "size": st.st_size,
                          "ino": st.st_ino, "mtime_ns": st.st_mtime_ns})
            total += st.st_size
            continue
        if statmod.S_ISLNK(st.st_mode) or not statmod.S_ISREG(st.st_mode):
            return False, "uncertain-non-regular-entry:%s" % name, [], 0
        if not LI.EVENT_RE.match(name):
            return False, "uncertain-unknown-entry:%s" % name, [], 0
        files.append({"name": name, "size": st.st_size,
                      "ino": st.st_ino, "mtime_ns": st.st_mtime_ns})
        total += st.st_size
    return True, "", files, total


def _plan_lane_inbox(policy, roots, now, tier, actions, plans, summary):
    root = roots["lane_inbox"]
    if not os.path.exists(root):
        return
    if os.path.islink(root) or not os.path.isdir(root):
        summary["errors"] += 1
        _emit(SA_OUT, "error", data_class="lane-inbox", root=root,
              error="not-directory-or-symlink")
        return
    summary["roots_scanned"] += 1
    cfg = policy.get("lane_inbox", {}) if isinstance(policy, dict) else {}
    settle_hours = float(cfg.get("settled_after_hours", 72))
    alert_cfg = policy.get("alerts", {}) if isinstance(policy, dict) else {}
    alert_lanes = set(cfg.get("alert_lanes") or [])
    if isinstance(alert_cfg, dict) and alert_cfg.get("lane_id"):
        alert_lanes.add(str(alert_cfg.get("lane_id")))
    for lane_id in LI.list_lanes(root):
        lane_dir = os.path.join(root, lane_id)
        if lane_id in alert_lanes:
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "alert-lane:retained")
            continue
        try:
            info = LI.load_lane(root, lane_id)
        except Exception as exc:
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "uncertain-load-error:%s" % exc)
            continue
        if not info["events"]:
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "uncertain-no-events:keep")
            continue
        # Pin the stat identity the classification below is based on. A
        # same-name rewrite between load_lane and the delete snapshot changes
        # mtime even when seq/kind look unchanged.
        base_stats = {}
        for ev in info["events"]:
            try:
                st = os.lstat(ev["_path"])
            except OSError as exc:
                base_stats = None
                _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                          "uncertain-stat-error:%s" % exc)
                break
            base_stats[ev["_file"]] = (st.st_ino, st.st_size, st.st_mtime_ns)
        if base_stats is None:
            continue
        if info["gaps"] or info["duplicates"] or info["malformed"]:
            why = []
            if info["gaps"]:
                why.append("gap=%s" % info["gaps"][:5])
            if info["duplicates"]:
                why.append("duplicates=%d" % len(info["duplicates"]))
            if info["malformed"]:
                why.append("malformed=%d" % len(info["malformed"]))
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "uncertain-incomplete-lane:%s" % ";".join(why))
            continue
        last = info["events"][-1]
        if last.get("kind") != "done":
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "unsettled-lane:last-kind=%s" % last.get("kind"))
            continue
        decision, detail = LI.classify(last, tasks={})
        if decision != "done":
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "uncertain-done-fields:%s" % detail)
            continue
        ok, why, files, total = _lane_inbox_entries(lane_dir)
        if not ok:
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0, why)
            continue
        # The snapshot above is what apply will revalidate against. Re-read the
        # lane now: an event that landed between load_lane and the snapshot
        # would otherwise be deleted without ever being classified.
        try:
            again = LI.load_lane(root, lane_id)
        except Exception as exc:
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "uncertain-reread-error:%s" % exc)
            continue
        snap = {rec["name"]: rec for rec in files}
        changed = bool(again["gaps"] or again["duplicates"]
                       or again["malformed"]
                       or again["events"] != info["events"])
        if not changed:
            for ev in again["events"]:
                rec = snap.get(ev["_file"])
                try:
                    st = os.lstat(ev["_path"])
                except OSError:
                    changed = True
                    break
                if rec is None or base_stats.get(ev["_file"]) != (
                        st.st_ino, st.st_size, st.st_mtime_ns) or (
                        rec["ino"], rec["size"], rec["mtime_ns"]) != (
                        st.st_ino, st.st_size, st.st_mtime_ns):
                    changed = True
                    break
        if changed:
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "changed-during-scan:keep")
            continue
        mtimes = [rec["mtime_ns"] for rec in files
                  if not rec["name"].startswith(".")]
        if not mtimes:
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "uncertain-no-event-mtime:keep")
            continue
        latest_ns = max(mtimes)
        age_hours = max(0.0, (now - latest_ns / 1e9) / 3600.0)
        if age_hours < settle_hours:
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "recent-done:age=%.2fh<%gh" % (age_hours, settle_hours))
            continue
        if not actions.get("lane_inbox_cleanup", False):
            _add_item(plans, "lane-inbox", lane_dir, "skip", 0,
                      "defer-tier-%s-lane-inbox-cleanup" % tier)
            continue
        plans.append({
            "data_class": "lane-inbox", "path": lane_dir,
            "action": "delete-lane-inbox", "bytes": int(total),
            "reason": "settled-done-lane:age=%.2fh>=%gh:events=%d"
                      % (age_hours, settle_hours, len(info["events"])),
            "op": "delete_lane_inbox",
            "meta": {"lane_id": lane_id, "files": files,
                     "root": root,
                     "max_seq": int(info["events"][-1]["seq"]),
                     "event_count": len(info["events"]),
                     "latest_mtime_ns": int(latest_ns)},
            "mtime_ns": int(latest_ns),
        })


def _plan_bridge_db(policy, roots, tier, actions, plans, summary, args):
    db_path = roots["bridge_db"]
    if not os.path.isfile(db_path):
        return
    summary["roots_scanned"] += 1
    dbcfg = policy.get("bridge_db", {}) if isinstance(policy, dict) else {}
    lecfg = dbcfg.get("lane_events", {}) if isinstance(dbcfg, dict) else {}
    if not isinstance(lecfg, dict):
        lecfg = {}
    try:
        max_age_days = max(0, int(lecfg.get("max_age_days", 30)))
    except (TypeError, ValueError):
        max_age_days = 30
    try:
        max_rows = max(0, int(lecfg.get("max_rows", 200000)))
    except (TypeError, ValueError):
        max_rows = 200000
    wal_mode = str(dbcfg.get("wal_checkpoint_mode") or "TRUNCATE")
    bridge_bin = _resolve_bridge_bin(policy, args)
    doc, err = _run_bridge_db_json(
        bridge_bin, db_path,
        ["prune-lane-events", "-max-age-days", str(max_age_days),
         "-max-rows", str(max_rows), "-dry-run", "-json"])
    if err:
        summary["errors"] += 1
        _emit(SA_OUT, "error", data_class="bridge-db-lane-events",
              root=db_path, error=err)
        _add_item(plans, "bridge-db-lane-events", db_path, "skip", 0,
                  "bridge-db-inspect-failed:%s" % err)
    else:
        pr = doc.get("prune") if isinstance(doc.get("prune"), dict) else {}
        deleted = int(pr.get("deleted_total") or 0)
        bytes_est = int(pr.get("bytes_estimated") or 0)
        if deleted > 0:
            if actions.get("bridge_db_maintenance", False):
                plans.append({
                    "data_class": "bridge-db-lane-events", "path": db_path,
                    "action": "prune-lane-events",
                    "bytes": max(0, bytes_est),
                    "reason": "lane-events:age=%d:cap=%d:cutoff_ms=%s"
                              % (int(pr.get("deleted_by_age") or 0),
                                 int(pr.get("deleted_by_cap") or 0),
                                 pr.get("cutoff_ms")),
                    "op": "prune_lane_events",
                    "meta": {"max_age_days": max_age_days,
                             "max_rows": max_rows,
                             "dry": pr},
                    "mtime_ns": 0,
                })
            else:
                _add_item(plans, "bridge-db-lane-events", db_path, "skip",
                          max(0, bytes_est),
                          "defer-tier-%s-bridge-db-maintenance" % tier)
    licfg = dbcfg.get("lane_inbox", {}) if isinstance(dbcfg, dict) else {}
    if not isinstance(licfg, dict):
        licfg = {}
    try:
        li_max_age_days = max(0, int(licfg.get("max_age_days", 30)))
    except (TypeError, ValueError):
        li_max_age_days = 30
    try:
        li_max_rows = max(0, int(licfg.get("max_rows", 200000)))
    except (TypeError, ValueError):
        li_max_rows = 200000
    doc, err = _run_bridge_db_json(
        bridge_bin, db_path,
        ["prune-lane-inbox", "-max-age-days", str(li_max_age_days),
         "-max-rows", str(li_max_rows), "-dry-run", "-json"])
    if err:
        summary["errors"] += 1
        _emit(SA_OUT, "error", data_class="bridge-db-lane-inbox",
              root=db_path, error=err)
        _add_item(plans, "bridge-db-lane-inbox", db_path, "skip", 0,
                  "bridge-db-inspect-failed:%s" % err)
    else:
        pr = doc.get("prune") if isinstance(doc.get("prune"), dict) else {}
        deleted = int(pr.get("deleted_total") or 0)
        bytes_est = int(pr.get("bytes_estimated") or 0)
        if deleted > 0:
            if actions.get("bridge_db_maintenance", False):
                plans.append({
                    "data_class": "bridge-db-lane-inbox", "path": db_path,
                    "action": "prune-lane-inbox",
                    "bytes": max(0, bytes_est),
                    "reason": "lane-inbox:age=%d:cap=%d:cutoff_ms=%s"
                              % (int(pr.get("deleted_by_age") or 0),
                                 int(pr.get("deleted_by_cap") or 0),
                                 pr.get("cutoff_ms")),
                    "op": "prune_lane_inbox",
                    "meta": {"max_age_days": li_max_age_days,
                             "max_rows": li_max_rows,
                             "dry": pr},
                    "mtime_ns": 0,
                })
            else:
                _add_item(plans, "bridge-db-lane-inbox", db_path, "skip",
                          max(0, bytes_est),
                          "defer-tier-%s-bridge-db-maintenance" % tier)
    thcfg = dbcfg.get("telemetry_history", {}) if isinstance(dbcfg, dict) else {}
    if not isinstance(thcfg, dict):
        thcfg = {}
    try:
        th_max_age_days = max(0, int(thcfg.get("max_age_days", 30)))
    except (TypeError, ValueError):
        th_max_age_days = 30
    try:
        th_max_rows = max(0, int(thcfg.get("max_rows", 200000)))
    except (TypeError, ValueError):
        th_max_rows = 200000
    doc, err = _run_bridge_db_json(
        bridge_bin, db_path,
        ["prune-telemetry-history",
         "-telemetry-max-age-days", str(th_max_age_days),
         "-telemetry-max-rows", str(th_max_rows), "-dry-run", "-json"])
    if err:
        summary["errors"] += 1
        _emit(SA_OUT, "error", data_class="bridge-db-telemetry-history",
              root=db_path, error=err)
        _add_item(plans, "bridge-db-telemetry-history", db_path, "skip", 0,
                  "bridge-db-inspect-failed:%s" % err)
    else:
        pr = doc.get("prune") if isinstance(doc.get("prune"), dict) else {}
        deleted = int(pr.get("deleted_total") or 0)
        bytes_est = int(pr.get("bytes_estimated") or 0)
        if deleted > 0:
            if actions.get("bridge_db_maintenance", False):
                plans.append({
                    "data_class": "bridge-db-telemetry-history",
                    "path": db_path,
                    "action": "prune-telemetry-history",
                    "bytes": max(0, bytes_est),
                    "reason": "telemetry-history:age=%d:cap=%d:cutoff_ms=%s"
                              % (int(pr.get("deleted_by_age") or 0),
                                 int(pr.get("deleted_by_cap") or 0),
                                 pr.get("cutoff_ms")),
                    "op": "prune_telemetry_history",
                    "meta": {"max_age_days": th_max_age_days,
                             "max_rows": th_max_rows,
                             "dry": pr},
                    "mtime_ns": 0,
                })
            else:
                _add_item(plans, "bridge-db-telemetry-history", db_path,
                          "skip", max(0, bytes_est),
                          "defer-tier-%s-bridge-db-maintenance" % tier)
    doc, err = _run_bridge_db_json(
        bridge_bin, db_path,
        ["checkpoint-wal", "-wal-mode", wal_mode, "-dry-run", "-json"])
    if err:
        summary["errors"] += 1
        _emit(SA_OUT, "error", data_class="bridge-db-wal",
              root=db_path, error=err)
        _add_item(plans, "bridge-db-wal", db_path, "skip", 0,
                  "bridge-db-inspect-failed:%s" % err)
    else:
        cp = doc.get("checkpoint") if isinstance(doc.get("checkpoint"), dict) else {}
        wal_bytes = int(cp.get("wal_bytes_before") or 0)
        if wal_bytes > 0:
            if actions.get("bridge_db_maintenance", False):
                plans.append({
                    "data_class": "bridge-db-wal", "path": db_path,
                    "action": "checkpoint-wal",
                    "bytes": wal_bytes,
                    "reason": "wal-bytes=%d:mode=%s" % (wal_bytes, wal_mode),
                    "op": "checkpoint_wal",
                    "meta": {"wal_mode": wal_mode, "dry": cp},
                    "mtime_ns": 0,
                })
            else:
                _add_item(plans, "bridge-db-wal", db_path, "skip",
                          wal_bytes,
                          "defer-tier-%s-bridge-db-maintenance" % tier)


def _apply_delete_lane_inbox(item):
    lane_dir = item["path"]
    meta = item.get("meta") or {}
    root = meta.get("root") or os.path.dirname(lane_dir)
    lane_id = meta.get("lane_id") or os.path.basename(lane_dir)
    if os.path.islink(lane_dir) or not os.path.isdir(lane_dir):
        return False, 0, "changed-before-rmtree"
    ok, why, files, total = _lane_inbox_entries(lane_dir)
    if not ok:
        return False, 0, "candidate-revalidation-failed:%s" % why
    expected = meta.get("files")
    if isinstance(expected, list) and files != expected:
        return False, 0, "changed-before-rmtree"
    # Revalidate seq/mtime after the snapshot and immediately before the
    # delete: a new event or same-name rewrite in that window must skip.
    try:
        again = LI.load_lane(root, lane_id)
    except Exception as exc:
        return False, 0, "candidate-revalidation-failed:%s" % exc
    events = again.get("events") or []
    max_seq = int(events[-1].get("seq") or 0) if events else 0
    if (again.get("gaps") or again.get("duplicates")
            or again.get("malformed")
            or max_seq != int(meta.get("max_seq") or 0)
            or len(events) != int(meta.get("event_count") or 0)):
        return False, 0, "changed-before-rmtree"
    snap = {rec["name"]: rec for rec in files}
    for ev in events:
        rec = snap.get(ev.get("_file"))
        try:
            st = os.lstat(ev["_path"])
        except OSError as exc:
            return False, 0, "candidate-revalidation-failed:%s" % exc
        if rec is None or (rec["ino"], rec["size"], rec["mtime_ns"]) != (
                st.st_ino, st.st_size, st.st_mtime_ns):
            return False, 0, "changed-before-rmtree"
    mtimes = [rec["mtime_ns"] for rec in files
              if not rec["name"].startswith(".")]
    if mtimes and meta.get("latest_mtime_ns") is not None \
            and max(mtimes) != int(meta["latest_mtime_ns"]):
        return False, 0, "changed-before-rmtree"
    try:
        shutil.rmtree(lane_dir)
        SA._fsync_dir(root or ".")
    except OSError as exc:
        return False, 0, "rmtree-error:%s" % exc
    return True, int(total), "deleted-lane-inbox"


def _apply_prune_lane_events(item, policy, args):
    meta = item.get("meta") or {}
    db_path = item["path"]
    bridge_bin = _resolve_bridge_bin(policy, args)
    doc, err = _run_bridge_db_json(
        bridge_bin, db_path,
        ["prune-lane-events", "-max-age-days", str(meta.get("max_age_days", 30)),
         "-max-rows", str(meta.get("max_rows", 200000)), "-json"])
    if err:
        return False, 0, err
    pr = doc.get("prune") if isinstance(doc.get("prune"), dict) else {}
    actual = int(pr.get("bytes_estimated") or 0)
    return True, actual, "pruned-lane-events:%s" % int(pr.get("deleted_total") or 0)


def _apply_prune_lane_inbox(item, policy, args):
    meta = item.get("meta") or {}
    db_path = item["path"]
    bridge_bin = _resolve_bridge_bin(policy, args)
    doc, err = _run_bridge_db_json(
        bridge_bin, db_path,
        ["prune-lane-inbox", "-max-age-days", str(meta.get("max_age_days", 30)),
         "-max-rows", str(meta.get("max_rows", 200000)), "-json"])
    if err:
        return False, 0, err
    pr = doc.get("prune") if isinstance(doc.get("prune"), dict) else {}
    actual = int(pr.get("bytes_estimated") or 0)
    return True, actual, "pruned-lane-inbox:%s" % int(pr.get("deleted_total") or 0)


def _apply_prune_telemetry_history(item, policy, args):
    meta = item.get("meta") or {}
    db_path = item["path"]
    bridge_bin = _resolve_bridge_bin(policy, args)
    doc, err = _run_bridge_db_json(
        bridge_bin, db_path,
        ["prune-telemetry-history",
         "-telemetry-max-age-days", str(meta.get("max_age_days", 30)),
         "-telemetry-max-rows", str(meta.get("max_rows", 200000)),
         "-json"])
    if err:
        return False, 0, err
    pr = doc.get("prune") if isinstance(doc.get("prune"), dict) else {}
    actual = int(pr.get("bytes_estimated") or 0)
    return True, actual, "pruned-telemetry-history:%s" % int(
        pr.get("deleted_total") or 0)


def _apply_checkpoint_wal(item, policy, args):
    meta = item.get("meta") or {}
    db_path = item["path"]
    mode = str(meta.get("wal_mode") or "TRUNCATE")
    bridge_bin = _resolve_bridge_bin(policy, args)
    doc, err = _run_bridge_db_json(
        bridge_bin, db_path,
        ["checkpoint-wal", "-wal-mode", mode, "-json"])
    if err:
        return False, 0, err
    cp = doc.get("checkpoint") if isinstance(doc.get("checkpoint"), dict) else {}
    if int(cp.get("busy") or 0) > 0:
        return False, 0, "wal-checkpoint-busy"
    planned = int(item.get("bytes") or 0)
    after = int(cp.get("wal_bytes_after") or 0)
    actual = max(0, planned - after)
    return True, actual, "wal-checkpoint:%s" % mode


def _apply_claude_archive(item, roots, now):
    path = item["path"]
    meta = item["meta"]
    snap = meta["snap"]
    st = meta["st"]
    try:
        if SA.snapshot(path) != snap:
            return False, 0, "changed-during-settle"
        gz_path, bytes_in, bytes_out = SA._gzip_archive(path, snap)
    except (RuntimeError, OSError) as exc:
        return False, 0, "compress-failed:%s" % exc
    record = {
        "v": 1, "schema": SA.INDEX_SCHEMA,
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
        "source": "claude", "root": meta["root"],
        "conversation_id": os.path.splitext(os.path.basename(path))[0],
        "file_id": os.path.splitext(os.path.basename(path))[0],
        "original_path": path, "archive_path": gz_path,
        "bytes_in": bytes_in, "bytes_out": bytes_out,
        "bytes_saved": max(0, bytes_in - bytes_out),
        "mtime_ns": st.st_mtime_ns,
        "age_days": round((now - st.st_mtime) / 86400.0, 4),
        "last_kind": meta["tail"].get("last_kind") or "",
        "reason": meta["tail"].get("reason") or "settled",
        "action": "archive",
    }
    try:
        SA.append_index(roots["index"], record)
    except Exception as exc:
        try:
            os.unlink(gz_path)
        except OSError:
            pass
        return False, 0, "index-error:%s" % exc
    try:
        if SA.snapshot(path) != snap:
            return False, 0, "changed-after-archive:plain-kept"
        os.unlink(path)
    except OSError as exc:
        return False, 0, "unlink-error:%s" % exc
    return True, max(0, bytes_in - bytes_out), "archived:%s" % gz_path


def _apply_rotate_audit(item):
    ok, actual, detail = RU.rotate_audit_log(
        item["path"], item["meta"]["st"], time.time(),
        item["meta"].get("archive_prefix") or "audit-")
    return ok, actual, detail


def _apply_delete_audit_archive(item):
    return RU.delete_verified(item["path"], item["meta"]["st"])


def _apply_delete_db_bak(item):
    # Re-verify by name at apply, mirroring the telemetry segment guard:
    # the live codeg.db/-wal/-shm are refused even if a forged/stale plan
    # names them, codeg deletions need a strict evidenced bak name, and
    # the family's newest must still pass integrity_check (identity
    # pinned) or nothing in the family is deleted.  delete_verified
    # then pins the candidate (dev,ino).
    meta = item.get("meta") or {}
    name = os.path.basename(item.get("path") or "")
    if name in RU.CODEG_LIVE_NAMES:
        return False, 0, "refuse-live-codeg-db:%s" % name
    if meta.get("family") == "codeg.db" or name.startswith("codeg.db"):
        if not RU.codeg_bak_name_ok(name, meta.get("codeg_name_patterns")):
            return False, 0, "refuse-unknown-codeg-bak-name:%s" % name
        newest_path = meta.get("newest_path") or ""
        if not newest_path or os.path.abspath(newest_path) == \
                os.path.abspath(item["path"]):
            return False, 0, "refuse-no-verified-newest:%s" % name
        ok, detail = RU.verify_sqlite_integrity(
            newest_path, meta.get("newest_st"))
        if not ok:
            return False, 0, "newest-integrity-failed:fail-closed:%s" % detail
    return RU.delete_verified(item["path"], meta["st"])


def _apply_delete_executor_telemetry_segment(item):
    # Re-verify by name at apply: the active segment is refused even if a
    # forged/stale plan item names it, and only exact rotated-segment
    # patterns are deletable.  delete_verified then pins (dev,ino).
    meta = item.get("meta") or {}
    name = os.path.basename(item.get("path") or "")
    active_name = str(meta.get("active_file") or "executor-telemetry.jsonl")
    if name == active_name:
        return False, 0, "refuse-active-segment:%s" % name
    cfg = {"segment_patterns": meta.get("segment_patterns")}
    if not any(p.match(name) for p in _executor_telemetry_patterns(cfg)):
        return False, 0, "refuse-non-segment-name:%s" % name
    return RU.delete_verified(item["path"], meta["st"])


def _apply_delete_acp_binary(item):
    root = os.path.dirname(item["path"])
    return RU.delete_verified(item["path"], item["meta"]["st"],
                             isdir=bool(item["meta"].get("isdir")),
                             root=root)


def _apply_docker_image(item):
    rc, out, err = RU._run(["docker", "rmi", item["meta"]["image_id"]])
    if rc != 0:
        return False, 0, "docker-rmi-rc=%d:%s" % (
            rc, (err or out).strip()[:200])
    return True, int(item.get("bytes") or 0), "docker-rmi"


def _apply_docker_container(item):
    rc, out, err = RU._run(["docker", "rm", item["meta"]["container_id"]])
    if rc != 0:
        return False, 0, "docker-rm-rc=%d:%s" % (
            rc, (err or out).strip()[:200])
    return True, 0, "docker-rm"


def _apply_cap(plans, cap_bytes, out):
    remaining = max(0, int(cap_bytes))
    cap_hits = 0
    for item in plans:
        if item["action"] == "skip":
            continue
        cost = max(0, item["bytes"])
        if cost > remaining:
            item["would_action"] = item["action"]
            item["action"] = "skip"
            item["reason"] = "round-cap:would=%s:bytes=%d:remaining=%d" % (
                item.pop("op", item["would_action"]), cost, remaining)
            item["bytes"] = 0
            item["op"] = None
            cap_hits += 1
            continue
        remaining -= cost
        item["cap_remaining"] = remaining
    return cap_hits


def _watermark_projection(free_bytes, planned_bytes, cap_bytes, low_gib,
                          critical_gib, applied=False, cap_hits=0,
                          missing_roots=0, errors=0):
    """Project one round against the 9.5/8.5 GiB watermark from real rows.

    ``planned_bytes`` is the uncapped sum of selected item bytes and
    ``cap_bytes`` is the cap actually enforced.  The result is explicitly a
    projection (measured free + this round's capped plan), not a claim that
    those bytes were reclaimed.  It answers the operational question the
    summary alone did not: after this round, how far is the disk still from
    the low watermark, and how many further capped rounds are needed?
    """
    try:
        low = int(float(low_gib) * GIB)
        crit = int(float(critical_gib) * GIB)
    except (TypeError, ValueError):
        low, crit = int(9.5 * GIB), int(8.5 * GIB)
    if free_bytes is None:
        return {
            "known": False,
            "basis": "no-measured-free-bytes",
            "low_target_bytes": low,
            "critical_target_bytes": crit,
            "blockers": ["free-bytes-unknown"],
            "next_round_required": None,
        }
    free = max(0, int(free_bytes))
    planned = max(0, int(planned_bytes or 0))
    cap = None if cap_bytes is None else max(0, int(cap_bytes))
    reclaimable = planned if cap is None else min(planned, cap)
    projected = free + reclaimable
    remaining_low = max(0, low - projected)
    remaining_crit = max(0, crit - projected)

    def rounds_needed(remaining):
        if remaining <= 0:
            return 0
        if cap is None or cap <= 0:
            return None
        return (remaining + cap - 1) // cap

    blockers = []
    if projected < low:
        if cap is not None and planned > cap:
            blockers.append("round-cap")
        else:
            blockers.append("insufficient-reclaimable")
        if missing_roots:
            blockers.append("missing-roots")
        if errors:
            blockers.append("plan-errors")
    if not applied:
        blockers.append("apply-not-requested")
    return {
        "known": True,
        "basis": "measured-free+selected-plan-bytes-after-round-cap",
        "free_bytes": free,
        "planned_reclaim_bytes": planned,
        "reclaimable_this_round_bytes": reclaimable,
        "cap_bytes": cap,
        "cap_hits": int(cap_hits),
        "projected_free_bytes": projected,
        "low_target_bytes": low,
        "critical_target_bytes": crit,
        "deficit_to_low_bytes": max(0, low - free),
        "deficit_to_critical_bytes": max(0, crit - free),
        "projected_deficit_to_low_bytes": remaining_low,
        "projected_deficit_to_critical_bytes": remaining_crit,
        "rounds_to_low": rounds_needed(remaining_low),
        "rounds_to_critical": rounds_needed(remaining_crit),
        "single_round_can_reach_low": projected >= low,
        "single_round_can_reach_critical": projected >= crit,
        "next_round_required": projected < low,
        "blockers": blockers,
    }


def _apply_transcript_archive(item, roots, now, settle_seconds):
    path = item["path"]
    meta = item["meta"]
    snap = meta["snap"]
    st = meta["st"]
    try:
        if SA.snapshot(path) != snap:
            return False, 0, "changed-during-settle"
        gz_path, bytes_in, bytes_out = SA._gzip_archive(path, snap)
    except (RuntimeError, OSError) as exc:
        return False, 0, "compress-failed:%s" % exc
    hmeta = SA._header_meta(path)
    record = {
        "v": 1,
        "schema": SA.INDEX_SCHEMA,
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
        "source": meta["source"],
        "root": meta["root"],
        "conversation_id": hmeta["conversation_id"],
        "file_id": os.path.splitext(os.path.basename(path))[0],
        "lane_id": hmeta["lane_id"] or None,
        "marker": (meta.get("tail") or {}).get("marker")
        or hmeta["marker"] or None,
        "header": hmeta["header"],
        "original_path": path,
        "archive_path": gz_path,
        "bytes_in": bytes_in,
        "bytes_out": bytes_out,
        "bytes_saved": max(0, bytes_in - bytes_out),
        "mtime_ns": st.st_mtime_ns,
        "age_days": round((now - st.st_mtime) / 86400.0, 4),
        "last_kind": (meta.get("tail") or {}).get("last_kind") or "",
        "reason": (meta.get("tail") or {}).get("reason") or "settled",
        "action": "archive",
    }
    try:
        SA.append_index(roots["index"], record)
    except Exception as exc:
        try:
            os.unlink(gz_path)
        except OSError:
            pass
        return False, 0, "index-error:%s" % exc
    try:
        if SA.snapshot(path) != snap:
            try:
                os.unlink(gz_path)
            except OSError:
                pass
            return False, 0, "changed-before-unlink"
        os.unlink(path)
        SA._fsync_dir(os.path.dirname(path) or ".")
    except OSError as exc:
        return False, 0, "unlink-error:%s" % exc
    return True, bytes_in - bytes_out, "archived"


def _apply_delete_archive(item, roots, now):
    path = item["path"]
    st = item["meta"]["st"]
    try:
        cur = os.lstat(path)
        if statmod.S_ISLNK(cur.st_mode) or not statmod.S_ISREG(cur.st_mode) \
                or (cur.st_dev, cur.st_ino) != (st.st_dev, st.st_ino):
            return False, 0, "changed-before-unlink"
        os.unlink(path)
        SA._fsync_dir(os.path.dirname(path) or ".")
    except OSError as exc:
        return False, 0, "unlink-error:%s" % exc
    try:
        SA.append_index(roots["index"], {
            "v": 1, "schema": SA.INDEX_SCHEMA,
            "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now)),
            "action": "delete-archive", "archive_path": path,
            "bytes_in": st.st_size, "bytes_out": 0,
            "bytes_saved": st.st_size,
            "reason": "critical-expired-archive-verified"})
    except Exception:
        pass
    return True, st.st_size, "deleted-expired-archive"


def _apply_delete_backup(item):
    rec = item["meta"]["rec"]
    real_root = item["meta"]["real_root"]
    path = rec["path"]
    if not SB._safe_candidate(real_root, path, rec):
        return False, 0, "candidate-revalidation-failed"
    try:
        shutil.rmtree(path)
        SB._fsync_dir(real_root)
    except OSError as exc:
        return False, 0, "rmtree-error:%s" % exc
    return True, int(rec["size"]), "deleted-backup"


def _v3_object_still_referenced(object_path, ref, session_dir):
    """True when a surviving ref/latest still names this object.

    Re-run at apply time: round-cap truncation may have spared a ref the
    planner expected to delete, and a live writer may have added a fresh
    dedup-hit ref (or latest) after planning.  Unreadable/malformed ref
    files count as referencing (uncertain => keep).
    """
    if not session_dir:
        session_dir = os.path.dirname(os.path.dirname(object_path))
    try:
        names = os.listdir(session_dir)
    except OSError:
        return True
    for name in names:
        if not SNAPSHOT_NAME_RE.match(name) or name.endswith(".zst"):
            continue
        info = _v3_ref_info_of_file(os.path.join(session_dir, name))
        if info is not None and info[0] == ref:
            return True
        if info is None and _ref_file_uncertain(
                os.path.join(session_dir, name)):
            return True
    root = os.path.dirname(session_dir)
    dir_name = os.path.basename(session_dir)
    try:
        root_names = os.listdir(root)
    except OSError:
        return True
    for name in root_names:
        if not name.endswith(".json") or name.startswith("."):
            continue
        path = os.path.join(root, name)
        try:
            if not statmod.S_ISREG(os.lstat(path).st_mode):
                continue
        except OSError:
            return True
        info = _v3_ref_info_of_file(path)
        if info is None or info[0] != ref:
            continue
        if not (info[1] or info[2]) \
                or _hist_key(info[1], info[2]) == dir_name:
            return True
    return False


def _apply_delete_session_git(item):
    path = item["path"]
    st = item["meta"]["st"]
    ref = (item.get("meta") or {}).get("v3_object_ref")
    if ref and _v3_object_still_referenced(
            path, ref, (item.get("meta") or {}).get("session_dir")):
        return False, 0, "v3-object-still-referenced"
    try:
        cur = os.lstat(path)
        if statmod.S_ISLNK(cur.st_mode) or not statmod.S_ISREG(cur.st_mode) \
                or (cur.st_dev, cur.st_ino) != (st.st_dev, st.st_ino):
            return False, 0, "changed-before-unlink"
        os.unlink(path)
        SA._fsync_dir(os.path.dirname(path) or ".")
    except OSError as exc:
        return False, 0, "unlink-error:%s" % exc
    return True, int(st.st_size), "reclaimed-session-git"


def _manifest_schema(policy):
    raw = ((policy or {}).get("apply_manifest") or {}).get("schema") \
        if isinstance(policy, dict) else None
    return raw if isinstance(raw, str) and raw else APPLY_MANIFEST_SCHEMA


def _validate_apply_item(item, roots, policy=None, protection=None):
    """Fail-closed guard: only allowlisted regenerable ops under configured roots.

    Returns (ok, why, rule).  Re-run immediately before each delete so a
    path swapped to a symlink, moved outside its root, or under a protected
    codeg path after planning is refused rather than deleted.
    """
    op = item.get("op") if isinstance(item, dict) else None
    rule = APPLY_RULES.get(op)
    if not rule:
        return False, "op-not-allowlisted:%s" % (op,), {}
    if item.get("data_class") != rule["data_class"]:
        return False, "data-class-mismatch:%s!=%s" % (
            item.get("data_class"), rule["data_class"]), rule
    if item.get("action") != rule["action"]:
        return False, "action-mismatch:%s!=%s" % (
            item.get("action"), rule["action"]), rule
    path = item.get("path")
    if not isinstance(path, str) or not path:
        return False, "path-missing", rule
    abs_path = os.path.abspath(path)
    allowed = []
    for key in rule["root_keys"]:
        raw_root = (roots or {}).get(key) if isinstance(roots, dict) else None
        if isinstance(raw_root, str) and raw_root:
            allowed.append((key, os.path.abspath(raw_root)))
    if not allowed:
        return False, "root-missing:%s" % ",".join(rule["root_keys"]), rule
    matched = None
    for key, root in allowed:
        try:
            common = os.path.commonpath([abs_path, root])
        except ValueError:
            continue
        if common == root:
            if rule["kind"] == "db":
                if abs_path == root:
                    matched = (key, root)
                    break
            elif abs_path != root:
                matched = (key, root)
                break
    if not matched:
        return False, "outside-root:%s" % path, rule
    if rule["kind"] == "db":
        raw_db = (roots or {}).get("bridge_db")
        if not isinstance(raw_db, str) or abs_path != os.path.abspath(raw_db):
            return False, "db-path-mismatch", rule
    meta = item.get("meta") if isinstance(item.get("meta"), dict) else {}
    meta_root = meta.get("root")
    if op in ("transcript_archive", "delete_archive") \
            and isinstance(meta_root, str) and meta_root:
        mr = os.path.abspath(meta_root)
        if mr not in [root for _key, root in allowed]:
            return False, "meta-root-mismatch", rule
        try:
            if os.path.commonpath([abs_path, mr]) != mr or abs_path == mr:
                return False, "meta-root-mismatch", rule
        except ValueError:
            return False, "meta-root-mismatch", rule
    if protection is None and isinstance(policy, dict):
        protection = _protected_allowlist(policy, "<policy>")
    if isinstance(protection, dict):
        prot = _is_protected_path(abs_path, protection)
        if prot:
            return False, "protected-path:%s" % prot, rule
    try:
        st = os.lstat(abs_path)
    except OSError as exc:
        return False, "stat-error:%s" % exc, rule
    if statmod.S_ISLNK(st.st_mode):
        return False, "symlink-path", rule
    try:
        real_path = os.path.realpath(abs_path)
        real_root = os.path.realpath(matched[1])
        if os.path.commonpath([real_path, real_root]) != real_root:
            return False, "outside-root-realpath", rule
    except ValueError:
        return False, "outside-root-realpath", rule
    if rule["kind"] in ("file", "db"):
        if not statmod.S_ISREG(st.st_mode):
            return False, "not-regular-file", rule
    elif rule["kind"] == "dir":
        if not statmod.S_ISDIR(st.st_mode):
            return False, "not-directory", rule
        if abs_path == matched[1]:
            return False, "root-not-allowed", rule
    return True, "", rule


def _rollback_for_item(item, rule):
    """Per-item rollback/recovery instructions recorded in the apply manifest."""
    rule = rule or {}
    op = item.get("op")
    path = item.get("path") or ""
    kind = rule.get("rollback_kind") or "manual-review"
    if op == "transcript_archive":
        gz = path + ".gz"
        instructions = [
            "Restore plain transcript: gzip -dc %s > %s" % (gz, path),
            "Verify restored bytes against archive-index.jsonl bytes_in and "
            "keep the .gz archive until the restored file is confirmed.",
        ]
    elif op == "delete_archive":
        instructions = [
            "Expired archive past archive_retention_days; an index tombstone "
            "was appended to archive-index.jsonl.",
            "Restore from the pre-apply backup/snapshot to %s, verify gzip "
            "decompression and the index, then chmod 0600." % path,
            "Prevent further expiry with BRIDGE_DISK_RETENTION_DISABLED=1 or "
            "the retention exit (--exit-schedule).",
        ]
    elif op == "delete_backup":
        instructions = [
            "Restore %s from the pre-apply backup/snapshot, or regenerate it "
            "from settled sessions via the session-backups owner." % path,
            "Re-check SETTLED-SESSIONS-MIGRATED and max_count/max_age_hours "
            "before re-enabling trim_backups.",
        ]
    elif op == "delete_session_git":
        instructions = [
            "Restore %s from the pre-apply backup/snapshot, or re-run "
            "session-git snapshot sync for its session (branch/head are in "
            "the snapshot; merged/pushed refs remain on the git remote)."
            % path,
            "Re-run dry-run to confirm merged/pushed ancestry before another "
            "apply round.",
        ]
    elif op == "delete_lane_inbox":
        instructions = [
            "Restore lane directory %s from the pre-apply backup/snapshot, "
            "or replay its settled done events from bridge.db lane_events."
            % path,
            "Confirm the lane was settled done and not an alert lane before "
            "re-enabling lane_inbox_cleanup.",
        ]
    elif op in ("prune_lane_events", "prune_lane_inbox",
                "prune_telemetry_history"):
        instructions = [
            "Restore bridge.db from the pre-apply backup/snapshot if pruned "
            "rows are needed; this op prunes old derived lane event rows.",
            "Re-run bridge db prune only after keeper review of the dry-run "
            "inventory.",
        ]
    elif op == "delete_executor_telemetry_segment":
        instructions = [
            "Rotated executor-telemetry segment %s is not regenerable; "
            "restore from the pre-apply backup/snapshot if the samples "
            "are needed." % path,
            "Prevent further segment deletion by raising "
            "executor_telemetry.keep_segments/max_total_bytes in policy "
            "(0 = unlimited) or BRIDGE_DISK_RETENTION_DISABLED=1, then "
            "re-run dry-run and check summary.executor_telemetry.",
        ]
    elif op == "checkpoint_wal":
        instructions = [
            "WAL truncation after checkpoint keeps committed pages in "
            "bridge.db; verify bridge db integrity.",
            "Restore bridge.db from the pre-apply backup/snapshot only if "
            "integrity verification fails.",
        ]
    else:
        instructions = [
            "Manual keeper review required for %s at %s" % (op, path),
        ]
    return {
        "kind": kind,
        "regenerable": bool(rule.get("regenerable", False)),
        "data_class": item.get("data_class"),
        "op": op,
        "instructions": instructions,
        "source": "policy-allowlist:%s" % op,
    }


def _manifest_preflight(path):
    """Verify the apply manifest target can be atomically written before any delete."""
    if not isinstance(path, str) or not path:
        return False, "manifest-path-empty"
    if os.path.lexists(path):
        if os.path.islink(path):
            return False, "manifest-is-symlink"
        if os.path.isdir(path):
            return False, "manifest-is-directory"
        if not os.path.isfile(path):
            return False, "manifest-not-regular-file"
    parent = os.path.dirname(os.path.abspath(path)) or "."
    if os.path.lexists(parent) and not os.path.isdir(parent):
        return False, "manifest-parent-not-directory"
    try:
        os.makedirs(parent, exist_ok=True)
        probe = os.path.join(
            parent, ".disk-retention-manifest-probe-%d" % os.getpid())
        fd = os.open(probe, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.close(fd)
        os.unlink(probe)
    except OSError as exc:
        return False, "manifest-parent-unwritable:%s" % exc
    return True, ""


def _build_apply_manifest(policy, policy_path, roots, now, tier, cap,
                          cap_hits, protected_hits, guard_blocked,
                          planned_bytes, reclaimed, deleted, failed):
    return {
        "schema": _manifest_schema(policy),
        "ts": int(now),
        "ts_iso": time.strftime("%Y-%m-%dT%H:%M:%SZ",
                                time.gmtime(int(now))),
        "host": os.uname().nodename,
        "pid": os.getpid(),
        "mode": "apply",
        "tier": tier,
        "policy": policy_path,
        "policy_schema": (policy or {}).get("schema"),
        "regenerable_only": all(bool(e.get("regenerable")) for e in deleted)
        if deleted else True,
        "guard_rules": sorted(APPLY_RULES.keys()),
        "unified_apply_ops": sorted(UNIFIED_APPLY_OPS),
        "planned_reclaimed_bytes": int(planned_bytes),
        "reclaimed_bytes": int(reclaimed),
        "deleted_count": len(deleted),
        "failed_count": len(failed),
        "deleted": deleted,
        "failed": failed,
        "cap_bytes": int(cap),
        "cap_hits": int(cap_hits),
        "protected_paths": int(protected_hits),
        "guard_blocked": int(guard_blocked),
        "rollback": {
            "escape": "BRIDGE_DISK_RETENTION_DISABLED=1",
            "exit": "python3 deploy/retention-apply-prod.py --exit-schedule",
            "instructions": [
                "Halt all future apply rounds: export "
                "BRIDGE_DISK_RETENTION_DISABLED=1 (or touch "
                "~/.local/state/bridge/disk-retention.disabled).",
                "Disable the managed schedule/retention exit: python3 "
                "deploy/retention-apply-prod.py --exit-schedule --config %s "
                "[--cron-file ... | --systemd-dir ...]." % policy_path,
                "Apply each deleted item's rollback.instructions; transcript "
                "archives restore with gzip -dc <archive>.gz > <original> "
                "and archive-index.jsonl verification; expired archives, "
                "backups, session-git, lane-inbox and bridge.db restore from "
                "the pre-apply backup/snapshot.",
                "Re-run a dry-run and reconcile it against this manifest "
                "before re-enabling apply; record the review in the report.",
            ],
        },
    }


def _emit_item(out, item, mode, applied=None):
    fields = {
        "data_class": item["data_class"],
        "path": item["path"],
        "action": item["action"],
        "bytes": item["bytes"],
        "reason": item["reason"],
        "mode": mode,
    }
    if applied is not None:
        fields["applied"] = bool(applied)
    _emit(out, "item", **fields)


def _write_state_atomic(path, payload):
    parent = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(parent, exist_ok=True)
    tmp = "%s.tmp-%d" % (path, os.getpid())
    data = json.dumps(payload, ensure_ascii=False, sort_keys=True, indent=2) + "\n"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.replace(tmp, path)
        SA._fsync_dir(parent)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _heartbeat_doc(s):
    return {
        "schema": "bridge-disk-retention-heartbeat/v1",
        "ts": int(time.time()),
        "ts_iso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "host": os.uname().nodename,
        "pid": os.getpid(),
        "mode": s.get("mode"),
        "tier": s.get("tier"),
        "free_bytes": s.get("free_bytes"),
        "free_source": s.get("free_source"),
        "reclaimed_bytes": s.get("reclaimed_bytes"),
        "actions": s.get("actions"),
        "skipped": s.get("skipped"),
        "apply_gate": s.get("apply_gate"),
        "alert_triggered": s.get("alert_triggered"),
        "alert_written": s.get("alert_written"),
        "watermark": s.get("watermark"),
        "threshold_hits": s.get("threshold_hits"),
        "watermark_projection": s.get("watermark_projection"),
        "retention_source": (s.get("retention") or {}).get("source"),
        "shadow_exit_date": (s.get("shadow") or {}).get("exit_date"),
        "shadow_owner": (s.get("shadow") or {}).get("owner"),
        "limit_hits": s.get("limit_hits"),
    }


def _write_shadow_records(path, policy, tier, now, plans, mode="dry-run",
                          projection=None):
    """Persist the dry-run would-delete list + amount (shadow records).

    The shadow mode has an explicit exit: policy.shadow.exit_date and
    policy.shadow.cutover_condition; until then each dry-run round records
    exactly what apply would delete, with checkable per-item bytes/reasons.
    """
    parent = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(parent, exist_ok=True)
    would = []
    total = 0
    for item in plans:
        if item.get("action") == "skip":
            continue
        nbytes = int(item.get("bytes") or 0)
        total += nbytes
        would.append({"data_class": item.get("data_class"),
                      "path": item.get("path"),
                      "action": item.get("action"),
                      "bytes": nbytes,
                      "reason": item.get("reason")})
    shadow = (policy or {}).get("shadow", {}) if isinstance(policy, dict) else {}
    doc = {
        "schema": "bridge-disk-retention-shadow/v1",
        "ts": int(now),
        "ts_iso": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(int(now))),
        "mode": mode,
        "tier": tier,
        "would_delete": would,
        "would_delete_count": len(would),
        "would_reclaim_bytes": int(total),
        "watermark_projection": projection,
        "exit_date": shadow.get("exit_date", "2026-12-28"),
        "verify_within_hours": int(shadow.get("verify_within_hours", 24)),
        "halt_rollback_within_hours": int(
            shadow.get("halt_rollback_within_hours", 24)),
        "cutover_condition": shadow.get("cutover_condition", ""),
        "owner": shadow.get("owner", "keeper/main-session"),
        "policy_source": shadow.get("records_path", path),
    }
    _write_state_atomic(path, doc)
    return doc


def _emit_summary(out, s, heartbeat_path=None):
    """Emit the summary and (when wired) persist a per-run heartbeat.

    The heartbeat is operational telemetry outside the retained data roots:
    it makes "installed but never ran / stopped running" observable for the
    installer --check and status reader, including dry-run rounds.
    """
    if heartbeat_path:
        try:
            _write_state_atomic(heartbeat_path, _heartbeat_doc(s))
            s["heartbeat_path"] = heartbeat_path
        except Exception as exc:
            s["heartbeat_error"] = str(exc)
    _emit(out, "summary", **s)


def _summary_base(mode, applied, tier, free_bytes, probe_source, actions,
                  escape_on, cap, actions_log):
    return {
        "mode": mode, "apply_requested": applied, "tier": tier,
        "free_bytes": free_bytes, "free_source": probe_source,
        "escape": "on" if escape_on else "off",
        "halted": bool(escape_on),
        "writes": 0,
        "actions_log": actions_log,
        "max_reclaim_bytes": cap,
        "reclaimed_bytes": 0, "actions": 0, "skipped": 0,
        "missing_roots": 0, "roots_scanned": 0, "errors": 0,
        "limit_hits": {"round_cap": 0, "protected_paths": 0, "total": 0},
        "config": "loaded", "version": "bridge-disk-retention/v1",
    }


def _shadow_exit_state(policy, now):
    shadow = (policy or {}).get("shadow") if isinstance(policy, dict) else None
    shadow = shadow if isinstance(shadow, dict) else {}
    raw = str(shadow.get("exit_date") or "").strip()
    doc = {
        "exit_date": raw or None,
        "owner": shadow.get("owner"),
        "expires_at": None,
        "expired": False,
        "error": None,
    }
    if not raw:
        return doc
    try:
        expires_at = int(calendar.timegm(time.strptime(raw, "%Y-%m-%d")))
    except (TypeError, ValueError, OverflowError):
        doc["error"] = "invalid-exit-date"
        return doc
    doc["expires_at"] = expires_at
    doc["expired"] = bool(now is not None and float(now) >= expires_at)
    return doc


def _attach_policy_metadata(s, policy, policy_path, roots, cap, cap_source,
                            now=None):
    wm = policy.get("watermark", {}) if isinstance(policy, dict) else {}
    if not isinstance(wm, dict):
        wm = {}
    try:
        low_gib = float(wm.get("low_below_gib", 9.5))
    except (TypeError, ValueError):
        low_gib = 9.5
    try:
        crit_gib = float(wm.get("critical_below_gib", 8.5))
    except (TypeError, ValueError):
        crit_gib = 8.5
    free = s.get("free_bytes")
    if free is None:
        low_hit = None
        crit_hit = None
    else:
        low_hit = bool(int(free) < int(low_gib * GIB))
        crit_hit = bool(int(free) < int(crit_gib * GIB))
    s["watermark"] = {
        "tier": s.get("tier"),
        "free_bytes": free,
        "source": s.get("free_source"),
        "measure_path": wm.get("measure_path", "/"),
        "low_below_gib": low_gib,
        "critical_below_gib": crit_gib,
        "thresholds_source": "policy:%s:watermark" % policy_path,
    }
    s["threshold_hits"] = {
        "watermark_low": low_hit,
        "watermark_critical": crit_hit,
        "tier": s.get("tier"),
    }
    protection = _protected_allowlist(policy, policy_path)
    retention = {
        "source": "policy:%s" % policy_path,
        "schema": policy.get("schema") if isinstance(policy, dict) else None,
        "max_reclaim_bytes": int(cap) if cap is not None else None,
        "max_reclaim_bytes_source": cap_source,
    }
    if isinstance(policy, dict) and roots:
        tcfg = policy.get("transcripts", {}) or {}
        bcfg = policy.get("session_backups", {}) or {}
        gcfg = policy.get("session_git", {}) or {}
        glimits = _session_git_limits(gcfg)
        retention.update({
            "roots": {k: roots[k] for k in
                      ("transcripts", "pi", "backups", "session_git",
                       "lane_inbox", "bridge_db")},
            "transcripts": {
                "archive_after_days": tcfg.get("archive_after_days", 14),
                "archive_retention_days": tcfg.get("archive_retention_days", 90),
                "settle_seconds": tcfg.get("settle_seconds", 1.0),
            },
            "session_backups": {
                "max_count": bcfg.get("max_count", 3),
                "max_age_hours": bcfg.get("max_age_hours", 24),
                "max_total_bytes": bcfg.get("max_total_bytes", 1 << 30),
                "migration_gate": bcfg.get("migration_gate", "SETTLED-SESSIONS-MIGRATED"),
            },
            "session_git": {
                "keep_per_session": glimits["keep_per_session"],
                "history_max_bytes": glimits["history_max_bytes"],
                "settled_after_hours": glimits["settled_after_hours"],
                "latest_max_age_hours": glimits["latest_max_age_hours"],
                "source_gone_after_hours": glimits["source_gone_after_hours"],
                "source_gone_keep_per_session":
                    glimits["source_gone_keep_per_session"],
                "session_max_age_hours": glimits["session_max_age_hours"],
            },
            "lane_inbox": {
                "settled_after_hours": (policy.get("lane_inbox", {}) or {}).get(
                    "settled_after_hours", 72),
                "alert_lanes": (policy.get("lane_inbox", {}) or {}).get(
                    "alert_lanes", []),
            },
            "bridge_db": {
                "lane_events": (policy.get("bridge_db", {}) or {}).get(
                    "lane_events", {}),
                "lane_inbox": (policy.get("bridge_db", {}) or {}).get(
                    "lane_inbox", {}),
                "telemetry_history": (policy.get("bridge_db", {}) or {}).get(
                    "telemetry_history", {}),
                "wal_checkpoint_mode": (policy.get("bridge_db", {}) or {}).get(
                    "wal_checkpoint_mode", "TRUNCATE"),
            },
        })
    s["retention"] = retention
    s["protection"] = protection
    shadow = (policy.get("shadow") or {}) if isinstance(policy, dict) else {}
    exit_state = _shadow_exit_state(policy, now)
    s["shadow"] = {
        "records_path": shadow.get("records_path"),
        "exit_date": shadow.get("exit_date"),
        "verify_within_hours": shadow.get("verify_within_hours", 24),
        "halt_rollback_within_hours": shadow.get(
            "halt_rollback_within_hours", 24),
        "cutover_condition": shadow.get("cutover_condition"),
        "owner": shadow.get("owner"),
        "enforced": True,
        "expired": exit_state["expired"],
        "expires_at": exit_state["expires_at"],
    }
    s["retention_exit"] = exit_state
    return s


def _alert_settings(policy, args):
    cfg = policy.get("alerts", {}) if isinstance(policy, dict) else {}
    if not isinstance(cfg, dict):
        cfg = {}
    root = args.lane_inbox_root or cfg.get("lane_inbox_root") \
        or DEFAULT_LANE_INBOX_ROOT
    cooldown = args.alert_cooldown_seconds
    if cooldown is None:
        try:
            cooldown = int(cfg.get("cooldown_seconds",
                                   DEFAULT_ALERT_COOLDOWN_SECONDS))
        except (TypeError, ValueError):
            cooldown = DEFAULT_ALERT_COOLDOWN_SECONDS
    tiers = cfg.get("tiers") or ["critical"]
    if not isinstance(tiers, list):
        tiers = ["critical"]
    return {
        "enabled": bool(cfg.get("enabled", True)) and not args.no_alert,
        "root": _expand(root),
        "cooldown_seconds": max(0, int(cooldown)),
        "tiers": [str(t) for t in tiers],
        "lane_id": str(cfg.get("lane_id") or "disk-watermark-alerts"),
        "external_id": str(cfg.get("external_id") or "disk-retention"),
        "marker_critical": str(cfg.get("marker_critical")
                               or "DISK-WATERMARK-CRITICAL-ALERT"),
        "marker_low": str(cfg.get("marker_low")
                          or "DISK-WATERMARK-LOW-ALERT"),
        "schema": str(cfg.get("schema") or "disk-watermark-alert/v1"),
    }


def _last_alert_mtime(root, lane_id):
    """mtime of the newest lane event only while it is still an open alert.

    A done/recovery event closes the episode, so a new critical after recovery
    must not be suppressed by the old blocked event's cooldown.
    """
    latest = WM.latest_lane_event(root, lane_id)
    if not latest or latest.get("kind") != "blocked":
        return None
    try:
        return os.path.getmtime(latest["path"])
    except (OSError, KeyError):
        return None


def _maybe_alert(s, policy, args, now):
    """Attach watermark-alert outcome to summary; never mutates data."""
    cfg = _alert_settings(policy, args)
    tier = s.get("tier")
    free = s.get("free_bytes")
    triggered = bool(cfg["enabled"] and free is not None
                     and tier in cfg["tiers"])
    s["alert_triggered"] = triggered
    s["alert_written"] = False
    s["alert_lane_id"] = cfg["lane_id"]
    s["alert_marker"] = (cfg["marker_critical"] if tier == "critical"
                         else cfg["marker_low"])
    s["alert_skipped"] = "" if triggered else (
        "disabled" if not cfg["enabled"] else "above-alert-threshold")
    s["alert_error"] = ""
    s["alert_recovery_written"] = False
    s["alert_recovery_error"] = ""
    if not triggered:
        # Close our own open episode when the watermark is back to normal.
        # Only the writer's own newest event matters: the lane is shared.
        if cfg["enabled"] and cfg["external_id"] in WM.lane_open_external_ids(
                cfg["root"], cfg["lane_id"]):
            s["alert_marker"] = WM.RECOVERY_MARKER
            payload = {
                "source": "disk-retention",
                "tier": tier,
                "mode": s.get("mode"),
                "free_bytes": free,
                "free_gib": None if free is None else round(int(free) / GIB, 4),
                "recovered": True,
                "summary": ("disk watermark recovered: tier=%s free_gib=%s"
                            % (tier, "unknown" if free is None
                               else "%.2f" % (int(free) / GIB))),
            }
            path, error = WM.write_lane_alert(
                cfg["root"], payload, lane_id=cfg["lane_id"],
                external_id=cfg["external_id"],
                marker=WM.RECOVERY_MARKER, schema=cfg["schema"],
                kind="done")
            if path:
                s["alert_recovery_written"] = True
                s["alert_recovery_path"] = path
            else:
                s["alert_recovery_error"] = error or "unknown"
        return s
    last = _last_alert_mtime(cfg["root"], cfg["lane_id"])
    if last is not None and cfg["cooldown_seconds"] > 0 \
            and (now - last) < cfg["cooldown_seconds"]:
        s["alert_skipped"] = "cooldown"
        return s
    payload = {
        "source": "disk-retention",
        "tier": tier,
        "mode": s.get("mode"),
        "apply_requested": bool(s.get("apply_requested")),
        "free_bytes": free,
        "free_gib": None if free is None else round(int(free) / GIB, 4),
        "low_below_gib": (s.get("watermark") or {}).get("low_below_gib"),
        "critical_below_gib": (s.get("watermark") or {}).get(
            "critical_below_gib"),
        "policy": s.get("retention", {}).get("source"),
        "reclaimed_bytes": s.get("reclaimed_bytes"),
        "actions": s.get("actions"),
        "skipped": s.get("skipped"),
        "summary": ("disk watermark %s: free=%.2fGiB; retention mode=%s "
                    "apply_requested=%s"
                    % (tier, int(free) / GIB, s.get("mode"),
                       str(bool(s.get("apply_requested"))).lower())),
    }
    path, error = WM.write_lane_alert(
        cfg["root"], payload, lane_id=cfg["lane_id"],
        external_id=cfg["external_id"], marker=s["alert_marker"],
        schema=cfg["schema"])
    if path:
        s["alert_written"] = True
        s["alert_path"] = path
    else:
        s["alert_error"] = error or "unknown"
        s["alert_skipped"] = "lane-inbox-failed"
    return s


def _apply_gate(policy, args):
    gate = policy.get("apply_gate", {}) if isinstance(policy, dict) else {}
    if not isinstance(gate, dict):
        gate = {}
    if not args.apply:
        return True, {"apply_gate": "not-requested"}
    expected = str(gate.get("ack") or "")
    env_name = str(gate.get("ack_env") or DEFAULT_APPLY_ACK_ENV)
    given = args.apply_ack if args.apply_ack is not None \
        else os.environ.get(env_name)
    source = "cli:--apply-ack" if args.apply_ack is not None \
        else "env:%s" % env_name
    if not gate.get("enabled", True) or not expected:
        return True, {"apply_gate": "open"}
    if not given:
        return False, {"apply_gate": "blocked",
                       "apply_gate_reason": "missing-ack",
                       "apply_gate_source": source}
    if str(given) != expected:
        return False, {"apply_gate": "blocked",
                       "apply_gate_reason": "ack-mismatch",
                       "apply_gate_source": source}
    return True, {"apply_gate": "passed", "apply_gate_source": source}


def main(argv=None, out=print):
    parser = argparse.ArgumentParser(
        description="Tiered disk retention runner; dry-run inventory by default.")
    parser.add_argument("--config", default=DEFAULT_POLICY)
    parser.add_argument("--root", default=None,
                        help="tree containing acp-transcripts/session-backups/session-git")
    parser.add_argument("--transcripts-root", default=None)
    parser.add_argument("--pi-root", default=None)
    parser.add_argument("--backups-root", default=None)
    parser.add_argument("--session-git-root", default=None)
    parser.add_argument("--index", default=None)
    parser.add_argument("--lock", default=None)
    parser.add_argument("--state", default=None)
    parser.add_argument("--disk-path", default=None)
    parser.add_argument("--disk-free-bytes", type=int, default=None)
    parser.add_argument("--disk-free-gib", type=float, default=None)
    parser.add_argument("--max-reclaim-bytes", type=int, default=None)
    parser.add_argument("--now", type=float, default=None)
    parser.add_argument("--inventory", action="store_true",
                        help="explicit dry-run inventory (default)")
    parser.add_argument("--apply", action="store_true",
                        help="execute the selected plan (default dry-run)")
    parser.add_argument("--apply-ack", default=None,
                        help="explicit acknowledgement required by the "
                             "policy apply gate (or set the policy ack_env)")
    parser.add_argument("--lane-inbox-root", default=None,
                        help="lane-inbox root for watermark alerts "
                             "(default: policy alerts.lane_inbox_root)")
    parser.add_argument("--bridge-db", default=None,
                        help="override bridge.db path (default: policy bridge_db.path)")
    parser.add_argument("--codeg-db-baks-root", default=None,
                        help="root scanned for codeg.db .bak family "
                             "(default: policy db_baks.codeg_root, "
                             "~/.local/share/codeg beside the live DB; "
                             "--root remaps it to <root>/codeg-db-baks)")
    parser.add_argument("--codeg-db", default=None,
                        help="codeg conversation DB for state evidence "
                             "(default: policy codeg_db.path; missing => no-db "
                             "fallback, never a deletion widening)")
    parser.add_argument("--manifest", default=None,
                        help="apply manifest JSON path (default: sibling of "
                             "--state: disk-retention-apply-manifest.json); "
                             "written atomically 0600 on apply, never on "
                             "dry-run/escape/blocked apply")
    parser.add_argument("--dry-run-manifest", default=None,
                        help="write the unified dry-run manifest JSON here")
    parser.add_argument("--apply-manifest", default=None,
                        help="write the apply manifest JSON here")
    parser.add_argument("--bridge-bin", default=None,
                        help="bridge CLI path for db prune/checkpoint "
                             "(default: env BRIDGE_BIN / PATH / ~/.local/bin/bridge)")
    parser.add_argument("--alert-cooldown-seconds", type=int, default=None,
                        help="minimum seconds between watermark alerts")
    parser.add_argument("--no-alert", action="store_true",
                        help="do not emit a watermark alert event")
    parser.add_argument("--heartbeat", default=None,
                        help="write a per-run heartbeat JSON (mode/tier/"
                             "watermark/alert) for freshness checks")
    parser.add_argument("--shadow-records", default=None,
                        help="dry-run shadow records JSON path (would-delete "
                             "list + amount + shadow exit metadata)")
    parser.add_argument("--disabled", action="store_true",
                        help="escape switch: halt all actions")
    parser.add_argument("--disabled-file", default=None,
                        help="escape switch: halt all actions when this file "
                             "exists (default: env "
                             "BRIDGE_DISK_RETENTION_DISABLED_FILE or "
                             "~/.local/state/bridge/disk-retention.disabled)")
    args = parser.parse_args(argv)
    now = time.time() if args.now is None else args.now
    policy_path = args.config
    policy, perr = _load_policy(policy_path)
    escape_env = (policy or {}).get("defaults", {}).get(
        "escape_env", DEFAULT_ESCAPE_ENV)
    escape_file = _expand(args.disabled_file or os.environ.get(
        "BRIDGE_DISK_RETENTION_DISABLED_FILE") or DEFAULT_ESCAPE_FILE)
    escape_file_on = os.path.lexists(escape_file)
    escape_on = args.disabled or escape_file_on \
        or _truthy(os.environ.get(escape_env)) \
        or _truthy(os.environ.get(DEFAULT_ESCAPE_ENV))
    mode = "apply" if (args.apply and not escape_on) else "dry-run"
    if perr:
        actions = _tier_actions({}, "normal")
        s = _summary_base(mode, args.apply, "unknown", None, perr, actions,
                          escape_on, 0,
                          _actions_log(actions, escape_on, "unknown"))
        s["config"] = perr
        _attach_policy_metadata(s, {}, policy_path, None, 0, "config:%s" % perr, now)
        if escape_on:
            _emit(out, "escape", action="halt", escape="on",
                  reason="escape-switch", config=perr)
        else:
            _emit(out, "config_missing" if perr == "missing" else "config_error",
                  config=perr, path=policy_path)
        # Escape is fully inert: no heartbeat/state write.
        _emit_summary(out, s, None)
        return 0 if perr == "missing" else 2

    roots = _resolve_roots(policy, args)
    manifest_schema = _manifest_schema(policy)
    if args.bridge_db:
        roots["bridge_db"] = _expand(args.bridge_db)
    codeg_cfg = policy.get("codeg_db", {}) if isinstance(policy, dict) else {}
    codeg_path = args.codeg_db or codeg_cfg.get("path") or ""
    codeg = RU.CodegStateResolver(_expand(codeg_path), codeg_cfg)
    tier, free_bytes, probe_source = _resolve_tier(policy, args)
    actions = _tier_actions(policy, tier)
    defaults = policy.get("defaults", {})
    cap_raw = args.max_reclaim_bytes
    if cap_raw is not None:
        cap_source = "cli:--max-reclaim-bytes"
    if cap_raw is None:
        cap_env_name = defaults.get("max_reclaim_bytes_env", DEFAULT_CAP_ENV)
        env_cap = os.environ.get(cap_env_name)
        if env_cap and str(env_cap).strip():
            try:
                cap_raw = int(str(env_cap).strip(), 10)
                cap_source = "env:%s" % cap_env_name
            except ValueError:
                cap_raw = None
        if cap_raw is None:
            cap_raw = int(defaults.get("max_reclaim_bytes_per_round",
                                       2147483648))
            cap_source = "policy:%s:defaults.max_reclaim_bytes_per_round" % policy_path
    cap = max(0, int(cap_raw))
    if escape_on:
        s = _summary_base(mode, args.apply, tier, free_bytes, probe_source,
                          actions, True, cap,
                          _actions_log(actions, True, tier))
        _attach_policy_metadata(s, policy, policy_path, roots, cap, cap_source, now)
        fields = {"action": "halt", "escape": "on",
                  "reason": "escape-switch:file" if escape_file_on
                  else "escape-switch",
                  "tier": tier, "actions_log": s["actions_log"]}
        if escape_file_on:
            fields["escape_file"] = escape_file
        _emit(out, "escape", **fields)
        # Escape is fully inert: no lock, no heartbeat/state/alert write.
        _emit_summary(out, s, None)
        return 0

    # Apply gate: --apply is inert until the policy acknowledgement is given.
    # Checked before the lock is created so a blocked apply writes nothing.
    gate_ok, gate_info = _apply_gate(policy, args)
    if not gate_ok:
        s = _summary_base("dry-run", args.apply, tier, free_bytes,
                          probe_source, actions, False, cap,
                          _actions_log(actions, False, tier))
        _attach_policy_metadata(s, policy, policy_path, roots, cap, cap_source, now)
        s.update(gate_info)
        s["mode"] = "dry-run"
        s["apply_requested"] = True
        s["halted"] = True
        _emit(out, "apply_gate", state="blocked",
              reason=gate_info.get("apply_gate_reason"),
              env=gate_info.get("apply_gate_source"))
        # Blocked apply is inert: no lock, no state/heartbeat write.
        _emit_summary(out, s, None)
        return 2

    # Retention exit (hard expiry): after policy shadow.exit_date, apply is
    # refused before any lock/state/heartbeat/tree write. Re-registering a
    # new policy with new evidence is the only way to extend the window.
    exit_state = _shadow_exit_state(policy, now)
    if args.apply and exit_state.get("expired"):
        s = _summary_base("dry-run", args.apply, tier, free_bytes,
                          probe_source, actions, False, cap,
                          _actions_log(actions, False, tier))
        _attach_policy_metadata(s, policy, policy_path, roots, cap, cap_source,
                                now)
        s.update(gate_info)
        s["mode"] = "dry-run"
        s["apply_requested"] = True
        s["halted"] = True
        s["skipped"] = "retention-exit-expired"
        s["retention_exit"].update({
            "state": "expired",
            "reason": "retention-exit-expired",
        })
        _emit(out, "retention_exit", state="expired", action="halt",
              exit_date=exit_state.get("exit_date"),
              expires_at=exit_state.get("expires_at"),
              owner=exit_state.get("owner"), reason="retention-exit-expired")
        _emit_summary(out, s, None)
        return 2

    # Concurrency lock: lock-held yields without touching roots.
    lock_parent = os.path.dirname(os.path.abspath(roots["lock"])) or "."
    try:
        os.makedirs(lock_parent, exist_ok=True)
        lock_fd = os.open(roots["lock"],
                          os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    except OSError as exc:
        s = _summary_base(mode, args.apply, tier, free_bytes, probe_source,
                          actions, False, cap,
                          _actions_log(actions, False, tier))
        _attach_policy_metadata(s, policy, policy_path, roots, cap, cap_source, now)
        s["skipped"] = "lock-open-error:%s" % exc
        _emit(out, "error", error=s["skipped"])
        _emit_summary(out, s, args.heartbeat)
        return 0
    try:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            s = _summary_base(mode, args.apply, tier, free_bytes, probe_source,
                              actions, False, cap,
                              _actions_log(actions, False, tier))
            _attach_policy_metadata(s, policy, policy_path, roots, cap, cap_source, now)
            s["skipped"] = "lock-held"
            _emit(out, "lock", state="held", path=roots["lock"])
            _emit_summary(out, s, args.heartbeat)
            return 0

        plans = []
        summary = {"missing_roots": 0, "roots_scanned": 0, "errors": 0}
        global SA_OUT
        SA_OUT = out
        if tier == "unknown":
            actions = {"transcripts_archive": False, "trim_backups": False,
                       "reclaim_session_git": False,
                       "delete_expired_archives": False,
                       "lane_inbox_cleanup": False,
                       "bridge_db_maintenance": False}
        _plan_transcripts(policy, roots, now, tier, actions, plans, summary,
                          codeg)
        _plan_backups(policy, roots, now, tier, actions, plans, summary)
        _plan_session_git(policy, roots, now, tier, actions, plans, summary,
                          codeg)
        _plan_lane_inbox(policy, roots, now, tier, actions, plans, summary)
        _plan_bridge_db(policy, roots, tier, actions, plans, summary, args)
        _plan_unified_sources(policy, roots, now, tier, actions, plans, summary)
        protection = _protected_allowlist(policy, policy_path)
        protected_hits = 0
        for item in plans:
            if item["action"] == "skip":
                continue
            protected_root = _is_protected_path(item["path"], protection)
            if protected_root:
                item["would_action"] = item["action"]
                item["action"] = "skip"
                item["reason"] = "protected-path:%s" % protected_root
                item["bytes"] = 0
                item["op"] = None
                protected_hits += 1
        guards_cfg = policy.get("guards", {}) if isinstance(policy, dict) else {}
        do_cfg = guards_cfg.get("deleted_open", {}) \
            if isinstance(guards_cfg, dict) else {}
        if not isinstance(do_cfg, dict):
            do_cfg = {}
        if do_cfg.get("enabled", True):
            do_scan = RU.deleted_open_scan(
                _expand(do_cfg.get("proc_root") or "/proc"))
            deleted_guard = RU.deleted_open_guard(
                do_scan, do_cfg.get("stop_dispatch_bytes", 2 << 30))
        else:
            deleted_guard = {"state": "ok", "bytes": 0, "files": 0,
                             "stop_bytes": 0, "reason": "disabled"}
        _emit(out, "deleted_open", state=deleted_guard["state"],
              bytes=deleted_guard["bytes"], files=deleted_guard.get("files"),
              stop_bytes=deleted_guard.get("stop_bytes"),
              reason=deleted_guard.get("reason") or None)
        if deleted_guard["state"] != "ok":
            held = 0
            for item in plans:
                if item.get("op") == "transcript_archive" \
                        and item["action"] != "skip":
                    item["would_action"] = item["action"]
                    item["action"] = "skip"
                    item["reason"] = "dispatch-hold:deleted-open=%d>%d" % (
                        deleted_guard["bytes"],
                        deleted_guard["stop_bytes"])
                    item["bytes"] = 0
                    item["op"] = None
                    held += 1
            summary["dispatch_hold"] = held
            if args.apply and do_cfg.get("signal_path"):
                try:
                    RU.write_json_atomic(_expand(do_cfg["signal_path"]), {
                        "schema": "bridge-retention-dispatch-hold/v1",
                        "ts": int(now), "state": "hold",
                        "deleted_open_bytes": deleted_guard["bytes"],
                        "stop_bytes": deleted_guard["stop_bytes"],
                        "reason": deleted_guard.get("reason"),
                    })
                except OSError as exc:
                    summary["errors"] += 1
                    _emit(out, "error", error="dispatch-hold-write:%s" % exc)
        guard_blocked = 0
        for item in plans:
            if item["action"] == "skip":
                continue
            if item.get("op") in UNIFIED_APPLY_OPS:
                continue
            ok_guard, why_guard, _rule = _validate_apply_item(
                item, roots, policy, protection)
            if not ok_guard:
                item["would_action"] = item["action"]
                item["action"] = "skip"
                item["reason"] = "guard-blocked:%s" % why_guard
                item["bytes"] = 0
                item["op"] = None
                guard_blocked += 1
        planned_before_cap = sum(int(it["bytes"]) for it in plans
                                 if it["action"] != "skip")
        cap_hits = _apply_cap(plans, cap, out)
        wm = policy.get("watermark", {}) if isinstance(policy, dict) else {}
        projection = _watermark_projection(
            free_bytes, planned_before_cap, cap,
            wm.get("low_below_gib", 9.5), wm.get("critical_below_gib", 8.5),
            applied=args.apply, cap_hits=cap_hits,
            missing_roots=summary["missing_roots"], errors=summary["errors"])
        _emit(out, "watermark_projection",
              state=("reachable" if projection.get("single_round_can_reach_low")
                     else "deficit"),
              free_bytes=projection.get("free_bytes"),
              planned_reclaim_bytes=projection.get("planned_reclaim_bytes"),
              reclaimable_this_round_bytes=projection.get(
                  "reclaimable_this_round_bytes"),
              cap_bytes=projection.get("cap_bytes"),
              projected_free_bytes=projection.get("projected_free_bytes"),
              deficit_to_low_bytes=projection.get("deficit_to_low_bytes"),
              rounds_to_low=projection.get("rounds_to_low"),
              next_round_required=projection.get("next_round_required"),
              blockers=projection.get("blockers"))
        run_id = "%s-%d" % (time.strftime("%Y%m%dT%H%M%SZ",
                                        time.gmtime(now)), os.getpid())
        plan_sha = RU.plan_sha256(plans)
        source_roots = {
            "transcripts": [roots["transcripts"], roots["pi"]],
            "session-backups": [roots["backups"]],
            "session-git": [roots["session_git"]],
            "lane-inbox": [roots["lane_inbox"]],
            "bridge-db": [roots["bridge_db"]],
            "claude-projects": [roots["claude_projects"]],
            "audit-log": [roots["audit_log"]],
            "db-baks": [r for r in (roots["db_baks"],
                                    roots.get("codeg_db_baks")) if r],
            "acp-binaries": [roots["acp_binaries"]],
            "docker-images": [roots["docker_inventory"]],
            "executor-telemetry": [roots["executor_telemetry"]],
        }
        manifest_base = RU.build_manifest(
            mode, run_id, tier, now, policy_path, policy, source_roots, plans,
            cap, cap_source, plan_sha,
            guards={"deleted_open": deleted_guard,
                    "dispatch_hold": summary.get("dispatch_hold", 0),
                    "watermark_accel": guards_cfg.get(
                        "watermark_accel", {})},
            watermark=projection)
        if not args.apply and args.dry_run_manifest:
            try:
                RU.write_json_atomic(_expand(args.dry_run_manifest), manifest_base)
            except OSError as exc:
                summary["errors"] += 1
                _emit(out, "error", error="manifest-write:%s" % exc)
        manifest_path = roots["manifest"]
        manifest_why = ""
        if args.apply:
            manifest_ok, manifest_why = _manifest_preflight(manifest_path)
            if not manifest_ok:
                s = _summary_base(mode, args.apply, tier, free_bytes,
                                  probe_source, actions, False, cap,
                                  _actions_log(actions, False, tier))
                _attach_policy_metadata(s, policy, policy_path, roots, cap,
                                        cap_source, now)
                s.update(gate_info)
                s.update({
                    "skipped": "manifest-preflight-failed",
                    "reclaimed_bytes": 0,
                    "actions": 0,
                    "items": len(plans),
                    "errors": summary["errors"] + 1,
                    "now": int(now),
                    "watermark_projection": projection,
                    "guard_blocked": int(guard_blocked),
                    "manifest_path": manifest_path,
                    "manifest_schema": manifest_schema,
                    "manifest_written": False,
                    "manifest_deleted_count": 0,
                    "manifest_failed_count": 0,
                    "limit_hits": {
                        "round_cap": int(cap_hits),
                        "protected_paths": int(protected_hits),
                        "total": int(cap_hits + protected_hits),
                    },
                })
                _emit(out, "error",
                      error="manifest-preflight-failed:%s" % manifest_why,
                      path=manifest_path)
                _emit_summary(out, s, None)
                return 2

        shadow_doc = None
        if args.shadow_records and not args.apply:
            try:
                shadow_doc = _write_shadow_records(
                    args.shadow_records, policy, tier, now, plans,
                    projection=projection)
            except Exception as exc:
                summary["errors"] += 1
                _emit(out, "error", error="shadow-records-failed:%s" % exc)

        settle = float(policy.get("transcripts", {}).get(
            "settle_seconds", 1.0))
        if args.apply and not escape_on and settle > 0 and any(
                p["action"] != "skip" and p.get("op") == "transcript_archive"
                for p in plans):
            time.sleep(settle)

        reclaimed = 0
        action_count = 0
        planned_selected_bytes = sum(int(it["bytes"]) for it in plans
                                     if it["action"] != "skip")
        deleted_records = []
        failed_records = []
        applied_records = []
        for item in plans:
            if item["action"] == "skip":
                _emit_item(out, item, mode)
                continue
            if not args.apply:
                _emit_item(out, item, "dry-run", applied=None)
                continue
            original_action = item["action"]
            rule = APPLY_RULES.get(item.get("op")) or {}
            op = item.get("op")
            if op in APPLY_RULES:
                ok_guard, why_guard, rule2 = _validate_apply_item(
                    item, roots, policy, protection)
                rule = rule2 or rule
            elif op in UNIFIED_APPLY_OPS:
                ok_guard, why_guard = True, ""
            else:
                ok_guard, why_guard = False, "op-not-allowlisted:%s" % (op,)
            if not ok_guard:
                ok, actual, detail = False, 0, "guard-blocked:%s" % why_guard
            else:
                try:
                    if item["op"] == "transcript_archive":
                        ok, actual, detail = _apply_transcript_archive(
                            item, roots, now, settle)
                    elif item["op"] == "delete_archive":
                        ok, actual, detail = _apply_delete_archive(item, roots, now)
                    elif item["op"] == "delete_backup":
                        ok, actual, detail = _apply_delete_backup(item)
                    elif item["op"] == "delete_session_git":
                        ok, actual, detail = _apply_delete_session_git(item)
                    elif item["op"] == "delete_lane_inbox":
                        ok, actual, detail = _apply_delete_lane_inbox(item)
                    elif item["op"] == "prune_lane_events":
                        ok, actual, detail = _apply_prune_lane_events(
                            item, policy, args)
                    elif item["op"] == "prune_lane_inbox":
                        ok, actual, detail = _apply_prune_lane_inbox(
                            item, policy, args)
                    elif item["op"] == "prune_telemetry_history":
                        ok, actual, detail = \
                            _apply_prune_telemetry_history(
                                item, policy, args)
                    elif item["op"] == "checkpoint_wal":
                        ok, actual, detail = _apply_checkpoint_wal(
                            item, policy, args)
                    elif item["op"] == "claude_archive":
                        ok, actual, detail = _apply_claude_archive(
                            item, roots, now)
                    elif item["op"] == "rotate_audit_log":
                        ok, actual, detail = _apply_rotate_audit(item)
                    elif item["op"] == "delete_audit_archive":
                        ok, actual, detail = _apply_delete_audit_archive(item)
                    elif item["op"] == "delete_db_bak":
                        ok, actual, detail = _apply_delete_db_bak(item)
                    elif item["op"] == "delete_executor_telemetry_segment":
                        ok, actual, detail = \
                            _apply_delete_executor_telemetry_segment(item)
                    elif item["op"] == "delete_acp_binary":
                        ok, actual, detail = _apply_delete_acp_binary(item)
                    elif item["op"] == "delete_docker_image":
                        ok, actual, detail = _apply_docker_image(item)
                    elif item["op"] == "delete_docker_container":
                        ok, actual, detail = _apply_docker_container(item)
                    else:
                        ok, actual, detail = False, 0, "unknown-op"
                except Exception as exc:
                    ok, actual, detail = False, 0, "apply-error:%s" % exc
            if not ok:
                item["action"] = "skip"
                item["reason"] = "apply-failed:%s" % detail
                item["bytes"] = 0
                failed_records.append({
                    "data_class": item["data_class"],
                    "path": item["path"],
                    "action": original_action,
                    "bytes": 0,
                    "reason": item["reason"],
                    "regenerable": bool(rule.get("regenerable", False)),
                    "rollback": _rollback_for_item(item, rule),
                })
                applied_records.append({
                    "data_class": item["data_class"], "path": item["path"],
                    "action": "apply-failed", "bytes": 0,
                    "reason": item["reason"]})
                _emit_item(out, item, "apply", applied=False)
                continue
            item["bytes"] = int(actual)
            item["reason"] = "%s:%s" % (item["reason"], detail)
            reclaimed += int(actual)
            action_count += 1
            deleted_records.append({
                "data_class": item["data_class"],
                "path": item["path"],
                "action": original_action,
                "bytes": int(actual),
                "reason": item["reason"],
                "regenerable": bool(rule.get("regenerable", False)),
                "rollback": _rollback_for_item(item, rule),
            })
            applied_records.append({
                "data_class": item["data_class"], "path": item["path"],
                "action": item["action"], "bytes": int(actual),
                "reason": detail})
            _emit_item(out, item, "apply", applied=True)
        manifest_doc = None
        manifest_written = False
        manifest_error = ""
        if args.apply:
            manifest_doc = _build_apply_manifest(
                policy, policy_path, roots, now, tier, cap, cap_hits,
                protected_hits, guard_blocked, planned_selected_bytes,
                reclaimed, deleted_records, failed_records)
            try:
                _write_state_atomic(manifest_path, manifest_doc)
                manifest_written = True
            except Exception as exc:
                manifest_error = str(exc)
                summary["errors"] += 1
                _emit(out, "error",
                      error="manifest-write-failed:%s" % manifest_error,
                      path=manifest_path)

        audit_info = {"db": roots["bridge_db"], "rows": 0,
                      "status": "not-apply"}
        if args.apply:
            if RU.audit_table_exists(roots["bridge_db"]):
                try:
                    rows = RU.write_audit_rows(
                        roots["bridge_db"], run_id, int(now * 1000), mode,
                        tier, plan_sha, applied_records)
                    audit_info = {"db": roots["bridge_db"], "rows": rows,
                                  "status": "written"}
                except Exception as exc:
                    audit_info = {"db": roots["bridge_db"], "rows": 0,
                                  "status": "error", "error": str(exc)}
                    summary["errors"] += 1
                    _emit(out, "error", error="retention-audit-write:%s" % exc)
            else:
                audit_info = {"db": roots["bridge_db"], "rows": 0,
                              "status": "skipped",
                              "reason": "table-missing:no-adhoc-schema"}
        if args.apply and args.apply_manifest:
            prior_sha = ""
            prior_manifest = _expand(args.manifest) if args.manifest else ""
            if prior_manifest and os.path.isfile(prior_manifest):
                try:
                    with open(prior_manifest, "r", encoding="utf-8") as fh:
                        prior_sha = json.load(fh).get("plan_sha256") or ""
                except (OSError, ValueError):
                    prior_sha = ""
            apply_doc = dict(manifest_base)
            apply_doc["schema"] = RU.APPLY_MANIFEST_SCHEMA
            apply_doc["mode"] = "apply"
            apply_doc["plan_sha256"] = plan_sha
            apply_doc["manifest_matches_plan"] = (
                prior_sha == plan_sha) if prior_sha else True
            apply_doc["manifest_source"] = (prior_manifest if prior_sha
                                            else "self")
            apply_doc["dry_run_plan_sha256"] = prior_sha or None
            apply_doc["summary"] = {
                "reclaimed_bytes": int(reclaimed),
                "actions": int(action_count),
                "planned_candidates": manifest_base["candidates_total"],
            }
            apply_doc["applied"] = applied_records
            apply_doc["failed"] = [r for r in applied_records
                                  if r["action"] == "apply-failed"]
            apply_doc["audit"] = audit_info
            try:
                RU.write_json_atomic(_expand(args.apply_manifest), apply_doc)
            except OSError as exc:
                summary["errors"] += 1
                _emit(out, "error", error="apply-manifest-write:%s" % exc)

        if not args.apply:
            reclaimed = sum(int(it["bytes"]) for it in plans
                            if it["action"] != "skip")
            action_count = sum(1 for it in plans if it["action"] != "skip")
        s = _summary_base(mode, args.apply, tier, free_bytes, probe_source,
                          actions, False, cap,
                          _actions_log(actions, False, tier))
        _attach_policy_metadata(s, policy, policy_path, roots, cap, cap_source, now)
        s.update(gate_info)
        s.update({
            "shadow_records": args.shadow_records,
            "shadow_would_delete_count": len((shadow_doc or {}).get(
                "would_delete") or []) if shadow_doc else None,
            "shadow_would_reclaim_bytes": (shadow_doc or {}).get(
                "would_reclaim_bytes") if shadow_doc else None,
            "shadow_exit_date": ((policy.get("shadow") or {}).get(
                "exit_date") if isinstance(policy, dict) else None),
            "shadow_verify_within_hours": ((policy.get("shadow") or {}).get(
                "verify_within_hours") if isinstance(policy, dict) else None),
            "shadow_halt_rollback_within_hours": ((
                policy.get("shadow") or {}).get(
                    "halt_rollback_within_hours")
                if isinstance(policy, dict) else None),
            "shadow_owner": ((policy.get("shadow") or {}).get(
                "owner") if isinstance(policy, dict) else None),
            "reclaimed_bytes": int(reclaimed),
            "actions": int(action_count),
            "run_id": run_id,
            "plan_sha256": plan_sha,
            "manifest": args.manifest,
            "apply_manifest": args.apply_manifest,
            "audit": audit_info,
            "deleted_open": deleted_guard,
            "dispatch_hold": summary.get("dispatch_hold", 0),
            "skipped": sum(1 for it in plans if it["action"] == "skip"),
            "missing_roots": summary["missing_roots"],
            "roots_scanned": summary["roots_scanned"],
            "errors": summary["errors"],
            "session_git": summary.get("session_git") or {},
            "executor_telemetry": summary.get("executor_telemetry") or {},
            "items": len(plans),
            "now": int(now),
            "watermark_projection": projection,
            "limit_hits": {
                "round_cap": int(cap_hits),
                "protected_paths": int(protected_hits),
                "total": int(cap_hits + protected_hits),
            },
            "guard_blocked": int(guard_blocked),
            "manifest_path": manifest_path,
            "manifest_schema": manifest_schema,
            "manifest_written": bool(manifest_written),
            "manifest_deleted_count": len(deleted_records)
            if args.apply else 0,
            "manifest_failed_count": len(failed_records)
            if args.apply else 0,
            "manifest_error": manifest_error,
            "writes": int(action_count) if args.apply else 0,
        })
        _maybe_alert(s, policy, args, now)
        _emit_summary(out, s, args.heartbeat)
        if args.apply:
            try:
                _write_state_atomic(roots["state"], s)
            except OSError:
                pass
        return 1 if manifest_error else 0
    finally:
        try:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(lock_fd)


if __name__ == "__main__":
    sys.exit(main())
