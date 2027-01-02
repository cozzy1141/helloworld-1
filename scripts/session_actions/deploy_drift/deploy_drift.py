"""Deploy drift reconciliation helpers."""

import copy
import math


_ALIASES = {
    "dash": ("bridge-dash", "dash"),
    "broker": ("bridge-cred-broker", "cred-broker", "broker"),
    "relay": ("bridge-relay", "relay"),
    "mcp": ("bridge-mcp-relay", "mcp-relay", "mcp"),
}

_FRESH_AGE_LIMIT = 300.0
_MAX_AGE = 86400.0
_FUTURE_SKEW_LIMIT = 60.0
_MS_EPOCH_THRESHOLD = 1e12


def _component_digest(component):
    if not isinstance(component, dict):
        return ""
    digest = component.get("digest")
    if digest is None:
        digest = component.get("digest_prefix")
    if not isinstance(digest, str):
        return ""
    digest = digest.strip()
    if digest.startswith("sha256:"):
        digest = digest[len("sha256:"):]
    return digest


def _find_container(name, containers):
    if not isinstance(containers, dict):
        return None
    for alias in _ALIASES.get(name, (name,)):
        if alias in containers:
            return containers[alias]
    return None


def components_ok(state, containers):
    if not isinstance(state, dict):
        return None, []
    components = state.get("components")
    if not isinstance(components, dict) or not components:
        return None, []

    parts = []
    for name, component in components.items():
        container = _find_container(name, containers)
        digest = _component_digest(component)
        if isinstance(container, dict):
            image = container.get("image") or ""
            status = container.get("status") or ""
        else:
            image = ""
            status = ""
        ok = bool(digest and digest in image and status == "running")
        parts.append("%s:%s" % (name, "ok" if ok else "BAD"))
    return all(part.endswith(":ok") for part in parts), parts


def snapshot_age(snap, now_ts):
    if not isinstance(snap, dict):
        return None
    ts = snap.get("ts")
    if isinstance(ts, bool) or not isinstance(ts, (int, float)):
        return None
    if not math.isfinite(ts) or not math.isfinite(now_ts):
        return None
    if ts <= 0:
        return None
    if ts > _MS_EPOCH_THRESHOLD:
        ts /= 1000.0
    age = float(now_ts) - float(ts)
    if age < -_FUTURE_SKEW_LIMIT or age >= _MAX_AGE:
        return None
    return age


def _parse_container_line(line):
    if "|" in line:
        fields = [field.strip() for field in line.split("|", 2)]
    else:
        fields = line.split(None, 2)
    if len(fields) < 2:
        return None
    name, image = fields[0], fields[1]
    if not name or not image:
        return None
    status = fields[2].strip() if len(fields) > 2 else ""
    if status.lower().startswith("up"):
        status = "running"
    return name, {"image": image, "status": status}


def parse_containers(out):
    parsed = {}
    if not out:
        return parsed
    for raw_line in out.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        entry = _parse_container_line(line)
        if entry is not None:
            name, container = entry
            parsed[name] = container
    return parsed


def _component_entry(digest, revision):
    return {"digest": digest, "revision": revision}


def components_update(state, sha, digest, rdigest=None, broker_digest=None):
    components = state.setdefault("components", {})
    updates = {
        "dash": digest,
        "relay": digest if rdigest is None else rdigest,
    }
    if broker_digest is not None:
        updates["broker"] = broker_digest
    for name, component_digest in updates.items():
        components[name] = _component_entry(component_digest, sha)
    return state


def refresh_components(state, running):
    components = state.setdefault("components", {})
    if not isinstance(running, dict):
        return []
    changed = []
    for name, value in running.items():
        new_value = copy.deepcopy(value)
        if name in components and components[name] == new_value:
            continue
        components[name] = new_value
        changed.append(name)
    return changed


def _format_age(age):
    text = ("%.3f" % age).rstrip("0").rstrip(".")
    return text if text not in ("", "-0") else "0"


def _bad_components(parts):
    bad = []
    for part in parts:
        name, _, status = part.partition(":")
        if status != "ok":
            bad.append(name)
    return bad


def _snapshot_fields(snapshot, now_ts):
    age = snapshot_age(snapshot, now_ts)
    age_text = "UNKNOWN" if age is None else _format_age(age)
    supply = bool(snapshot.get("supply")) if isinstance(snapshot, dict) else False
    return age, age_text, supply


def judge_drift(state, containers, snapshot, now_ts):
    ok, parts = components_ok(state, containers)
    age, age_text, supply = _snapshot_fields(snapshot, now_ts)
    evidence = "components=%s snapshot_age_s=%s supply=%s" % (
        ",".join(parts),
        age_text,
        supply,
    )
    fresh = age is not None and age < _FRESH_AGE_LIMIT and supply
    verdict = "PASS" if (ok is True and fresh) else "UNKNOWN"
    return {
        "verdict": verdict,
        "evidence": evidence,
        "bad": _bad_components(parts),
    }
