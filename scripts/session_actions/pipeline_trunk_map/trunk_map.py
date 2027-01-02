"""Pipeline trunk mapping helpers (minimal green-phase implementation)."""

DEFAULT_TRUNK_MAP = {
    "bridge": {
        "repo": "cozzy1141/helloworld-1",
        "trunk": "feature-bridge",
    },
    "legacy": {
        "repo": "stickland1101/helloworld-1",
        "trunk": "main",
    },
}


def _effective_mapping(mapping):
    return DEFAULT_TRUNK_MAP if mapping is None else mapping


def resolve_trunk(project, mapping=None):
    effective = _effective_mapping(mapping)
    entry = effective.get(project) if isinstance(effective, dict) else None
    if not isinstance(entry, dict):
        return {
            "project": project,
            "repo": None,
            "trunk": None,
            "status": "UNKNOWN",
            "event": "pipeline_trunk_unknown",
        }
    return {
        "project": project,
        "repo": entry.get("repo"),
        "trunk": entry.get("trunk"),
        "status": "mapped",
        "event": "pipeline_trunk_mapped",
    }


def route_feat(project, mapping=None):
    resolved = resolve_trunk(project, mapping=mapping)
    if resolved.get("status") != "mapped":
        return {
            "project": project,
            "repo": None,
            "trunk": None,
            "target": None,
            "status": "UNKNOWN",
            "event": resolved.get("event"),
        }
    target = (resolved.get("repo"), resolved.get("trunk"))
    return {
        "project": project,
        "repo": resolved.get("repo"),
        "trunk": resolved.get("trunk"),
        "target": target,
        "status": "mapped",
        "event": resolved.get("event"),
    }


def _normalize_existing(existing):
    normalized = set()
    for item in existing or ():
        if isinstance(item, str):
            normalized.add(item)
        elif isinstance(item, (tuple, list)) and len(item) == 2:
            normalized.add("%s@%s" % (item[0], item[1]))
    return normalized


def validate_mapping(mapping, existing):
    normalized = _normalize_existing(existing)
    codes = []
    missing = []
    for project, entry in (mapping or {}).items():
        if not isinstance(entry, dict):
            codes.append("missing_trunk")
            missing.append(project)
            continue
        key = "%s@%s" % (entry.get("repo"), entry.get("trunk"))
        if key not in normalized:
            if "missing_trunk" not in codes:
                codes.append("missing_trunk")
            missing.append(project)
    return {
        "ok": len(codes) == 0,
        "codes": codes,
        "missing": missing,
    }


def register_trunk(mapping, project, repo, trunk):
    result = {key: dict(value) for key, value in (mapping or {}).items()}
    result[project] = {"repo": repo, "trunk": trunk}
    return result


def remove_trunk(mapping, project):
    return {
        key: dict(value)
        for key, value in (mapping or {}).items()
        if key != project
    }


def render_trunk_status(mapping, heads=None):
    if not mapping:
        return "暂无 trunk 映射数据"
    heads = heads or {}
    lines = []
    for project, entry in mapping.items():
        repo = entry.get("repo") if isinstance(entry, dict) else ""
        trunk = entry.get("trunk") if isinstance(entry, dict) else ""
        head = heads.get(project, "-")
        lines.append(
            "- project=%s repo=%s trunk=%s head=%s"
            % (project, repo, trunk, head)
        )
    return "\n".join(lines)
