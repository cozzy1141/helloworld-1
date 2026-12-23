#!/usr/bin/env python3
"""Fail-first acceptance and escape-switch fixture for the cred direct-fetch
flag canary R2 (lane 1218).

Disposable only. The fixture builds the small cred CLIs from this worktree,
starts the real cred-broker against a loopback fake GitHub API with an
ephemeral fake RSA key, and drives the real cred-git-helper and
credtools.RunInstall paths inside a session temp directory. It never reads the
production keystore/config, never writes the production gitconfig, never
touches the nft throttle table, and never prints a credential value.

Checks:
  1. single-repo fetch canary contract: exact owner/name pinning, exactly one
     repository_ids, <=1h token, cache reuse, cross-repo/malformed denial,
     store/erase no-op;
  2. escape switch, really executed: flag-on gitconfig -> flag-off install
     restores the legacy broker rewrite and removes direct-only keys, the
     helper stops handing a capability to github.com, and the broker direct
     route is 404 after a direct_fetch=false restart;
  3. git downlink -90% caliber: synthetic eth0 counter logs evaluated by
     scripts/cred-direct-traffic-evidence.py (PASS/FAIL/UNKNOWN; short
     evidence is never PASS);
  4. secret hygiene: no capability/installation token or PEM material in
     broker logs, audit, gitconfig, or captured installer output.

Exit: 0 all checks PASS, 1 any FAIL/error, 2 usage/setup error.
"""
import argparse
import base64
import http.client
import importlib.util
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
REPO = "stickland1101/bridge"
REPO_ID = 1463997650
INSTALL_ID = 196115378
DIRECT_ENTRY = "git/bridge-cred-direct"
DIRECT_PATH = "/v1/capability/direct-fetch"
GH = "https://github.com/"
GH_SSH = "git@github.com:"
CNB = "https://cnb.cool/"
CNB_SSH = "git@cnb.cool:"
FAKE_TOKEN_PREFIX = "ghs_r2_1218_fake_"
GATE = "cred-flag-canary-r2-1218"

SECRETS = []          # values registered in memory; never printed
COMMANDS = []         # argv[0] basenames actually executed


# ---------------------------------------------------------------- output/env
def redact(text):
    s = "" if text is None else str(text)
    for secret in SECRETS:
        if secret:
            s = s.replace(secret, "<redacted>")
    s = re.sub(r"\b(cbt_|cbk_|ghs_)[A-Za-z0-9_.-]+", r"\1<redacted>", s)
    s = re.sub(r"-----BEGIN [A-Z ]*PRIVATE KEY-----.*?-----END [A-Z ]*PRIVATE KEY-----",
               "<redacted-pem>", s, flags=re.S)
    return s


def clean_env(tmp, **extra):
    """Minimal allowlisted env: never inherit production BRIDGE_CRED_* or GIT_*."""
    home = tmp / "home"
    scratch = tmp / "scratch"
    home.mkdir(exist_ok=True)
    scratch.mkdir(exist_ok=True)
    env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": str(home),
        "TMPDIR": str(scratch),
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_TERMINAL_PROMPT": "0",
    }
    env.update({k: str(v) for k, v in extra.items() if v is not None})
    return env


def run(cmd, env, input_text=None, timeout=300, cwd=None):
    cmd = [str(c) for c in cmd]
    COMMANDS.append(Path(cmd[0]).name)
    return subprocess.run(cmd, input=input_text, text=True, capture_output=True,
                          env=env, cwd=str(cwd) if cwd else None, timeout=timeout)


class Gate:
    def __init__(self):
        self.rows = []

    def check(self, name, ok, detail=""):
        ok = bool(ok)
        self.rows.append((name, ok))
        line = "CHECK %-46s %s" % (name, "PASS" if ok else "FAIL")
        if detail and not ok:
            line += " detail=" + redact(detail).replace("\n", " ")[:400]
        print(line)
        return ok

    def failures(self):
        return [n for n, ok in self.rows if not ok]

    def summary(self):
        total = len(self.rows)
        bad = len(self.failures())
        print("ACCEPTANCE %s checks=%d failed=%d" % ("PASS" if bad == 0 else "FAIL", total, bad))
        return 0 if bad == 0 else 1


# ---------------------------------------------------------------- small utils
def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


def wait_port(port, timeout=20.0):
    end = time.time() + timeout
    while time.time() < end:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=0.2):
                return True
        except OSError:
            time.sleep(0.05)
    return False


