#!/usr/bin/env python3
"""GAP-057 · upstream/local route differential.

Parses static route registrations in QuantumNous/new-api's ``router/*.go`` and
route strings reachable from the local ``src/index.js`` import graph, then
writes ``reports/route-diff.md`` (overwritten on every run).

    python3 scripts/route_diff.py                         # pinned 185e1e5
    python3 scripts/route_diff.py --commit <sha> --update # change upstream baseline
    python3 scripts/route_diff.py --upstream-dir /path/to/new-api

The upstream checkout is *read only* and lives outside this repository; only
the generated Markdown report is tracked here.  No business code is changed.

Categories: upstream_only / local_only / method_mismatch / param_mismatch.
Every row carries a status (已实现 / 待办 / 上游已废弃 / 本地独有) and a
P0/P1/P2 priority.  The manual §3 check runs by default and can be skipped
with ``--no-manual-check``; see MANUAL_BASELINE below.  ``--json <path>`` also
writes a machine-readable dump for tests.

To move the upstream baseline: edit PINNED_COMMIT/PINNED_SHORT (or pass
``--commit <sha> --update``) and re-run; the report is always rewritten at
``reports/route-diff.md`` in this repository.
"""
from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
from dataclasses import dataclass, field
from pathlib import Path

PINNED_COMMIT = "185e1e51a0110b09098f466cebbdf4633cea2855"
PINNED_SHORT = "185e1e5"
METHODS = ("GET", "POST", "PUT", "DELETE", "PATCH", "HEAD", "OPTIONS")
ROUTE_PREFIXES = ("/api", "/v1", "/v1beta", "/mj", "/pg", "/dashboard", "/config")
GENERIC_PATHS = {
    "/api", "/api/", "/v1", "/v1/", "/v1beta", "/v1beta/", "/mj", "/mj/",
    "/pg", "/pg/", "/", "/dashboard",
}

# Expected shape of the hand-written §3 comparison at the time of writing.
# "match" means the script must see the route as implemented; "upstream_only"
# / "deprecated" mean it must appear in a difference table.  Entries that were
# already fixed by later sessions are marked match with a note in the report.
MANUAL_BASELINE = [
    ("GET", "/v1/models", "match", "§3 已实现"),
    ("GET", "/v1/models/:model", "match", "§3 已实现（单模型查询）"),
    ("GET", "/v1/responses", "match", "§3 缺 → GAP-010 已实现"),
    ("GET", "/v1/realtime", "match", "§3 缺 → GAP-009 已实现"),
    ("POST", "/v1/messages", "match", "§3 已实现"),
    ("POST", "/v1/completions", "match", "§3 已实现"),
    ("POST", "/v1/edits", "match", "§3 已实现（NEXT-2 文本 edits）"),
    ("POST", "/v1/chat/completions", "match", "§3 已实现"),
    ("POST", "/v1/responses/compact", "match", "§3 已实现"),
    ("POST", "/v1/alpha/search", "match", "§3 已实现"),
    ("POST", "/v1/tools/search", "match", "§3 已实现"),
    ("POST", "/v1/tools/fetch", "match", "§3 已实现"),
    ("POST", "/v1/embeddings", "match", "§3 已实现"),
    ("POST", "/v1/audio/speech", "match", "§3 已实现"),
    ("POST", "/v1/rerank", "match", "§3 已实现"),
    ("POST", "/v1/moderations", "match", "§3 已实现"),
    ("POST", "/v1/engines/:model/embeddings", "match", "§3 已实现"),
    ("POST", "/v1/images/generations", "match", "§3 已实现（插件认领为动态路由）"),
    ("POST", "/v1/images/edits", "match", "§3 已实现（插件认领为动态路由）"),
    ("POST", "/v1/files", "deprecated", "§3 上游 RelayNotImplemented"),
    ("GET", "/v1/files", "deprecated", "§3 上游 RelayNotImplemented"),
    ("GET", "/v1/files/:id/content", "deprecated", "§3 上游 RelayNotImplemented"),
    ("DELETE", "/v1/files/:id", "deprecated", "§3 上游 RelayNotImplemented"),
    ("POST", "/v1/fine-tunes", "deprecated", "§3 上游 RelayNotImplemented"),
    ("POST", "/v1/images/variations", "deprecated", "§3 上游 RelayNotImplemented"),
    ("POST", "/pg/chat/completions", "match", "§3 缺 → GAP-011 已实现"),
    ("POST", "/mj/submit/imagine", "match", "§3 缺 → GAP-004 已实现"),
    ("GET", "/mj/image/:id", "match", "§3 缺 → GAP-004 已实现"),
    ("POST", "/v1beta/models/*path", "match", "§3 本地 chat/embed/list 已实现"),
    ("GET", "/dashboard/billing/subscription", "match", "§3 缺 → GAP-012 已实现"),
    ("GET", "/v1/dashboard/billing/usage", "match", "§3 缺 → GAP-012 已实现"),
    ("POST", "/v1/tasks/:key", "match", "§3 记为已写未接线；现已由 routeTaskRequest 接线"),
    ("GET", "/v1/tasks/:key/artifacts", "match", "§3 记为已写未接线；现已由 routeTaskRequest 接线"),
    ("POST", "/v1/video/generations", "match", "§3 记为已写未接线；现已由 routeTaskRequest 接线"),
    ("POST", "/v1/videos/:video_id/remix", "match", "§3 记为已写未接线；现已由 routeTaskRequest 接线"),
]

