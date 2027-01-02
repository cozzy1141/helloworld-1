#!/usr/bin/env python3
"""Executor loader: reconcile agent/mcp/skill payloads from executor.yaml.

Design: docs/image-pi-only-distributor.md. Images bake only the default pi
payload (pi-acp); everything else (claude, opencode, extra mcp/skill) is a
manifest item installed on demand into a volume (BRIDGE_AGENT_HOME), never
baked. The same manifest is read by container entrypoints and by the
Actions session workflow (config-hash cache key).

Manifest is JSON-compatible YAML (JSON is a YAML subset) so this loader
needs no third-party parser: PyYAML is used when present, else json.

Contract:
  - enabled baked item: verify provides exist under --baked-root, zero download
  - enabled tarball item: download, sha256 must match, safe-extract to staging,
    atomic rename into <home>/<name>; mismatch -> reject, no partial install
  - enabled npm item: npm install --prefix <home>/<name> package@pin
  - enabled file item: copy local path or download url (sha256 if given)
  - item removed/disabled since last run: delete <home>/<name> (uninstall,
    back to default), log image_pi_only_loader_removed
  - duplicate name / unknown kind / bad sha: fail closed, exit 2,
    log image_pi_only_loader_reject; already-installed default untouched
  - config-hash unchanged and provides present: zero reinstall
Logs never print credential values (manifest carries none).
"""
from __future__ import annotations
import argparse, hashlib, json, os, shutil, subprocess, sys, tarfile, tempfile, urllib.request
from pathlib import Path

APPLIED = "image_pi_only_loader_applied"
REMOVED = "image_pi_only_loader_removed"
REJECT = "image_pi_only_loader_reject"

def log(msg): print(f"executor-loader: {msg}", flush=True)

def load_manifest(path: Path) -> dict:
    text = path.read_text(encoding="utf-8")
    try:
        import yaml  # type: ignore
        data = yaml.safe_load(text)
    except ImportError:
        data = json.loads(text)
    if not isinstance(data, dict) or not isinstance(data.get("items"), list):
        raise ValueError("manifest must be a mapping with items[]")
    return data

def config_hash(manifest: dict) -> str:
    items = [i for i in manifest["items"] if i.get("enabled")]
    canon = json.dumps(items, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canon.encode()).hexdigest()

def item_hash(item: dict) -> str:
    canon = json.dumps(item, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canon.encode()).hexdigest()

def safe_extract(tar_path: Path, dest: Path) -> None:
    with tarfile.open(tar_path) as tf:
        for m in tf.getmembers():
            p = Path(m.name)
            if p.is_absolute() or ".." in p.parts:
                raise ValueError(f"unsafe tar member {m.name}")
        try:
            tf.extractall(dest, filter="data")
        except TypeError:
            tf.extractall(dest)  # members validated above

def download(url: str, dest: Path) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "bridge-executor-loader"})
    with urllib.request.urlopen(req, timeout=120) as r, open(dest, "wb") as f:
        shutil.copyfileobj(r, f)

