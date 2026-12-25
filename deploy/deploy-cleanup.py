#!/usr/bin/python3
"""Post-deploy cleanup on the successful deployment path.

Single mechanism:
  * images: reuse deploy/image-retention.py (live + newest keep_rollbacks
    rollbacks kept; older managed images deleted; running images re-probed
    immediately before rm);
  * bridge.db snapshots under <state-dir>/db-backups: keep newest N (default
    1) plus the current run's snapshot; older snapshots deleted;
  * leftover `*-bak-*` quarantine containers: removed after successful deploy.

Safety: destructive cleanup only runs when --status PASS and --apply are both
given. FAILED/ROLLED_BACK/UNKNOWN paths perform zero deletions, so rollback
images, rollback DB snapshots and bak containers stay intact for recovery.
Escape switch: BRIDGE_DEPLOY_CLEANUP_DISABLED=1|true|yes|on or --disabled.

Output is JSON lines (event=item / event=summary) on stdout. Exit 0 unless bad
arguments; cleanup failures are reported in the summary and never turn a
successful deploy into a failure.
"""
import argparse
import contextlib
import importlib.util
import json
import os
import re
import shutil
import stat as statmod
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_STATE_DIR = "~/.local/state/bridge/deploy-agent"
ENV_DISABLED = "BRIDGE_DEPLOY_CLEANUP_DISABLED"
ENV_KEEP_ROLLBACKS = "BRIDGE_IMAGE_RETENTION_KEEP_ROLLBACKS"
ENV_REPO_PREFIX = "BRIDGE_IMAGE_RETENTION_REPO_PREFIX"
BAK_RE = re.compile(r"-bak-[A-Za-z0-9_.-]+$")
SNAPSHOT_RE = re.compile(r"^bridge-.+\.db$")


def _truthy(raw):
    return str(raw or "").strip().lower() in ("1", "true", "yes", "on")


def _emit(out, event, **fields):
    doc = {"event": event}
    doc.update(fields)
    out(json.dumps(doc, ensure_ascii=False, sort_keys=True,
                   separators=(",", ":")))


