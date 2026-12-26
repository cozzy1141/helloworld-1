"""Build-lease cell template, parallel to provider_bootstrap (session).

True-tree home: harness/build_bootstrap.py, beside harness/provider_bootstrap.py.
It renders the cell executed inside a build lease. It does not import or
modify the session bootstrap; the only shared surface is the git-credential
staging roots, so executor_lease presync (_sync_git_credentials) feeds both
kinds unchanged.

Toolchain: single implementation (C4 ruling, 2026-12-26). The only
ensure_toolchain is harness/build_toolchain/ensure_toolchain.py (d), whose
source is embedded verbatim into the rendered cell (same bare-kernel
mechanism as lease_source) and whose EMBEDDED_MANIFEST / toolchain.json is
the only pin source. There is no second pin list in the spec and no inline
downloader here: the former a-side embedded copy never extracted its
download (dest never ended in .tar.gz) and is deleted, not repaired.
Rendering fails closed when the d source or its manifest is missing or
drifted; it never falls back to a local reimplementation.

Separation contract (build_lease SPEC, enforced here at render time):
- steps are exactly build_lease.BOOTSTRAP_STEPS, toolchain only; the
  logical 'ensure_toolchain' step is implemented in-cell by
  ensure_toolchain_step() wrapping the embedded d function (renamed so it
  cannot shadow it);
- a build lease has no session to protect, so toolchain not-ready is
  fail-closed: capability JSON is printed, then the cell raises before
  git credentials / disk preflight / claim_loop (d --require semantics);
- secrets never enter the spec or the rendered cell: git credentials arrive
  via staging, registry auth is a broker-scoped short token injected at
  push time by the executor environment, never rendered here.
"""
import dataclasses
import hashlib
import json
import os
import re

from harness.build_lease import BOOTSTRAP_STEPS, FORBIDDEN_STEPS

# Same roots/files as colab_templates._GIT_CRED_STAGE_TEMPLATE (session).
GIT_CRED_STAGE_ROOTS = ('/work/credstage', '/work/gitcred-stage')
GIT_CRED_STAGE_FILES = ('.git-credentials', '.config/git/credentials',
                        'credentials')

# d toolchain leaf, landed before this module (merge order: leaf first).
_TOOLCHAIN_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)),
                              'build_toolchain')
_TOOLCHAIN_PATH = os.path.join(_TOOLCHAIN_DIR, 'ensure_toolchain.py')
_TOOLCHAIN_MANIFEST_PATH = os.path.join(_TOOLCHAIN_DIR, 'toolchain.json')

_SECRET_RE = re.compile(
    r'(ghp_[A-Za-z0-9]|github_pat_|-----BEGIN|'
    r'(token|password|passwd|secret|api[_-]?key)\s*[=:])', re.IGNORECASE)


class WiringError(Exception):
    def __init__(self, msg, status=400):
        super().__init__(msg)
        self.status = status


@dataclasses.dataclass(frozen=True)
class BuildBootstrapSpec:
    """Render input for a build cell. No secret fields, no toolchain pins:
    pins live only in build_toolchain/toolchain.json (arch is picked on
    the lease by platform.machine(), not preselected here)."""
    lease_id: str
    queue_url: str                      # https base of the builds API
    min_free_disk_mb: int = 4096
    grace_seconds: int = 300
    git_cred_stage_roots: tuple = GIT_CRED_STAGE_ROOTS
    toolchain_root: str = '/opt/toolchain'


def _check_no_secret(field, value):
    if not isinstance(value, str) or _SECRET_RE.search(value):
        raise WiringError(f'{field}: secret-shaped value refused in spec')


def validate_spec(spec):
    _check_no_secret('lease_id', spec.lease_id)
    _check_no_secret('queue_url', spec.queue_url)
    if not spec.lease_id:
        raise WiringError('lease_id missing')
    if not spec.queue_url.startswith('https://') or '?' in spec.queue_url:
        raise WiringError('queue_url must be https without query string')
    _check_no_secret('toolchain_root', spec.toolchain_root)
    root = spec.toolchain_root
    if (not root.startswith('/') or root != os.path.normpath(root)
            or len([p for p in root.split('/') if p]) < 2):
        raise WiringError(
            f'toolchain_root must be an absolute path of depth >= 2: {root!r}')
    if spec.min_free_disk_mb <= 0:
        raise WiringError('min_free_disk_mb must be positive')
    if spec.grace_seconds < 0:
        raise WiringError('grace_seconds must be >= 0')
    bad = [s for s in BOOTSTRAP_STEPS if s in FORBIDDEN_STEPS]
    if bad:
        raise WiringError(f'bootstrap contains session steps: {bad}')
    return spec