def wait_path(path, timeout=20.0):
    end = time.time() + timeout
    while time.time() < end:
        if Path(path).exists():
            return True
        time.sleep(0.05)
    return False


def git_values(path, key):
    p = subprocess.run(["git", "config", "--file", str(path), "--get-all", key],
                       text=True, capture_output=True,
                       env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                            "GIT_CONFIG_NOSYSTEM": "1"})
    if p.returncode == 1:
        return []
    if p.returncode != 0:
        raise RuntimeError("git config read failed for %s: %s" % (key, p.stderr.strip()[:200]))
    return p.stdout.splitlines()


def git_env(gitconfig, tmp):
    return clean_env(tmp, GIT_CONFIG_GLOBAL=str(gitconfig))


class UnixHTTPConnection(http.client.HTTPConnection):
    def __init__(self, sock_path, timeout=15):
        super().__init__("localhost", timeout=timeout)
        self.sock_path = str(sock_path)

    def connect(self):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(self.timeout)
        s.connect(self.sock_path)
        self.sock = s


def admin_post(sock_path, path, payload):
    conn = UnixHTTPConnection(sock_path)
    body = json.dumps(payload).encode()
    conn.request("POST", path, body=body, headers={"Content-Type": "application/json"})
    resp = conn.getresponse()
    raw = resp.read()
    conn.close()
    try:
        parsed = json.loads(raw) if raw else {}
    except ValueError:
        parsed = raw.decode("utf-8", "replace")
    return resp.status, parsed


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def http_json(url, method="GET", body=None, headers=None, timeout=15):
    data = None
    hdrs = dict(headers or {})
    if body is not None:
        data = json.dumps(body).encode()
        hdrs.setdefault("Content-Type", "application/json")
    req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
    opener = urllib.request.build_opener(NoRedirect)
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read()
            code = resp.status
    except urllib.error.HTTPError as exc:
        raw = exc.read()
        code = exc.code
    try:
        parsed = json.loads(raw) if raw else {}
    except ValueError:
        parsed = raw.decode("utf-8", "replace")
    return code, parsed


# ---------------------------------------------------------------- fake GitHub
class FakeGitHubState:
    def __init__(self):
        self.mints = 0
        self.deletes = 0
        self.mint_requests = []
        self.delete_auths = []
        self.lock = threading.Lock()


class FakeGitHubHandler(BaseHTTPRequestHandler):
    state = None
    log_path = None

    def log_message(self, *args):
        pass

    def _persist(self):
        with self.state.lock:
            Path(self.log_path).write_text(json.dumps({
                "mints": self.state.mints,
                "deletes": self.state.deletes,
                "mint_requests": self.state.mint_requests,
                "delete_auths": self.state.delete_auths,
            }))

    def _send(self, code, payload=None):
        raw = json.dumps(payload).encode() if payload is not None else b""
        self.send_response(code)
        if payload is not None:
            self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        if raw:
            self.wfile.write(raw)

    def do_GET(self):
        if self.path == "/healthz":
            self._send(200, {"ok": True})
        else:
            self._send(404, {"message": "not found"})

    def do_POST(self):
        n = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(n)
        if self.path != "/app/installations/%d/access_tokens" % INSTALL_ID:
            self._send(404, {"message": "not found"})
            return
        try:
            body = json.loads(raw or b"{}")
        except ValueError:
            body = {"invalid": True}
        auth = self.headers.get("Authorization", "")
        with self.state.lock:
            self.state.mints += 1
            self.state.mint_requests.append({
                "body": body,
                "auth_is_bearer_jwt": auth.startswith("Bearer ey"),
            })
            token = "%s%d" % (FAKE_TOKEN_PREFIX, self.state.mints)
        self._persist()
        self._send(201, {"token": token,
                         "expires_at": time.strftime("%Y-%m-%dT%H:%M:%SZ",
                                                    time.gmtime(time.time() + 600))})

    def do_DELETE(self):
        if self.path != "/installation/token":
            self._send(404, {"message": "not found"})
            return
        auth = self.headers.get("Authorization", "")
        with self.state.lock:
            self.state.deletes += 1
            self.state.delete_auths.append(auth.startswith("Bearer ghs_"))
        self._persist()
        self._send(204)


