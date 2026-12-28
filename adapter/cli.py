#!/usr/bin/env python3
"""CLI: sync | list | dispatch <prompt> | canary <node_id>
Env: DIEHAO_MCP_ENDPOINT (default http://127.0.0.1:19732/mcp),
     DIEHAO_MCP_TOKEN (Bearer, never printed), ACCOUNT_NODE_REGISTRY."""
import json, os, sys
from account_node import AccountNodePool, DiehaoMCPClient, NodeRegistry

def main(argv):
    reg = NodeRegistry(os.environ.get(
        "ACCOUNT_NODE_REGISTRY",
        os.path.join(os.path.dirname(__file__), "nodes.json")))
    pool = AccountNodePool(DiehaoMCPClient(os.environ.get(
        "DIEHAO_MCP_ENDPOINT", "http://127.0.0.1:19732/mcp")), reg)
    cmd = argv[1] if len(argv) > 1 else "list"
    if cmd == "sync":
        print(json.dumps(pool.sync(host=os.uname().nodename),
                         ensure_ascii=False, indent=1))
    elif cmd == "list":
        print(json.dumps(reg._nodes, ensure_ascii=False, indent=1))
    elif cmd == "dispatch":
        print(json.dumps(pool.dispatch(" ".join(argv[2:])),
                         ensure_ascii=False))
    elif cmd == "canary":
        print("canary_ok" if pool.canary(argv[2]) else "canary_fail")
    else:
        print(__doc__); return 2
    return 0

if __name__ == "__main__":
    sys.exit(main(sys.argv))
