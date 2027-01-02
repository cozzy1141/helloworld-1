"""Pipeline trunk mapping helpers (refactored blue-phase implementation)."""

DEFAULT_TRUNK_MAP = {
    "bridge": {
        "repo": "cozzy1141/helloworld-1",
        "trunk": "feature-bridge",
    },
    "legacy": {
        "repo": "stickland1101/bridge",
        "trunk": "main",
    },
}

MAPPED = "mapped"
UNKNOWN = "UNKNOWN"
EVENT_MAPPED = "pipeline_trunk_mapped"
EVENT_UNKNOWN = "pipeline_trunk_unknown"


def _lookup(project, mapping):
    effective = DEFAULT_TRUNK_MAP if mapping is None else mapping
    entry = effective.get(project) if isinstance(effective, dict) else None
    return entry if isinstance(entry, dict) else None


def _result(project, repo, trunk, status, event):
    return {
        "project": project,
        "repo": repo,
        "trunk": trunk,
        "status": status,
        "event": event,
    }


def resolve_trunk(project, mapping=None):
    entry = _lookup(project, mapping)
    if entry is None:
        return _result(project, None, None, UNKNOWN, EVENT_UNKNOWN)
    return _result(
        project,
        entry.get("repo"),
        entry.get("trunk"),
        MAPPED,
        EVENT_MAPPED,
    )


def route_feat(project, mapping=None):
    resolved = resolve_trunk(project, mapping=mapping)
    mapped = resolved["status"] == MAPPED
    target = (resolved["repo"], resolved["trunk"]) if mapped else None
    return {**resolved, "target": target}


def _normalize_existing(existing):
    return {
        item
        if isinstance(item, str)
        else "%s@%s" % (item[0], item[1])
        for item in existing or ()
        if isinstance(item, str)
        or (isinstance(item, (tuple, list)) and len(item) == 2)
    }


def validate_mapping(mapping, existing):
    normalized = _normalize_existing(existing)
    missing = [
        project
        for project, entry in (mapping or {}).items()
        if not isinstance(entry, dict)
        or "%s@%s" % (entry.get("repo"), entry.get("trunk")) not in normalized
    ]
    return {
        "ok": not missing,
        "codes": ["missing_trunk"] if missing else [],
        "missing": missing,
    }


def _copy_mapping(mapping):
    return {key: dict(value) for key, value in (mapping or {}).items()}


def register_trunk(mapping, project, repo, trunk):
    result = _copy_mapping(mapping)
    result[project] = {"repo": repo, "trunk": trunk}
    return result


def remove_trunk(mapping, project):
    return {
        key: value
        for key, value in _copy_mapping(mapping).items()
        if key != project
    }


def render_trunk_status(mapping, heads=None):
    if not mapping:
        return "暂无 trunk 映射数据"
    heads = heads or {}
    lines = []
    for project, entry in mapping.items():
        entry = entry if isinstance(entry, dict) else {}
        lines.append(
            "- project=%s repo=%s trunk=%s head=%s"
            % (
                project,
                entry.get("repo", ""),
                entry.get("trunk", ""),
                heads.get(project, "-"),
            )
        )
    return "\n".join(lines)
