#!/usr/bin/python3
"""Archive-time credential redaction for transcript .jsonl -> .jsonl.gz.

Shared by the two python archive writers:
  * deploy/session-archive-retention.py (_gzip_archive; the gzip mechanics
    behind the production writer deploy/disk-retention.py), and
  * deploy/transcript-retention.py (compress_file; legacy, schedules
    retired by deploy/retention-converge.sh but still runnable by hand).

Pattern parity with internal/auditredact (capability cbt/cbk/cba/cnb_,
github gh[pousr]_ / github_pat_, glpat-, JWT, sk-/pk-, url-userinfo),
plus the archive-specific shapes auditredact handles on decoded JSON
values but a byte stream must handle in raw form: Bearer/Basic headers,
quoted JSON secret fields, --flag value / --flag=value argv, and
unquoted key=value.

Guarantees:
  * byte-level: no decode, non-UTF8 bytes pass through untouched;
  * line count and line terminators are preserved (redaction never
    inserts or removes a newline; the placeholder has no quote,
    backslash or newline, so a redacted JSON string stays valid JSON);
  * ordinary URLs/paths without userinfo are not touched;
  * idempotent: redacting redacted output changes nothing.
"""
import re

PLACEHOLDER = b"[redacted]"

_SECRET_KEYS = (
    rb"api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key|"
    rb"access[_-]?token|auth[_-]?token|refresh[_-]?token|id[_-]?token|"
    rb"client[_-]?secret|cnb[_-]?token|gh[_-]?token|github[_-]?token|"
    rb"token|secret|password|passwd|credential|credentials|"
    rb"authorization|pat"
)
_SECRET_FLAGS = (
    rb"token|access-token|auth-token|api-token|refresh-token|"
    rb"client-secret|secret|password|passwd|pat|api-key|apikey|"
    rb"access-key|secret-key|private-key|authorization|credential|"
    rb"credentials|bearer|cnb-token|gh-token|github-token"
)

# Each entry: (compiled pattern, replacement). Order matters: structured
# forms (userinfo, headers, kv) first so their values are consumed whole,
# bare token shapes last.
_PATTERNS = [
    # url userinfo, plain and JSON-escaped slashes (incl. nested-JSON
    # double escaping, common when a transcript embeds JSON text):
    #   https://user:pass@host  /  https:\/\/user:pass@host
    # Password may contain ':' and JSON escape sequences; userinfo ends
    # at the first unescaped '@'. Scheme and host are preserved.
    (re.compile(rb"(?i)(:(?:\\{0,2}/){2})(?:[^/@\s:\"'\\]|\\.)+"
                rb":(?:[^/@\s\"'\\]|\\.)+@"),
     rb"\1[redacted]@"),
    # Authorization: Bearer/Basic/Token <value> (quoted or bare)
    (re.compile(rb"(?i)(authorization[\"']?\s*[:=]\s*[\"']?"
                rb"(?:bearer|basic|token)[ \t]+)[^\s\"',}\]]+"),
     rb"\1[redacted]"),
    # bare Bearer <token>
    (re.compile(rb"(?i)\b(bearer)[ \t]+[A-Za-z0-9._~+/=-]{8,}"),
     rb"\1 [redacted]"),
    # quoted JSON secret field: "api_key": "value" (value may contain
    # JSON escapes; quotes and key are preserved)
    (re.compile(rb"(?i)(\\?\"(?:" + _SECRET_KEYS + rb")\\?\""
                rb"\s*:\s*\\?\")(?:[^\"\\]|\\.)+(\\?\")"),
     rb"\1[redacted]\2"),
    # single-quoted dict-repr secret field: 'api_key': 'value'
    (re.compile(rb"(?i)('(?:" + _SECRET_KEYS + rb")'\s*:\s*')"
                rb"(?:[^'\\]|\\.)+(')"),
     rb"\1[redacted]\2"),
    # argv pair in a JSON array: "--token", "value"
    (re.compile(rb"(?i)(\\?\"(?:--(?:" + _SECRET_FLAGS + rb"))\\?\""
                rb"\s*,\s*\\?\")(?:[^\"\\]|\\.)+(\\?\")"),
     rb"\1[redacted]\2"),
    # --flag=value
    (re.compile(rb"(?i)(--(?:" + _SECRET_FLAGS + rb")=)"
                rb"[^\s\"',}\]]+"),
     rb"\1[redacted]"),
    # unquoted key=value (query strings, env dumps). The lookbehind and
    # the immediate '=' keep token_count=42 / max_tokens untouched.
    (re.compile(rb"(?i)(?<![\w-])((?:" + _SECRET_KEYS + rb")\s*=\s*)"
                rb"[^\s&;,\"'\\}\]]+"),
     rb"\1[redacted]"),
    # bare credential shapes (auditredact parity)
    (re.compile(rb"(?:cbt|cbk|cba|cnb)_[A-Za-z0-9_-]{8,}"), PLACEHOLDER),
    (re.compile(rb"\bgh[pousr]_[A-Za-z0-9]{20,}\b"), PLACEHOLDER),
    (re.compile(rb"\bgithub_pat_[A-Za-z0-9_]{20,}\b"), PLACEHOLDER),
    (re.compile(rb"\bglpat-[A-Za-z0-9_-]{16,}\b"), PLACEHOLDER),
    (re.compile(rb"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}"
                rb"\.[A-Za-z0-9_-]{8,}\b"), PLACEHOLDER),
    (re.compile(rb"(?i)\b(?:sk|pk)-[A-Za-z0-9]{16,}\b"), PLACEHOLDER),
]


def redact_bytes(data):
    """Return (redacted_bytes, substitution_count) for one chunk/line."""
    count = 0
    out = data
    for pattern, repl in _PATTERNS:
        out, n = pattern.subn(repl, out)
        count += n
    return out, count


def redact_stream(src, dst):
    """Copy src->dst redacting line by line.

    Returns (bytes_written, substitution_count). Iterating a binary file
    object splits on b'\\n' and keeps terminators, so line count, a
    missing final newline, and CRLF endings are all preserved. Memory is
    bounded by the longest line (transcript tool output is truncated
    upstream; a pathological single line is buffered whole rather than
    risking a secret split across chunk boundaries leaking).
    """
    written = 0
    count = 0
    for line in src:
        red, n = redact_bytes(line)
        count += n
        dst.write(red)
        written += len(red)
    return written, count