def _check_toolchain_source(source):
    """Embedded source must be the d implementation, secret-free, valid."""
    if not isinstance(source, str) or 'EMBEDDED_MANIFEST' not in source \
            or 'def ensure_toolchain(' not in source:
        raise WiringError(
            'toolchain_source is not build_toolchain/ensure_toolchain.py')
    if _SECRET_RE.search(source):
        raise WiringError('toolchain_source: secret-shaped value refused')
    try:
        compile(source, '<ensure_toolchain>', 'exec')
    except SyntaxError as e:
        raise WiringError(f'toolchain_source does not compile: {e}')
    return source


def _load_toolchain_source():
    """Default embedding: read d source + toolchain.json from the tree and
    verify every manifest pin sha is present in the embedded manifest.
    Missing/drifted leaf fails the render; there is no fallback copy."""
    try:
        with open(_TOOLCHAIN_PATH, encoding='utf-8') as f:
            source = f.read()
        with open(_TOOLCHAIN_MANIFEST_PATH, encoding='utf-8') as f:
            manifest = json.load(f)
    except (OSError, ValueError) as e:
        raise WiringError(f'build_toolchain leaf unreadable: {e}')
    _check_toolchain_source(source)
    for tool in manifest.get('tools', []):
        for arch, art in tool.get('artifacts', {}).items():
            if art.get('sha256') not in source:
                raise WiringError(
                    f"toolchain pin drift: {tool.get('name')}/{arch} sha256 "
                    'in toolchain.json absent from embedded manifest')
    if not manifest.get('tools'):
        raise WiringError('toolchain.json has no tools')
    return source


