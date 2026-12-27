#!/usr/bin/env python3
"""Hardlink-merge identical large files between two trees (npm-global <-> agents).

Safety model (see npm-claim investigate.md, noresume in-place-rewrite risk):
  * dry-run subcommand changes nothing; apply subcommand links.
  * only files >= --min-size (default 1MiB) with identical size AND sha256.
  * rewriteable file classes are excluded by default (.js/.json/...): tools
    such as codeg-adapter-noresume.sh rewrite JS dist files in place
    (truncate same inode); a hardlinked JS file would be patched in both
    trees at once. Only link files that are never rewritten in place
    (e.g. SDK native binaries).
  * canonical side is --src (never modified); --dst duplicates are
    replaced by a hardlink to the canonical inode via link-to-temp +
    atomic rename, so the target path never disappears.
  * mode/owner mismatch is skipped: a hardlink shares inode metadata, so
    linking would silently change the target's mode/owner.
  * cross-filesystem roots are refused up front (hardlinks cannot span fs).
  * before any apply link, a manifest (path/inode/dev/nlink/sha256/size/
    mode for both sides) is written atomically; --rollback uses it to
    restore independent copies. Rollback is also dry-run by default.

Exit codes: 0 ok, 1 per-file failures, 2 usage/refusal (incl. cross-fs).
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import stat
import sys
import tempfile
import time
from pathlib import Path

# Classes that tools rewrite in place (patch scripts, npm upgrades, editors).
DEFAULT_EXCLUDE_EXTS = {
    ".js", ".mjs", ".cjs", ".jsx", ".ts", ".tsx", ".mts", ".cts",
    ".json", ".json5", ".map", ".md", ".txt", ".yml", ".yaml",
    ".toml", ".ini", ".cfg", ".conf", ".sh", ".bash", ".py", ".lock",
    ".html", ".css", ".xml", ".plist",
}
DEFAULT_MIN_SIZE = 1024 * 1024


class CrossFilesystemError(RuntimeError):
    pass


def ensure_same_filesystem(dev_a: int, dev_b: int) -> None:
    if dev_a != dev_b:
        raise CrossFilesystemError(
            f"roots are on different filesystems (st_dev {dev_a} != {dev_b}); "
            "hardlinks cannot span filesystems, refusing"
        )


def parse_size(text: str) -> int:
    text = text.strip()
    mult = 1
    if text and text[-1] in "KMGkmg":
        mult = {"k": 1024, "m": 1024**2, "g": 1024**3}[text[-1].lower()]
        text = text[:-1]
    return int(float(text) * mult)


def sha256_of(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def file_record(path: Path, st: os.stat_result, sha: str) -> dict:
    return {
        "path": str(path),
        "inode": st.st_ino,
        "dev": st.st_dev,
        "nlink": st.st_nlink,
        "size": st.st_size,
        "mode": oct(stat.S_IMODE(st.st_mode)),
        "uid": st.st_uid,
        "gid": st.st_gid,
        "sha256": sha,
    }


def scan(root: Path, min_size: int, exclude_exts: set) -> dict:
    """size -> list[(path, stat)] for linkable regular files under root."""
    by_size: dict[int, list] = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            if Path(name).suffix.lower() in exclude_exts:
                continue
            p = Path(dirpath) / name
            try:
                st = p.lstat()
            except OSError:
                continue
            if not stat.S_ISREG(st.st_mode) or st.st_size < min_size:
                continue
            by_size.setdefault(st.st_size, []).append((p, st))
    return by_size


def plan(root_a: Path, root_b: Path, min_size: int, exclude_exts: set):
    """Return (entries, skips). Entries are manifest-ready link plans."""
    a_by_size = scan(root_a, min_size, exclude_exts)
    b_by_size = scan(root_b, min_size, exclude_exts)
    entries, skips = [], []
    for size in sorted(set(a_by_size) & set(b_by_size)):
        # hash only same-size candidates on both sides
        a_by_sha: dict[str, list] = {}
        for p, st in a_by_size[size]:
            a_by_sha.setdefault(sha256_of(p), []).append((p, st))
        for p, st in b_by_size[size]:
            sha = sha256_of(p)
            matches = a_by_sha.get(sha)
            if not matches:
                continue  # same size, different content: not a duplicate
            canon_path, canon_st = matches[0]
            if (canon_st.st_dev, canon_st.st_ino) == (st.st_dev, st.st_ino):
                skips.append({"path": str(p), "reason": "already_same_inode",
                              "canonical": str(canon_path)})
                continue
            if stat.S_IMODE(canon_st.st_mode) != stat.S_IMODE(st.st_mode):
                skips.append({"path": str(p), "reason": "mode_mismatch",
                              "canonical": str(canon_path),
                              "canonical_mode": oct(stat.S_IMODE(canon_st.st_mode)),
                              "target_mode": oct(stat.S_IMODE(st.st_mode))})
                continue
            if (canon_st.st_uid, canon_st.st_gid) != (st.st_uid, st.st_gid):
                skips.append({"path": str(p), "reason": "owner_mismatch",
                              "canonical": str(canon_path)})
                continue
            entries.append({
                "canonical": file_record(canon_path, canon_st, sha),
                "target": file_record(p, st, sha),
                "status": "planned",
            })
    return entries, skips


def write_manifest(path: Path, manifest: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=path.name + ".", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(manifest, f, indent=2, sort_keys=True)
            f.write("\n")
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def apply_entries(entries: list) -> int:
    failures = 0
    for e in entries:
        canon, target = Path(e["canonical"]["path"]), Path(e["target"]["path"])
        try:
            # Re-verify the target is still the file we planned on.
            st = target.lstat()
            if st.st_ino != e["target"]["inode"] or st.st_size != e["target"]["size"]:
                e["status"] = "failed:target_changed_since_plan"
                failures += 1
                continue
            cst = canon.lstat()
            if cst.st_dev != st.st_dev:
                e["status"] = "failed:cross_filesystem"
                failures += 1
                continue
            fd, tmp = tempfile.mkstemp(dir=str(target.parent),
                                       prefix=".hardlink-merge-", suffix=".tmp")
            os.close(fd)
            os.unlink(tmp)
            try:
                os.link(canon, tmp)
                os.replace(tmp, target)  # atomic; path never disappears
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
            after = target.lstat()
            if after.st_ino != canon.lstat().st_ino:
                e["status"] = "failed:inode_mismatch_after_link"
                failures += 1
                continue
            e["status"] = "linked"
            e["target_nlink_after"] = after.st_nlink
        except OSError as exc:
            e["status"] = f"failed:{exc.__class__.__name__}:{exc}"
            failures += 1
    return failures


def do_merge(args) -> int:
    root_a, root_b = Path(args.src).resolve(), Path(args.dst).resolve()
    for r in (root_a, root_b):
        if not r.is_dir():
            print(f"ERROR: not a directory: {r}", file=sys.stderr)
            return 2
    if root_a == root_b or root_a in root_b.parents or root_b in root_a.parents:
        print("ERROR: roots must be disjoint (neither inside the other)", file=sys.stderr)
        return 2
    try:
        ensure_same_filesystem(root_a.stat().st_dev, root_b.stat().st_dev)
    except CrossFilesystemError as exc:
        print(f"ERROR: {exc}", file=sys.stderr)
        return 2

    exclude = set(DEFAULT_EXCLUDE_EXTS)
    if args.exclude_ext:
        exclude = {("." + e.lstrip(".")).lower()
                   for chunk in args.exclude_ext for e in chunk.split(",") if e}
    if args.no_default_excludes:
        exclude = set()
    min_size = parse_size(args.min_size)

    entries, skips = plan(root_a, root_b, min_size, exclude)
    reclaimable = sum(e["target"]["size"] for e in entries)

    manifest_path = Path(args.manifest) if args.manifest else None
    if args.apply and manifest_path is None:
        manifest_path = Path.cwd() / time.strftime("hardlink-manifest-%Y%m%d-%H%M%S.json")
    manifest = {
        "version": 1,
        "created_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"),
        "root_a_canonical": str(root_a),
        "root_b_target": str(root_b),
        "min_size": min_size,
        "exclude_exts": sorted(exclude),
        "applied": bool(args.apply),
        "entries": entries,
        "skips": skips,
    }
    if manifest_path is not None:
        # Manifest lands BEFORE any link is made (backup清单先行).
        write_manifest(manifest_path, manifest)
        print(f"manifest: {manifest_path}")

    mode = args.command
    for e in entries:
        print(f"[{mode}] link {e['target']['path']} -> inode of "
              f"{e['canonical']['path']} ({e['target']['size']} bytes, "
              f"sha256 {e['target']['sha256'][:12]}...)")
    for s in skips:
        print(f"[skip:{s['reason']}] {s['path']}")

    failures = 0
    if args.apply and entries:
        failures = apply_entries(entries)
        manifest["applied_at"] = time.strftime("%Y-%m-%dT%H:%M:%S%z")
        write_manifest(manifest_path, manifest)
        for e in entries:
            print(f"[{e['status']}] {e['target']['path']}")

    linked = sum(1 for e in entries if e["status"] == "linked")
    print(f"summary mode={mode} planned={len(entries)} linked={linked} "
          f"skipped={len(skips)} failures={failures} "
          f"bytes_reclaimable={reclaimable} "
          f"bytes_reclaimed={sum(e['target']['size'] for e in entries if e['status'] == 'linked')}")
    if not args.apply:
        print("dry-run: no files changed; use the apply subcommand to link")
    return 1 if failures else 0


def do_rollback(args) -> int:
    manifest_path = Path(args.manifest)
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        print(f"ERROR: cannot read manifest {manifest_path}: {exc}", file=sys.stderr)
        return 2
    mode = "preview" if args.preview else "apply"
    failures = restored = already = 0
    for e in manifest.get("entries", []):
        canon, target = Path(e["canonical"]["path"]), Path(e["target"]["path"])
        want_sha = e["target"]["sha256"]
        if not target.exists():
            print(f"[rollback:missing] {target}")
            failures += 1
            continue
        tst = target.lstat()
        linked_now = canon.exists() and (canon.lstat().st_dev, canon.lstat().st_ino) == (tst.st_dev, tst.st_ino)
        if not linked_now:
            ok = sha256_of(target) == want_sha
            print(f"[rollback:already_independent{'_sha_ok' if ok else '_SHA_MISMATCH'}] {target}")
            already += 1
            failures += 0 if ok else 1
            continue
        print(f"[rollback:{mode}] restore independent copy {target} "
              f"(mode {e['target']['mode']}, sha256 {want_sha[:12]}...)")
        if args.preview:
            continue
        try:
            source = canon if canon.exists() else target
            fd, tmp = tempfile.mkstemp(dir=str(target.parent),
                                       prefix=".hardlink-rollback-", suffix=".tmp")
            try:
                with os.fdopen(fd, "wb") as out, open(source, "rb") as inp:
                    shutil.copyfileobj(inp, out, 1024 * 1024)
                    out.flush()
                    os.fsync(out.fileno())
                os.chmod(tmp, int(e["target"]["mode"], 8))
                if sha256_of(Path(tmp)) != want_sha:
                    raise OSError("sha256 mismatch on restored copy; not replacing")
                os.replace(tmp, target)
            except BaseException:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
            after = target.lstat()
            assert not (canon.exists() and after.st_ino == canon.lstat().st_ino)
            restored += 1
            print(f"[rollback:restored] {target} new_inode={after.st_ino} nlink={after.st_nlink}")
        except (OSError, AssertionError) as exc:
            print(f"[rollback:failed] {target}: {exc}", file=sys.stderr)
            failures += 1
    print(f"summary mode={mode} restored={restored} already_independent={already} failures={failures}")
    if args.preview:
        print("preview: no files changed; drop --preview to restore")
    return 1 if failures else 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="command", required=True)
    for name, helptext in (
        ("dry-run", "report candidate links, change nothing"),
        ("apply", "link identical files (manifest written before linking)"),
    ):
        sp = sub.add_parser(name, help=helptext)
        sp.add_argument("--src", required=True,
                        help="canonical tree (never modified), e.g. ~/.codeg/npm-global")
        sp.add_argument("--dst", required=True,
                        help="target tree (duplicates replaced by hardlinks), "
                             "e.g. ~/.local/share/bridge/agents")
        sp.add_argument("--min-size", default=str(DEFAULT_MIN_SIZE),
                        help="minimum file size, suffix K/M/G allowed (default 1MiB)")
        sp.add_argument("--exclude-ext", action="append", metavar="EXTS",
                        help="comma-separated extensions to exclude, replaces the default set")
        sp.add_argument("--no-default-excludes", action="store_true",
                        help="DANGER: also link .js/.json etc. (in-place rewrite then hits both trees)")
        sp.add_argument("--manifest",
                        help="manifest path (default on apply: ./hardlink-manifest-<ts>.json)")
    rp = sub.add_parser("rollback",
                        help="restore independent copies per manifest")
    rp.add_argument("--manifest", required=True, help="manifest written by apply")
    rp.add_argument("--preview", action="store_true",
                    help="report what would be restored, change nothing")
    args = ap.parse_args(argv)
    if args.command == "rollback":
        return do_rollback(args)
    args.apply = args.command == "apply"
    return do_merge(args)


if __name__ == "__main__":
    raise SystemExit(main())
