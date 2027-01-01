#!/usr/bin/python3
"""Image retention policy: live image + 1 rollback, delete only older.

Default is dry-run; --apply required to actually remove images. Two modes:

  * --inventory FILE (audit/offline, dry-run only): reads a JSON image
    inventory (schema bridge-image-inventory/v1) with "running_images"
    (mandatory; empty list means known none), optional "live_images", and
    "images": [{id, repo, tags, created_at|created_ts}]. Used by smoke tests
    and audits since this workspace has no docker command. --apply with
    --inventory is refused (never pretends to delete from a file).
  * live docker (default): enumerates `docker image ls` + `docker image
    inspect` and `docker ps` (running image IDs). A repo with no known live
    image is skipped entirely; any unparseable/conflicting inventory skips
    the affected repo (fail-safe: when in doubt do not delete).

Policy per managed repo (--repo-prefix, default "bridge-"):
  * live/running/--live-image/--running-image IDs are always kept;
  * newest 1 non-live image per repo is kept as rollback (default);
  * images labelled bridge.keep=true are always kept (keep-label) and do
    not consume a rollback slot; images referenced by a non-dead-state
    container (running/paused/...) or a bridge.keep=true container are
    kept (keep-container); stopped containers of candidates are removed
    before their image in apply mode;
  * older non-live images are candidates; if a candidate's created time is
    tied with the last kept rollback boundary, keep all tied records;
  * only managed repos are touched; running images are re-read immediately
    before --apply deletion and deletion is skipped if that probe fails;
  * escape switch: BRIDGE_IMAGE_RETENTION_DISABLED=1|true|yes|on or
    --disabled stops everything (zero docker calls, zero writes, exit 0).

Live mode prunes only repo-prefixed images. Exit codes: 0 ok, 2 bad args/
inventory, 3 one or more docker rm failures.
"""
import argparse
import datetime as dt
import json
import os
import re
import subprocess
import sys
import time

GIB = 1 << 30
DEFAULT_REPO_PREFIX = "bridge-"
DEFAULT_KEEP_ROLLBACKS = 1
ENV_DISABLED = "BRIDGE_IMAGE_RETENTION_DISABLED"
ENV_PREFIX = "BRIDGE_IMAGE_RETENTION_REPO_PREFIX"
ENV_KEEP = "BRIDGE_IMAGE_RETENTION_KEEP_ROLLBACKS"
ISO_RE = re.compile(
    r"^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d+))?"
    r"(Z|[+-]\d{2}:?\d{2})?$")


def _truthy(raw):
    return str(raw or "").strip().lower() in ("1", "true", "yes", "on")