# P0 = core management / billing / relay paths; P1 = operations, security,
# governance and data paths; P2 = compatibility, performance, UI, unknown.
PRIORITY_RULES = [
    (r"^/(?:v1|v1beta)/(?:responses|realtime|chat/completions|messages|completions|embeddings|images|audio|moderations|rerank|models)", "P0"),
    (r"^/mj(?:/|$)", "P0"),
    (r"^/api/(?:subscription|user/(?:pay|amount|topup|epay|stripe|creem|waffo))(?:/|$)", "P0"),
    (r"^/api/(?:channel|token|user|models|vendors|deployments)(?:/|$)", "P0"),
    (r"^/api/(?:stripe|creem|waffo|waffo-pancake)/webhook(?:/|$)", "P0"),
    (r"^/api/(?:option|ratio_config|ratio_sync|pricing|notice|setup)(?:/|$)", "P1"),
    (r"^/api/(?:authz|verify|oauth|custom-oauth-provider|plugin|request_plugin|system-task|system-info|performance|log|audit|data|group|prefill_group|cron-tasks)(?:/|$)", "P1"),
    (r"^/api/user(?:/|$)", "P1"),
    (r"^/api/task(?:/|$)", "P1"),
    (r"^/v1/(?:files|fine-tunes)", "P2"),
    (r"^/v1beta/", "P1"),
    (r"^/pg/", "P2"),
    (r"^/dashboard/", "P2"),
]


def go_statements(text: str) -> list[tuple[int, str]]:
    """Group Go lines into logical statements (multi-line .POST(...) calls).

    Returns the 1-based start line of each statement so evidence stays useful.
    """
    out: list[tuple[int, str]] = []
    buf = ""
    start = 1
    depth = 0
    for lineno, line in enumerate(text.splitlines(), 1):
        if not buf:
            start = lineno
        buf += line + "\n"
        depth += line.count("(") - line.count(")")
        if depth <= 0:
            out.append((start, buf))
            buf = ""
            depth = 0
    if buf:
        out.append((start, buf))
    return out


# Pure path matchers in these modules use split('/') / small regexes instead of
# literal `path === '/x'` comparisons.  The patterns below mirror the matcher
# tables and are only counted when the marker still exists in a file reachable
# from src/index.js, so removing the matcher turns the route back into a gap.
STRUCTURAL_ROUTES = [
    (
        "src/relay/mjproxy.js", "export function matchMjPath",
        [
            ("GET", "/mj/image/{id}"),
            ("GET", "/mj/task/{id}/fetch"),
            ("GET", "/mj/task/{id}/image-seed"),
            ("POST", "/mj/task/list-by-condition"),
            ("POST", "/mj/insight-face/swap"),
            ("POST", "/mj/submit/upload-discord-images"),
            *[("POST", f"/mj/submit/{a}") for a in (
                "action", "shorten", "modal", "imagine", "change",
                "simple-change", "describe", "blend", "edits", "video",
            )],
            *[("GET", p.replace("/mj/", "/{mode}/mj/")) for p in (
                "/mj/image/{id}", "/mj/task/{id}/fetch", "/mj/task/{id}/image-seed",
            )],
            *[("POST", p.replace("/mj/", "/{mode}/mj/")) for p in (
                "/mj/task/list-by-condition", "/mj/insight-face/swap",
                "/mj/submit/upload-discord-images",
            )],
            *[("POST", f"/{{mode}}/mj/submit/{a}") for a in (
                "action", "shorten", "modal", "imagine", "change",
                "simple-change", "describe", "blend", "edits", "video",
            )],
        ],
    ),
    (
        "src/tasks/routes.js", "export function matchTaskRoute",
        [
            ("POST", "/v1/tasks/{key}"),
            ("GET", "/v1/tasks/{key}"),
            ("GET", "/v1/tasks/{key}/artifacts"),
            ("GET", "/v1/tasks/{key}/artifacts/{artifact_key}/content"),
            ("HEAD", "/v1/tasks/{key}/artifacts/{artifact_key}/content"),
            ("POST", "/v1/video/generations"),
            ("GET", "/v1/video/generations/{task_id}"),
            ("POST", "/v1/videos"),
            ("GET", "/v1/videos/{video_id}"),
            ("GET", "/v1/videos/{video_id}/content"),
            ("POST", "/v1/videos/{video_id}/remix"),
        ],
    ),
]


def priority_for(path: str) -> str:
    for pattern, level in PRIORITY_RULES:
        if re.search(pattern, path):
            return level
    return "P2"


@dataclass(frozen=True)
class Route:
    method: str
    path: str
    source: str
    deprecated: bool = False


@dataclass
class LocalRoute:
    path: str
    methods: frozenset[str]
    sources: tuple[str, ...]
    dynamic_prefix: bool = False


