#!/bin/sh
# S0 judge: run on 244. PASS needs uptime>=30min containers, codeg 200, relay health, cloudflared active.
set -u
fail=0
for c in codeg-canary bridge-relay bridge-cred-broker bridge-cred-lease bridge-mcp-bridge; do
  s=$(docker inspect -f '{{.State.StartedAt}}' "$c" 2>/dev/null) || { echo "FAIL $c missing"; fail=1; continue; }
  age=$(( $(date +%s) - $(date -d "$s" +%s) ))
  if [ "$age" -ge 1800 ]; then echo "PASS $c up ${age}s"; else echo "FAIL $c up ${age}s<1800"; fail=1; fi
done
code=$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3080/)
[ "$code" = 200 ] && echo "PASS codeg 200" || { echo "FAIL codeg $code"; fail=1; }
curl -s http://127.0.0.1:18880/v1/health | grep -q '"ok":true' && echo "PASS relay health" || { echo "FAIL relay health"; fail=1; }
curl -s http://127.0.0.1:18880/v1/health
echo
systemctl is-active cloudflared-prod >/dev/null && echo "PASS cloudflared-prod" || { echo "FAIL cloudflared-prod"; fail=1; }
[ "$fail" = 0 ] && echo "S0-JUDGE PASS" || echo "S0-JUDGE FAIL"
exit $fail
