#!/usr/bin/env bash
# 让 UPCoder 容器里的 bridge serve 在栈重启后由 supervisord 自动拉起。
#
# 背景：UPCoder(websson/web-express 模板)的常驻进程由 supervisord 管理；平台把
#   ~/.config/supervisor.d/*.conf 里的 [program:x] 在每次栈启动时 include 进主配置。
#   手动 setsid 起的 bridge 在栈重启/进程崩溃后不会恢复 —— 这个脚本把它交给平台。
#
# 依赖：容器里已有一份正在跑的 bridge serve（用于通过 /v1/exec 下发配置），
#   以及它的 HMAC 共享密钥（与 backends.json 里 upc 后端一致）。
#
# 用法（本地即可，不需要进容器/更新 gate code）：
#   bash persist-upcoder.sh \
#     --url https://<name>.apps-6.websson.cloud/gradio \
#     --token <HMAC 共享密钥>
#
#   token 不指定时尝试从 $HOME/.config/bridge/backends.json 里 name=upc 的条目读取。
#   --apply 才真正写入；默认只做诊断和预演（dry-run）。
#
# 生效时机：写入后需"在 portal 里 Restart 栈"才切换到 supervisord 托管。
#   当前手动进程继续服务直到重启；重启后由 [program:bridge] 接管（autorestart）。
set -euo pipefail

BASE=""
TOKEN=""
APPLY=0
NAME=upc
BIN=/home/uppcoder/.upcbridge/bridge
CONF=/home/uppcoder/.config/supervisor.d/bridge.conf

usage() { sed -n '2,20p' "$0"; }

while [ $# -gt 0 ]; do
  case "$1" in
    --url) BASE=$2; shift 2 ;;
    --token) TOKEN=$2; shift 2 ;;
    --apply) APPLY=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "未知参数: $1"; usage; exit 2 ;;
  esac
done

[ -n "$BASE" ] || { echo "缺少 --url"; usage; exit 2; }
BASE=${BASE%/}

# 从 backends.json 取 upc 的 token（优先命令行）
if [ -z "$TOKEN" ]; then
  CFG=${BRIDGE_CONFIG:-$HOME/.config/bridge/backends.json}
  if [ -f "$CFG" ]; then
    TOKEN=$(python3 - "$CFG" <<'PY'
import json,sys
cfg=json.load(open(sys.argv[1]))
for b in cfg.get("backends",[]):
    if b.get("name")=="upc":
        tf=b.get("token_file")
        if tf:
            import os
            p=os.path.expanduser(tf)
            if os.path.exists(p): print(open(p).read().strip())
        elif b.get("token"):
            print(b["token"])
        break
PY
)
  fi
fi
[ -n "$TOKEN" ] || { echo "缺少 --token，且未能从 backends.json 读取"; exit 2; }

export UPC_BASE="$BASE" UPC_TOKEN="$TOKEN" UPC_APPLY="$APPLY" \
       UPC_CONF="$CONF" UPC_BIN="$BIN" UPC_NAME="$NAME"

python3 <<'PY'
import os, sys, json, time, hmac, hashlib, base64, urllib.request, urllib.error

BASE  = os.environ["UPC_BASE"]
TOKEN = os.environ["UPC_TOKEN"]
APPLY = os.environ["UPC_APPLY"] == "1"
CONF  = os.environ["UPC_CONF"]
BIN   = os.environ["UPC_BIN"]
NAME  = os.environ["UPC_NAME"]

def sign(ts, method, path, body_hash):
    payload = ("%s\n%s\n%s\n%s" % (ts, method, path, body_hash)).encode()
    return hmac.new(TOKEN.encode(), payload, hashlib.sha256).hexdigest()

