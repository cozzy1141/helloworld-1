"""Core types for broker-scoped registry tokens.

Invariant: a long-lived PAT never reaches a lease/session.  The broker
holds the PAT, exchanges it at the registry token endpoint for a token
scoped to exactly one package, and only that short-lived Bearer token
crosses to the session.
"""
from __future__ import annotations

import base64
import json
import re
import time
from dataclasses import dataclass, field

# owner/package[/sub...], lowercase, no tag/digest/wildcard/registry host.
_PACKAGE_RE = re.compile(
    r"^[a-z0-9]+(?:[._-][a-z0-9]+)*"
    r"(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)+$"
)
_REPO_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_ALLOWED_ACTIONS = ("pull", "push")  # canonical order; never "delete"

# Long-lived credential shapes that must never appear on the session side.
_PAT_PREFIXES = ("ghp_", "github_pat_", "gho_", "ghu_", "ghr_")


class ScopeError(ValueError):
    pass


class CredentialLeakError(ValueError):
    """A PAT-shaped value showed up where only scoped tokens belong."""


def assert_not_pat(value: str, what: str = "value") -> None:
    if any(value.startswith(p) for p in _PAT_PREFIXES):
        raise CredentialLeakError(
            f"{what} looks like a long-lived PAT; refusing on session side"
        )


def validate_package(package: str) -> str:
    if not isinstance(package, str) or not _PACKAGE_RE.match(package):
        raise ScopeError(
            f"invalid exact package {package!r}: want owner/package[/sub], "
            "lowercase, no tag/digest/wildcard/host"
        )
    if ":" in package or "@" in package or "*" in package or ".." in package:
        raise ScopeError(f"invalid exact package {package!r}")
    if "." in package.split("/")[0]:
        # First component is the owner; a dot means a registry host was
        # pasted in (ghcr.io/owner/pkg) -- scope must not contain the host.
        raise ScopeError(f"package must not contain registry host {package!r}")
    return package


def validate_repo(repo: str) -> str:
    if not isinstance(repo, str) or not _REPO_RE.match(repo) or ".." in repo:
        raise ScopeError(f"invalid exact repo {repo!r}: want owner/repo")
    return repo


def validate_actions(actions) -> tuple:
    acts = tuple(actions)
    if not acts:
        raise ScopeError("actions must be non-empty")
    unknown = [a for a in acts if a not in _ALLOWED_ACTIONS]
    if unknown:
        raise ScopeError(f"actions not allowed: {unknown!r} (only pull,push)")
    # canonical order, de-duplicated
    return tuple(a for a in _ALLOWED_ACTIONS if a in acts)


def build_scope(package: str, actions) -> str:
    """repository:<exact-package>:pull,push  (single scope, never widened)."""
    return f"repository:{validate_package(package)}:{','.join(validate_actions(actions))}"


def parse_scope(scope: str):
    """Strict inverse of build_scope. Returns (package, actions tuple)."""
    if not isinstance(scope, str):
        raise ScopeError("scope must be str")
    parts = scope.split(":")
    if len(parts) != 3 or parts[0] != "repository":
        raise ScopeError(f"invalid scope {scope!r}")
    package = validate_package(parts[1])
    actions = validate_actions(parts[2].split(","))
    if build_scope(package, actions) != scope:
        raise ScopeError(f"non-canonical scope {scope!r}")
    return package, actions


def redact(text: str, secrets) -> str:
    out = text or ""
    for s in secrets:
        if s:
            out = out.replace(s, "***REDACTED***")
    return out


def jwt_exp_unverified(token: str):
    """Expiry hint only. Never use unverified claims for authorization."""
    try:
        payload_b64 = token.split(".")[1]
        payload_b64 += "=" * (-len(payload_b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(payload_b64))
        exp = payload.get("exp")
        return float(exp) if isinstance(exp, (int, float)) else None
    except Exception:
        return None


def resolve_expiry(now: float, expires_in=None, token: str = "",
                   assumed_ttl: float = 60.0, cap_ttl: float = 900.0) -> float:
    """Earliest credible expiry.

    Some registries (GHCR observed) return only {"token": ...} with no
    expires_in and an opaque token.  Then assume a conservative TTL and
    re-mint; re-minting is cheap, using an expired token is not.
    """
    candidates = [now + cap_ttl]
    if isinstance(expires_in, (int, float)) and expires_in > 0:
        candidates.append(now + float(expires_in))
    exp = jwt_exp_unverified(token) if token else None
    if exp is not None:
        candidates.append(exp)
    if len(candidates) == 1:  # nothing credible from the registry
        candidates.append(now + assumed_ttl)
    return min(candidates)


@dataclass
class ScopedToken:
    token: str = field(repr=False)
    registry: str
    package: str
    actions: tuple
    expires_at: float
    issued_at: float
    jti: str = ""

    def __post_init__(self):
        assert_not_pat(self.token, "registry token")
        validate_package(self.package)
        self.actions = validate_actions(self.actions)
        if self.expires_at <= self.issued_at:
            raise ScopeError("token already expired at issuance")

    @property
    def scope(self) -> str:
        return build_scope(self.package, self.actions)

    def remaining(self, now: float = None) -> float:
        return self.expires_at - (time.time() if now is None else now)

    def is_expired(self, now: float = None, leeway: float = 5.0) -> bool:
        return self.remaining(now) <= leeway

    def needs_refresh(self, now: float = None, margin: float = 30.0) -> bool:
        return self.remaining(now) <= margin

    def __repr__(self):  # never leak the token into logs
        return (f"ScopedToken(registry={self.registry!r}, scope={self.scope!r}, "
                f"expires_at={self.expires_at:.0f}, jti={self.jti!r}, token=***)")


@dataclass
class GitCredential:
    token: str = field(repr=False)
    repo: str
    permission: str  # "read" | "write" (contents)
    expires_at: float
    username: str = "x-access-token"

    def __post_init__(self):
        assert_not_pat(self.token, "git token")
        validate_repo(self.repo)
        if self.permission not in ("read", "write"):
            raise ScopeError(f"invalid git permission {self.permission!r}")

    def is_expired(self, now: float = None, leeway: float = 5.0) -> bool:
        return self.expires_at - (time.time() if now is None else now) <= leeway

    def __repr__(self):
        return (f"GitCredential(repo={self.repo!r}, permission={self.permission!r}, "
                f"expires_at={self.expires_at:.0f}, token=***)")
