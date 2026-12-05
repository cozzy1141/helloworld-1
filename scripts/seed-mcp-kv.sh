#!/usr/bin/env bash
# CI 专用：把 MCP 白名单写入 KV 键 MCP_SERVERS（幂等，写入即生效，无需 redeploy）。
#
# 数据面约定（worker/src/mcp.ts）：
#   - 读取顺序 KV(env.MCP_SERVERS_KV, key "MCP_SERVERS") > env.MCP_SERVERS > 空
#     （MCP_SERVERS_KV_KEY = "MCP_SERVERS"，loadMcpServers，mcp.ts:151/522-536）
#   - 值形状：{ "<id>": "<https url>" | { "url": "...", "headers": {...} } }
#   - 纯 URL 字符串不携带上游凭据 ⇒ 不触发 S5 附加鉴权，fail-open 口径不变
#
# 本脚本用控制面 REST API 直接写 KV（与 deploy-ci.sh 同风格），不用 wrangler CLI：
#   - 幂等：同名 key 覆盖写；值相同即等价 no-op
#   - 非交互：CI 里不会出现 wrangler 的确认提示
#   - 可读回：写完立即 GET 比对，不一致则失败（不让“看起来成功”溜过去）
#
# 环境变量（全部来自 Actions Secrets，与 deploy-ci.sh 一致）：
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID
# 可选：MCP_SERVERS_FILE（默认 scripts/mcp-servers.json）、MCP_KV_BINDING（默认 MCP_SERVERS_KV）
set -euo pipefail
cd "$(dirname "$0")/.."

: "${CLOUDFLARE_API_TOKEN:?请设置 CLOUDFLARE_API_TOKEN}"
: "${CLOUDFLARE_ACCOUNT_ID:?请设置 CLOUDFLARE_ACCOUNT_ID}"

VALUE_FILE="${MCP_SERVERS_FILE:-scripts/mcp-servers.json}"
BINDING="${MCP_KV_BINDING:-MCP_SERVERS_KV}"
KEY="MCP_SERVERS"
ACC="$CLOUDFLARE_ACCOUNT_ID"
API="https://api.cloudflare.com/client/v4/accounts/$ACC"

test -f "$VALUE_FILE" || { echo "找不到白名单文件: $VALUE_FILE"; exit 1; }

# 1) 校验并规范化 JSON（紧凑形态；只允许 https url 或 {url,headers} 形态）
VALUE=$(python3 - "$VALUE_FILE" <<'PY'
import json, sys, urllib.parse
raw = json.load(open(sys.argv[1], encoding="utf-8"))
assert isinstance(raw, dict) and raw, "MCP_SERVERS 必须是形如 {id: url|{url,headers}} 的非空对象"
out = {}
for k, v in raw.items():
    assert isinstance(k, str) and k, "server id 必须是非空字符串"
    if isinstance(v, str):
        url, headers = v, None
    elif isinstance(v, dict) and isinstance(v.get("url"), str):
        url, headers = v["url"], v.get("headers")
    else:
        raise AssertionError(f"{k}: 值必须是 url 字符串或 {{url,headers}} 对象")
    u = urllib.parse.urlparse(url)
    assert u.scheme == "https" and u.netloc, f"{k}: 必须是 https URL（网关 SSRF 护栏口径）"
    out[k] = url if headers is None else {"url": url, "headers": headers}
print(json.dumps(out, ensure_ascii=False, separators=(",", ":"), sort_keys=True))
PY
)

# 2) 从 wrangler.toml 解析绑定 MCP_SERVERS_KV 的命名空间 id（唯一真源，不在脚本里硬编码 id）
NS_ID=$(python3 - "$BINDING" <<'PY'
import re, sys
want = sys.argv[1]
text = open("wrangler.toml", encoding="utf-8").read()
for block in re.split(r"^\[\[", text, flags=re.M)[1:]:
    if not block.startswith("kv_namespaces]]"):
        continue
    b = re.search(r'^\s*binding\s*=\s*"([^"]+)"', block, flags=re.M)
    i = re.search(r'^\s*id\s*=\s*"([^"]+)"', block, flags=re.M)
    if b and i and b.group(1) == want:
        print(i.group(1))
        break
PY
)
test -n "${NS_ID:-}" || {
  echo "wrangler.toml 里没有 binding=\"$BINDING\" 的 kv_namespaces 块——Worker 读不到 KV，先补绑定再 seed"
  exit 1
}

echo "==> [1/3] 目标 KV：binding=$BINDING namespace=$NS_ID key=$KEY"
echo "    值：$VALUE"

# 3) 幂等写入（覆盖）+ 读回比对
put_code=$(curl -sS -o /tmp/mcp-kv-put.out -w '%{http_code}' -X PUT \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  -H 'Content-Type: application/json' \
  --data-binary "$VALUE" \
  "$API/storage/kv/namespaces/$NS_ID/values/$KEY")
echo "==> [2/3] 写入 HTTP $put_code"
if [ "$put_code" != "200" ]; then cat /tmp/mcp-kv-put.out; echo; exit 1; fi

got=$(curl -sS --fail \
  -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  "$API/storage/kv/namespaces/$NS_ID/values/$KEY")
echo "==> [3/3] 读回：$got"
python3 - "$got" "$VALUE" <<'PY'
import json, sys
got, want = sys.argv[1], sys.argv[2]
g = json.loads(got)
w = json.loads(want)
if g != w:
    print("读回值与环境期望不一致")
    print("  got :", json.dumps(g, ensure_ascii=False, sort_keys=True))
    print("  want:", json.dumps(w, ensure_ascii=False, sort_keys=True))
    sys.exit(1)
print("KV seed 校验通过：serverCount =", len(w))
PY
echo "==> MCP_SERVERS KV seed 完成（幂等；无需 redeploy 即生效）"