def start_fake_github(tmp):
    state = FakeGitHubState()
    log_path = tmp / "fake_github.json"
    handler = type("BoundFakeGitHub", (FakeGitHubHandler,),
                   {"state": state, "log_path": str(log_path)})
    srv = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    return srv, state, srv.server_address[1], log_path


# ---------------------------------------------------------------- build/broker
def build_binaries(tmp):
    bindir = tmp / "bin"
    bindir.mkdir()
    env = clean_env(tmp)
    targets = {
        "cred-broker": "./cmd/cred-broker",
        "cred-key": "./cmd/cred-key",
        "cred-git-helper": "./cmd/cred-git-helper",
        "installer": "./scripts/acceptance/cred-flag-canary-r2-1218-20261223/installer",
    }
    bins = {}
    for name, pkg in targets.items():
        out = bindir / name
        p = run(["go", "build", "-o", out, pkg], env, cwd=ROOT, timeout=600)
        if p.returncode != 0:
            raise RuntimeError("go build %s failed rc=%d: %s" % (pkg, p.returncode, p.stderr[-800:]))
        bins[name] = out
    return bins


class Broker:
    def __init__(self, tmp, bins, fake_port, direct, tag):
        self.tmp = tmp
        self.bins = bins
        self.fake_port = fake_port
        self.direct = direct
        self.tag = tag
        self.port = free_port()
        self.url = "http://127.0.0.1:%d" % self.port
        self.sock = tmp / ("admin-%s.sock" % tag)
        self.cfg = tmp / ("broker-%s.json" % tag)
        self.log = tmp / ("broker-%s.log" % tag)
        self.proc = None

    def start(self):
        cfg = {
            "data_addr": "127.0.0.1:%d" % self.port,
            "admin_socket": str(self.sock),
            "state_dir": str(self.tmp / "state"),
            "entries": [],
            "keystore": True,
            "key_file": str(self.tmp / "master.key"),
            "direct_fetch": bool(self.direct),
            "direct_fetch_api_base": "http://127.0.0.1:%d" % self.fake_port,
        }
        self.cfg.write_text(json.dumps(cfg, indent=2) + "\n")
        os.chmod(self.cfg, 0o600)
        logfh = open(self.log, "ab")
        self.proc = subprocess.Popen(
            [str(self.bins["cred-broker"]), "-config", str(self.cfg),
             "-keystore-source", "keys_json", "-keystore-dualwrite", "off"],
            stdout=logfh, stderr=subprocess.STDOUT, env=clean_env(self.tmp))
        if not wait_path(self.sock, 30) or not wait_port(self.port, 30):
            raise RuntimeError("broker (%s) did not start: %s" % (self.tag, self.log.read_text()[-800:]))
        return self

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        self.proc = None


# ---------------------------------------------------------------- fixture bits
def import_entry(tmp, bins, master_key, state_dir):
    gen = subprocess.run(["openssl", "genrsa", "-traditional", "2048"],
                         capture_output=True)
    if gen.returncode != 0:
        raise RuntimeError("openssl genrsa failed")
    pem_b64 = base64.b64encode(gen.stdout).decode()
    env = clean_env(tmp)
    p = run([bins["cred-key"], "import", "-store", state_dir,
             "-key-file", master_key, "-name", DIRECT_ENTRY, "-kind", "git",
             "-username", "app:%d/installation:%d" % (6345853, INSTALL_ID),
             "-upstream", "https://github.com", "-ops", "fetch",
             "-repos", REPO, "-in", "-"], env, input_text=pem_b64)
    if p.returncode != 0:
        raise RuntimeError("cred-key import failed rc=%d: %s" % (p.returncode, p.stderr[-400:]))
    return pem_b64


def issue_capability(sock_path, lane):
    code, body = admin_post(sock_path, "/v1/capability", {
        "lane": lane, "repo": REPO, "ttl_s": 120,
        "grants": [{"entry": DIRECT_ENTRY, "ops": ["fetch"], "repos": [REPO]}],
    })
    if code != 200 or not isinstance(body, dict) or not body.get("token"):
        raise RuntimeError("capability issue failed http=%s" % code)
    SECRETS.append(body["token"])
    return body["token"]


def helper_get(bins, env, path, direct=True, op="get"):
    args = [bins["cred-git-helper"]]
    if direct:
        args.append("--direct")
    args.append(op)
    stdin = ""
    if op == "get":
        stdin = "protocol=https\nhost=github.com\npath=%s\n\n" % path
    return run(args, env, input_text=stdin, timeout=30)


