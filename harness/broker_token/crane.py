"""Crane consumption of a scoped registry token.

crane (go-containerregistry) reads $DOCKER_CONFIG/config.json.  An
auths entry with only "registrytoken" is sent pre-emptively as
`Authorization: Bearer <token>` and skips the Basic->token exchange
entirely -- so the session needs no PAT and crane never tries to
exchange the JWT as if it were a password.  Do NOT use
`crane auth login -p <jwt>`: that stores Basic auth and breaks.

Caveat: registrytoken is static.  Crane will not re-mint on expiry or
on a scope it lacks; a long push can 401 mid-flight.  Mitigation here:
mint just-in-time, and on an auth failure re-mint + retry the whole
crane invocation (blob uploads are digest-addressed/idempotent, so a
retry resumes via existence checks rather than corrupting anything).
"""
from __future__ import annotations

import json
import os
import stat
import subprocess
import tempfile

from .core import ScopeError, redact

# Env vars that must never leak into a session/crane subprocess.
_PAT_ENV_VARS = ("GHCR_PAT", "GITHUB_PAT", "GITHUB_TOKEN", "GH_TOKEN",
                 "REGISTRY_PASSWORD", "DOCKER_PASSWORD", "CR_PAT")


def _ensure_private_dir(path):
    os.makedirs(path, mode=0o700, exist_ok=True)
    if os.path.islink(path):
        raise ScopeError(f"refusing symlinked config dir {path!r}")
    os.chmod(path, 0o700)


def write_docker_config(config_dir, registry, scoped_token) -> str:
    """Atomically write config.json (0600) with registrytoken only."""
    if scoped_token.registry != registry:
        raise ScopeError("token registry does not match config registry")
    _ensure_private_dir(config_dir)
    path = os.path.join(config_dir, "config.json")
    if os.path.islink(path):
        raise ScopeError("refusing symlinked docker config")
    payload = {"auths": {registry: {"registrytoken": scoped_token.token}}}
    fd, tmp = tempfile.mkstemp(dir=config_dir, prefix=".config-", suffix=".tmp")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump(payload, fh)
            fh.write("\n")
        os.replace(tmp, path)
        os.chmod(path, 0o600)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return path


def cleanup_docker_config(config_dir):
    path = os.path.join(config_dir, "config.json")
    try:
        with open(path, "r+b") as fh:  # best-effort overwrite before unlink
            fh.seek(0, os.SEEK_END)
            fh.seek(0)
            fh.write(b"\0" * os.fstat(fh.fileno()).st_size)
    except OSError:
        pass
    try:
        os.unlink(path)
    except OSError:
        pass


def crane_env(config_dir, base_env=None) -> dict:
    env = dict(os.environ if base_env is None else base_env)
    for var in _PAT_ENV_VARS:
        env.pop(var, None)
    env["DOCKER_CONFIG"] = config_dir
    return env


def validate_image_ref(image_ref, scoped_token):
    """Client-side guard: crane may only touch the token's exact package."""
    prefix = f"{scoped_token.registry}/{scoped_token.package}"
    if image_ref != prefix and not (
            image_ref.startswith(prefix + ":")
            or image_ref.startswith(prefix + "@")):
        raise ScopeError(
            f"image {image_ref!r} is outside scoped package {prefix!r}")
    return image_ref


def build_crane_argv(action, image_ref, scoped_token, extra=()):
    if action not in ("push", "pull", "manifest", "digest"):
        raise ScopeError(f"unsupported crane action {action!r}")
    needed = "push" if action == "push" else "pull"
    if needed not in scoped_token.actions:
        raise ScopeError(f"token scope lacks {needed!r} for crane {action}")
    validate_image_ref(image_ref, scoped_token)
    return ["crane", action, *extra, image_ref]


def _default_runner(argv, env):
    proc = subprocess.run(argv, env=env, capture_output=True, text=True)
    return proc.returncode, proc.stdout, proc.stderr


_AUTH_FAILURE_MARKERS = ("401", "unauthorized", "insufficient_scope",
                         "token expired", "denied")


def run_crane_with_refresh(mint_fn, argv_for_token, config_dir,
                           registry="ghcr.io", runner=None,
                           max_refresh=2, base_env=None):
    """mint -> write config -> crane -> (401? re-mint + retry) -> cleanup.

    mint_fn() -> ScopedToken (fresh each call)
    argv_for_token(token) -> argv list (validated against that token)
    Returns (returncode, stdout, stderr) with tokens redacted.
    """
    runner = runner or _default_runner
    secrets_seen = []
    try:
        for attempt in range(max_refresh + 1):
            token = mint_fn()
            secrets_seen.append(token.token)
            write_docker_config(config_dir, registry, token)
            argv = argv_for_token(token)
            rc, out, err = runner(argv, crane_env(config_dir, base_env))
            out, err = redact(out, secrets_seen), redact(err, secrets_seen)
            if rc == 0:
                return rc, out, err
            auth_failure = any(m in (err + out).lower()
                               for m in _AUTH_FAILURE_MARKERS)
            if not auth_failure or attempt == max_refresh:
                return rc, out, err
            # else: token likely expired mid-push; loop re-mints and retries
    finally:
        cleanup_docker_config(config_dir)


def file_mode(path) -> int:
    return stat.S_IMODE(os.stat(path).st_mode)
