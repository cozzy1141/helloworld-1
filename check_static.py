#!/usr/bin/env python3
"""Static checks (no cargo on this machine): file completeness, no Tauri,
no cookie echo path, loopback bind, license/notice present."""
import pathlib, re, sys

ROOT = pathlib.Path(__file__).parent
fails = []

def check(name, ok, detail=""):
    print(("PASS" if ok else "FAIL"), name, detail)
    if not ok:
        fails.append(name)

required = ["Cargo.toml", "LICENSE", "NOTICE", "README.md", "Dockerfile",
            "compose.yaml", "src/main.rs", "src/accounts.rs",
            "src/protocol_muse.rs", "src/protocol_client.rs",
            "src/storage.rs", "src/providers.rs", "src/platform.rs",
            "src/proxy_bridge.rs", "src/extensions.rs", "src/observability.rs"]
for f in required:
    check(f"exists {f}", (ROOT / f).is_file())

src = {p.name: p.read_text() for p in (ROOT / "src").glob("*.rs")}
all_src = "\n".join(src.values())
check("no tauri:: anywhere", "tauri::" not in all_src)
check("no tauri in Cargo.toml deps",
      not re.search(r"(?m)^tauri", (ROOT / "Cargo.toml").read_text()))
check("binds loopback only", "127, 0, 0, 1" in src["main.rs"]
      and "0, 0, 0, 0" not in src["main.rs"])
check("compose loopback port", "127.0.0.1:19733" in (ROOT / "compose.yaml").read_text())
check("compose mem_limit 512m", "mem_limit: 512m" in (ROOT / "compose.yaml").read_text())
check("dockerfile non-root + healthcheck",
      "USER account-node" in (ROOT / "Dockerfile").read_text()
      and "HEALTHCHECK" in (ROOT / "Dockerfile").read_text())

# Cookie echo paths: cookie_header may appear in accounts.rs (store) and
# main.rs (inbound struct + protocol call), never inside a json! response.
for name, text in src.items():
    for m in re.finditer(r"json!\(\{[^}]*cookie", text):
        check(f"no cookie in json response ({name})", False, m.group(0)[:60])
check("public view has no cookie field",
      "cookie" not in src["accounts.rs"].split("pub struct PublicAccount")[1]
      .split("}")[0])
check("upsert response uses sanitized view",
      '"account": view' in src["main.rs"])
check("auth fail-closed on empty token", "fail closed" in src["main.rs"])
check("quota circuit break 90", "QUOTA_CIRCUIT_BREAK: u8 = 90" in src["accounts.rs"])
check("accounts file mode 600", "0o600" in src["accounts.rs"])
check("NOTICE names upstream + commit",
      "multi-agent-account-manager" in (ROOT / "NOTICE").read_text()
      and "d71eb80" in (ROOT / "NOTICE").read_text())
check("unit tests present",
      all_src.count("#[test]") >= 5, f"count={all_src.count('#[test]')}")
# every crate:: module referenced exists as a file
mods = set(re.findall(r"crate::([a-z_]+)", all_src))
check("all crate:: modules present", all((ROOT / "src" / f"{m}.rs").exists()
      for m in mods), str(sorted(mods)))

print("STATIC_OK" if not fails else f"STATIC_FAIL {fails}")
sys.exit(1 if fails else 0)