def helper_get_host(bins, env, host, path):
    stdin = "protocol=https\nhost=%s\npath=%s\n\n" % (host, path)
    return run([bins["cred-git-helper"], "get"], env, input_text=stdin, timeout=30)


def parse_cred(out):
    vals = {}
    for line in out.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            vals[k.strip()] = v.strip()
    return vals


def direct_exchange(url, cap, repo):
    return http_json(url + DIRECT_PATH, method="POST", body={"repo": repo},
                     headers={"Authorization": "Bearer " + cap})


def install(bins, tmp, gitconfig, broker_url, flag):
    env = clean_env(tmp, GIT_CONFIG_GLOBAL=str(gitconfig), BRIDGE_CRED_URL=broker_url)
    if flag is not None:
        env["BRIDGE_CRED_DIRECT_FETCH"] = flag
    return run([bins["installer"], "-dir", str(tmp / "shims"),
                "-bridge", str(bins["cred-git-helper"])], env, timeout=60)


def inspect_on(gitconfig, broker_url, tmp):
    prefix = broker_url + "/v1/git/git/github/"
    cnb_prefix = broker_url + "/v1/git/git/cnb/"
    fails = []
    vals = git_values(gitconfig, "url.%s.insteadOf" % prefix)
    if GH in vals or GH_SSH in vals:
        fails.append("github insteadOf retained")
    push = git_values(gitconfig, "url.%s.pushInsteadOf" % prefix)
    if sorted(push) != sorted([GH, GH_SSH]):
        fails.append("pushInsteadOf=%r" % push)
    helper = git_values(gitconfig, "credential.https://github.com.helper")
    if helper != ["!cred-git-helper --direct"]:
        fails.append("direct helper=%r" % helper)
    uhp = git_values(gitconfig, "credential.https://github.com.useHttpPath")
    if [v.lower() for v in uhp] != ["true"]:
        fails.append("useHttpPath=%r" % uhp)
    cnb = git_values(gitconfig, "url.%s.insteadOf" % cnb_prefix)
    if sorted(cnb) != sorted([CNB, CNB_SSH]):
        fails.append("cnb insteadOf=%r" % cnb)
    env = git_env(gitconfig, tmp)
    p = run(["git", "ls-remote", "--get-url", GH + REPO + ".git"], env, timeout=30)
    if p.stdout.strip() != GH + REPO + ".git":
        fails.append("fetch url=%r" % p.stdout.strip())
    return fails


def inspect_off(gitconfig, broker_url, tmp):
    prefix = broker_url + "/v1/git/git/github/"
    fails = []
    vals = git_values(gitconfig, "url.%s.insteadOf" % prefix)
    for want in (GH, GH_SSH):
        if want not in vals:
            fails.append("legacy insteadOf missing %s" % want)
    push = git_values(gitconfig, "url.%s.pushInsteadOf" % prefix)
    if GH in push or GH_SSH in push:
        fails.append("direct-only pushInsteadOf retained")
    helper = git_values(gitconfig, "credential.https://github.com.helper")
    if any("--direct" in v for v in helper):
        fails.append("direct helper retained")
    if git_values(gitconfig, "credential.https://github.com.useHttpPath"):
        fails.append("direct useHttpPath retained")
    if "https://mirror.example/" not in git_values(gitconfig, "url.https://mirror.example/.insteadOf"):
        fails.append("unrelated insteadOf lost")
    env = git_env(gitconfig, tmp)
    p = run(["git", "ls-remote", "--get-url", GH + REPO + ".git"], env, timeout=30)
    if p.stdout.strip() != prefix + REPO + ".git":
        fails.append("fetch url=%r" % p.stdout.strip())
    return fails


def push_url(gitconfig, tmp):
    work = tmp / "push-probe"
    env = git_env(gitconfig, tmp)
    if not (work / ".git").exists():
        run(["git", "init", "-q", str(work)], env, timeout=30)
        run(["git", "-C", str(work), "remote", "add", "origin", GH + REPO + ".git"], env, timeout=30)
    p = run(["git", "-C", str(work), "remote", "get-url", "--push", "origin"], env, timeout=30)
    return p.stdout.strip()


