"""Deploy drift reconciliation helpers."""

import copy
import math


_ALIASES = {
    "dash": ("bridge-dash", "dash"),
    "broker": ("bridge-cred-broker", "cred-broker", "broker"),
    "relay": ("bridge-relay", "relay"),
    "mcp": ("bridge-mcp-relay", "mcp-relay", "mcp"),
}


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
    all_ok = True
    for name, component in components.items():
        container = _find_container(name, containers)
        digest = _component_digest(component)
        image = ""
        status = ""
        if isinstance(container, dict):
            image = container.get("image") or ""
            status = container.get("status") or ""
        ok = bool(
            digest
            and digest in image
            and status == "running"
        )
        if ok:
            parts.append(name + ":ok")
        else:
            parts.append(name + ":BAD")
            all_ok = False
    return all_ok, parts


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
    if ts > 1e12:
        ts = ts / 1000.0
    age = float(now_ts) - float(ts)
    if age < -60.0 or age >= 86400.0:
        return None
    return age


def parse_containers(out):
    parsed = {}
    if not out:
        return parsed
    for raw_line in out.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        if "|" in line:
            fields = [f.strip() for f in line.split("|", 2)]
            if len(fields) < 2:
                continue
            name = fields[0]
            image = fields[1]
            raw_status = fields[2] if len(fields) > 2 else ""
        else:
            fields = line.split(None, 2)
            if len(fields) < 2:
                continue
            name = fields[0]
            image = fields[1]
            raw_status = fields[2] if len(fields) > 2 else ""
        if not name or not image:
            continue
        status = raw_status.strip()
        if status.lower().startswith("up"):
            status = "running"
        parsed[name] = {"image": image, "status": status}
    return parsed


def components_update(state, sha, digest, rdigest=None, broker_digest=None):
    components = state.setdefault("components", {})
    components["dash"] = {"digest": digest, "revision": sha}
    components["relay"] = {
        "digest": rdigest if rdigest is not None else digest,
        "revision": sha,
    }
    if broker_digest is not None:
        components["broker"] = {
            "digest": broker_digest,
            "revision": sha,
        }
    return state


def refresh_components(state, running):
    components = state.setdefault("components", {})
    changed = []
    if not isinstance(running, dict):
        return changed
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


def judge_drift(state, containers, snapshot, now_ts):
    ok, parts = components_ok(state, containers)
    bad = [
        part.split(":", 1)[0]
        for part in parts
        if part != part.split(":", 1)[0] + ":ok"
    ]

    age = snapshot_age(snapshot, now_ts)
    supply = bool(snapshot.get("supply")) if isinstance(snapshot, dict) else False

    if age is None:
        age_text = "UNKNOWN"
    else:
        age_text = _format_age(age)

    evidence = "components=%s snapshot_age_s=%s supply=%s" % (
        ",".join(parts),
        age_text,
        supply,
    )

    fresh = age is not None and age < 300.0 and supply
    verdict = "PASS" if (ok is True and fresh) else "UNKNOWN"
    return {"verdict": verdict, "evidence": evidence, "bad": bad}
