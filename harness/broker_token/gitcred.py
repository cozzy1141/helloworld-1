"""Short-lived git credential injection for a session.

Separate credential, separate scope: a registry JWT is not a git
credential and must never be reused as one.  The broker mints a
repo-scoped git token (preferred: GitHub App installation token,
contents read/write on exactly one repo; fallback: broker git-proxy
capability).  Injection rules:

- never in the remote URL (leaks via .git/config, ps, logs)
- never in argv / extraheader persisted to .git/config
- never in ~/.git-credentials (plaintext, no expiry)
- credential-helper protocol instead: helper script (no secret in it)
  reads a 0600 token file in a 0700 session-private dir, answers only
  for the expected host+repo path, `erase` deletes the token file.
- caller deletes the private dir when the git operation finishes;
  token TTL is the backstop, broker revocation the kill switch.
"""
from __future__ import annotations

import os
import tempfile
from urllib.parse import urlparse

from .core import ScopeError

_HELPER_TEMPLATE = '''#!/usr/bin/env python3
# Generated credential helper. Contains NO secret; reads token file.
import os, sys
TOKEN_FILE = {token_file!r}
USERNAME = {username!r}
EXPECTED_HOST = {host!r}
EXPECTED_PATH = {path!r}  # e.g. /owner/repo.git ; "" = any path on host

def main():
    op = sys.argv[1] if len(sys.argv) > 1 else ""
    fields = {{}}
    for line in sys.stdin:
        line = line.rstrip("\\n")
        if not line:
            break
        if "=" in line:
            k, v = line.split("=", 1)
            fields[k] = v
    if op == "erase":
        try:
            os.unlink(TOKEN_FILE)
        except OSError:
            pass
        return
    if op != "get":
        return  # store: deliberately no-op, nothing persisted by git
    if fields.get("host") != EXPECTED_HOST:
        return
    if EXPECTED_PATH and fields.get("path", "") not in (EXPECTED_PATH, EXPECTED_PATH.lstrip("/")):
        return
    try:
        with open(TOKEN_FILE) as fh:
            token = fh.read().strip()
    except OSError:
        return
    if token:
        sys.stdout.write("username=" + USERNAME + "\\n")
        sys.stdout.write("password=" + token + "\\n")

if __name__ == "__main__":
    main()
'''


def validate_remote_url(url, repo, host="github.com"):
    """Remote must be credential-free and point at the scoped repo."""
    parsed = urlparse(url)
    if parsed.scheme != "https" or parsed.hostname != host:
        raise ScopeError(f"remote must be https://{host}/... : {url!r}")
    if parsed.username or parsed.password:
        raise ScopeError("remote URL must not embed credentials")
    path = parsed.path.lstrip("/")
    if path.endswith(".git"):
        path = path[:-4]
    if path != repo:
        raise ScopeError(f"remote repo {path!r} != scoped repo {repo!r}")
    return url


def write_credential_helper(private_dir, git_credential, host="github.com"):
    """Returns (helper_path, token_file). Dir 0700, token 0600, helper 0700."""
    os.makedirs(private_dir, mode=0o700, exist_ok=True)
    if os.path.islink(private_dir):
        raise ScopeError("refusing symlinked credential dir")
    os.chmod(private_dir, 0o700)
    token_file = os.path.join(private_dir, "git-token")
    fd, tmp = tempfile.mkstemp(dir=private_dir, prefix=".tok-")
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w") as fh:
            fh.write(git_credential.token + "\n")
        os.replace(tmp, token_file)
        os.chmod(token_file, 0o600)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    helper_path = os.path.join(private_dir, "credential-helper.py")
    script = _HELPER_TEMPLATE.format(
        token_file=token_file, username=git_credential.username,
        host=host, path=f"/{git_credential.repo}.git")
    with open(helper_path, "w") as fh:
        fh.write(script)
    os.chmod(helper_path, 0o700)
    return helper_path, token_file


def git_config_args(helper_path):
    """Pass per-invocation (-c), never persisted to .git/config.
    Empty helper first resets any inherited helper chain."""
    return ["-c", "credential.helper=",
            "-c", f"credential.helper={helper_path}",
            "-c", "credential.useHttpPath=true"]


def git_env(base_env=None):
    env = dict(os.environ if base_env is None else base_env)
    for var in ("GHCR_PAT", "GITHUB_PAT", "GITHUB_TOKEN", "GH_TOKEN"):
        env.pop(var, None)
    env["GIT_TERMINAL_PROMPT"] = "0"  # fail fast, never prompt/hang
    return env


def cleanup_git_credential(private_dir):
    for name in ("git-token", "credential-helper.py"):
        path = os.path.join(private_dir, name)
        try:
            with open(path, "r+b") as fh:
                size = os.fstat(fh.fileno()).st_size
                fh.seek(0)
                fh.write(b"\0" * size)
        except OSError:
            pass
        try:
            os.unlink(path)
        except OSError:
            pass