def _load_image_retention():
    path = os.path.join(HERE, "image-retention.py")
    spec = importlib.util.spec_from_file_location(
        "bridge_image_retention_cleanup", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


@contextlib.contextmanager
def _docker_path(docker_bin):
    """Make `docker` resolve to --docker-bin if provided."""
    if not docker_bin:
        yield
        return
    p = os.path.abspath(docker_bin)
    old_path = os.environ.get("PATH", "")
    if os.path.isdir(p):
        os.environ["PATH"] = p + os.pathsep + old_path
        try:
            yield
        finally:
            os.environ["PATH"] = old_path
        return
    if os.path.basename(p) == "docker":
        os.environ["PATH"] = os.path.dirname(p) + os.pathsep + old_path
        try:
            yield
        finally:
            os.environ["PATH"] = old_path
        return
    td = tempfile.mkdtemp(prefix="deploy-cleanup-docker-")
    try:
        os.symlink(p, os.path.join(td, "docker"))
        os.environ["PATH"] = td + os.pathsep + old_path
        yield
    finally:
        os.environ["PATH"] = old_path
        shutil.rmtree(td, ignore_errors=True)


def _run(argv, timeout=120):
    try:
        proc = subprocess.run(argv, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True,
                              timeout=timeout, check=False)
        return proc.returncode, proc.stdout, proc.stderr
    except (OSError, subprocess.SubprocessError) as exc:
        return 127, "", str(exc)


def _cleanup_images(args, effective_apply, out):
    res = {"source": "images", "candidates": 0, "deleted": 0, "failed": 0,
           "skipped": False, "error": "", "reclaimed_bytes": 0,
           "container_candidates": 0, "containers_removed": 0}
    mod = _load_image_retention()
    disabled = _truthy(os.environ.get(mod.ENV_DISABLED))
    if disabled:
        res["skipped"] = True
        res["error"] = "image-retention-disabled"
        _emit(out, "item", source="images", action="skip",
              reason="image-retention-disabled")
        return res
    if args.status != "PASS":
        res["skipped"] = True
        res["error"] = "status-not-pass"
        _emit(out, "item", source="images", action="skip",
              reason="status-not-pass:%s" % args.status)
        return res
    raw_keep = (args.keep_rollbacks if args.keep_rollbacks is not None
                else os.environ.get(ENV_KEEP_ROLLBACKS))
    keep = mod.DEFAULT_KEEP_ROLLBACKS
    if raw_keep is not None and str(raw_keep).strip() != "":
        try:
            keep = int(str(raw_keep).strip(), 10)
        except ValueError:
            keep = mod.DEFAULT_KEEP_ROLLBACKS
    if keep < 1 or keep > 100:
        keep = mod.DEFAULT_KEEP_ROLLBACKS
    if args.inventory:
        try:
            with open(args.inventory, "r", encoding="utf-8") as fh:
                doc = json.load(fh)
        except (OSError, ValueError) as exc:
            res["skipped"] = True
            res["error"] = "inventory-read-failed:%s" % exc
            _emit(out, "item", source="images", action="skip",
                  reason=res["error"])
            return res
        source_label = args.inventory
    else:
        doc, err = mod.collect_docker_inventory()
        if err or doc is None:
            res["skipped"] = True
            res["error"] = err or "docker-probe-failed"
            _emit(out, "item", source="images", action="skip",
                  reason="docker-probe-failed:%s" % res["error"])
            return res
        source_label = "docker"
    running, live, records, errors = mod.normalize_inventory(doc)
    containers = mod.normalize_containers(doc)
    plan, skipped = mod.plan_retention(
        records, running, live, args.repo_prefix, keep, errors,
        container_protected_ids=mod.protected_container_image_ids(containers))
    candidates = sorted(
        [p for p in plan if p.get("decision") == "delete-candidate"],
        key=lambda c: (c.get("ts") or 0, c["id"]))
    res["candidates"] = len(candidates)
    res["source_label"] = source_label
    res["kept_rollbacks"] = keep
    if errors:
        res["error"] = "inventory-errors:%s" % ",".join(errors[:3])
    cont_candidates = mod.plan_container_candidates(
        containers, {c["id"] for c in candidates})
    res["container_candidates"] = len(cont_candidates)
    if not effective_apply or args.inventory:
        res["reclaimed_bytes"] = sum(c.get("size_bytes") or 0
                                     for c in candidates
                                     if c.get("size_known"))
        for c in candidates:
            _emit(out, "item", source="images", action="would-delete",
                  id=c["id"], repo=c.get("repo"), created_ts=c.get("ts"),
                  size_bytes=c.get("size_bytes") or 0,
                  reason="older-than-live-plus-%d-rollbacks" % keep)
        for cont in cont_candidates:
            _emit(out, "item", source="images",
                  action="would-delete-container", id=cont["id"],
                  image_id=cont["image_id"], state=cont["state"])
        return res
    lines = []
    stats = {}
    deleted, rc = mod.run_docker_prune(
        candidates, args.repo_prefix, lines.append, stats=stats)
    res["reclaimed_bytes"] = stats.get("reclaimed_bytes", 0)
    res["containers_removed"] = stats.get("containers_removed", 0)
    for line in lines:
        action = "delete" if line.startswith("deleted ") else "image-result"
        _emit(out, "item", source="images", action=action, detail=line)
    res["deleted"] = int(deleted)
    if rc:
        res["failed"] = 1
        res["error"] = "docker-rm-failed"
    return res


def _list_bak_containers():
    rc, out, err = _run(["docker", "ps", "-a", "--format", "{{.Names}}"])
    if rc != 0:
        return None, "docker-ps-failed:%s" % (err.strip()[:200] or rc)
    names = []
    for line in out.splitlines():
        name = line.strip()
        if name and BAK_RE.search(name):
            names.append(name)
    return sorted(set(names)), ""


def _cleanup_bak_containers(args, effective_apply, out):
    res = {"source": "bak-containers", "candidates": 0, "deleted": 0,
           "failed": 0, "skipped": False, "error": ""}
    if args.status != "PASS":
        res["skipped"] = True
        res["error"] = "status-not-pass"
        _emit(out, "item", source="bak-containers", action="skip",
              reason="status-not-pass:%s" % args.status)
        return res
    names, err = _list_bak_containers()
    if err or names is None:
        res["skipped"] = True
        res["error"] = err
        _emit(out, "item", source="bak-containers", action="skip",
              reason="docker-probe-failed:%s" % err)
        return res
    protected = set(args.keep_container or [])
    names = [n for n in names if n not in protected]
    res["candidates"] = len(names)
    for name in names:
        if not effective_apply:
            _emit(out, "item", source="bak-containers", action="would-delete",
                  name=name, reason="quarantine-backup-after-pass")
            continue
        rc, rm_out, rm_err = _run(["docker", "rm", "-f", name])
        if rc == 0:
            res["deleted"] += 1
            _emit(out, "item", source="bak-containers", action="delete",
                  name=name, applied=True, reason="quarantine-backup-after-pass")
        else:
            res["failed"] += 1
            res["error"] = "docker-rm-failed"
            _emit(out, "item", source="bak-containers", action="delete",
                  name=name, applied=False,
                  reason="docker-rm-failed:%s"
                  % ((rm_err or rm_out).strip()[:200] or rc))
    return res


def _snapshot_entries(db_dir):
    entries = []
    try:
        names = os.listdir(db_dir)
    except OSError:
        return entries
    for name in names:
        if not SNAPSHOT_RE.match(name):
            continue
        path = os.path.join(db_dir, name)
        try:
            st = os.lstat(path)
        except OSError:
            continue
        if statmod.S_ISLNK(st.st_mode) or not statmod.S_ISREG(st.st_mode):
            continue
        entries.append({"name": name, "path": path, "mtime_ns": st.st_mtime_ns,
                        "size": st.st_size, "dev": st.st_dev,
                        "ino": st.st_ino})
    entries.sort(key=lambda e: (e["mtime_ns"], e["name"]))
    return entries


def _cleanup_db_snapshots(args, effective_apply, out):
    res = {"source": "db-snapshots", "candidates": 0, "deleted": 0,
           "failed": 0, "reclaimed_bytes": 0, "skipped": False,
           "error": "", "db_backup_dir": args.db_backup_dir}
    entries = _snapshot_entries(args.db_backup_dir)
    res["kept"] = len(entries)
    if args.status != "PASS":
        res["skipped"] = True
        res["error"] = "status-not-pass"
        _emit(out, "item", source="db-snapshots", action="skip",
              path=args.db_backup_dir, reason="status-not-pass:%s" % args.status)
        return res
    keep_n = max(1, int(args.keep_db_snapshots))
    protected = set()
    if entries:
        for e in entries[-keep_n:]:
            protected.add(e["path"])
        if args.current_run_id:
            for e in entries:
                if e["name"] == "bridge-%s.db" % args.current_run_id:
                    protected.add(e["path"])
    # Protect newest always (already in protected if keep_n >= 1).
    candidates = [e for e in entries if e["path"] not in protected]
    res["candidates"] = len(candidates)
    for e in candidates:
        if not effective_apply:
            res["reclaimed_bytes"] += int(e["size"])
            _emit(out, "item", source="db-snapshots", action="would-delete",
                  path=e["path"], bytes=e["size"],
                  reason="older-than-keep-%d" % keep_n)
            continue
        try:
            cur = os.lstat(e["path"])
            if statmod.S_ISLNK(cur.st_mode) \
                    or not statmod.S_ISREG(cur.st_mode) \
                    or (cur.st_dev, cur.st_ino) != (e["dev"], e["ino"]):
                res["failed"] += 1
                _emit(out, "item", source="db-snapshots", action="delete",
                      path=e["path"], applied=False,
                      reason="changed-before-unlink")
                continue
            os.unlink(e["path"])
            try:
                dfd = os.open(os.path.dirname(e["path"]), os.O_RDONLY)
                try:
                    os.fsync(dfd)
                finally:
                    os.close(dfd)
            except OSError:
                pass
            res["deleted"] += 1
            res["reclaimed_bytes"] += int(e["size"])
            _emit(out, "item", source="db-snapshots", action="delete",
                  path=e["path"], bytes=e["size"], applied=True,
                  reason="older-than-keep-%d" % keep_n)
        except OSError as exc:
            res["failed"] += 1
            res["error"] = "unlink-error:%s" % exc
            _emit(out, "item", source="db-snapshots", action="delete",
                  path=e["path"], applied=False,
                  reason="unlink-error:%s" % exc)
    res["kept"] = len(entries) - res["deleted"]
    return res


def main(argv=None, out=print):
    parser = argparse.ArgumentParser(
        description="Deployment-chain cleanup: old images, old bridge.db "
                    "snapshots and bak containers after a PASS deploy.")
    parser.add_argument("--status", default="UNKNOWN",
                        choices=["PASS", "ROLLED_BACK", "FAILED", "UNKNOWN",
                                 "DRY_RUN"])
    parser.add_argument("--state-dir", default=None)
    parser.add_argument("--db-backup-dir", default=None)
    parser.add_argument("--keep-db-snapshots", type=int, default=1)
    parser.add_argument("--current-run-id", default=None)
    parser.add_argument("--repo-prefix", default=os.environ.get(
        ENV_REPO_PREFIX, "bridge-"))
    parser.add_argument("--keep-rollbacks", default=None)
    parser.add_argument("--inventory", default=None,
                        help="image inventory JSON (audit/dry-run only)")
    parser.add_argument("--docker-bin", default=None,
                        help="docker executable or directory to probe")
    parser.add_argument("--keep-container", action="append", default=[])
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--disabled", action="store_true")
    args = parser.parse_args(argv)
    if not args.state_dir:
        args.state_dir = os.environ.get("BRIDGE_DEPLOY_STATE_DIR") \
            or os.path.expanduser(DEFAULT_STATE_DIR)
    args.state_dir = os.path.expanduser(args.state_dir)
    if not args.db_backup_dir:
        args.db_backup_dir = os.path.join(args.state_dir, "db-backups")
    args.db_backup_dir = os.path.expanduser(args.db_backup_dir)
    disabled = args.disabled or _truthy(os.environ.get(ENV_DISABLED))
    effective_apply = bool(args.apply and args.status == "PASS"
                           and not disabled)
    mode = "apply" if effective_apply else "dry-run"
    summary = {
        "schema": "bridge-deploy-cleanup/v1",
        "mode": mode, "status": args.status, "apply_requested": args.apply,
        "disabled": disabled, "reclaimed_bytes": 0, "actions": 0,
        "would_delete": 0, "failed": 0,
    }
    if disabled:
        summary["reason"] = "disabled"
        _emit(out, "summary", **summary)
        return 0
    with _docker_path(args.docker_bin):
        images = _cleanup_images(args, effective_apply, out)
        bak = _cleanup_bak_containers(args, effective_apply, out)
        snaps = _cleanup_db_snapshots(args, effective_apply, out)
    summary["images"] = images
    summary["bak_containers"] = bak
    summary["db_snapshots"] = snaps
    summary["reclaimed_bytes"] = int(snaps.get("reclaimed_bytes") or 0)
    summary["actions"] = int(images.get("deleted") or 0) \
        + int(bak.get("deleted") or 0) + int(snaps.get("deleted") or 0)
    summary["would_delete"] = int(
        (images.get("candidates") or 0) if not effective_apply else 0) \
        + int((bak.get("candidates") or 0) if not effective_apply else 0) \
        + int((snaps.get("candidates") or 0) if not effective_apply else 0)
    summary["failed"] = int(images.get("failed") or 0) \
        + int(bak.get("failed") or 0) + int(snaps.get("failed") or 0)
    _emit(out, "summary", **summary)
    return 0


if __name__ == "__main__":
    sys.exit(main())
