"""Session-side broker client. Holds only a session capability.

The capability identifies the session to the broker; the broker derives
the allowed exact package/repo from its own task record and must reject
any request that does not match. The client never sees, sends, or stores
a PAT, and fails closed if a response scope differs from the request
(widened *or* narrowed).
"""
from __future__ import annotations

import json
import time
import urllib.request

from .core import (GitCredential, ScopedToken, assert_not_pat, build_scope,
                   parse_scope, resolve_expiry, validate_actions,
                   validate_package, validate_repo)


class BrokerError(RuntimeError):
    def __init__(self, status, message):
        super().__init__(f"broker {status}: {message}")
        self.status = status


class HttpTransport:
    """Real transport (not exercised by tests). HTTPS only, except loopback."""

    def __call__(self, method, url, headers, body):
        if not (url.startswith("https://")
                or url.startswith("http://127.0.0.1")
                or url.startswith("http://localhost")):
            raise BrokerError(0, "broker URL must be https (or loopback)")
        req = urllib.request.Request(
            url, method=method,
            data=json.dumps(body).encode() if body is not None else None,
            headers={**headers, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                return resp.status, json.loads(resp.read() or b"{}")
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.loads(e.read() or b"{}")
            except Exception:
                return e.code, {}


class BrokerClient:
    def __init__(self, base_url, session_capability, transport=None,
                 clock=time.time, registry="ghcr.io"):
        assert_not_pat(session_capability, "session capability")
        if not session_capability:
            raise BrokerError(0, "empty session capability")
        self.base_url = base_url.rstrip("/")
        self._capability = session_capability
        self.transport = transport or HttpTransport()
        self.clock = clock
        self.registry = registry

    def __repr__(self):
        return f"BrokerClient({self.base_url!r}, capability=***)"

    def _post(self, path, body):
        status, resp = self.transport(
            "POST", self.base_url + path,
            {"Authorization": f"Bearer {self._capability}"}, body)
        if status != 200:
            raise BrokerError(status, resp.get("error", "request failed"))
        return resp

    def mint_registry_token(self, package, actions=("pull", "push")) -> ScopedToken:
        package = validate_package(package)
        actions = validate_actions(actions)
        want_scope = build_scope(package, actions)
        now = self.clock()
        resp = self._post("/v1/session/registry-token",
                          {"package": package, "actions": list(actions)})
        token = resp.get("token", "")
        assert_not_pat(token, "registry token from broker")
        if not token:
            raise BrokerError(200, "broker returned no token")
        got_scope = resp.get("scope", "")
        parse_scope(got_scope)  # strict shape
        if got_scope != want_scope:
            raise BrokerError(
                200, f"scope mismatch: requested {want_scope!r}, "
                     f"broker returned {got_scope!r}; refusing")
        if resp.get("registry", self.registry) != self.registry:
            raise BrokerError(200, "registry mismatch; refusing")
        expires_at = resp.get("expires_at")
        if not isinstance(expires_at, (int, float)):
            expires_at = resolve_expiry(now, resp.get("expires_in"), token)
        else:
            # Still cap by any earlier credible expiry in the token itself.
            expires_at = min(float(expires_at),
                             resolve_expiry(now, resp.get("expires_in"), token,
                                            assumed_ttl=10**9, cap_ttl=10**9))
        return ScopedToken(token=token, registry=self.registry,
                           package=package, actions=actions,
                           expires_at=float(expires_at), issued_at=now,
                           jti=str(resp.get("jti", "")))

    def mint_git_credential(self, repo, permission="write") -> GitCredential:
        repo = validate_repo(repo)
        if permission not in ("read", "write"):
            raise BrokerError(0, f"invalid permission {permission!r}")
        now = self.clock()
        resp = self._post("/v1/session/git-token",
                          {"repo": repo, "permission": permission})
        token = resp.get("token", "")
        assert_not_pat(token, "git token from broker")
        if not token or resp.get("repo", repo) != repo:
            raise BrokerError(200, "git token repo mismatch; refusing")
        expires_at = resp.get("expires_at")
        if not isinstance(expires_at, (int, float)):
            expires_at = resolve_expiry(now, resp.get("expires_in"), token,
                                        assumed_ttl=300.0, cap_ttl=3600.0)
        return GitCredential(token=token, repo=repo, permission=permission,
                             expires_at=float(expires_at),
                             username=resp.get("username", "x-access-token"))

    def ensure_fresh(self, token: ScopedToken, margin=30.0) -> ScopedToken:
        """Return token if comfortably valid, else re-mint the same scope."""
        if not token.needs_refresh(self.clock(), margin=margin):
            return token
        return self.mint_registry_token(token.package, token.actions)

    def revoke(self, jti: str = "", session: bool = False) -> dict:
        """Ask broker to revoke. See README: already-issued registry JWTs
        generally cannot be revoked at the registry before exp; this stops
        re-minting and revokes git tokens where the provider supports it."""
        return self._post("/v1/session/revoke",
                          {"jti": jti, "session": bool(session)})