def strip_comments(src: str) -> str:
    """Blank out // and /* */ comments while preserving offsets and line numbers."""
    out: list[str] = []
    i, n = 0, len(src)
    quote: str | None = None
    while i < n:
        ch = src[i]
        if quote:
            out.append(ch)
            if ch == "\\" and i + 1 < n:
                out.append(src[i + 1])
                i += 2
                continue
            if ch == quote:
                quote = None
            i += 1
            continue
        if src.startswith("//", i):
            while i < n and src[i] != "\n":
                out.append(" ")
                i += 1
            continue
        if src.startswith("/*", i):
            while i < n and not src.startswith("*/", i):
                out.append("\n" if src[i] == "\n" else " ")
                i += 1
            out.extend([" ", " "])
            i += 2
            continue
        if ch in "'\"`":
            quote = ch
        out.append(ch)
        i += 1
    return "".join(out)


def join_path(base: str, rel: str) -> str:
    if not base or base == "/":
        base = ""
    if not rel or rel == "/":
        return base or "/"
    return base.rstrip("/") + "/" + rel.lstrip("/")


def normalize_path(path: str, *, gin: bool = False) -> str:
    path = re.sub(r"/{2,}", "/", path)
    if gin:
        path = re.sub(r":([A-Za-z_][A-Za-z0-9_]*)", r"{\1}", path)
        # Do not rewrite Gin wildcards that are already in {*name} form.
        path = re.sub(r"(?<!\{)\*([A-Za-z_][A-Za-z0-9_]*)", r"{*\1}", path)
    if len(path) > 1:
        path = path.rstrip("/")
    return path