# ---------------------------------------------------------------- metric caliber
def sample_log(path, rates_mib_per_min, interval=60, samples=None):
    base = datetime(2026, 12, 23, 0, 0, 0, tzinfo=timezone.utc)
    rates = rates_mib_per_min if samples is None else rates_mib_per_min[:samples]
    rx = 0
    lines = []
    for i, rate in enumerate(rates):
        ts = base + timedelta(seconds=interval * i)
        lines += [ts.strftime("%Y-%m-%dT%H:%M:%SZ"), str(rx), str(0)]
        rx += int(rate * 1048576)
    ts = base + timedelta(seconds=interval * len(rates))
    lines += [ts.strftime("%Y-%m-%dT%H:%M:%SZ"), str(rx), str(0)]
    path.write_text("\n".join(lines) + "\n")


def evaluate_log(path):
    p = run([sys.executable, ROOT / "scripts/cred-direct-traffic-evidence.py",
             "--baseline", "rate-limited", path], clean_env(path.parent), timeout=60)
    rc_line = ""
    for line in p.stdout.splitlines():
        if line.startswith("EVIDENCE_RC="):
            rc_line = line
    status = ""
    for line in p.stdout.splitlines():
        if line.startswith("STATUS="):
            status = line.split()[0]
    return p.returncode, status, rc_line


