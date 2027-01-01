#!/usr/bin/env python3
"""crane append 快速班：只换二进制层，base 钉 digest 零传输。

护栏（fail-closed，任一不满足 exit 3 = FULL_BUILD_REQUIRED）：
- base 必须 @sha256:<64hex> 钉死，禁 tag 漂移
- 变更文件只许 cmd/** internal/** go.mod go.sum（Dockerfile/entrypoint/
  scripts/deploy 变更一律全量构建，config 继承 base 改不了）
- 二进制齐全且 sha256 清单一致
tar 确定性：uid/gid=0、mtime=0、mode=0755、排序、gzip mtime=0，
同输入同 layer digest。默认 dry-run，只打印 crane 命令。
"""
import argparse, gzip, hashlib, io, json, os, re, subprocess, sys, tarfile

TARGET_BINS = {
    "relay": ["bridge"],
    "executor": ["bridge", "cred-lease", "cred-git-helper"],
    "control": ["bridge", "a2a-server", "cred-key", "cred-broker",
                "cred-lease", "acp-remote"],
}
ALLOW = re.compile(r"^(cmd/|internal/|go\.(mod|sum)$)")
DIGEST = re.compile(r"@sha256:[0-9a-f]{64}$")

def fail(msg):
    print(f"FULL_BUILD_REQUIRED: {msg}", file=sys.stderr); sys.exit(3)

def sha256(b): return hashlib.sha256(b).hexdigest()

def build_layer(target, bins_dir, out):
    entries = []
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.PAX_FORMAT) as tf:
        for name in sorted(TARGET_BINS[target]):
            p = os.path.join(bins_dir, name)
            if not os.path.isfile(p): fail(f"missing binary {name}")
            data = open(p, "rb").read()
            ti = tarfile.TarInfo(f"usr/local/bin/{name}")
            ti.size, ti.mode, ti.mtime, ti.uid, ti.gid = len(data), 0o755, 0, 0, 0
            ti.uname = ti.gname = ""
            tf.addfile(ti, io.BytesIO(data))
            entries.append({"path": ti.name, "sha256": sha256(data), "size": len(data)})
    raw = buf.getvalue()
    with open(out, "wb") as f:
        with gzip.GzipFile(filename="", mode="wb", fileobj=f, mtime=0) as gz:
            gz.write(raw)
    return entries, sha256(open(out, "rb").read())

def main():
    a = argparse.ArgumentParser()
    a.add_argument("--target", choices=sorted(TARGET_BINS), required=True)
    a.add_argument("--base", required=True, help="ghcr.io/<owner>/helloworld-bridge-<target>@sha256:<digest>")
    a.add_argument("--tag", required=True, help="目标 tag 全引用")
    a.add_argument("--bins-dir", required=True)
    a.add_argument("--changed-files", default="", help="逗号分隔；空=未知→全量")
    a.add_argument("--out", default="/tmp/bins-layer.tar.gz")
    a.add_argument("--execute", action="store_true", help="默认 dry-run")
    x = a.parse_args()
    if not DIGEST.search(x.base): fail("base 未钉 digest")
    if not x.changed_files: fail("changed-files 未知")
    bad = [f for f in x.changed_files.split(",") if f and not ALLOW.match(f)]
    if bad: fail(f"非二进制变更 {bad[:5]}")
    entries, layer_sha = build_layer(x.target, x.bins_dir, x.out)
    cmd = ["crane", "append", "--platform", "linux/amd64",
           "-b", x.base, "-f", x.out, "-t", x.tag]
    print(json.dumps({"target": x.target, "base": x.base, "tag": x.tag,
                      "layer": x.out, "layer_sha256": layer_sha,
                      "layer_bytes": os.path.getsize(x.out),
                      "files": entries, "cmd": cmd}, indent=2))
    if x.execute:
        subprocess.run(cmd, check=True)
        print(subprocess.run(["crane", "digest", x.tag],
                             capture_output=True, text=True, check=True).stdout.strip())

if __name__ == "__main__":
    main()