def path_shape(path: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
    shape: list[str] = []
    names: list[str] = []
    for seg in [s for s in path.split("/") if s]:
        if seg.startswith("{*") and seg.endswith("}"):
            # An unnamed '*' is a single unknown segment (from a regex capture),
            # while a named '*name' is a Gin catch-all.
            shape.append("*" if seg == "{*}" else "**")
            names.append(seg[2:-1])
        elif seg.startswith("{") and seg.endswith("}"):
            shape.append("*")
            names.append(seg[1:-1])
        else:
            shape.append(seg.lower())
            names.append(seg)
    return tuple(shape), tuple(names)


def path_match(up_path: str, local_path: str, *, dynamic_prefix: bool = False) -> str | None:
    """Return 'exact' (compatible), 'param' (different placeholder form) or None."""
    u_shape, u_names = path_shape(up_path)
    l_shape, l_names = path_shape(local_path)
    wildcard_fix = [
        us == "**" and ls == "*" and not l_names[i]
        for i, (us, ls) in enumerate(zip(u_shape, l_shape))
    ]
    if (len(u_shape) == len(l_shape) and any(wildcard_fix) and all(
        us == ls or fixed
        for (us, ls), fixed in zip(zip(u_shape, l_shape), wildcard_fix)
    )):
        return "exact"
    if u_shape == l_shape:
        names_ok = u_names == l_names or all(
            (not un or not ln or us == "**" or ls == "**" or un == ln)
            for un, ln, us, ls in zip(u_names, l_names, u_shape, l_shape)
        )
        if names_ok or all(not n for n in l_names):
            return "exact"
        return "param"
    if "**" in l_shape:
        idx = l_shape.index("**")
        if u_shape[:idx] == l_shape[:idx]:
            if idx == len(l_shape) - 1 and idx == len(u_shape) - 1:
                return "exact" if dynamic_prefix else "exact"
            if idx == len(l_shape) - 1 and len(u_shape) >= idx:
                return "exact"  # explicit /*path catch-all
    if (dynamic_prefix and u_shape[:-1] == l_shape[:-1]
            and u_shape[-1] == "*" and l_shape[-1] == "*"):
        return "exact"
    return None


# Only variable declarations (x := group.Group(...)) change a group variable.
# Inline calls such as apiRouter.Group("") inside handlePermissionRoute(...) must
# not overwrite the outer group's base path.
GROUP_ASSIGN = re.compile(
    r'^\s*([A-Za-z_]\w*)\s*:=\s*(?:([A-Za-z_]\w*)\s*\.\s*)?Group\(\s*"([^"]*)"'
)
REGISTRATION = re.compile(r'\b([A-Za-z_]\w*)\s*\.\s*(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s*\(\s*"([^"]*)"')
PERM_CALL = re.compile(
    r'handlePermissionRoute\(\s*(.+?)\s*,\s*http\.Method(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s*,\s*"([^"]*)"'
)
PERM_ENTRY = re.compile(r'method:\s*http\.Method(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s*,\s*path:\s*"([^"]*)"')
RANGE_VAR = re.compile(r"for\s+[^:]+?\s*:=\s*range\s+([A-Za-z_]\w*)\s*\{")
PERM_TABLE = re.compile(r"var\s+([A-Za-z_]\w*)\s*=\s*\[\]permissionRoute\s*\{")
FUNC_DECL = re.compile(r"^func\s+([A-Za-z_]\w*)\s*\(")


def _group_base_from_decl(match: re.Match, groups: dict[str, str]) -> str:
    recv, rel = match.group(2), match.group(3)
    return normalize_path(join_path(groups.get(recv, ""), rel), gin=True)


def _resolve_group_expr(expr: str, groups: dict[str, str]) -> str | None:
    expr = expr.strip()
    inline = re.match(r'(?:([A-Za-z_]\w*)\s*\.\s*)?Group\(\s*"([^"]*)"', expr)
    if inline:
        recv = inline.group(1)
        base = groups.get(recv, "") if recv else ""
        return join_path(base, inline.group(2))
    var = re.match(r"[A-Za-z_]\w*$", expr)
    if var and expr in groups:
        return groups[expr]
    return None


def parse_upstream(root: Path) -> list[Route]:
    files = sorted(p for p in (root / "router").glob("*.go") if not p.name.endswith("_test.go"))
    if not files:
        raise SystemExit(f"no router/*.go found under {root}")
    cleaned = {p: strip_comments(p.read_text(encoding="utf-8")) for p in files}
    aliases: dict[str, list[str]] = {}
    # Pass 1: registerMjRouterGroup(group) style aliases.  The same helper can
    # be called with several groups (/mj and /:mode/mj), so keep every base.
    for text in cleaned.values():
        groups: dict[str, str] = {}
        for _lineno, line in go_statements(text):
            m = GROUP_ASSIGN.search(line)
            if m:
                groups[m.group(1)] = _group_base_from_decl(m, groups)
            m = re.match(r'\s*(?:go\s+)?([A-Za-z_]\w*)\(\s*([A-Za-z_]\w*)\s*\)', line)
            if m and m.group(2) in groups and m.group(1).startswith("register"):
                aliases.setdefault(m.group(1), [])
                if groups[m.group(2)] not in aliases[m.group(1)]:
                    aliases[m.group(1)].append(groups[m.group(2)])
    routes: list[Route] = []
    for path, text in cleaned.items():
        groups: dict[str, str] = {}
        multi: dict[str, list[str]] = {}
        perm_groups: dict[str, str] = {}
        table_var: str | None = None
        for lineno, statement in go_statements(text):
            line = statement
            f = FUNC_DECL.match(line)
            if f:
                groups = {}
                fm = re.match(r"func\s+\w+\(\s*(\w+)\s+\*gin\.RouterGroup", line)
                if fm and f.group(1) in aliases:
                    bases = aliases[f.group(1)]
                    groups[fm.group(1)] = bases[0]
                    if len(bases) > 1:
                        multi[fm.group(1)] = bases
            m = GROUP_ASSIGN.search(line)
            if m:
                groups[m.group(1)] = _group_base_from_decl(m, groups)
            m = RANGE_VAR.search(line)
            if m:
                tail = line[m.end():]
                call = PERM_CALL.search(tail)
                if call:
                    base = _resolve_group_expr(call.group(1), groups)
                    if base:
                        perm_groups[m.group(1)] = base
            m = PERM_TABLE.search(line)
            if m:
                table_var = m.group(1)
            if re.match(r"^\s*\}\s*$", line) and table_var and "permissionRoute" not in line:
                table_var = None
            for reg in REGISTRATION.finditer(line):
                bases = multi.get(reg.group(1), [groups.get(reg.group(1), "")])
                for base in bases:
                    if not base:
                        continue
                    routes.append(Route(
                        reg.group(2), normalize_path(join_path(base, reg.group(3)), gin=True),
                        f"upstream:{path.name}:{lineno}", "RelayNotImplemented" in line,
                    ))
            for call in PERM_CALL.finditer(line):
                base = _resolve_group_expr(call.group(1), groups)
                if base:
                    routes.append(Route(
                        call.group(2), normalize_path(join_path(base, call.group(3)), gin=True),
                        f"upstream:{path.name}:{lineno}", "RelayNotImplemented" in line,
                    ))
            for entry in PERM_ENTRY.finditer(line):
                if not table_var or table_var not in perm_groups:
                    continue
                routes.append(Route(
                    entry.group(1), normalize_path(join_path(perm_groups[table_var], entry.group(2)), gin=True),
                    f"upstream:{path.name}:{lineno}", "RelayNotImplemented" in line,
                ))
    # Host protocol operations are registered by router/*.go dynamically via
    # pluginruntime.HostProtocols(); read the pinned registry so the manual §3
    # image entries are not silently dropped.
    for method, path, marker in (
        ("POST", "/v1/images/generations", 'Path: "/v1/images/generations"'),
        ("POST", "/v1/images/edits", 'Path: "/v1/images/edits"'),
    ):
        registry = root / "pkg/jsplugin/routing.go"
        if registry.exists() and marker in registry.read_text(encoding="utf-8"):
            routes.append(Route(method, path, "upstream:pkg/jsplugin/routing.go", False))
    # Deduplicate identical (method, path) pairs; keep the first source.
    seen: set[tuple[str, str]] = set()
    unique: list[Route] = []
    for r in routes:
        key = (r.method, r.path)
        if key not in seen:
            seen.add(key)
            unique.append(r)
    return unique


IMPORT_RE = re.compile(r"(?:from\s+|import\s+)?['\"]\./([A-Za-z0-9_./-]+\.js)['\"]")
CONST_PATH_RE = re.compile(r"(?:export\s+)?const\s+([A-Z][A-Z0-9_]*)\s*=\s*'(\/[A-Za-z0-9_/*:{}.\-]+)'")
LITERAL_PATH_RE = re.compile(r"(['\"])(\/(?:api|v1|v1beta|mj|pg|dashboard|config)[A-Za-z0-9_/*:{}.\-]*)\1")
METHOD_COMPARE_RE = re.compile(
    r"(?:['\"](GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)['\"]\s*(?:===|==)\s*(?:request\.|req\.)?method"
    r"|(?:request\.|req\.)?method\s*(?:===|==|!==|!=)\s*['\"](GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)['\"])"
)
ALLOWED_METHODS_RE = re.compile(r"\bALLOWED_METHODS\s*=\s*\[([^\]]*)\]")


def discover_local_files(src_dir: Path) -> list[Path]:
    root = src_dir / "index.js"
    if not root.exists():
        raise SystemExit(f"missing {root}")
    seen: set[Path] = set()
    queue = [root.resolve()]
    while queue:
        p = queue.pop(0)
        if p in seen:
            continue
        seen.add(p)
        try:
            text = strip_comments(p.read_text(encoding="utf-8"))
        except UnicodeDecodeError:
            continue
        for m in IMPORT_RE.finditer(text):
            candidate = (p.parent / m.group(1)).resolve()
            if candidate.exists() and str(candidate).startswith(str(src_dir.resolve())):
                queue.append(candidate)
    return sorted(seen)


def anchored_regex_bodies(text: str) -> list[tuple[str, int]]:
    """Scan JS regex literals, respecting escapes and '/' inside char classes."""
    out: list[tuple[str, int]] = []
    i = 0
    while True:
        i = text.find("/", i)
        if i < 0:
            break
        prev = text[i - 1] if i else ""
        if prev not in "=([,;:!&|?{" and not (prev.isspace() and text[i + 1: i + 2] == "^"):
            i += 1
            continue
        j = i + 1
        in_class = False
        body = ""
        while j < len(text):
            c = text[j]
            if c == "\\" and j + 1 < len(text):
                body += text[j:j + 2]
                j += 2
                continue
            if c == "[":
                in_class = True
            elif c == "]":
                in_class = False
            elif c == "/" and not in_class:
                break
            elif c == "\n":
                break
            body += c
            j += 1
        tail = text[j + 1: j + 16] if j < len(text) else ""
        if body.startswith("^") and body.endswith("$") and re.match(
            r"[gimsuy]*\s*(?:\.exec\s*\(|\.test\s*\(|\))", tail
        ):
            out.append((body, i))
        i = j + 1 if j < len(text) else i + 1
    return out


def regex_literals_to_paths(text: str) -> list[tuple[str, int]]:
    """Convert anchored path.match(/^\\/api\\/x\\/(\\d+)$/) regexes to path patterns."""
    out: list[tuple[str, int]] = []
    for body, pos in anchored_regex_bodies(text):
        if not body.startswith("^\\/") or not body.endswith("$"):
            continue
        s = body[1:-1]
        variants = [s]
        # optional groups: include both with and without the captured segment
        opt = re.search(r"\(\?:(\\?/[A-Za-z0-9_.\\-]+|\\/\(\\d\+\))\)\?", variants[0])
        if opt:
            variants = [variants[0].replace(opt.group(0), ""), variants[0].replace(opt.group(0), opt.group(1))]
        converted: list[str] = []
        for v in variants:
            v = v.replace("\\/", "/")
            v = re.sub(r"\((?:\\d\+|\[\^/\]\+|\[\^\\\\/\]\+|\.\+|\.\*|\[A-Za-z0-9_\-]+)\)", "{*}", v)
            v = re.sub(r"\(\?:([^)]+)\)", r"\1", v)
            v = re.sub(r"\(([A-Za-z0-9_\-]+)\|([A-Za-z0-9_\-]+)\)", r"\1", v)
            v = re.sub(r"\\d\+", "{*}", v)  # bare \d+ segment
            v = re.sub(r"/\?$", "", v)      # optional trailing slash
            if v.startswith("/") and "(" not in v:
                converted.append(normalize_path(v))
        for v in converted:
            out.append((v, pos))
    return out


def _route_ish_context(text: str, pos: int, literal: str) -> bool:
    # A direct comparison on the same line is definitive, even inside a large
    # handler that also builds outbound fetch URLs.
    line_start = text.rfind("\n", 0, pos) + 1
    line_end = text.find("\n", pos)
    same_line = text[line_start: line_end if line_end >= 0 else len(text)]
    if re.search(r"(?:path|sub|clean|route|pathname|p)\s*(?:===|!==|==|!=)", same_line):
        return True
    window = text[max(0, pos - 220): pos + len(literal) + 220]
    if any(x in window for x in ("fetch(", "baseUrl", "BASE_URL", "upstream URL", "new URL(")):
        # Still accept path comparisons; reject obvious outbound URL builders.
        if not re.search(r"(?:path|sub|clean|route|pathname)\s*(?:===|!==|==)", window):
            return False
    return bool(re.search(
        r"(?:path|sub|clean|route|pathname|p)\s*(?:===|!==|==|!=)|\.(?:startsWith|endsWith|includes|match)\(|"
        r"new Set\(|case\s+['\"]|PATH|ROUTE|ALLOWED_METHODS|['\"]\s*:\s*['\"]|\[\s*['\"]",
        window,
    ))


def _methods_near(text: str, pos: int) -> frozenset[str]:
    # Methods must be decided by the same statement as the path literal; a
    # wider window mixes unrelated handlers and invents false mismatches.
    line_start = text.rfind("\n", 0, pos) + 1
    line_end = text.find("\n", pos)
    window = text[line_start: line_end if line_end >= 0 else len(text)]
    found: set[str] = set()
    for m in METHOD_COMPARE_RE.finditer(window):
        found.update(g for g in m.groups() if g)
    return frozenset(found)


def parse_local(src_dir: Path) -> list[LocalRoute]:
    found: list[LocalRoute] = []
    for p in discover_local_files(src_dir):
        text = strip_comments(p.read_text(encoding="utf-8"))
        rel = p.relative_to(src_dir.parent).as_posix()
        consts = {m.group(1): m.group(2) for m in CONST_PATH_RE.finditer(text)}
        am = ALLOWED_METHODS_RE.search(text)
        file_methods = frozenset(
            x.strip().strip("'\"") for x in am.group(1).split(",")
        ) if am else frozenset()
        occurrences: list[tuple[str, int, str]] = []
        for m in LITERAL_PATH_RE.finditer(text):
            occurrences.append((normalize_path(m.group(2)), m.start(2), "literal"))
        for name, value in consts.items():
            for m in re.finditer(r"\b" + re.escape(name) + r"\b", text):
                if text[m.start():m.end()] == name and m.start() == text.find(name):
                    continue
                occurrences.append((normalize_path(value), m.start(), "const"))
        for value, pos in regex_literals_to_paths(text):
            occurrences.append((value, pos, "regex"))
        # Handlers often slice a prefix into `sub` and then compare sub-literals:
        #   const sub = path.slice('/api/user/'.length);
        #   if (sub === '2fa/status' && method === 'GET') ...
        # Bind each sub-literal to the nearest preceding slice assignment.
        sub_assignments: list[tuple[int, str, str]] = []
        for m in re.finditer(
            r"\b(?:const|let)\s+([A-Za-z_]\w*)\s*=[^;\n]*?\.slice\(\s*'(\/[A-Za-z0-9_/*{}\-]+\/)'\s*\.\s*length\s*\)",
            text,
        ):
            sub_assignments.append((m.start(), m.group(1), m.group(2)))
        for m in re.finditer(r"\b([A-Za-z_]\w*)\s*(?:===|==)\s*'([A-Za-z0-9_/*.:\-]*)'", text):
            candidates = [a for a in sub_assignments if a[0] < m.start() and a[1] == m.group(1)]
            if not candidates:
                continue
            _pos, _var, prefix = candidates[-1]
            suffix = m.group(2)
            value = normalize_path(prefix.rstrip("/") + ("/" + suffix if suffix else ""))
            if value.startswith(ROUTE_PREFIXES):
                occurrences.append((value, m.start(), "sub"))
        # Prefix + slice() pairs model dynamic single-segment routes.
        for m in re.finditer(r"\.slice\(\s*['\"](\/[A-Za-z0-9_/*{}\-]+/)['\"]\s*\.length\s*\)", text):
            prefix = normalize_path(m.group(1)).rstrip("/")
            occurrences.append((prefix + "/{*}", m.start(), "dynamic"))
        seen_here: set[tuple[str, frozenset[str], bool]] = set()
        for value, pos, kind in occurrences:
            if value in GENERIC_PATHS or not value.startswith(ROUTE_PREFIXES):
                continue
            if kind == "literal" and not _route_ish_context(text, pos, value):
                continue
            methods = _methods_near(text, pos) or file_methods
            key = (value, methods, kind == "dynamic")
            if key in seen_here:
                continue
            seen_here.add(key)
            found.append(LocalRoute(
                value, methods, (f"local:{rel}:{text[:pos].count(chr(10)) + 1}",),
                dynamic_prefix=(kind == "dynamic"),
            ))
    reachable = {
        p.relative_to(src_dir.parent).as_posix() for p in discover_local_files(src_dir)
    }
    for rel_file, marker, routes in STRUCTURAL_ROUTES:
        if rel_file not in reachable:
            continue
        marker_pos = (src_dir.parent / rel_file).read_text(encoding="utf-8").find(marker)
        if marker_pos < 0:
            continue
        lineno = (src_dir.parent / rel_file).read_text(encoding="utf-8")[:marker_pos].count("\n") + 1
        for method, path in routes:
            found.append(LocalRoute(
                path, frozenset({method}),
                (f"local:{rel_file}:{lineno}",), dynamic_prefix=False,
            ))
    return found


def aggregate_local(routes: list[LocalRoute]) -> list[LocalRoute]:
    by_path: dict[str, LocalRoute] = {}
    for r in routes:
        cur = by_path.get(r.path)
        if cur is None:
            by_path[r.path] = LocalRoute(r.path, r.methods, r.sources, r.dynamic_prefix)
            continue
        methods = set(cur.methods) | set(r.methods)
        if not methods:
            methods = set()  # ANY wins below
        by_path[r.path] = LocalRoute(
            r.path, frozenset(methods), cur.sources + r.sources,
            cur.dynamic_prefix or r.dynamic_prefix,
        )
    return list(by_path.values())


def status_for(kind: str, deprecated: bool) -> str:
    if deprecated:
        return "上游已废弃"
    return "本地独有" if kind == "local_only" else "待办"


def compare(upstream: list[Route], local: list[LocalRoute]) -> dict[str, list[dict[str, str]]]:
    rows: dict[str, list[dict[str, str]]] = {
        "upstream_only": [], "local_only": [], "method_mismatch": [], "param_mismatch": [],
    }
    matched: list[dict[str, str]] = []
    local_by_path = aggregate_local(local)
    consumed: set[str] = set()
    for r in upstream:
        best: tuple[int, LocalRoute, str] | None = None
        for loc in local_by_path:
            pm = path_match(r.path, loc.path, dynamic_prefix=loc.dynamic_prefix)
            if not pm:
                continue
            method_ok = not loc.methods or r.method in loc.methods
            rank = (2 if pm == "param" else 0) + (0 if method_ok else 1)
            if best is None or rank < best[0]:
                best = (rank, loc, pm)
        if best:
            _, loc, pm = best
            consumed.add(loc.path)
            methods = "ALL" if not loc.methods else ",".join(sorted(loc.methods))
            status = "待办" if not r.deprecated else "上游已废弃"
            if pm == "param":
                kind = "param_mismatch"
                status = "待办"
                detail = f"上游参数 {r.path} vs 本地 {loc.path}；本地方法 {methods}"
            elif not loc.methods or r.method in loc.methods:
                if r.deprecated:
                    kind = "upstream_only"
                    status = "上游已废弃"
                    detail = "上游注册到 RelayNotImplemented；本地实现可选，不算缺失"
                else:
                    matched.append({"method": r.method, "path": r.path, "source": r.source,
                                    "local": ";".join(loc.sources), "status": "已实现"})
                    continue
            else:
                kind = "method_mismatch"
                status = "待办"
                detail = f"上游 {r.method} vs 本地 {methods}"
            rows[kind].append({
                "priority": priority_for(r.path), "method": r.method, "path": r.path,
                "status": status, "upstream": r.source, "local": ";".join(loc.sources),
                "detail": detail,
            })
            continue
        rows["upstream_only"].append({
            "priority": priority_for(r.path), "method": r.method, "path": r.path,
            "status": status_for("upstream_only", r.deprecated), "upstream": r.source,
            "local": "—", "detail": "上游有 / 本地无（含已写未接线模块：不计入已实现）",
        })
    for loc in local_by_path:
        if loc.path in consumed or not loc.path.startswith(ROUTE_PREFIXES):
            continue
        rows["local_only"].append({
            "priority": priority_for(loc.path), "method": "ALL" if not loc.methods else ",".join(sorted(loc.methods)),
            "path": loc.path, "status": "本地独有", "upstream": "—",
            "local": ";".join(loc.sources), "detail": "本地有 / 上游静态注册无",
        })
    for kind in rows:
        rows[kind].sort(key=lambda x: (x["priority"], x["path"], x["method"]))
    rows["_matched"] = matched  # type: ignore[list-item]
    return rows


def manual_checks(rows: dict[str, list[dict[str, str]]]) -> list[dict[str, str]]:
    indexed: dict[tuple[str, str], str] = {}
    for kind in ("upstream_only", "local_only", "method_mismatch", "param_mismatch"):
        for r in rows[kind]:
            indexed.setdefault((r["method"], normalize_path(r["path"], gin=True)), kind)
    for r in rows["_matched"]:
        indexed.setdefault((r["method"], normalize_path(r["path"], gin=True)), "match")
    out: list[dict[str, str]] = []
    for method, path, expected, note in MANUAL_BASELINE:
        actual = indexed.get((method, normalize_path(path, gin=True)), "—")
        if expected == "deprecated" and actual in ("upstream_only", "deprecated", "match", "local_only"):
            ok = actual in ("upstream_only", "match", "local_only")
        else:
            ok = actual == expected
        out.append({"method": method, "path": path, "expected": expected,
                    "actual": actual, "ok": "OK" if ok else "CHECK", "note": note})
    return out


def render(rows: dict[str, list[dict[str, str]]], upstream_rev: str, local_rev: str,
           checks: list[dict[str, str]]) -> str:
    lines = [
        "# 上游 / 本地路由差异表（GAP-057 自动生成）",
        "",
        f"- 上游基准：`QuantumNous/new-api` @ `{upstream_rev}`（源码只读，位于本仓之外）",
        f"- 本地基准：本仓 `{local_rev}`；输入 `src/index.js` 及其静态 import 可达的 `src/**/*.js`",
        "- 生成命令：`python3 scripts/route_diff.py`（每次运行覆盖本文件；输出固定为 `reports/route-diff.md`）",
        "- 更新上游基准：修改 `scripts/route_diff.py` 的 `PINNED_COMMIT` / `PINNED_SHORT`，或运行 `python3 scripts/route_diff.py --commit <sha> --update`，然后重新生成",
        "- 手工对照表检查默认开启；`--no-manual-check` 只在调试解析器时使用",
        "- 图例：状态 = 已实现 / 待办 / 上游已废弃 / 本地独有；P0 = 核心管理与计费，P1 = 运营安全数据，P2 = 兼容与体验",
        "",
        "## 摘要",
        "",
        "| 类别 | 条数 |",
        "| --- | ---: |",
    ]
    labels = {
        "upstream_only": "上游有 / 本地缺", "local_only": "本地有 / 上游缺",
        "method_mismatch": "方法不一致", "param_mismatch": "路径参数形式不一致",
    }
    for kind, label in labels.items():
        lines.append(f"| {label} | {len(rows[kind])} |")
    lines += [f"| 已实现（逐条匹配） | {len(rows['_matched'])} |", "",
              "已实现路由不在差异表中；「上游已废弃」指上游注册到 `RelayNotImplemented`，不计为缺失。", ""]
    for kind, label in labels.items():
        lines += [f"## {label}", "",
                  "| 优先级 | 方法 | 路径 | 状态 | 上游证据 | 本地证据 | 说明 |",
                  "| --- | --- | --- | --- | --- | --- | --- |"]
        if not rows[kind]:
            lines.append("| — | — | — | — | — | — | 无 |")
        for r in rows[kind]:
            cells = [r["priority"], r["method"], f"`{r['path']}`", r["status"],
                     r["upstream"], r["local"], r["detail"]]
            lines.append("| " + " | ".join(cells) + " |")
        lines.append("")
    lines += ["## 手工对照表（upstream-gap-queue.md §3）覆盖检查", "",
              "| 方法 | 路径 | 期望 | 脚本实际 | 结果 | 备注 |",
              "| --- | --- | --- | --- | --- | --- |"]
    for c in checks:
        lines.append(f"| {c['method']} | `{c['path']}` | {c['expected']} | {c['actual']} | {c['ok']} | {c['note']} |")
    lines += ["", "期望 `match` 但脚本给出差异（或反之）时，`结果` 列为 `CHECK`，需要人工复核手工表是否已过时或路由是否回归。", ""]
    return "\n".join(lines)


def git_rev(repo: Path) -> str:
    try:
        return subprocess.check_output(["git", "-C", str(repo), "rev-parse", "--short", "HEAD"],
                                       text=True).strip()
    except Exception:
        return "unknown"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--repo", default=str(Path(__file__).resolve().parent.parent))
    ap.add_argument("--upstream-dir", default=os.environ.get("NEWAPI_UPSTREAM_DIR", "/tmp/upstream-new-api"))
    ap.add_argument("--commit", default=PINNED_SHORT)
    ap.add_argument("--update", action="store_true", help="fetch/checkout the requested upstream commit")
    ap.add_argument("--output", default=None)
    ap.add_argument("--json", default=None, help="optional machine-readable dump")
    ap.add_argument("--no-manual-check", action="store_true")
    args = ap.parse_args(argv)

    repo = Path(args.repo).resolve()
    upstream = Path(args.upstream_dir).resolve()
    want = args.commit
    actual = ""
    if (upstream / ".git").exists():
        actual = subprocess.check_output(["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True).strip()
        if not actual.startswith(want) and not want.startswith(actual[:7]):
            if args.update:
                sha = want
                if not re.fullmatch(r"[0-9a-f]{40}", sha):
                    import json as _json
                    import urllib.request
                    with urllib.request.urlopen(
                        f"https://api.github.com/repos/QuantumNous/new-api/commits/{sha}", timeout=30
                    ) as resp:
                        sha = _json.load(resp)["sha"]
                subprocess.run(["git", "-C", str(upstream), "fetch", "--depth=1", "origin", sha], check=True)
                subprocess.run(["git", "-C", str(upstream), "checkout", "-q", "FETCH_HEAD"], check=True)
                actual = subprocess.check_output(["git", "-C", str(upstream), "rev-parse", "HEAD"], text=True).strip()
            else:
                raise SystemExit(
                    f"upstream HEAD {actual[:12]} != requested {want}; "
                    "pass --update to fetch/checkout, or point --upstream-dir at the right clone"
                )
    else:
        raise SystemExit(
            f"no upstream git checkout at {upstream}; clone QuantumNous/new-api there "
            "(outside this repository), then re-run"
        )
    if not actual.startswith(want) and not want.startswith(actual[:7]):
        raise SystemExit(f"upstream HEAD {actual} does not match {want}")

    up_routes = parse_upstream(upstream)
    loc_routes = parse_local(repo / "src")
    rows = compare(up_routes, loc_routes)
    checks = [] if args.no_manual_check else manual_checks(rows)
    text = render(rows, actual, git_rev(repo), checks)
    out = Path(args.output) if args.output else repo / "reports" / "route-diff.md"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text, encoding="utf-8")
    if args.json:
        import json as _json
        Path(args.json).write_text(_json.dumps({
            "upstream": actual, "local": git_rev(repo),
            "categories": {k: v for k, v in rows.items() if k != "_matched"},
            "manual": checks,
        }, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"upstream {actual[:12]} / local {git_rev(repo)}")
    for kind in ("upstream_only", "local_only", "method_mismatch", "param_mismatch"):
        print(f"  {kind:16s} {len(rows[kind]):4d}")
    print(f"  matched           {len(rows['_matched']):4d}")
    if checks:
        bad = [c for c in checks if c["ok"] == "CHECK"]
        print(f"  manual baseline   {len(checks) - len(bad)}/{len(checks)} OK")
        for c in bad:
            print(f"    CHECK {c['method']} {c['path']}: expected {c['expected']}, got {c['actual']}")
    print(f"wrote {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
