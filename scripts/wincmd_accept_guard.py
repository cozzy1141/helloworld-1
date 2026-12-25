#!/usr/bin/env python3
"""win-cmd 真行验收守卫: 单行命令/TLS1.2/sha64hex校验/LASTEXITCODE映射/安装真行.
不重复 u3-win-cmd 生成器守卫; 本守卫只判真机证据 JSON. 缺证据 rc1, 坏输入 rc2."""
import json, re, sys

def evaluate(ev):
    if not isinstance(ev, dict):
        return ["evidence not object"]
    miss = []
    ws, dep = ev.get("window_start"), ev.get("deployed_at")
    if not ws or not dep:
        miss.append("window_start/deployed_at missing")
    elif ws < dep:
        miss.append("window before deploy")
    cmd = ev.get("command") or {}
    if cmd.get("line_count") != 1:
        miss.append("command not single line")
    if cmd.get("crlf_present") is not False:
        miss.append("command crlf present or unproven")
    if cmd.get("execution_policy") != "Bypass":
        miss.append("execution_policy not Process Bypass")
    if cmd.get("error_action") != "Stop":
        miss.append("error_action not Stop")
    tls = ev.get("tls12") or {}
    if tls.get("set_before_first_request") is not True:
        miss.append("Tls12 not set before first request")
    if "Tls12" not in str(tls.get("protocol", "")):
        miss.append("tls protocol lacks Tls12")
    if tls.get("github_download_ok") is not True:
        miss.append("github download not ok on real machine")
    sha = ev.get("sha256") or {}
    if not re.fullmatch(r"[0-9a-fA-F]{64}", str(sha.get("sidecar_token", ""))):
        miss.append("sidecar token not 64-hex")
    if sha.get("format_validated") is not True:
        miss.append("sha format not validated before -Sha256")
    if sha.get("bad_token_drill_rejected") is not True:
        miss.append("bad sha token drill not rejected")
    if sha.get("exe_sha_match") is not True:
        miss.append("exe sha mismatch")
    ec = ev.get("exit_code") or {}
    if ec.get("success_last_exit_code") != 0:
        miss.append("success LASTEXITCODE not 0")
    if ec.get("failure_drill_threw") is not True:
        miss.append("failure drill did not throw (no LASTEXITCODE mapping)")
    if ec.get("shell_not_closed") is not True:
        miss.append("admin shell closed (bare exit)")
    ins = ev.get("install") or {}
    if ins.get("exe_present") is not True:
        miss.append("exe not present after install")
    if ins.get("registered") is not True:
        miss.append("executor not registered")
    return miss

def main():
    try:
        ev = json.load(open(sys.argv[1]))
    except Exception as e:
        print(f"BAD INPUT: {e}"); return 2
    miss = evaluate(ev)
    if miss:
        print("FAIL " + "; ".join(miss)); return 1
    print("PASS win-cmd accept"); return 0

if __name__ == "__main__":
    sys.exit(main())
