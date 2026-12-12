import importlib.util, json, os, sys
os.environ.pop("CODEG_MCP_RELAY_BLOCKED_TOOLS", None)
spec = importlib.util.spec_from_file_location("relay", os.path.join(os.path.dirname(os.path.abspath(__file__)), "codeg-mcp-relay.py"))
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
fails = []
def check(name, cond):
    print(("PASS " if cond else "FAIL ") + name)
    if not cond: fails.append(name)

# tools/list 过滤：三件套全部摘除，lane_notify 必须保留
line = (json.dumps({"jsonrpc":"2.0","id":1,"result":{"tools":[
    {"name":"workspace_bash"},{"name":"delegate_to_agent"},
    {"name":"workspace_sync"},{"name":"workspace_control_bash"},
    {"name":"lane_notify"}]}})+"\n").encode()
out = json.loads(m.filter_server_line(line))
names = [t["name"] for t in out["result"]["tools"]]
check("list-filter", names == ["delegate_to_agent", "lane_notify"])
check("default-blocked-trio",
      m.BLOCKED_TOOLS == {"workspace_bash", "workspace_sync",
                          "workspace_control_bash"})
check("lane-notify-not-blocked", "lane_notify" not in m.BLOCKED_TOOLS)
# 无被禁工具时原样
line2 = (json.dumps({"jsonrpc":"2.0","id":2,"result":{"tools":[{"name":"get_session_info"}]}})+"\n").encode()
check("list-passthrough", m.filter_server_line(line2) == line2)
# 非 tools/list 响应原样
line3 = (json.dumps({"jsonrpc":"2.0","id":3,"result":{"content":[]}})+"\n").encode()
check("result-passthrough", m.filter_server_line(line3) == line3)
# tools/call 被禁：不转发 + 错误回复带原 id（三件套逐个验）
for blocked in ("workspace_bash", "workspace_sync", "workspace_control_bash"):
    call = (json.dumps({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":blocked,"arguments":{}}})+"\n").encode()
    fwd, reply = m.filter_client_line(call)
    check("call-blocked-%s" % blocked, fwd is None and reply is not None)
    r = json.loads(reply)
    check("call-reply-id-%s" % blocked,
          r["id"] == 7 and "error" in r and "tool-blocked" in r["error"]["message"])
# tools/call 放行（含 lane_notify：必须能到达聚合器写 inbox）
for allowed in ("delegate_to_agent", "lane_notify"):
    call2 = (json.dumps({"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":allowed,"arguments":{}}})+"\n").encode()
    fwd2, reply2 = m.filter_client_line(call2)
    check("call-passthrough-%s" % allowed, fwd2 == call2 and reply2 is None)
# 非 JSON 原样
check("garbage-passthrough", m.filter_client_line(b"not json\n") == (b"not json\n", None))
check("garbage-server", m.filter_server_line(b"not json\n") == b"not json\n")
# LineFilter 跨 chunk
lf = m.LineFilter(m.filter_client_line)
half = len(call)//2
o1 = lf.feed(call[:half]); o2 = lf.feed(call[half:])
check("chunk-split", o1 == [] and len(o2) == 1 and o2[0][0] is None)
# 多行一包
lf2 = m.LineFilter(lambda l: (m.filter_server_line(l), None))
o = lf2.feed(line + line2)
check("multi-line", len(o) == 2 and b"workspace_bash" not in o[0][0])
# flush 半行
lf3 = m.LineFilter(m.filter_client_line)
lf3.feed(b'{"jsonrpc":"2.0","id":9,"method":"ping"}')
o3 = lf3.flush()
check("flush-tail", len(o3) == 1 and o3[0][1] is None)
print("FAILS:", fails)
sys.exit(1 if fails else 0)