def parse_timestamp(value):
    """Parse Unix seconds (or ms/us/ns), or RFC3339-ish string; None if bad."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        v = float(value)
        if v <= 0:
            return None
        if v > 1e17:      # nanoseconds
            v /= 1e9
        elif v > 1e14:    # microseconds
            v /= 1e6
        elif v > 1e11:    # milliseconds
            v /= 1e3
        return v
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            return float(text)
        except ValueError:
            pass
        m = ISO_RE.match(text)
        if not m:
            return None
        date_part, time_part, frac, tz = m.groups()
        frac = ((frac or "") + "000000")[:6]
        tz_norm = "+00:00" if tz in (None, "Z") else tz
        if len(tz_norm) == 5 and tz_norm[0] in "+-":
            tz_norm = tz_norm[:3] + ":" + tz_norm[3:]
        try:
            parsed = dt.datetime.fromisoformat(
                "%sT%s.%s%s" % (date_part, time_part, frac, tz_norm))
        except ValueError:
            return None
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=dt.timezone.utc)
        ts = parsed.timestamp()
        # Reproducible builds stamp Created=epoch0; that is unknown, not
        # a real ordering key (all images tie at boundary, candidates=0).
        return ts if ts > 0 else None
    return None


def repo_from_record(rec):
    repo = rec.get("repo")
    if isinstance(repo, str) and repo.strip():
        return repo.strip()
    tags = rec.get("tags") or rec.get("repo_tags") or []
    if isinstance(tags, str):
        tags = [tags]
    if isinstance(tags, list):
        for tag in tags:
            if not isinstance(tag, str) or not tag.strip():
                continue
            tag = tag.strip()
            if "@" in tag:
                return tag.split("@", 1)[0] or None
            if ":" in tag:
                name = tag.rsplit(":", 1)[0]
                if name:
                    return name
    return None



KEEP_LABEL = "bridge.keep"
STOPPED_CONTAINER_STATES = ("exited", "created", "dead")


def _labels_of(rec):
    labels = rec.get("labels")
    if not isinstance(labels, dict):
        cfg = rec.get("Config") or rec.get("config") or {}
        labels = cfg.get("Labels") or cfg.get("labels") if isinstance(cfg, dict) else None
    if not isinstance(labels, dict):
        return {}
    return {str(k): str(v) for k, v in labels.items()}


def _size_of(rec):
    for key in ("unique_bytes", "size_bytes", "size", "Size"):
        val = rec.get(key)
        if isinstance(val, bool):
            continue
        try:
            size = int(val)
        except (TypeError, ValueError):
            continue
        if size >= 0:
            return size
    return 0


def _size_known(rec):
    for key in ("unique_bytes", "size_bytes", "size", "Size"):
        val = rec.get(key)
        if isinstance(val, bool):
            continue
        try:
            if int(val) >= 0:
                return True
        except (TypeError, ValueError):
            continue
    return False


def has_keep_label(rec):
    return _truthy(_labels_of(rec).get(KEEP_LABEL))


def normalize_inventory(doc):
    """Validate inventory; returns (running_ids, live_ids, records, errors)."""
    errors = []
    running = set()
    live = set()
    records = []
    if not isinstance(doc, dict):
        return running, live, records, ["inventory-root-not-object"]
    if "running_images" not in doc or not isinstance(doc.get("running_images"), list):
        return running, live, records, ["running_images-missing-or-not-list"]
    for key, bucket in (("running_images", running), ("live_images", live)):
        vals = doc.get(key, [])
        if not isinstance(vals, list):
            errors.append("%s-not-list" % key)
            continue
        for val in vals:
            if not isinstance(val, str) or not val.strip():
                errors.append("%s-invalid-entry" % key)
                continue
            bucket.add(val.strip())
    images = doc.get("images")
    if not isinstance(images, list):
        return running, live, records, errors + ["images-missing-or-not-list"]
    for idx, rec in enumerate(images):
        if not isinstance(rec, dict):
            errors.append("image[%d]-not-object" % idx)
            continue
        image_id = rec.get("id") or rec.get("image_id")
        if not isinstance(image_id, str) or not image_id.strip():
            errors.append("image[%d]-missing-id" % idx)
            continue
        image_id = image_id.strip()
        repo = repo_from_record(rec)
        tags = rec.get("tags") or rec.get("repo_tags") or []
        if isinstance(tags, str):
            tags = [tags]
        if not isinstance(tags, list):
            tags = []
        raw_ts = rec.get("created_at", rec.get("created_ts",
                                               rec.get("created")))
        ts = parse_timestamp(raw_ts)
        if ts is None:
            labels = rec.get("labels") or {}
            if isinstance(labels, dict):
                ts = parse_timestamp(
                    labels.get("org.opencontainers.image.created"))
            if ts is None:
                ts = parse_timestamp(rec.get("label_created"))
        # ts=None is handled fail-safe per repo in plan_retention
        if rec.get("running") is True:
            running.add(image_id)
        if rec.get("live") is True:
            live.add(image_id)
        records.append({"id": image_id, "repo": repo, "ts": ts,
                        "tags": [str(t) for t in tags],
                        "running": bool(rec.get("running")),
                        "live": bool(rec.get("live")),
                        "labels": _labels_of(rec),
                        "size_bytes": _size_of(rec),
                        "size_known": _size_known(rec)})
    return running, live, records, errors


MANAGED_BASENAMES = {"colab-lab"}
# GHCR rename transition (2027-01-01): new packages are
# helloworld-bridge-<target>; old bridge-<target> stock stays managed
# via the configured prefix. Both names must remain prune-managed.
MANAGED_PREFIXES = ("helloworld-bridge-",)


def is_managed_repo(repo, repo_prefix):
    """Managed if basename matches prefix (ghcr.io/o/bridge-control) or is
    a known sibling image (colab-lab). Full-path startswith never matched
    registry-qualified repos, so prune silently kept everything unmanaged
    (2026-12-24 storage audit: 9 versions x 717MB unique)."""
    if not repo:
        return False
    base = repo.rsplit("/", 1)[-1]
    return (repo.startswith(repo_prefix) or base.startswith(repo_prefix)
            or base.startswith(MANAGED_PREFIXES)
            or base in MANAGED_BASENAMES)



def normalize_containers(doc):
    """Containers from inventory doc: [{id, image_id|image, state|status,
    labels}]. Bad entries are dropped (never deletion candidates)."""
    out = []
    if not isinstance(doc, dict):
        return out
    for rec in doc.get("containers") or []:
        if not isinstance(rec, dict):
            continue
        cid = rec.get("id") or rec.get("container_id")
        image_id = rec.get("image_id") or rec.get("image")
        state = str(rec.get("state") or rec.get("status") or "").strip().lower()
        if not (isinstance(cid, str) and cid.strip()
                and isinstance(image_id, str) and image_id.strip() and state):
            continue
        out.append({"id": cid.strip(), "image_id": image_id.strip(),
                    "state": state, "labels": _labels_of(rec)})
    return out


def plan_container_candidates(containers, candidate_ids):
    """Stopped containers of candidate images only; running/paused and
    bridge.keep=true containers are never candidates."""
    return [c for c in containers
            if c["image_id"] in candidate_ids
            and c["state"] in STOPPED_CONTAINER_STATES
            and not has_keep_label(c)]


def protected_container_image_ids(containers):
    """Images referenced by a non-dead-state container (running/paused/
    restarting/...) or by a bridge.keep=true container: never candidates."""
    return {c["image_id"] for c in containers
            if c["state"] not in STOPPED_CONTAINER_STATES
            or has_keep_label(c)}



def _with_sizes(plan, records):
    by_id = {}
    for rec in records:
        by_id.setdefault(rec["id"], rec)
    for item in plan:
        rec = by_id.get(item["id"]) or {}
        item.setdefault("size_bytes", rec.get("size_bytes") or 0)
        item.setdefault("size_known", bool(rec.get("size_known")))
    return plan


def plan_retention(records, running_ids, live_ids, repo_prefix,
                   keep_rollbacks, inventory_errors=(),
                   container_protected_ids=()):
    """Pure planner. Returns (plan, skipped_groups). Never raises on bad data."""
    plan = []
    skipped = []
    by_repo = {}
    unknown_ts_ids = set()
    for rec in records:
        repo = rec.get("repo")
        if not is_managed_repo(repo, repo_prefix):
            plan.append({"decision": "keep-unmanaged", "id": rec["id"],
                         "repo": repo or "", "ts": rec.get("ts"),
                         "tags": rec.get("tags") or []})
            continue
        by_repo.setdefault(repo, []).append(rec)
        if rec.get("ts") is None:
            unknown_ts_ids.add(repo)
    # An id in multiple managed repos is ambiguous: protect it everywhere.
    id_repos = {}
    for rec in records:
        repo = rec.get("repo")
        if is_managed_repo(repo, repo_prefix):
            id_repos.setdefault(rec["id"], set()).add(repo)
    multi_repo_ids = {iid for iid, repos in id_repos.items() if len(repos) > 1}
    if inventory_errors:
        for repo in sorted(by_repo):
            skipped.append((repo, "inventory-errors:%s"
                            % ",".join(inventory_errors[:3])))
        for rec in records:
            repo = rec.get("repo") or ""
            if is_managed_repo(repo, repo_prefix):
                plan.append({"decision": "skip-group", "id": rec["id"],
                             "repo": repo, "ts": rec.get("ts"),
                             "tags": rec.get("tags") or [],
                             "reason": "inventory-errors"})
        return _with_sizes(plan, records), skipped
    live_tags = set()
    for rec in records:
        if rec["id"] in (running_ids | live_ids) or rec.get("running"):
            for t in rec.get("tags") or []:
                if ":" in t:
                    live_tags.add(t.rsplit(":", 1)[-1])
    for repo in sorted(by_repo):
        recs = by_repo[repo]
        live_here = {r["id"] for r in recs
                     if r["id"] in live_ids or r["running"]}
        # Sibling anchor: executor/colab share the deploy sha- tag with
        # running control/relay; same tag = same train, counts as live
        # anchor so the group is prunable instead of unknown-live skip.
        if not live_here and live_tags:
            live_here = {r["id"] for r in recs
                         if any(":" in t and t.rsplit(":", 1)[-1] in live_tags
                                for t in r.get("tags") or [])}
        # running_ids/live_ids from top-level are authoritative even if the
        # matching record is absent from images[].
        live_here |= {iid for iid in (running_ids | live_ids)
                      if any(r["id"] == iid for r in recs)}
        if repo in unknown_ts_ids:
            skipped.append((repo, "unknown-created-time"))
        elif not live_here:
            skipped.append((repo, "unknown-live-image"))
        elif any(r["id"] in multi_repo_ids for r in recs):
            skipped.append((repo, "ambiguous-multi-repo-image"))
        if skipped and skipped[-1][0] == repo:
            reason = skipped[-1][1]
            for r in recs:
                plan.append({"decision": "skip-group", "id": r["id"],
                             "repo": repo, "ts": r["ts"], "tags": r["tags"],
                             "reason": reason})
            continue
        # Deduplicate by id; conflicting duplicate rows => ambiguous group.
        by_id = {}
        conflict = False
        for r in recs:
            prev = by_id.get(r["id"])
            if prev is None:
                by_id[r["id"]] = r
            elif prev["ts"] != r["ts"]:
                conflict = True
        if conflict:
            skipped.append((repo, "conflicting-duplicate-id"))
            for r in recs:
                plan.append({"decision": "skip-group", "id": r["id"],
                             "repo": repo, "ts": r["ts"], "tags": r["tags"],
                             "reason": "conflicting-duplicate-id"})
            continue
        uniq = list(by_id.values())
        live_sorted = sorted([r for r in uniq if r["id"] in live_here],
                             key=lambda r: (-(r["ts"] or 0), r["id"]))
        for r in sorted([r for r in uniq if r["id"] not in live_here
                         and has_keep_label(r)],
                        key=lambda r: (-r["ts"], r["id"])):
            plan.append({"decision": "keep-label", "id": r["id"],
                         "repo": repo, "ts": r["ts"], "tags": r["tags"],
                         "reason": "bridge.keep=true"})
        for r in sorted([r for r in uniq if r["id"] not in live_here
                         and not has_keep_label(r)
                         and r["id"] in container_protected_ids],
                        key=lambda r: (-r["ts"], r["id"])):
            plan.append({"decision": "keep-container", "id": r["id"],
                         "repo": repo, "ts": r["ts"], "tags": r["tags"],
                         "reason": "non-dead-container-reference"})
        rollback = sorted([r for r in uniq if r["id"] not in live_here
                           and not has_keep_label(r)
                           and r["id"] not in container_protected_ids],
                          key=lambda r: (-r["ts"], r["id"]))
        for r in live_sorted:
            plan.append({"decision": "keep-live", "id": r["id"],
                         "repo": repo, "ts": r["ts"], "tags": r["tags"]})
        kept = rollback[:keep_rollbacks]
        older = rollback[keep_rollbacks:]
        boundary = kept[-1]["ts"] if kept else None
        for r in kept:
            plan.append({"decision": "keep-rollback", "id": r["id"],
                         "repo": repo, "ts": r["ts"], "tags": r["tags"]})
        for r in older:
            if boundary is not None and r["ts"] == boundary:
                plan.append({"decision": "keep-tied", "id": r["id"],
                             "repo": repo, "ts": r["ts"], "tags": r["tags"],
                             "reason": "same-created-timestamp-as-boundary"})
            else:
                plan.append({"decision": "delete-candidate", "id": r["id"],
                             "repo": repo, "ts": r["ts"], "tags": r["tags"]})
    return _with_sizes(plan, records), skipped


def _run(cmd, timeout=60):
    try:
        proc = subprocess.run(cmd, capture_output=True, text=True,
                              timeout=timeout, check=False)
        return proc.returncode, proc.stdout, proc.stderr
    except (OSError, subprocess.TimeoutExpired) as exc:
        return 127, "", str(exc)


def collect_docker_inventory():
    """Read live docker state; return (doc, error). Never guesses."""
    rc, out, err = _run(["docker", "image", "ls", "-q", "--no-trunc"])
    if rc != 0:
        return None, "docker-image-ls-failed:%s" % (err.strip()[:200] or rc)
    ids = sorted({line.strip() for line in out.splitlines() if line.strip()})
    records = []
    if ids:
        rc, out, err = _run(["docker", "image", "inspect"] + ids, timeout=120)
        if rc != 0:
            return None, "docker-image-inspect-failed:%s" % (err.strip()[:200] or rc)
        try:
            inspected = json.loads(out)
        except ValueError as exc:
            return None, "docker-inspect-json-failed:%s" % exc
        if not isinstance(inspected, list):
            return None, "docker-inspect-not-list"
        for item in inspected:
            if not isinstance(item, dict):
                continue
            rec = {
                "id": item.get("Id") or item.get("id"),
                "tags": item.get("RepoTags") or [],
                "created": item.get("Created") or item.get("created"),
                "labels": _labels_of(item),
            }
            if _size_known(item):  # absent Size must stay unknown, not 0
                rec["size_bytes"] = _size_of(item)
            records.append(rec)
    rc, out, err = _run(["docker", "ps", "-q", "--no-trunc"])
    if rc != 0:
        return None, "docker-ps-failed:%s" % (err.strip()[:200] or rc)
    cids = sorted({line.strip() for line in out.splitlines() if line.strip()})
    running = []
    if cids:
        rc, out, err = _run(["docker", "inspect", "--format", "{{.Image}}"]
                            + cids, timeout=120)
        if rc != 0:
            return None, "docker-ps-inspect-failed:%s" % (err.strip()[:200] or rc)
        running = sorted({line.strip() for line in out.splitlines()
                          if line.strip()})
    containers = _collect_containers_best_effort()
    return {"schema": "bridge-image-inventory/v1",
            "running_images": running, "images": records,
            "containers": containers}, ""


_CONTAINER_FMT = ("{{.Id}} {{.Image}} {{.State.Status}}"
                  "{{range $k, $v := .Config.Labels}}"
                  "{{if eq $k \"bridge.keep\"}} {{$v}}{{end}}{{end}}")


def _parse_container_lines(out):
    containers = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 3:
            continue
        labels = {KEEP_LABEL: parts[3]} if len(parts) > 3 else {}
        containers.append({"id": parts[0], "image_id": parts[1],
                           "state": parts[2].lower(), "labels": labels})
    return containers


def _collect_containers_best_effort():
    """All containers for dry-run reporting; failure yields [] (apply-time
    per-candidate probe + docker's own in-use guard remain authoritative)."""
    rc, out, _ = _run(["docker", "ps", "-aq", "--no-trunc"])
    if rc != 0:
        return []
    cids = sorted({line.strip() for line in out.splitlines() if line.strip()})
    if not cids:
        return []
    rc, out, _ = _run(["docker", "inspect", "--format", _CONTAINER_FMT]
                      + cids, timeout=120)
    if rc != 0:
        return []
    return _parse_container_lines(out)


def run_docker_prune(candidates, repo_prefix, out, stats=None):
    """Prune candidates in live mode after a fresh running/keep-label probe.

    Per candidate: remove its exited/created/dead containers first (never
    running/paused/bridge.keep=true), then the image. stats, if given, is
    filled with reclaimed_bytes/containers_removed for deleted images.
    """
    if stats is not None:
        stats.setdefault("reclaimed_bytes", 0)
        stats.setdefault("containers_removed", 0)
    if not candidates:
        return 0, 0
    fresh, err = collect_docker_inventory()
    if err or fresh is None:
        out("skip-apply running-probe-failed error=%s" % err)
        return 0, len(candidates)
    running_now, _, fresh_records, _ = normalize_inventory(fresh)
    keep_now = {r["id"] for r in fresh_records if has_keep_label(r)}
    tags_by_id = {}
    for r in fresh_records:
        tags_by_id.setdefault(r["id"], []).extend(r.get("tags") or [])
    rc = 0
    deleted = 0
    for cand in candidates:
        iid = cand["id"]
        if iid in running_now:
            out("skip-running-race image=%s repo=%s" % (iid, cand["repo"]))
            continue
        if iid in keep_now:
            out("skip-keep-label image=%s repo=%s" % (iid, cand["repo"]))
            continue
        removed = _remove_stopped_containers(iid, out)
        if stats is not None:
            stats["containers_removed"] += removed
        # Same id tagged in multiple repos (cozzy1141 fork + stickland1101)
        # blocks rm by id; untag every tag first (candidate already
        # excluded live/rollback in every managed group it appears in
        # via the planner's repo grouping), then rm by id.
        rc_rm, rm_out, rm_err = _run(["docker", "image", "rm", iid],
                                     timeout=120)
        if rc_rm != 0 and "multiple repositories" in (rm_err + rm_out):
            for tag in tags_by_id.get(iid, []):
                _run(["docker", "image", "rm", tag], timeout=120)
            rc_rm, rm_out, rm_err = _run(["docker", "image", "rm", iid],
                                         timeout=120)
            if rc_rm != 0 and "No such image" in (rm_err + rm_out):
                rc_rm = 0  # untagging the last tag removed the image
        if rc_rm == 0:
            deleted += 1
            if stats is not None and cand.get("size_known"):
                stats["reclaimed_bytes"] += cand.get("size_bytes") or 0
            out("deleted image=%s repo=%s size_bytes=%d"
                % (iid, cand["repo"], cand.get("size_bytes") or 0))
        else:
            rc = 3
            out("delete-failed image=%s repo=%s rc=%d error=%s"
                % (iid, cand["repo"], rc_rm,
                   (rm_err.strip() or rm_out.strip())[:200]))
    return deleted, rc



def _remove_stopped_containers(image_id, out):
    """Remove exited/created/dead containers of one candidate image.
    Probe failures are logged and return 0: `docker image rm` itself
    refuses while any container references the image, so it stays the
    final guard. bridge.keep=true containers are re-verified at delete
    time and never removed. Returns count removed."""
    removed = 0
    for status in STOPPED_CONTAINER_STATES:
        rc_ps, ps_out, _ = _run(
            ["docker", "ps", "-aq", "--filter", "ancestor=" + image_id,
             "--filter", "status=" + status], timeout=60)
        if rc_ps != 0:
            out("skip-container-probe image=%s status=%s rc=%d"
                % (image_id, status, rc_ps))
            continue
        cids = [c.strip() for c in ps_out.splitlines() if c.strip()]
        if not cids:
            continue
        rc_i, insp_out, _ = _run(
            ["docker", "inspect", "--format", _CONTAINER_FMT] + cids,
            timeout=60)
        if rc_i != 0:
            out("skip-container-probe image=%s status=%s inspect_rc=%d"
                % (image_id, status, rc_i))
            continue
        parsed = _parse_container_lines(insp_out)
        # Empty inspect output carries no keep-label evidence; the ps
        # status filter already proved stopped, so fall back to its ids.
        # Any parsed line is authoritative for state/label re-verification.
        safe = ([c["id"] for c in parsed
                 if c["state"] in STOPPED_CONTAINER_STATES
                 and not has_keep_label(c)] if parsed else list(cids))
        if not safe:
            continue
        rc_c, _, err_c = _run(["docker", "rm"] + safe, timeout=120)
        if rc_c == 0:
            removed += len(safe)
            out("removed-stopped-containers image=%s count=%d containers=%s"
                % (image_id, len(safe), ",".join(safe)))
        else:
            out("container-remove-failed image=%s count=%d rc=%d error=%s"
                % (image_id, len(safe), rc_c, err_c.strip()[:200]))
    return removed


def plan_json(doc):
    """Frozen JSON planner: inventory dict -> plan dict. Deletes nothing.

    keep = live + keep_rollbacks (default 1) per managed repo;
    reclaimed_bytes = sum of candidates' unique_bytes (known sizes only,
    unknown ones listed, never invented); candidates oldest first;
    container actions precede their image action.
    """
    if not isinstance(doc, dict):
        doc = {}
    raw_keep = doc.get("keep_rollbacks", DEFAULT_KEEP_ROLLBACKS)
    try:
        keep_rollbacks = int(raw_keep)
    except (TypeError, ValueError):
        keep_rollbacks = DEFAULT_KEEP_ROLLBACKS
    if keep_rollbacks < 1 or keep_rollbacks > 100:
        keep_rollbacks = DEFAULT_KEEP_ROLLBACKS
    inv = dict(doc)
    inv.setdefault("running_images", [])
    inv.setdefault("live_images", [])
    inv.setdefault("images", [])
    running, live, records, errors = normalize_inventory(inv)
    containers = normalize_containers(doc)
    plan, _skipped = plan_retention(
        records, running, live, DEFAULT_REPO_PREFIX, keep_rollbacks, errors,
        container_protected_ids=protected_container_image_ids(containers))
    decisions = {}
    candidates = []
    for item in plan:
        decisions[item["id"]] = item["decision"]
        if item["decision"] == "delete-candidate":
            candidates.append(item)
    candidates.sort(key=lambda c: (c["ts"] or 0, c["id"]))
    cont_candidates = plan_container_candidates(
        containers, {c["id"] for c in candidates})
    by_image = {}
    for cont in cont_candidates:
        by_image.setdefault(cont["image_id"], []).append(cont["id"])
    actions = []
    for cand in candidates:
        for cid in sorted(by_image.get(cand["id"], [])):
            actions.append({"kind": "container", "id": cid,
                            "image_id": cand["id"]})
        actions.append({"kind": "image", "id": cand["id"]})
    return {
        "schema": "bridge-image-prune-plan/v1",
        "dry_run": bool(doc.get("dry_run", True)),
        "deleted": 0,
        "keep_rollbacks": keep_rollbacks,
        "reclaimed_bytes": sum(c.get("size_bytes") or 0 for c in candidates
                               if c.get("size_known")),
        "unknown_size_candidates": [c["id"] for c in candidates
                                    if not c.get("size_known")],
        "keep": sorted(i for i, d in decisions.items()
                       if d != "delete-candidate"),
        "candidates": [c["id"] for c in candidates],
        "decisions": decisions,
        "actions": actions,
    }


def main(argv=None, out=print):
    parser = argparse.ArgumentParser(
        description="Keep live image + 1 rollback and delete older; dry-run "
                    "by default; escape BRIDGE_IMAGE_RETENTION_DISABLED=1")
    parser.add_argument("--inventory", default=None,
                        help="JSON inventory file (audit/smoke; dry-run only)")
    parser.add_argument("--repo-prefix",
                        default=os.environ.get(ENV_PREFIX, DEFAULT_REPO_PREFIX))
    parser.add_argument("--keep-rollbacks", default=None)
    parser.add_argument("--running-image", action="append", default=[],
                        help="extra known running image ID (repeatable)")
    parser.add_argument("--live-image", action="append", default=[],
                        help="extra known live image ID (repeatable)")
    parser.add_argument("--apply", action="store_true",
                        help="actually delete candidates (live docker mode only)")
    parser.add_argument("--disabled", action="store_true",
                        help="escape switch: stop everything, zero actions")
    args = parser.parse_args(argv)
    disabled = args.disabled or _truthy(os.environ.get(ENV_DISABLED))
    warnings = []
    raw_keep = (args.keep_rollbacks if args.keep_rollbacks is not None
                else os.environ.get(ENV_KEEP))
    keep_rollbacks = DEFAULT_KEEP_ROLLBACKS
    if raw_keep is not None and str(raw_keep).strip() != "":
        try:
            keep_rollbacks = int(str(raw_keep).strip(), 10)
        except ValueError:
            warnings.append("config-warning: keep_rollbacks=%r invalid; using %d"
                            % (raw_keep, DEFAULT_KEEP_ROLLBACKS))
    if keep_rollbacks < 1 or keep_rollbacks > 100:
        warnings.append("config-warning: keep_rollbacks=%r out of range [1,100]; "
                        "using %d" % (raw_keep, DEFAULT_KEEP_ROLLBACKS))
        keep_rollbacks = DEFAULT_KEEP_ROLLBACKS
    for w in warnings:
        print(w, file=sys.stderr)
    mode_label = "apply" if (args.apply and not args.inventory) else "dry-run"
    if disabled:
        out("summary mode=%s disabled=true managed_groups=0 kept_live=0 "
            "kept_rollbacks=0 candidates=0 deleted=0 skipped_groups=0 "
            "inventory=%s" % (mode_label, args.inventory or "docker"))
        return 0
    if args.inventory and args.apply:
        print("error: --apply is refused with --inventory; inventory mode is "
              "audit-only (use live docker mode to apply)", file=sys.stderr)
        return 2

    if args.inventory:
        try:
            with open(args.inventory, "r", encoding="utf-8") as fh:
                doc = json.load(fh)
        except (OSError, ValueError) as exc:
            print("error: cannot read inventory %r: %s" % (args.inventory, exc),
                  file=sys.stderr)
            return 2
        source_label = args.inventory
    else:
        doc, err = collect_docker_inventory()
        if err or doc is None:
            out("skip-all source=docker reason=%s" % (err or "probe-failed"))
            out("summary mode=%s disabled=false managed_groups=0 kept_live=0 "
                "kept_rollbacks=0 candidates=0 deleted=0 skipped_groups=0 "
                "inventory=docker error=%s" % (mode_label, err or "probe-failed"))
            return 0
        source_label = "docker"

    running, live, records, errors = normalize_inventory(doc)
    running |= set(args.running_image)
    live |= set(args.live_image)
    # Only errors about records/top-level are fatal for managed groups;
    # unparseable non-managed entries are reported but cannot affect plans.
    containers = normalize_containers(doc)
    plan, skipped = plan_retention(
        records, running, live, args.repo_prefix, keep_rollbacks, errors,
        container_protected_ids=protected_container_image_ids(containers))
    if errors:
        out("inventory-warning errors=%s" % ",".join(errors))
    counts = {"keep-live": 0, "keep-rollback": 0, "keep-tied": 0,
              "keep-label": 0, "keep-container": 0,
              "keep-unmanaged": 0, "delete-candidate": 0, "skip-group": 0}
    candidates = []
    for item in plan:
        dec = item["decision"]
        counts[dec] = counts.get(dec, 0) + 1
        if dec == "keep-unmanaged":
            if item["repo"]:
                out("keep-unmanaged image=%s repo=%s"
                    % (item["id"], item["repo"]))
            else:
                out("keep-unmanaged image=%s repo=unknown" % item["id"])
        elif dec == "skip-group":
            out("skip-group image=%s repo=%s reason=%s"
                % (item["id"], item["repo"], item["reason"]))
        elif dec == "delete-candidate":
            candidates.append(item)
            if mode_label == "apply":
                pass
            else:
                out("would-delete image=%s repo=%s created_ts=%s size_bytes=%d"
                    % (item["id"], item["repo"], item["ts"],
                       item.get("size_bytes") or 0))
        else:
            out("%s image=%s repo=%s created_ts=%s"
                % (dec, item["id"], item["repo"], item["ts"]))
    candidates.sort(key=lambda c: (c["ts"] or 0, c["id"]))
    container_candidates = plan_container_candidates(
        containers, {c["id"] for c in candidates})
    if mode_label != "apply":
        for cont in container_candidates:
            out("would-delete-container container=%s image=%s state=%s"
                % (cont["id"], cont["image_id"], cont["state"]))
    deleted = 0
    rc = 0
    stats = {}
    if mode_label == "apply":
        deleted, rc = run_docker_prune(candidates, args.repo_prefix, out,
                                       stats=stats)
        skipped_count = counts.get("skip-group", 0)
        out("apply-summary candidates=%d deleted=%d failed=%s"
            % (len(candidates), deleted,
               "yes" if rc else "no"))
    else:
        skipped_count = counts.get("skip-group", 0)
    managed_groups = len({item["repo"] for item in plan
                          if is_managed_repo(item["repo"], args.repo_prefix)
                          and item["decision"] != "keep-unmanaged"})
    reclaimed = (stats.get("reclaimed_bytes", 0) if mode_label == "apply"
                 else sum(c.get("size_bytes") or 0 for c in candidates
                          if c.get("size_known")))
    unknown_size = sum(1 for c in candidates if not c.get("size_known"))
    out("summary mode=%s disabled=false managed_groups=%d kept_live=%d "
        "kept_rollbacks=%d kept_tied=%d candidates=%d deleted=%d "
        "skipped_groups=%d unmanaged=%d keep_rollbacks=%d kept_label=%d "
        "container_candidates=%d containers_removed=%d reclaimed_bytes=%d "
        "unknown_size_candidates=%d inventory=%s"
        % (mode_label, managed_groups, counts.get("keep-live", 0),
           counts.get("keep-rollback", 0), counts.get("keep-tied", 0),
           len(candidates), deleted, skipped_count,
           counts.get("keep-unmanaged", 0), keep_rollbacks,
           counts.get("keep-label", 0), len(container_candidates),
           stats.get("containers_removed", 0), reclaimed, unknown_size,
           source_label))
    return rc


if __name__ == "__main__":
    sys.exit(main())