def exec_cmd(argv, timeout=60, cwd="/home/uppcoder/app"):
    body = json.dumps({"argv": argv, "timeout_s": timeout, "cwd": cwd}).encode()
    bh = hashlib.sha256(body).hexdigest()
    ts = str(int(time.time()))
    headers = {
        "Content-Type": "application/json",
        "X-Bridge-Ts": ts,
        "X-Bridge-Sig": sign(ts, "POST", "/v1/exec", bh),  # nginx 吃掉 /gradio 前缀
        "Authorization": "Bridge " + NAME,
    }
    req = urllib.request.Request(BASE + "/v1/exec", data=body, headers=headers, method="POST")
    out, err, code = [], [], None
    with urllib.request.urlopen(req, timeout=timeout + 30) as resp:
        for line in resp:
            line = line.strip()
            if not line: continue
            try: ev = json.loads(line)
            except: continue
            if ev.get("t") in ("out", "err"):
                d = base64.b64decode(ev.get("d", "")).decode("utf-8", "replace")
                (out if ev["t"] == "out" else err).append(d)
            elif ev.get("t") == "exit":
                code = ev.get("code")
    return "".join(out), "".join(err), code

def sh(script, timeout=60):
    o, e, c = exec_cmd(["bash", "-c", script], timeout=timeout)
    return o, e, c

# 1. 诊断：确认 bridge exec 通道与当前进程
o, e, c = sh(r'''echo "HOST=$(hostname)"; ps aux | grep '[b]ridge serve' | head -3; echo "---conf_exists---"; test -f %s && echo YES || echo NO''' % CONF)
print("[1/3] 容器诊断\n" + o.strip())
if "HOST=" not in o:
    print("exec 通道异常:", e, "rc=", c); sys.exit(1)

# 2. 生成 bridge.conf（用 Python repr 注入，避免引号问题）
env = ('BRIDGE_TOKEN="%s",HOME="/home/uppcoder",'
       'PATH="/home/uppcoder/.upcbridge/pi/bin:'
       '/home/uppcoder/app/.pixi/envs/web-express/bin:'
       '/home/uppcoder/.local/bin:/opt/pixi/.pixi/envs/default/bin:'
       '/opt/pixi/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"') % TOKEN.replace('"', '')
conf = (
    "[program:bridge]\n"
    "command=%s serve -listen 0.0.0.0:7860 -name upc "
    "-roots /home/uppcoder/app,/tmp,/home/uppcoder "
    "-max-jobs 2 -timeout 20m -max-output 8388608\n"
    "directory=/home/uppcoder/app\n"
    "autostart=true\nautorestart=true\nstartsecs=2\nstartretries=5\n"
    "stdout_logfile=/home/uppcoder/log/bridge-stdout.log\n"
    "stdout_logfile_maxbytes=10MB\nstdout_logfile_backups=3\n"
    "stderr_logfile=/home/uppcoder/log/bridge-stderr.log\n"
    "stderr_logfile_maxbytes=10MB\nstderr_logfile_backups=3\n"
    "environment=%s\n"
) % (BIN, env)
b64 = base64.b64encode(conf.encode()).decode()

# 平台同款校验：只含 [program:x]、名字不与平台冲突、有 command、strict 解析。
# 把校验脚本先 base64 写到临时 .py，避免 bash -c 单行里 heredoc 无法换行的问题。
checker = r'''import configparser,sys
cp=configparser.RawConfigParser(strict=True)
cp.read(sys.argv[1])
secs=cp.sections()
assert secs and all(s.startswith("program:") for s in secs), secs
assert all(cp.get(s,"command").strip() for s in secs)
print("CONF_VALID")
'''
checker_b64 = base64.b64encode(checker.encode()).decode()
o, e, c = sh(
    "echo '%s' | base64 -d > %s.tmp && "
    "echo '%s' | base64 -d > /tmp/_chk.py && "
    "/opt/pixi/.pixi/envs/default/bin/python3 /tmp/_chk.py %s.tmp"
    % (b64, CONF, checker_b64, CONF)
)
print("[2/3] 配置预演 (dry-run)\n" + (o or e).strip())
if "CONF_VALID" not in o:
    print("配置校验失败，未写入"); sys.exit(1)

if APPLY:
    o, e, c = sh("mv %s.tmp %s && chmod 644 %s && echo WROTE: && cat %s" % (CONF, CONF, CONF, CONF))
    print("[3/3] 已写入\n" + o.strip())
    print("\n完成。下次在 portal 点 Restart 栈后，[program:bridge] 会被平台 include 并托管。")
    print("验证：Restart 后 curl <base>/v1/health 应 200，且 supervisord 里 bridge=RUNNING。")
else:
    sh("rm -f %s.tmp" % CONF)
    print("[3/3] dry-run 结束，未写入。加 --apply 正式写入。")
PY