_CELL = '''# Build lease cell. Rendered by harness/build_bootstrap.py.
# Toolchain only: no session serve, no relay, no workspace sync.
# ensure_toolchain is the embedded build_toolchain/ensure_toolchain.py
# source (single implementation, pins in its EMBEDDED_MANIFEST).
import json, os, platform, shutil, subprocess, time, urllib.request

CONFIG = __BUILD_CONFIG__
_TOOLCHAIN_SOURCE = __TOOLCHAIN_SOURCE__
TOOLCHAIN_CAPABILITY = None
_TOOLCHAIN_NS = None
_TOOLCHAIN_ENV = {}


def assert_cpu():
    assert os.cpu_count(), "no cpu visible"
    print("cpu", os.cpu_count(), platform.machine(), flush=True)


def _load_toolchain():
    # Exec in its own namespace with __name__ != "__main__" so the
    # embedded module's CLI guard never fires inside the cell.
    global _TOOLCHAIN_NS
    if _TOOLCHAIN_NS is None:
        ns = {"__name__": "embedded_ensure_toolchain",
              "__file__": "<embedded>/ensure_toolchain.py"}
        exec(compile(_TOOLCHAIN_SOURCE, "<ensure_toolchain>", "exec"), ns)
        _TOOLCHAIN_NS = ns
    return _TOOLCHAIN_NS


def ensure_toolchain_step(manifest=None, fetcher=None, root=None,
                          arch=None, system_path=None):
    """Logical BOOTSTRAP_STEPS 'ensure_toolchain'. manifest/fetcher/root
    overrides exist for offline tests; production uses the embedded
    manifest, the default fetcher and CONFIG toolchain_root. Build
    leases fail closed: not-ready prints capability JSON and raises,
    claim_loop is never entered."""
    global TOOLCHAIN_CAPABILITY, _TOOLCHAIN_ENV
    root = root or CONFIG["toolchain_root"]
    cap = _load_toolchain()["ensure_toolchain"](
        manifest=manifest, root=root, fetcher=fetcher, arch=arch,
        system_path=system_path)
    TOOLCHAIN_CAPABILITY = cap
    print("toolchain capability", json.dumps(cap, sort_keys=True),
          flush=True)
    if not cap["ready"]:
        raise RuntimeError("toolchain not ready: "
                           + "; ".join(cap["degraded_reasons"]))
    env = {"PATH": cap["bin"] + os.pathsep + os.environ.get("PATH", ""),
           "GOTOOLCHAIN": "local", "GOFLAGS": "-mod=mod"}
    go = cap["tools"].get("go", {})
    if go.get("ready") and go.get("source") != "system":
        env["GOROOT"] = os.path.join(root, "go-" + go["version"])
    _TOOLCHAIN_ENV = env
    os.environ.update(env)
    return cap


def _build_env():
    """Environment for build executor subprocesses (git/crane/go must
    resolve via /opt/toolchain/bin, not the session PATH)."""
    env = dict(os.environ)
    env.update(_TOOLCHAIN_ENV)
    return env


def ensure_git_credentials():
    for root in CONFIG["git_cred_stage_roots"]:
        for rel in (".git-credentials", ".config/git/credentials",
                    "credentials"):
            src = os.path.join(root, rel)
            if os.path.isfile(src):
                dst = os.path.expanduser("~/.git-credentials")
                shutil.copyfile(src, dst)
                os.chmod(dst, 0o600)
                subprocess.run(["git", "config", "--global",
                                "credential.helper", "store"], check=True,
                               env=_build_env())
                return
    raise RuntimeError("gitcred staging missing: roots="
                       + repr(CONFIG["git_cred_stage_roots"]))


def disk_preflight():
    free_mb = shutil.disk_usage("/work").free // (1024 * 1024)
    if free_mb < CONFIG["min_free_disk_mb"]:
        raise RuntimeError("disk preflight: free %dMB < %dMB"
                           % (free_mb, CONFIG["min_free_disk_mb"]))


class HttpBuildQueue:
    """Queue client matching build_lease.BuildLeaseScript's interface.
    Auth header is injected from the environment at run time (broker
    scoped capability), never rendered into this cell."""

    def __init__(self, base):
        self.base = base.rstrip("/")

    def _call(self, path, body=None):
        req = urllib.request.Request(
            self.base + path,
            data=json.dumps(body or {}).encode(),
            headers={"Content-Type": "application/json",
                     "Authorization": "Bearer "
                     + os.environ.get("BRIDGE_BUILD_CAPABILITY", "")})
        with urllib.request.urlopen(req) as resp:
            return json.loads(resp.read() or b"{}")

    def claim(self, lease_id, kind):
        out = self._call("/leases/claim",
                         {"lease_id": lease_id, "kind": kind.value})
        return out.get("build")

    def start(self, bid, lease_id, epoch):
        return self._call("/builds/%s/start" % bid,
                          {"lease_id": lease_id, "epoch": epoch})

    def heartbeat(self, bid, lease_id, epoch):
        return self._call("/builds/%s/heartbeat" % bid,
                          {"lease_id": lease_id, "epoch": epoch})

    def complete(self, bid, lease_id, epoch, digest):
        return self._call("/builds/%s/complete" % bid,
                          {"lease_id": lease_id, "epoch": epoch,
                           "digest": digest})

    def fail(self, bid, lease_id, epoch, error):
        return self._call("/builds/%s/fail" % bid,
                          {"lease_id": lease_id, "epoch": epoch,
                           "error": error})

    def depth(self):
        return self._call("/builds/queue").get("depth", 0)


def _executor(build):
    try:
        from harness.build_lease import command_plan
    except ImportError:
        command_plan = globals()["command_plan"]  # embedded lease source
    digest = None
    for cmd in command_plan(build):
        if cmd[0] == "callback":
            continue  # queue complete() carries the digest callback
        out = subprocess.run(cmd, check=True, capture_output=True,
                             text=True, env=_build_env())
        if cmd[:2] == ["crane", "digest"]:
            digest = out.stdout.strip()
    return digest


def claim_loop():
    try:
        from harness.build_lease import BuildLeaseScript, LeaseKind
    except ImportError:
        BuildLeaseScript = globals()["BuildLeaseScript"]
        LeaseKind = globals()["LeaseKind"]
    script = BuildLeaseScript(CONFIG["lease_id"],
                              HttpBuildQueue(CONFIG["queue_url"]),
                              kind=LeaseKind.BUILD,
                              grace_seconds=CONFIG["grace_seconds"])
    # kind='build' is fixed here; a session lease never enters this cell.
    while script.tick_idle() != "exit":
        result = script.run_once(_executor)
        print("build tick", result, flush=True)
        if result["state"] == "idle":
            time.sleep(15)


def main():
    assert_cpu()
    ensure_toolchain_step()
    ensure_git_credentials()
    disk_preflight()
    claim_loop()


if __name__ == "__main__":
    main()
'''


def render_build_cell(spec, lease_source=None, toolchain_source=None):
    """Deterministic cell source for one build lease. lease_source, when
    given, is the build_lease.py source prepended so the cell runs in a
    bare lease kernel with no harness package installed. The d
    ensure_toolchain.py source is always embedded (toolchain_source
    overrides where it is read from, for packaging/tests; it is still
    shape- and secret-checked, never replaced by a local copy)."""
    validate_spec(spec)
    source = _check_toolchain_source(toolchain_source) \
        if toolchain_source is not None else _load_toolchain_source()
    config = {
        'lease_id': spec.lease_id,
        'kind': 'build',
        'queue_url': spec.queue_url,
        'min_free_disk_mb': spec.min_free_disk_mb,
        'grace_seconds': spec.grace_seconds,
        'git_cred_stage_roots': list(spec.git_cred_stage_roots),
        'toolchain_root': spec.toolchain_root,
        'toolchain_source_sha256':
            hashlib.sha256(source.encode('utf-8')).hexdigest(),
    }
    cell = _CELL.replace('__BUILD_CONFIG__', repr(config)) \
                .replace('__TOOLCHAIN_SOURCE__', repr(source))
    compile(cell, '<build-cell>', 'exec')  # render-time syntax gate
    return lease_source + '\n' + cell if lease_source else cell
