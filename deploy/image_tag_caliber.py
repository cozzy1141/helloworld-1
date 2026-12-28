#!/usr/bin/python3
"""GHCR image-tag caliber: bare 7-char short SHA, no ``sha-`` prefix.

``.github/workflows/docker.yml`` publishes via docker/metadata-action
``type=sha,prefix=,format=short``, so the GHCR tag for commit
``89eade4cfc...`` is ``89eade4`` -- NOT ``sha-89eade4``.  Querying GHCR
with the ``sha-`` spelling returns manifest unknown, and prefixing an
already-prefixed spelling produced the ``sha-sha-9bb1cba`` double-prefix
deploy failure.  Local/container listings may still show a ``sha-``
spelling (CNB-era / deploy-local retag); that is the same image, not a
different tag caliber.

Judge every spelling through :func:`normalize_tag` before comparing,
pulling, or reporting: bare, ``sha-`` and ``sha-sha-`` forms, a full
40-char SHA, and a full ``repo:tag`` reference all normalize to the
bare 7-char tag.  Non-SHA tags (``latest``, ``buildcache``, semver)
are rejected, never guessed.

CLI:
    image_tag_caliber.py normalize <tag-or-ref>   # prints bare 7-char
    image_tag_caliber.py check [docker.yml]       # caliber machine check
"""
import os
import re
import sys

_BARE_RE = re.compile(r"^[0-9a-f]{7}$")
_HEX_RE = re.compile(r"^[0-9a-f]+$")

# The metadata-action line that defines the caliber.  prefix= must stay
# empty: prefix=sha- would change every published GHCR tag.
_METADATA_NEEDLE = "type=sha,prefix=,format=short"
# Comment claims that misstate the caliber (the pre-fix docker.yml
# header said tags are `sha-<short sha>`).
_FORBIDDEN_CLAIMS = ("sha-<short sha>", "prefix=sha-")
_REQUIRED_MARKER = "bare 7-char"


def normalize_tag(value):
    """Normalize any SHA-tag spelling to the bare 7-char GHCR tag.

    Accepts ``89eade4``, ``sha-89eade4``, ``sha-sha-89eade4``, a full
    40-char SHA (with or without prefix), and ``repo:tag`` references.
    Raises ValueError for non-SHA tags and malformed input.
    """
    if not isinstance(value, str):
        raise ValueError("tag must be str, got %r" % type(value).__name__)
    text = value.strip().lower()
    if not text:
        raise ValueError("empty tag")
    if "@" in text:
        raise ValueError("digest reference is not a tag: %r" % value)
    if ":" in text:
        # repo:tag -- the tag is after the last colon, and a colon
        # before the last slash is a registry port, not a tag.
        head, _, tail = text.rpartition(":")
        if "/" in tail or not head:
            raise ValueError("no tag in reference: %r" % value)
        text = tail
    while text.startswith("sha-"):
        text = text[len("sha-"):]
    if len(text) < 7 or not _HEX_RE.match(text):
        raise ValueError("not a SHA tag: %r" % value)
    return text[:7]


def normalize_ref(repo, value):
    """Return ``repo:<bare-7-char>`` for any spelling of the tag."""
    return "%s:%s" % (repo.rstrip("/"), normalize_tag(value))


def is_bare_tag(value):
    """True iff value is already the bare 7-char GHCR tag."""
    return isinstance(value, str) and bool(_BARE_RE.match(value))


def check_docker_yml(text):
    """Machine-check the tag caliber stated/used by docker.yml.

    Returns a list of error strings; empty means the metadata config
    publishes bare 7-char tags and the header comment says so.
    """
    errors = []
    if text.count(_METADATA_NEEDLE) < 1:
        errors.append("missing %r (bare 7-char tag definition)"
                      % _METADATA_NEEDLE)
    for claim in _FORBIDDEN_CLAIMS:
        if claim in text:
            errors.append("forbidden tag-caliber claim %r: GHCR tag is "
                          "bare 7-char, no sha- prefix" % claim)
    if _REQUIRED_MARKER not in text:
        errors.append("header comment must state the %r caliber"
                      % _REQUIRED_MARKER)
    return errors


def _default_docker_yml():
    here = os.path.dirname(os.path.abspath(__file__))
    return os.path.join(here, "..", ".github", "workflows", "docker.yml")


def main(argv):
    if len(argv) >= 2 and argv[1] == "normalize" and len(argv) == 3:
        try:
            print(normalize_tag(argv[2]))
        except ValueError as exc:
            print("ERROR: %s" % exc, file=sys.stderr)
            return 2
        return 0
    if len(argv) >= 2 and argv[1] == "check" and len(argv) <= 3:
        path = argv[2] if len(argv) == 3 else _default_docker_yml()
        with open(path, encoding="utf-8") as fh:
            errors = check_docker_yml(fh.read())
        for err in errors:
            print("FAIL: %s" % err)
        if errors:
            return 1
        print("OK: bare 7-char tag caliber (%s)" % path)
        return 0
    print(__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
