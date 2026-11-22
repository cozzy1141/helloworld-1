#!/usr/bin/env python3
# bridge-ws-mcp-client: codeg-mcp stdio → WebSocket → control-plane mcp-bridge.
#
# codeg spawns this in place of codeg-mcp on the executor. It sends the original
# args as a metadata frame, then proxies MCP bytes both ways.
#
# Environment:
#   CODEG_MCP_WS_URL          wss://host/v1/mcp (or /tmp/.bridge-mcp.url)
#   CODEG_MCP_WS_SECRET_FILE  /tmp/.bridge-mcp.secret (0600)
import json
import os
import ssl
import sys
import threading
import time

try:
    import websocket  # websocket-client
except Exception as exc:  # pragma: no cover
    sys.stderr.write("codeg-mcp-ws: websocket-client missing: %s\n" % exc)
    sys.exit(2)

DEFAULT_URL = "wss://colab.uglycat.cc/v1/mcp"
URL_FILE = "/tmp/.bridge-mcp.url"
SECRET_FILE = os.environ.get("CODEG_MCP_WS_SECRET_FILE", "/tmp/.bridge-mcp.secret")


def read_url():
    v = os.environ.get("CODEG_MCP_WS_URL", "").strip()
    if v:
        return v
    try:
        with open(URL_FILE) as f:
            v = f.read().strip()
            if v:
                return v
    except OSError:
        pass
    return DEFAULT_URL


def read_secret():
    try:
        with open(SECRET_FILE) as f:
            v = f.read().strip()
    except OSError as exc:
        sys.stderr.write("codeg-mcp-ws: read secret %s: %s\n" % (SECRET_FILE, exc))
        sys.exit(2)
    if len(v) < 16:
        sys.stderr.write("codeg-mcp-ws: secret too short\n")
        sys.exit(2)
    return v


def main():
    url = read_url()
    secret = read_secret()
    meta = {
        "args": sys.argv[1:],
        "cwd": os.getcwd(),
        "home": os.environ.get("HOME", "/tmp"),
    }
    headers = ["X-Bridge-Mcp-Secret: " + secret]
    backoff = 0.5
    while True:
        try:
            ws = websocket.create_connection(
                url, header=headers, timeout=20, suppress_origin=True,
                sslopt={"cert_reqs": ssl.CERT_REQUIRED},
            )
            ws.send(json.dumps(meta))
            break
        except Exception as exc:
            sys.stderr.write("codeg-mcp-ws: connect %s: %s\n" % (url, exc))
            time.sleep(backoff)
            backoff = min(backoff * 2, 10.0)

    stop = threading.Event()

    def stdin_reader():
        while not stop.is_set():
            try:
                chunk = os.read(0, 32768)
            except OSError:
                break
            if not chunk:
                break
            try:
                ws.send_binary(chunk)
            except Exception:
                break
        # No TCP half-close through the bridge; close once stdin is done.
        time.sleep(0.2)
        stop.set()
        try:
            ws.close()
        except Exception:
            pass

    threading.Thread(target=stdin_reader, daemon=True).start()
    try:
        while not stop.is_set():
            op, data = ws.recv_data()
            if op == websocket.ABNF.OPCODE_CLOSE:
                break
            if data:
                os.write(1, data)
    except Exception as exc:
        if not stop.is_set():
            sys.stderr.write("codeg-mcp-ws: recv: %s\n" % exc)
    stop.set()


if __name__ == "__main__":
    main()
