"""Account nodes: Muse etc. accounts as development nodes for keeper/bridge.

Two backends, one registry/claim/quota logic (contract fix 2026-12-28):
- DaemonClient (default): fork-extracted headless daemon on the new server,
  HTTP 127.0.0.1:19733 (/healthz /accounts /ask /canary, Bearer
  ACCOUNT_NODE_TOKEN). See daemon/README.md.
- DiehaoMCPClient (legacy): diehao desktop MCP 127.0.0.1:19732/mcp.
Keeper side owns claim/quota/canary: claim first, then call by named
account_uuid (never auto-select, avoids thundering herd). Credentials never
enter this module, the registry, or task books. No eligible node raises,
never fakes a result.
"""
import json, os, threading, time, urllib.request, uuid
from usage_ledger import quota_blocked

QUOTA_CIRCUIT_BREAK = 90  # USED percent >= this stops dispatch; daemon quota_percent is REMAINING (rem_pct=100-used), convert via usage_ledger.quota_blocked
COOLDOWN_SECS = 900

class NoEligibleNode(Exception):
    pass

def classify_failure(msg):
    m = str(msg).lower()
    if "needs_auth" in m or "login" in m or "unauthorized" in m or "401" in m:
        return "auth"
    if "quota" in m or "429" in m or "rate" in m or "exhaust" in m:
        return "quota"
    if "timeout" in m or "connection" in m or "network" in m:
        return "network"
    return "unknown"

class DiehaoMCPClient:
    """JSON-RPC MCP client for diehao. transport(method, params)->result is
    injectable for tests; default is HTTP POST with Bearer token from env
    DIEHAO_MCP_TOKEN (value never logged or stored)."""
    def __init__(self, endpoint="http://127.0.0.1:19732/mcp", transport=None):
        self.endpoint = endpoint
        self._transport = transport or self._http
        self._id = 0

    def _http(self, method, params):
        self._id += 1
        body = json.dumps({"jsonrpc": "2.0", "id": self._id,
                           "method": method, "params": params}).encode()
        req = urllib.request.Request(self.endpoint, data=body, headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + os.environ.get("DIEHAO_MCP_TOKEN", "")})
        with urllib.request.urlopen(req, timeout=660) as r:
            resp = json.load(r)
        if "error" in resp:
            raise RuntimeError(str(resp["error"]))
        return resp.get("result", {})

    def _tool(self, name, arguments):
        return self._transport("tools/call", {"name": name, "arguments": arguments})

    def list_accounts(self, provider_id="muse", only_online=False):
        r = self._tool("diehao_list_accounts",
                       {"provider_id": provider_id, "only_online": only_online})
        return r.get("accounts", r) if isinstance(r, dict) else r

    def ask_account(self, prompt, account_uuid, wait_secs=300):
        return self._tool("diehao_ask_account", {
            "prompt": prompt, "account_uuid": account_uuid,
            "wait_secs": max(5, min(600, wait_secs))})

    def start_task(self, prompt, account_uuid):
        return self._tool("diehao_start_task",
                          {"prompt": prompt, "account_uuid": account_uuid})

    def get_task(self, task_id):
        return self._tool("diehao_get_task", {"task_id": task_id})

class DaemonClient:
    """HTTP client for the headless account-node daemon (route ③).
    transport(method, path, body)->(status, dict) injectable for tests;
    default HTTP with Bearer token from env ACCOUNT_NODE_TOKEN (never
    logged or stored). Normalizes daemon account shape to registry shape."""
    def __init__(self, endpoint="http://127.0.0.1:19733", transport=None):
        self.endpoint = endpoint.rstrip("/")
        self._transport = transport or self._http

    def _http(self, method, path, body=None):
        data = json.dumps(body).encode() if body is not None else None
        req = urllib.request.Request(self.endpoint + path, data=data,
            method=method, headers={
                "Content-Type": "application/json",
                "Authorization": "Bearer " +
                    os.environ.get("ACCOUNT_NODE_TOKEN", "")})
        try:
            with urllib.request.urlopen(req, timeout=660) as r:
                return r.status, json.load(r)
        except urllib.error.HTTPError as e:
            try:
                return e.code, json.load(e)
            except Exception:
                return e.code, {"error": str(e)}

    def _call(self, method, path, body=None):
        status, resp = self._transport(method, path, body)
        if status >= 400:
            raise RuntimeError(f"daemon {status}: {resp.get('error', resp)}")
        return resp

    def healthz(self):
        return self._call("GET", "/healthz")

    def list_accounts(self, provider_id="muse", only_online=False):
        if provider_id != "muse":
            return []
        r = self._call("GET", "/accounts")
        out = []
        for a in r.get("accounts", []):
            if only_online and a.get("auth_state") != "online":
                continue
            out.append({"provider_id": "muse",
                        "account_uuid": a["uuid"],
                        "alias": a.get("alias"),
                        "auth_state": a.get("auth_state"),
                        "quota_percent": a.get("quota_percent"),
                        "capabilities": ["text"]})
        return out

    def ask_account(self, prompt, account_uuid, wait_secs=300):
        return self._call("POST", "/ask",
                          {"account_uuid": account_uuid, "prompt": prompt})

    ask = ask_account

    def canary(self, account_uuid):
        return self._call("POST", "/canary", {"account_uuid": account_uuid})