# ---------------------------------------------------------------- main fixture
def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--keep", action="store_true", help="keep the session temp dir")
    args = ap.parse_args(argv)
    g = Gate()
    tmp = Path(tempfile.mkdtemp(prefix="credflag-r2-1218-"))
    broker = None
    broker_off = None
    fake = None
    try:
        bins = build_binaries(tmp)
        fake, fake_state, fake_port, fake_log = start_fake_github(tmp)

        # Ephemeral fake key only; never the production key entry.
        master = tmp / "master.key"
        state_dir = tmp / "state"
        state_dir.mkdir()
        env = clean_env(tmp)
        p = run([bins["cred-key"], "init-key", "-key-file", master], env, timeout=30)
        if p.returncode != 0:
            raise RuntimeError("cred-key init-key failed: %s" % p.stderr[-400:])
        pem_b64 = import_entry(tmp, bins, master, state_dir)
        SECRETS.append(pem_b64)

        broker = Broker(tmp, bins, fake_port, direct=True, tag="on").start()
        cap = issue_capability(broker.sock, "lane-r2-1218")

        # 1. single-repo fetch contract -------------------------------------
        henv = clean_env(tmp, BRIDGE_CRED_TOKEN=cap, BRIDGE_CRED_URL=broker.url)
        p1 = helper_get(bins, henv, REPO + ".git")
        c1 = parse_cred(p1.stdout)
        g.check("mint.single_repo_ok", p1.returncode == 0 and
                c1.get("username") == "x-access-token" and
                c1.get("password", "").startswith(FAKE_TOKEN_PREFIX),
                "rc=%s keys=%s" % (p1.returncode, sorted(c1)))
        if c1.get("password"):
            SECRETS.append(c1["password"])
        g.check("mint.capability_not_echoed", cap not in p1.stdout + p1.stderr)
        g.check("mint.no_stderr", p1.stderr.strip() == "", p1.stderr)

        with fake_state.lock:
            req = fake_state.mint_requests[-1] if fake_state.mint_requests else {}
            mints = fake_state.mints
        g.check("mint.exact_narrowing",
                req.get("body") == {"repository_ids": [REPO_ID],
                                    "permissions": {"contents": "read", "metadata": "read"}},
                "body=%r" % (req.get("body"),))
        g.check("mint.jwt_bearer", req.get("auth_is_bearer_jwt") is True)
        g.check("mint.one_upstream_mint", mints == 1, "mints=%d" % mints)

        p2 = helper_get(bins, henv, REPO + ".git")
        c2 = parse_cred(p2.stdout)
        with fake_state.lock:
            mints2 = fake_state.mints
        g.check("mint.cache_hit", p2.returncode == 0 and mints2 == 1 and
                c2.get("password") == c1.get("password"), "mints=%d" % mints2)

        px = helper_get(bins, henv, "other/repo.git")
        g.check("mint.cross_repo_denied", px.returncode == 1 and px.stdout.strip() == "",
                "rc=%s out=%r" % (px.returncode, px.stdout))
        with fake_state.lock:
            mints3 = fake_state.mints
        g.check("mint.cross_repo_no_mint", mints3 == 1, "mints=%d" % mints3)

        for label, path in [("extra_segment", REPO + "/extra.git"),
                            ("encoded_sep", "stickland1101%2Fbridge"),
                            ("dotdot", "stickland1101/../bridge")]:
            pm = helper_get(bins, henv, path)
            g.check("mint.malformed_%s_denied" % label,
                    pm.returncode == 1 and pm.stdout.strip() == "",
                    "rc=%s out=%r" % (pm.returncode, pm.stdout))

        bad_host = run([bins["cred-git-helper"], "--direct", "get"], henv,
                       input_text="protocol=https\nhost=github.com:8443\npath=%s\n\n" % (REPO + ".git"))
        g.check("mint.non443_host_denied", bad_host.returncode == 1 and bad_host.stdout.strip() == "")
        evil_host = run([bins["cred-git-helper"], "--direct", "get"], henv,
                        input_text="protocol=https\nhost=evil.example\npath=%s\n\n" % (REPO + ".git"))
        g.check("mint.non_github_host_no_credential",
                evil_host.returncode == 0 and evil_host.stdout.strip() == "",
                "rc=%s out=%r" % (evil_host.returncode, evil_host.stdout))

        for op in ("store", "erase"):
            po = helper_get(bins, henv, REPO + ".git", op=op)
            g.check("mint.%s_noop" % op, po.returncode == 0 and po.stdout.strip() == "",
                    "rc=%s out=%r" % (po.returncode, po.stdout))
        g.check("mint.no_credential_file",
                not any(p.is_file() for p in (tmp / "home").rglob("*") if "credential" in p.name.lower()))

        # 2. escape switch: gitconfig ---------------------------------------
        gitconfig = tmp / "escape.gitconfig"
        gitconfig.write_text("")
        subprocess.run(["git", "config", "--file", str(gitconfig),
                        "url.https://mirror.example/.insteadOf", "https://mirror.example/"],
                       check=True, capture_output=True)
        p_on = install(bins, tmp, gitconfig, broker.url, "1")
        g.check("escape.install_flag_on_rc", p_on.returncode == 0,
                "rc=%s err=%s" % (p_on.returncode, p_on.stderr))
        on_fails = inspect_on(gitconfig, broker.url, tmp)
        g.check("escape.flag_on_contract", not on_fails, "; ".join(on_fails))
        g.check("escape.push_stays_broker",
                push_url(gitconfig, tmp) == broker.url + "/v1/git/git/github/" + REPO + ".git",
                "push=%r" % push_url(gitconfig, tmp))

        # Fail-first sensitivity: the escape checker must reject the on state.
        neg = inspect_off(gitconfig, broker.url, tmp)
        g.check("escape.negative_control_detects_on_state", len(neg) >= 2,
                "expected_failures=%d" % len(neg))

        p_off = install(bins, tmp, gitconfig, broker.url, "0")
        g.check("escape.install_flag_off_rc", p_off.returncode == 0,
                "rc=%s err=%s" % (p_off.returncode, p_off.stderr))
        off_fails = inspect_off(gitconfig, broker.url, tmp)
        g.check("escape.flag_off_restores_legacy", not off_fails, "; ".join(off_fails))

        p_unset = install(bins, tmp, gitconfig, broker.url, None)
        g.check("escape.install_flag_unset_rc", p_unset.returncode == 0)
        g.check("escape.flag_unset_restores_legacy",
                not inspect_off(gitconfig, broker.url, tmp),
                "; ".join(inspect_off(gitconfig, broker.url, tmp)))

        # 3. escape switch: helper live behaviour ---------------------------
        for label, flag in (("unset", None), ("zero", "0")):
            e = clean_env(tmp, BRIDGE_CRED_TOKEN=cap, BRIDGE_CRED_URL=broker.url)
            if flag is not None:
                e["BRIDGE_CRED_DIRECT_FETCH"] = flag
            ph = helper_get_host(bins, e, "github.com", REPO + ".git")
            g.check("escape.helper_%s_denies_github" % label,
                    ph.returncode == 0 and ph.stdout.strip() == "" and cap not in ph.stdout,
                    "rc=%s out=%r" % (ph.returncode, ph.stdout))
            pb = helper_get_host(bins, e, "127.0.0.1:%d" % broker.port,
                                 "/v1/git/git/github/" + REPO + ".git")
            g.check("escape.helper_%s_legacy_broker_still_works" % label,
                    pb.returncode == 0 and parse_cred(pb.stdout).get("password") == cap,
                    "rc=%s keys=%s" % (pb.returncode, sorted(parse_cred(pb.stdout))))

        # 4. escape switch: broker route really disappears ------------------
        code_rev, body_rev = admin_post(broker.sock, "/v1/capability/revoke", {"token": cap})
        g.check("escape.revoke_rc", code_rev == 200, "http=%s" % code_rev)
        with fake_state.lock:
            deletes = fake_state.deletes
            delete_auths = list(fake_state.delete_auths)
        g.check("escape.revoke_settles_upstream", deletes == 1 and delete_auths == [True],
                "deletes=%d auths=%r" % (deletes, delete_auths[:3]))
        code_rv, body_rv = direct_exchange(broker.url, cap, REPO)
        g.check("escape.revoked_capability_401",
                code_rv == 401 and isinstance(body_rv, dict) and body_rv.get("code") == "token-revoked",
                "http=%s" % code_rv)
        broker.stop()
        broker_off = Broker(tmp, bins, fake_port, direct=False, tag="off").start()
        code_off, _ = http_json(broker_off.url + DIRECT_PATH, method="POST",
                                body={"repo": REPO})
        g.check("escape.broker_route_404_when_off", code_off == 404, "http=%s" % code_off)

        # 5. git downlink -90% caliber (synthetic counters, real evaluator) --
        pass_log = tmp / "eth0-pass.log"
        fail_log = tmp / "eth0-fail.log"
        short_log = tmp / "eth0-short.log"
        reset_log = tmp / "eth0-reset.log"
        sample_log(pass_log, [9.0] * 10)
        sample_log(fail_log, [20.0] * 10)
        sample_log(short_log, [9.0] * 10, samples=5)
        reset_log.write_text(
            "2026-12-23T00:00:00Z\n1048576\n0\n"
            "2026-12-23T00:01:00Z\n2097152\n0\n"
            "2026-12-23T00:02:00Z\n1048576\n0\n" +
            "".join("2026-12-23T00:%02d:00Z\n%d\n0\n" % (m + 3, 1048576 * (m + 2))
                    for m in range(9)))
        for label, path, want_rc in (("pass", pass_log, 0), ("fail", fail_log, 1),
                                    ("short", short_log, 2), ("reset", reset_log, 2)):
            rc, status, rc_line = evaluate_log(path)
            g.check("traffic.%s_caliber" % label, rc == want_rc,
                    "rc=%d status=%s %s" % (rc, status, rc_line))

        # 6. hygiene --------------------------------------------------------
        artifacts = []
        for log in tmp.glob("broker-*.log"):
            artifacts.append(("broker_log", log.read_text(errors="replace")))
        audit = state_dir / "audit.jsonl"
        if audit.exists():
            artifacts.append(("audit", audit.read_text(errors="replace")))
        for cfg in tmp.glob("*.gitconfig"):
            artifacts.append(("gitconfig", cfg.read_text(errors="replace")))
        for label, r in (("install_on", p_on), ("install_off", p_off), ("install_unset", p_unset)):
            artifacts.append((label, r.stdout + r.stderr))
        prod_token = os.environ.get("BRIDGE_CRED_TOKEN", "")
        forbidden = [("capability", cap), ("pem_b64", pem_b64), ("private_key_marker", "PRIVATE KEY")]
        if prod_token:
            forbidden.append(("production_token", prod_token))
        hits = []
        for name, blob in artifacts:
            for fname, needle in forbidden:
                if needle and needle in blob:
                    hits.append("%s:%s" % (name, fname))
        g.check("hygiene.no_secret_material_in_artifacts", not hits, ",".join(hits[:8]))
        g.check("hygiene.no_github_token_in_audit_gitconfig", all(
            not re.search(r"ghs_[A-Za-z0-9_]+", blob)
            for name, blob in artifacts if name in ("audit", "gitconfig")))
        g.check("hygiene.nft_throttle_untouched", "nft" not in COMMANDS)

        return g.summary()
    except Exception as exc:  # keep failure output redacted
        print("ACCEPTANCE ERROR %s: %s" % (type(exc).__name__, redact(str(exc))[:500]))
        return g.summary() or 1
    finally:
        for b in (broker, broker_off):
            if b is not None:
                try:
                    b.stop()
                except Exception:
                    pass
        if fake is not None:
            fake.shutdown()
            fake.server_close()
        if args.keep:
            print("SESSION_DIR=%s" % tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
