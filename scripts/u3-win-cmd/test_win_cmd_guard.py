import unittest
from win_cmd_guard import validate_command, build_command

# 现行 enrollWindowsCommand 形态（tmp-winfix device_enroll.go:426-441 复刻）
CURRENT = ("Set-ExecutionPolicy -Scope Process Bypass -Force; "
 "$ErrorActionPreference='Stop'; "
 "$env:BRIDGE_ENROLL_CODE='brg1_0123456789abcdef'; "
 "$env:BRIDGE_ENROLL_SERVER='https://code.example.test'; "
 "$p=Join-Path $env:TEMP 'install-bridge.ps1'; "
 "Invoke-WebRequest 'https://github.com/stickland1101/bridge-release/releases/download/v0.1.0/install-bridge.ps1' -OutFile $p -UseBasicParsing; "
 "$s=((Invoke-WebRequest 'https://github.com/stickland1101/bridge-release/releases/download/v0.1.0/bridge-windows-amd64.exe.sha256' -UseBasicParsing).Content -split '\\s+')[0]; "
 "& $p -DownloadUrl 'https://github.com/stickland1101/bridge-release/releases/download/v0.1.0/bridge-windows-amd64.exe' -Sha256 $s"
 " -Roots 'C:\\work,C:\\Windows\\Temp'")

class TestCurrentResiduals(unittest.TestCase):
    def test_current_fails_tls_sha_exitcode(self):
        errs = validate_command(CURRENT)
        joined = " ".join(errs)
        self.assertIn("tls12", joined)
        self.assertIn("sha256-format", joined)
        self.assertIn("exit-code", joined)

class TestBuild(unittest.TestCase):
    def test_built_passes(self):
        cmd = build_command("https://code.example.test/", "brg1_abc", [r"C:\work", r"C:\Windows\Temp"])
        self.assertEqual(validate_command(cmd), [])
        self.assertNotIn("\n", cmd)
    def test_quote_escaping(self):
        cmd = build_command("https://x.test/", "a'; Write-Host pwned; '", [])
        self.assertIn("'a''; Write-Host pwned; '''", cmd)
        self.assertEqual(validate_command(cmd), [])
    def test_rejects_newline_inputs(self):
        for bad in ["a\nb", "a\rb", "a\x00b"]:
            with self.assertRaises(ValueError):
                build_command("https://x.test/", bad, [])
            with self.assertRaises(ValueError):
                build_command("https://x.test/", "ok", ["C:\\wo\nrk"])
    def test_rejects_comma_and_relative_roots(self):
        with self.assertRaises(ValueError):
            build_command("https://x.test/", "ok", [r"C:\a,b"])
        with self.assertRaises(ValueError):
            build_command("https://x.test/", "ok", [r"work\rel"])
        with self.assertRaises(ValueError):
            build_command("https://x.test/", "ok", ["/work"])

class TestValidateRejects(unittest.TestCase):
    def setUp(self):
        self.good = build_command("https://code.example.test/", "brg1_abc", [r"C:\work"])
    def test_multiline(self):
        self.assertTrue(any("single-line" in e for e in validate_command(self.good + "\nWrite-Host x")))
    def test_private_repo_and_http(self):
        bad = self.good.replace("bridge-release", "bridge")
        self.assertTrue(any("private-repo" in e for e in validate_command(bad)))
        bad2 = self.good.replace("https://github.com", "http://github.com")
        self.assertTrue(any("https" in e for e in validate_command(bad2)))
    def test_bare_exit_forbidden(self):
        bad = self.good + "; exit $LASTEXITCODE"
        self.assertTrue(any("bare-exit" in e for e in validate_command(bad)))
    def test_unquoted_env(self):
        bad = self.good.replace("$env:BRIDGE_ENROLL_CODE='brg1_abc'", "$env:BRIDGE_ENROLL_CODE=brg1_abc")
        self.assertTrue(any("quoted" in e for e in validate_command(bad)))
    def test_hardcoded_script_path(self):
        bad = self.good.replace("$p=Join-Path $env:TEMP 'install-bridge.ps1'", "$p='C:\\Temp\\install-bridge.ps1'")
        self.assertTrue(any("temp-path" in e for e in validate_command(bad)))

if __name__ == "__main__":
    unittest.main()
