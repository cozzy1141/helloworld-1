"""探针：relay 沙箱声明白名单 / 凭据指纹 / 单项收权（GUGU-ASK-SANDBOX）。"""
import importlib.util
import json
import os
import sys
import tempfile

LANE_TMP = os.environ.get("GUGU_LANE_TMP") or tempfile.mkdtemp(prefix="lane-relay-sandbox-")
os.makedirs(LANE_TMP, exist_ok=True)
work = tempfile.mkdtemp(prefix="relay-sandbox-", dir=LANE_TMP)
decl_path = os.path.join(work, "lane-declaration.json")
with open(decl_path, "w", encoding="utf-8") as fh:
    json.dump({"tools": ["read_file", "delegate_to_agent"],
               "domains": ["example.com", "*.allowed.test"]}, fh)

os.environ["CODEG_MCP_RELAY_LANE_DECLARATION"] = decl_path
os.environ["CODEG_MCP_RELAY_BLOCKED_TOOLS"] = ""  # 严格模式由声明决定，关闭 legacy 名单
os.environ.pop("CODEG_MCP_RELAY_TOOL_STATES", None)
os.environ.pop("CODEG_MCP_RELAY_GITCRED_FINGERPRINT", None)
os.environ.pop("CODEG_MCP_RELAY_GITCRED_SOURCE", None)

spec = importlib.util.spec_from_file_location(
    "relay_sandbox", os.path.join(os.path.dirname(os.path.abspath(__file__)), "codeg-mcp-relay.py"))
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

fails = []


def check(name, cond, detail=""):
    print(("PASS " if cond else "FAIL ") + name + ("" if cond else " :: " + detail))
    if not cond:
        fails.append(name)


def call(name, args=None, mid=1):
    line = (json.dumps({"jsonrpc": "2.0", "id": mid, "method": "tools/call",
                        "params": {"name": name, "arguments": args or {}}}) + "\n").encode()
    return m.filter_client_line(line)


# 1. 未声明工具被拒，错误可定位到缺哪条声明。
fwd, reply = call("workspace_bash")
err = json.loads(reply)["error"]["message"] if reply else ""
check("undeclared-tool-denied", fwd is None and reply is not None, err)
check("undeclared-tool-locator",
      all(x in err for x in ("tool-not-declared", "tools[]", "workspace_bash", decl_path)), err)

# 2. 未声明域名被拒；声明的域名与工具放行。
fwd, reply = call("read_file", {"url": "https://evil.test/x"}, 2)
err = json.loads(reply)["error"]["message"] if reply else ""
check("undeclared-domain-denied",
      fwd is None and "domains[]" in err and "evil.test" in err, err)
fwd, reply = call("read_file", {"url": "https://sub.allowed.test/x"}, 3)
check("declared-tool-and-domain-pass", fwd is not None and reply is None)

# 3. 凭据换包后拒用（同意指纹 vs 装进去指纹对账）。
cred = os.path.join(work, ".git-credentials")
with open(cred, "w", encoding="utf-8") as fh:
    fh.write("staged-v1\n")
fp = m.credential_fingerprint(cred)
os.environ["CODEG_MCP_RELAY_GITCRED_FINGERPRINT"] = fp["sha256"]
os.environ["CODEG_MCP_RELAY_GITCRED_SOURCE"] = cred
check("credential-before-swap", m.credential_policy() is None)
with open(cred, "w", encoding="utf-8") as fh:
    fh.write("swapped-v2\n")
mismatch = m.credential_policy()
check("credential-after-swap-rejected",
      bool(mismatch) and mismatch[0] == "credential-fingerprint-mismatch", str(mismatch))
fwd, reply = call("read_file", {}, 4)
err = json.loads(reply)["error"]["message"] if reply else ""
check("swapped-credential-denies-use", fwd is None and "credential-fingerprint-mismatch" in err, err)

# 恢复环境，单测单项收权。
os.environ["CODEG_MCP_RELAY_GITCRED_FINGERPRINT"] = ""
os.environ["CODEG_MCP_RELAY_GITCRED_SOURCE"] = ""
check("credential-policy-cleared", m.credential_policy() is None)

# 4. 单项收权：其他工具不受影响；在飞 lane 原地 BLOCKED + 原因，会话记录保留。
m.LANES.open("lane-py-1", "session-py-A", "read_file")
m.LANES.open("lane-py-2", "session-py-B", "delegate_to_agent")
downgraded = m.revoke_tool("read_file", "permission withdrawn by lane-c")
check("single-revoke-downgrade",
      len(downgraded) == 1 and downgraded[0]["status"] == "BLOCKED", str(downgraded))
check("downgrade-reason",
      "permission withdrawn by lane-c" in (downgraded[0]["reason"] if downgraded else ""),
      str(downgraded))
kept = m.LANES.get("lane-py-2")
check("other-lane-untouched", bool(kept) and kept["status"] == "ACTIVE", str(kept))
down1 = m.LANES.get("lane-py-1")
check("session-record-preserved",
      bool(down1) and down1["session_id"] == "session-py-A" and down1["record_preserved"], str(down1))
check("other-tool-still-allowed", m.tool_policy("delegate_to_agent")[0])
check("revoked-tool-denied", not m.tool_policy("read_file")[0])
m.restore_tool("read_file")
check("single-restore", m.tool_policy("read_file")[0] and m.tool_policy("delegate_to_agent")[0])

print("FAILS:", fails)
sys.exit(1 if fails else 0)
