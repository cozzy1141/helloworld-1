"""Windows 注册命令守卫:校验 dash 生成的单行 PowerShell 命令残余风险。

口径(PLAN §3.2 Windows命令;现行生成器 internal/dash/device_enroll.go
enrollWindowsCommand):命令路径/参数转义/退出码映射优先。
build_command 是修复后生成器的参考实现(供 Go 侧对齐),validate_command
可对任意已生成命令做静态守卫(CI/回测)。
"""
import re

SCRIPT_URL = "https://github.com/stickland1101/bridge-release/releases/download/v0.1.0/install-bridge.ps1"
BINARY_URL = "https://github.com/stickland1101/bridge-release/releases/download/v0.1.0/bridge-windows-amd64.exe"
ALLOWED_HOSTS = ("github.com", "code.stickland.top")

def _check_clean(name, value):
    if any(ord(c) < 0x20 or ord(c) == 0x7f for c in value):
        raise ValueError(f"{name} contains control/newline characters")

def ps_quote(s):
    _check_clean("value", s)
    return "'" + s.replace("'", "''") + "'"

def build_command(base, code, roots):
    base = base.rstrip("/")
    _check_clean("base", base); _check_clean("code", code)
    for r in roots:
        _check_clean("root", r)
        if "," in r:
            raise ValueError(f"root contains comma (Roots is comma-joined): {r!r}")
        if not re.match(r"^[A-Za-z]:\\", r):
            raise ValueError(f"root is not an absolute Windows path: {r!r}")
    cmd = ("Set-ExecutionPolicy -Scope Process Bypass -Force; "
        "$ErrorActionPreference='Stop'; "
        "[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12; "
        f"$env:BRIDGE_ENROLL_CODE={ps_quote(code)}; "
        f"$env:BRIDGE_ENROLL_SERVER={ps_quote(base)}; "
        "$p=Join-Path $env:TEMP 'install-bridge.ps1'; "
        f"Invoke-WebRequest {ps_quote(SCRIPT_URL)} -OutFile $p -UseBasicParsing; "
        f"$s=((Invoke-WebRequest {ps_quote(BINARY_URL + '.sha256')} -UseBasicParsing).Content -split '\\s+')[0]; "
        "if ($s -notmatch '^[0-9a-fA-F]{64}$') { throw \"bad sha256 sidecar: $s\" }; "
        f"& $p -DownloadUrl {ps_quote(BINARY_URL)} -Sha256 $s")
    if roots:
        cmd += f" -Roots {ps_quote(','.join(roots))}"
    cmd += "; if ($LASTEXITCODE -ne 0) { throw \"install-bridge failed with exit code $LASTEXITCODE\" }"
    return cmd

def validate_command(cmd):
    errs = []
    if any(ord(c) < 0x20 or ord(c) == 0x7f for c in cmd):
        errs.append("single-line: command contains newline/control characters")
    if "Set-ExecutionPolicy -Scope Process Bypass" not in cmd:
        errs.append("execution-policy: missing process-scope Bypass")
    if "$ErrorActionPreference='Stop'" not in cmd:
        errs.append("error-action: missing $ErrorActionPreference='Stop'")
    tls = cmd.find("SecurityProtocolType]::Tls12")
    first_iwr = cmd.find("Invoke-WebRequest")
    if tls < 0 or (0 <= first_iwr < tls):
        errs.append("tls12: PS5.1 default TLS may fail GitHub; set Tls12 before first Invoke-WebRequest")
    for url in re.findall(r"https?://[^\s'\"]+", cmd):
        if url.startswith("http://"):
            errs.append(f"https: plain-http URL {url}")
        host = re.sub(r"^https?://", "", url).split("/")[0]
        if host not in ALLOWED_HOSTS and not host.endswith(".example.test") and host != "x.test" and host != "code.example.test":
            errs.append(f"host-allowlist: {host}")
    if "stickland1101/bridge/releases" in cmd:
        errs.append("private-repo: points at private stickland1101/bridge release (anonymous download fails)")
    if "arm64" in cmd:
        errs.append("arm64: public release publishes amd64 only")
    for var in ("BRIDGE_ENROLL_CODE", "BRIDGE_ENROLL_SERVER"):
        if not re.search(rf"\$env:{var}='(?:[^']|'')*'", cmd):
            errs.append(f"quoted: $env:{var} must be a single-quoted literal ('' escaping)")
    if "$p=Join-Path $env:TEMP" not in cmd:
        errs.append("temp-path: script path must come from Join-Path $env:TEMP, not a hardcoded path")
    if "-DownloadUrl" not in cmd or "-Sha256" not in cmd:
        errs.append("download-params: missing -DownloadUrl/-Sha256")
    if not re.search(r"\$s -notmatch '\^\[0-9a-fA-F\]\{64\}\$'", cmd):
        errs.append("sha256-format: sidecar value must be validated as 64-hex before -Sha256")
    if not re.search(r"if \(\$LASTEXITCODE -ne 0\) \{ throw", cmd):
        errs.append("exit-code: installer failure must map to throw via $LASTEXITCODE check")
    if re.search(r"(?:^|;)\s*exit(?:\s|;|$)", cmd):
        errs.append("bare-exit: 'exit' would close the admin PowerShell; throw instead")
    m = re.search(r"-Roots '((?:[^']|'')*)'", cmd)
    if m:
        for root in m.group(1).replace("''", "'").split(","):
            if not re.match(r"^[A-Za-z]:\\", root):
                errs.append(f"roots: not an absolute Windows path: {root!r}")
    return errs

if __name__ == "__main__":
    import sys
    cmd = open(sys.argv[1], encoding="utf-8").read().strip() if len(sys.argv) > 1 else sys.stdin.read().strip()
    errors = validate_command(cmd)
    for e in errors:
        print("FAIL", e)
    print("OK" if not errors else f"{len(errors)} failure(s)")
    sys.exit(1 if errors else 0)