def sha256_file(p: Path) -> str:
    h = hashlib.sha256()
    with open(p, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()

def install_item(item: dict, home: Path, baked_root: Path) -> None:
    name, src = item["name"], item.get("source") or {}
    stype = src.get("type")
    if stype == "baked":
        for rel in item.get("provides") or []:
            if not (baked_root / rel).exists():
                raise ValueError(f"baked provides missing: {rel}")
        return
    staging = Path(tempfile.mkdtemp(prefix=f".staging-{name}-", dir=home))
    try:
        payload = staging / "payload"; payload.mkdir()
        if stype == "tarball":
            blob = staging / "blob.tar.gz"
            download(src["url"], blob)
            want = str(src.get("sha256") or "")
            if not want or sha256_file(blob) != want:
                raise ValueError(f"sha256 mismatch for {name}")
            safe_extract(blob, payload)
        elif stype == "npm":
            pkg, pin = src.get("package"), src.get("pin")
            if not pkg or not pin:
                raise ValueError(f"npm item {name} needs package+pin")
            subprocess.run(["npm", "install", "--prefix", str(payload),
                            "--no-audit", "--no-fund", f"{pkg}@{pin}"],
                           check=True, capture_output=True, text=True, timeout=600)
        elif stype == "file":
            dest = payload / Path(src.get("dest") or name).name
            if src.get("url"):
                download(src["url"], dest)
                want = str(src.get("sha256") or "")
                if want and sha256_file(dest) != want:
                    raise ValueError(f"sha256 mismatch for {name}")
            elif src.get("path"):
                shutil.copy2(src["path"], dest)
            else:
                raise ValueError(f"file item {name} needs url or path")
        else:
            raise ValueError(f"unknown source type {stype!r} for {name}")
        for rel in item.get("provides") or []:
            if not (payload / rel).exists():
                raise ValueError(f"provides missing after install: {name}:{rel}")
        target = home / name
        if target.exists():
            shutil.rmtree(target)
        payload.rename(target)
    finally:
        shutil.rmtree(staging, ignore_errors=True)

def reconcile(manifest: dict, home: Path, baked_root: Path, dry_run: bool = False) -> dict:
    items = manifest["items"]
    names = [i.get("name") for i in items]
    if len(names) != len(set(names)) or any(not n for n in names):
        raise ValueError("duplicate or empty item name")
    for i in items:
        if i.get("kind") not in ("agent", "mcp", "skill"):
            raise ValueError(f"unknown kind {i.get('kind')!r} for {i.get('name')}")
    home.mkdir(parents=True, exist_ok=True)
    state_path = home / ".loader-state.json"
    state = {}
    if state_path.exists():
        try: state = json.loads(state_path.read_text())
        except Exception: state = {}
    old = state.get("items") or {}
    enabled = {i["name"]: i for i in items if i.get("enabled")}
    installed, removed, kept = [], [], []
    for name in sorted(set(old) - set(enabled)):
        if not dry_run:
            shutil.rmtree(home / name, ignore_errors=True)
        removed.append(name); log(f"{REMOVED} name={name}")
    new_state = {}
    for name, item in enabled.items():
        h = item_hash(item)
        provides_ok = all(
            ((baked_root if (item.get("source") or {}).get("type") == "baked" else home / name) / rel).exists()
            for rel in item.get("provides") or [])
        if old.get(name, {}).get("hash") == h and provides_ok:
            kept.append(name)
        else:
            if not dry_run:
                install_item(item, home, baked_root)
            installed.append(name)
        new_state[name] = {"hash": h, "kind": item["kind"]}
    ch = config_hash(manifest)
    if not dry_run:
        state_path.write_text(json.dumps(
            {"config_hash": ch, "items": new_state}, ensure_ascii=False, sort_keys=True))
    log(f"{APPLIED} config_hash={ch[:16]} installed={installed} kept={kept} removed={removed}")
    return {"config_hash": ch, "installed": installed, "kept": kept, "removed": removed}

def main(argv=None) -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--manifest", default=os.environ.get("BRIDGE_EXECUTOR_MANIFEST", "/etc/bridge/executor.yaml"))
    ap.add_argument("--home", default=os.environ.get("BRIDGE_AGENT_HOME", "/opt/bridge/agents"))
    ap.add_argument("--baked-root", default=os.environ.get("BRIDGE_BAKED_ROOT", "/opt/bridge"))
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--print-config-hash", action="store_true")
    a = ap.parse_args(argv)
    try:
        manifest = load_manifest(Path(a.manifest))
        if a.print_config_hash:
            print(config_hash(manifest)); return 0
        reconcile(manifest, Path(a.home), Path(a.baked_root), a.dry_run)
        return 0
    except Exception as e:
        log(f"{REJECT} error={e}")
        return 2

if __name__ == "__main__":
    sys.exit(main())