class NodeRegistry:
    """JSON node table, single-writer via lock; claim is compare-and-set."""
    FIELDS = ("provider_id", "account_uuid", "alias", "auth_state",
              "quota_percent", "capabilities")

    def __init__(self, path):
        self.path = path
        self._lock = threading.Lock()
        self._nodes = {}
        if os.path.exists(path):
            self._nodes = json.load(open(path))

    def _save(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(self._nodes, f, ensure_ascii=False, indent=1)
        os.replace(tmp, self.path)

    @staticmethod
    def node_id(a):
        return f"{a['provider_id']}:{a['account_uuid']}"

    def sync(self, accounts, host):
        with self._lock:
            for a in accounts:
                nid = self.node_id(a)
                old = self._nodes.get(nid, {})
                node = {k: a.get(k) for k in self.FIELDS}
                node.update(host=host, claim=old.get("claim"),
                            cooldown_until=old.get("cooldown_until", 0),
                            last_canary_ok=old.get("last_canary_ok"),
                            last_success=old.get("last_success"),
                            last_failure=old.get("last_failure"))
                self._nodes[nid] = node
            self._save()
            return list(self._nodes.values())

    def get(self, nid):
        return self._nodes.get(nid)

    def claim(self, nid, owner, ttl=600):
        with self._lock:
            n = self._nodes.get(nid)
            if not n:
                return False
            c = n.get("claim")
            if c and c["expires"] > time.time() and c["owner"] != owner:
                return False
            n["claim"] = {"owner": owner, "expires": time.time() + ttl}
            self._save()
            return True

    def release(self, nid, owner):
        with self._lock:
            n = self._nodes.get(nid)
            if n and n.get("claim", {}).get("owner") == owner:
                n["claim"] = None
                self._save()

    def update(self, nid, **kw):
        with self._lock:
            self._nodes[nid].update(kw)
            self._save()

    def eligible(self, provider_id="muse"):
        now = time.time()
        out = []
        for nid, n in self._nodes.items():
            if n["provider_id"] != provider_id:
                continue
            if n.get("auth_state") != "online":
                continue
            if quota_blocked(n.get("quota_percent")):  # remaining<=10
                continue
            if n.get("cooldown_until", 0) > now:
                continue
            c = n.get("claim")
            if c and c["expires"] > now:
                continue
            out.append((nid, n))
        return sorted(out, key=lambda x: -(x[1].get("quota_percent") if x[1].get("quota_percent") is not None else -1))  # most remaining first, missing last

class AccountNodePool:
    def __init__(self, client, registry):
        self.client, self.registry = client, registry

    def sync(self, host, provider_id="muse"):
        return self.registry.sync(
            self.client.list_accounts(provider_id), host)

    def dispatch(self, prompt, provider_id="muse", wait_secs=300):
        owner = "keeper-" + uuid.uuid4().hex[:8]
        for nid, node in self.registry.eligible(provider_id):
            if not self.registry.claim(nid, owner):
                continue
            try:
                out = self.client.ask_account(
                    prompt, node["account_uuid"], wait_secs)
                self.registry.update(nid, last_success=time.time())
                return out
            except Exception as e:
                self._on_failure(nid, e)
                raise
            finally:
                self.registry.release(nid, owner)
        raise NoEligibleNode(
            f"no eligible {provider_id} account node "
            "(offline/quota/claimed/cooldown); not faking a result")

    def canary(self, nid, prompt="ping"):
        node = self.registry.get(nid)
        if not node:
            return False
        owner = "canary-" + uuid.uuid4().hex[:8]
        if not self.registry.claim(nid, owner, ttl=120):
            return False
        try:
            if hasattr(self.client, "canary"):
                r = self.client.canary(node["account_uuid"])
                kw = {"last_canary_ok": time.time()}
                if r.get("auth_state"):
                    kw["auth_state"] = r["auth_state"]
                if r.get("quota_percent") is not None:
                    kw["quota_percent"] = r["quota_percent"]
                self.registry.update(nid, **kw)
            else:
                self.client.ask_account(prompt, node["account_uuid"], 60)
                self.registry.update(nid, last_canary_ok=time.time())
            return True
        except Exception as e:
            self._on_failure(nid, e)
            return False
        finally:
            self.registry.release(nid, owner)

    def _on_failure(self, nid, exc):
        kind = classify_failure(exc)
        kw = {"last_failure": time.time()}
        if kind == "auth":
            kw["auth_state"] = "needs_auth"  # offline until human re-login
        elif kind == "quota":
            kw["cooldown_until"] = time.time() + COOLDOWN_SECS
        self.registry.update(nid, **kw)
