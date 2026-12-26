#!/usr/bin/env python3
"""ensure_toolchain: Colab/Kaggle 租约 bootstrap 构建工具链段（子路 D）。

与装 pi 同构、与 ensure_artifacts 同守卫：pin 版本 + sha256 硬校验，
公开 release / 官方源直连下载（不经控制面），解到 /opt/toolchain，
bin 软链到 /opt/toolchain/bin。单文件 stdlib，可整段嵌进 bootstrap cell；
清单默认用内嵌副本（与 toolchain.json 由测试防漂移），也可 --manifest 外挂。

失败回退（不阻断 session 注册，见 README）：
  bundle -> per-tool 主源 -> mirrors -> 缓存件 -> 系统 PATH 同 pin 版
  -> 该工具 unavailable、build capability 降级，进程仍 exit 0。
  只有 --require（build claim 门）时缺件 exit 3。
sha256 不符：拒绝使用、隔离 .bad 件、换源重试，永不带病安装。
"""
import argparse, pathlib, hashlib, json, os, platform, shutil, subprocess, sys
import tarfile, tempfile, time, urllib.request

EMBEDDED_MANIFEST = json.loads(r"""{"bundle":{"layout":"tar.gz，内含各工具 artifact 原文件（文件名同 artifact url basename）；bundle sha256 校验后，内层每件仍逐个验 sha256。bundle 失败自动回退 per-tool 直连。","sha256":null,"url":null},"generated":"2026-12-25","install_root_default":"/opt/toolchain","note":"pin + sha256 清单。sha256 全部取自上游官方校验源（见每工具 checksum_source），2026-12-25 本地实取核对；pnpm 无上游 checksums 文件，走 npm registry integrity(sha512) 校验下载件后 pin 其 sha256。bundle 为可选单包分发（公开 release），未发布前 url/sha256 为 null，ensure_toolchain 走 per-tool 上游直连。","schema":1,"tools":[{"archive":{"strip_components":1},"artifacts":{"amd64":{"mirrors":["https://dl.google.com/go/go1.27.5.linux-amd64.tar.gz"],"sha256":"174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91","size":70771336,"url":"https://go.dev/dl/go1.27.5.linux-amd64.tar.gz"},"arm64":{"mirrors":["https://dl.google.com/go/go1.27.5.linux-arm64.tar.gz"],"sha256":"6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb","size":67208130,"url":"https://go.dev/dl/go1.27.5.linux-arm64.tar.gz"}},"bins":{"go":"bin/go","gofmt":"bin/gofmt"},"checksum_source":"https://go.dev/dl/?mode=json（stable 首项，2026-12-25 实取）","name":"go","probe":{"argv":["go","version"],"expect":"go1.27.5"},"version":"1.27.5"},{"archive":{"strip_components":0},"artifacts":{"amd64":{"mirrors":[],"sha256":"0ab7a1d6932a213aed964ce97666c3077fe691c8606413674a8b3e0b9ec4cda0","size":16496784,"url":"https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_x86_64.tar.gz"},"arm64":{"mirrors":[],"sha256":"898c0cff975f898a33e8c4580bdafb0e7c02c7faa33374e946762f97c4ab7110","size":14831376,"url":"https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Linux_arm64.tar.gz"}},"bins":{"crane":"crane","gcrane":"gcrane"},"checksum_source":"github.com/google/go-containerregistry release v0.22.1 checksums.txt（亦为本地 c3-image 实测版、latest）","name":"crane","probe":{"argv":["crane","version"],"expect":"0.22.1"},"version":"v0.22.1"},{"archive":{"strip_components":0},"artifacts":{"amd64":{"mirrors":[],"sha256":"2ef517e70f5a9cfc5479f2ad1e0a81616c1b2353f60104332a59d8a7fffdfac9","size":13809264,"url":"https://github.com/ko-build/ko/releases/download/v0.19.2/ko_0.19.2_Linux_x86_64.tar.gz"},"arm64":{"mirrors":[],"sha256":"fbc3b2cd37ada3938ac6c7ad6e797d36a1c6e70ec5a6eda633536d8e06c83cc4","size":12426260,"url":"https://github.com/ko-build/ko/releases/download/v0.19.2/ko_0.19.2_Linux_arm64.tar.gz"}},"bins":{"ko":"ko"},"checksum_source":"github.com/ko-build/ko release v0.19.2 checksums.txt（latest，2026-12-25 实取）","name":"ko","probe":{"argv":["ko","version"],"expect":"0.19.2"},"version":"v0.19.2"},{"archive":{"strip_components":1},"artifacts":{"amd64":{"mirrors":[],"sha256":"1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd","size":64168271,"url":"https://nodejs.org/dist/v26.15.1/node-v26.15.1-linux-x64.tar.gz"},"arm64":{"mirrors":[],"sha256":"445cbe20f8dd106dabd470c81bcb0f7758684dac81dc2b68dffcb8af6de927b5","size":63387939,"url":"https://nodejs.org/dist/v26.15.1/node-v26.15.1-linux-arm64.tar.gz"}},"bins":{"corepack":"bin/corepack","node":"bin/node","npm":"bin/npm","npx":"bin/npx"},"checksum_source":"https://nodejs.org/dist/v26.15.1/SHASUMS256.txt（LTS Lithium 首项，2026-12-17 发布）","name":"node","probe":{"argv":["node","--version"],"expect":"v26.15.1"},"version":"v26.15.1"},{"archive":{"strip_components":0},"artifacts":{"any":{"mirrors":[],"sha256":"a9b3e7fecaed8b0948da2739d81946ad9b01576b615970eef267e3e7f6432104","size":1315276,"url":"https://registry.npmjs.org/pnpm/-/pnpm-12.30.1.tgz"}},"bins":{"pnpm":{"shim_node":"package/bin/pnpm.mjs"},"pnpx":{"shim_node":"package/bin/pnpx.mjs"}},"checksum_source":"npm registry pnpm@12.30.1 dist.integrity sha512-0JdxXTt7A5M0KP4GdNvOvY/rpz0IoF2eAoATiEa0rv7PVti/gJ/KDNfnNi8o4Wy1/dX82e/9W0QmnamJXUrHqQ== 校验下载件后 pin sha256（arch 无关，靠 toolchain node 运行，与装 pi 同构）","name":"pnpm","probe":{"argv":["pnpm","--version"],"expect":"12.30.1"},"version":"12.30.1"}]}""")

ARCH_MAP = {"x86_64": "amd64", "amd64": "amd64",
            "aarch64": "arm64", "arm64": "arm64"}


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def default_fetcher(url, dest, timeout=120):
    req = urllib.request.Request(url, headers={"User-Agent": "ensure-toolchain/1"})
    with urllib.request.urlopen(req, timeout=timeout) as r, open(dest, "wb") as f:
        shutil.copyfileobj(r, f, 1 << 20)


def probe(argv, expect, timeout=15):
    """跑版本探针，输出含 expect 才算可用。返回 (ok, 首行输出)。"""
    try:
        r = subprocess.run(argv, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, f"{type(e).__name__}: {e}"
    out = (r.stdout or "") + (r.stderr or "")
    first = out.strip().splitlines()[0] if out.strip() else ""
    return (r.returncode == 0 and expect in out), first


def artifact_for(tool, arch):
    arts = tool["artifacts"]
    return arts.get(arch) or arts.get("any")


def _safe_extract(tgz, dest, strip):
    """解 tar.gz 到 dest：拒绝对路径/穿越/设备文件，软链只许指向 dest 内。"""
    dest = os.path.abspath(dest)
    os.makedirs(dest, exist_ok=True)
    with tarfile.open(tgz) as tf:
        for m in tf.getmembers():
            parts = [p for p in m.name.split("/") if p not in ("", ".")]
            if m.name.startswith("/") or ".." in parts:
                raise ValueError(f"unsafe tar member: {m.name!r}")
            parts = parts[strip:]
            if not parts:
                continue
            target = os.path.join(dest, *parts)
            if os.path.commonpath([dest, target]) != dest:
                raise ValueError(f"tar member escapes dest: {m.name!r}")
            if m.isdir():
                os.makedirs(target, exist_ok=True)
            elif m.issym() or m.islnk():
                link = m.linkname
                resolved = os.path.normpath(os.path.join(os.path.dirname(target), link)) \
                    if not os.path.isabs(link) else os.path.normpath(link)
                if os.path.commonpath([dest, resolved]) != dest:
                    raise ValueError(f"link escapes dest: {m.name!r} -> {link!r}")
                os.makedirs(os.path.dirname(target), exist_ok=True)
                if os.path.lexists(target):
                    os.unlink(target)
                os.symlink(link, target)
            elif m.isfile():
                os.makedirs(os.path.dirname(target), exist_ok=True)
                src = tf.extractfile(m)
                with open(target, "wb") as f:
                    shutil.copyfileobj(src, f)
                os.chmod(target, m.mode & 0o777)
            else:
                raise ValueError(f"unsupported tar member type: {m.name!r}")


def _quarantine(path):
    bad = f"{path}.bad-{os.getpid()}-{int(time.time())}"
    try:
        os.replace(path, bad)
    except OSError:
        pass
    return bad


def _fetch_verified(urls, sha, cache_path, fetcher, retries, reasons, label):
    """按 urls 顺序下载到 cache_path 并验 sha；缓存命中先验后用。"""
    if os.path.exists(cache_path):
        if sha256_file(cache_path) == sha:
            return "cache"
        reasons.append(f"{label}: cache sha mismatch, quarantined")
        _quarantine(cache_path)
    os.makedirs(os.path.dirname(cache_path), exist_ok=True)
    for url in urls:
        for attempt in range(retries):
            part = f"{cache_path}.part-{os.getpid()}"
            try:
                fetcher(url, part)
            except Exception as e:  # 网络层失败：换源/重试，不杀 bootstrap
                reasons.append(f"{label}: fetch {url} attempt{attempt} {type(e).__name__}: {e}")
                if os.path.exists(part):
                    os.unlink(part)
                continue
            if sha256_file(part) != sha:
                reasons.append(f"{label}: sha256 mismatch from {url}, quarantined")
                _quarantine(part)
                continue
            os.replace(part, cache_path)
            return url
    return None


def _fetch_bundle(manifest, cache_dir, fetcher, retries, reasons):
    """可选单包：验 bundle sha 后把内层 artifact 原文件落进缓存。
    任何失败只记 reason 并回退 per-tool 直连。返回落缓存的文件名集合。"""
    bundle = manifest.get("bundle") or {}
    if not bundle.get("url") or not bundle.get("sha256"):
        return set()
    cache_path = os.path.join(cache_dir, os.path.basename(bundle["url"]))
    got = _fetch_verified([bundle["url"]], bundle["sha256"], cache_path,
                          fetcher, retries, reasons, "bundle")
    if not got:
        reasons.append("bundle: unavailable, fall back to per-tool direct")
        return set()
    landed = set()
    try:
        with tarfile.open(cache_path) as tf:
            for m in tf.getmembers():
                base = os.path.basename(m.name)
                if not m.isfile() or not base or ".." in m.name.split("/"):
                    continue
                dest = os.path.join(cache_dir, base)
                if dest == cache_path:
                    continue
                with tf.extractfile(m) as src, open(dest + ".part", "wb") as f:
                    shutil.copyfileobj(src, f)
                os.replace(dest + ".part", dest)
                landed.add(base)
    except Exception as e:
        reasons.append(f"bundle: extract failed {type(e).__name__}: {e}")
    return landed


def _link_bins(root, tool, dest, node_bin):
    """bin 软链/shim 到 <root>/bin。shim_node 用 toolchain node 跑 .mjs（pnpm）。"""
    bindir = os.path.join(root, "bin")
    os.makedirs(bindir, exist_ok=True)
    paths = {}
    for link, spec in tool["bins"].items():
        target = os.path.join(bindir, link)
        if isinstance(spec, dict) and "shim_node" in spec:
            script = os.path.join(dest, spec["shim_node"])
            body = f'#!/bin/sh\nexec "{node_bin}" "{script}" "$@"\n'
            tmp = target + f".tmp-{os.getpid()}"
            with open(tmp, "w") as f:
                f.write(body)
            os.chmod(tmp, 0o755)
            os.replace(tmp, target)
        else:
            src = os.path.join(dest, spec)
            if os.path.lexists(target):
                os.unlink(target)
            os.symlink(src, target)
        paths[link] = target
    return paths


def ensure_toolchain(manifest=None, root="/opt/toolchain", cache_dir=None,
                     arch=None, fetcher=None, retries=2, only=None,
                     min_free_bytes=None, system_path=None):
    """幂等装齐工具链，返回 capability dict（注册载荷 build 字段同形）。

    ready=True 当且仅当全部工具探针过 pin 版。单工具失败只降级该工具。
    """
    manifest = manifest or EMBEDDED_MANIFEST
    fetcher = fetcher or default_fetcher
    cache_dir = cache_dir or os.path.join(root, ".cache")
    arch = ARCH_MAP.get(arch or platform.machine(), arch or platform.machine())
    reasons, tools_out = [], {}
    os.makedirs(root, exist_ok=True)
    os.makedirs(cache_dir, exist_ok=True)

    # 单写者锁：cell 重跑/并发 bootstrap 不互踩（无 fcntl 平台跳过）。
    lock_f = None
    try:
        import fcntl
        lock_f = open(os.path.join(root, ".lock"), "w")
        fcntl.flock(lock_f, fcntl.LOCK_EX)
    except (ImportError, OSError):
        lock_f = None

    try:
        wanted = [t for t in manifest["tools"] if not only or t["name"] in only]

        # 磁盘 preflight：只降级不杀 bootstrap（okx_disk_preflight 教训）。
        need = min_free_bytes
        if need is None:
            total = sum((artifact_for(t, arch) or {}).get("size", 0) for t in wanted)
            need = total * 3  # 缓存件 + 解包 + staging 三份
        pending = [t for t in wanted
                   if not os.path.exists(os.path.join(
                       root, f"{t['name']}-{t['version']}", ".toolchain-installed.json"))]
        if pending:
            free = shutil.disk_usage(root).free
            if free < need:
                reasons.append(f"disk preflight: free={free} < need={need}, degraded")
                for t in wanted:
                    tools_out[t["name"]] = {"version": t["version"], "ready": False,
                                            "source": None, "path": None}
                return _result(manifest, arch, root, tools_out, reasons)

        _fetch_bundle(manifest, cache_dir, fetcher, retries, reasons)

        # node 先装：pnpm shim 依赖它（清单序 node 在 pnpm 前，此处再保序）。
        wanted.sort(key=lambda t: 0 if t["name"] == "node" else 1)
        node_bin = os.path.join(root, "bin", "node")
        for tool in wanted:
            name, ver = tool["name"], tool["version"]
            dest = os.path.join(root, f"{name}-{ver}")
            marker = os.path.join(dest, ".toolchain-installed.json")
            art = artifact_for(tool, arch)
            entry = {"version": ver, "ready": False, "source": None, "path": None}
            tools_out[name] = entry
            if art is None:
                reasons.append(f"{name}: no artifact for arch={arch}")
                continue
            probe_argv = [os.path.join(root, "bin", tool["probe"]["argv"][0])] \
                + tool["probe"]["argv"][1:]

            # 幂等：marker 对版 + 探针过 -> 零下载。
            if os.path.exists(marker):
                try:
                    with open(marker) as mf:
                        m = json.load(mf)
                except (OSError, ValueError):
                    m = {}
                if m.get("sha256") == art["sha256"] and m.get("version") == ver:
                    _link_bins(root, tool, dest, node_bin)
                    ok, line = probe(probe_argv, tool["probe"]["expect"])
                    if ok:
                        entry.update(ready=True, source="installed",
                                     path=probe_argv[0], probe=line)
                        continue
                    reasons.append(f"{name}: installed probe failed ({line}), reinstall")

            cache_path = os.path.join(cache_dir, os.path.basename(art["url"]))
            urls = [art["url"]] + list(art.get("mirrors") or [])
            got = _fetch_verified(urls, art["sha256"], cache_path,
                                  fetcher, retries, reasons, name)
            if got:
                staging = tempfile.mkdtemp(prefix=f".{name}-staging-", dir=root)
                try:
                    _safe_extract(cache_path, staging,
                                  tool.get("archive", {}).get("strip_components", 0))
                    with open(os.path.join(staging, ".toolchain-installed.json"), "w") as f:
                        json.dump({"tool": name, "version": ver, "arch": arch,
                                   "sha256": art["sha256"], "source": got}, f)
                    if os.path.isdir(dest):
                        shutil.rmtree(dest)
                    os.replace(staging, dest)  # 原子换入，半成品永不露面
                except Exception as e:
                    shutil.rmtree(staging, ignore_errors=True)
                    reasons.append(f"{name}: extract failed {type(e).__name__}: {e}")
                    got = None
            if got:
                _link_bins(root, tool, dest, node_bin)
                ok, line = probe(probe_argv, tool["probe"]["expect"])
                if ok:
                    entry.update(ready=True, source=got, path=probe_argv[0], probe=line)
                    continue
                reasons.append(f"{name}: probe failed after install ({line})")

            # 回退：系统 PATH 上恰为 pin 版才认（版本不符不冒充）。
            sys_bin = shutil.which(name, path=system_path)
            if sys_bin:
                argv = [sys_bin] + tool["probe"]["argv"][1:]
                ok, line = probe(argv, tool["probe"]["expect"])
                if ok:
                    entry.update(ready=True, source="system", path=sys_bin, probe=line)
                    reasons.append(f"{name}: fell back to system {sys_bin}")
                    continue
            reasons.append(f"{name}: unavailable (build capability degraded)")
        return _result(manifest, arch, root, tools_out, reasons)
    finally:
        if lock_f:
            lock_f.close()


def _result(manifest, arch, root, tools_out, reasons):
    ready = bool(tools_out) and all(t["ready"] for t in tools_out.values())
    return {"ready": ready, "arch": arch, "root": root,
            "bin": os.path.join(root, "bin"),
            "tools": tools_out, "degraded_reasons": reasons}


def main(argv=None):
    ap = argparse.ArgumentParser(description="ensure build toolchain (pin+sha256)")
    ap.add_argument("--manifest", help="toolchain.json 路径（缺省内嵌清单）")
    ap.add_argument("--root", default="/opt/toolchain")
    ap.add_argument("--cache-dir")
    ap.add_argument("--only", help="逗号分隔工具名子集")
    ap.add_argument("--require", action="store_true",
                    help="build claim 门：缺件 exit 3（缺省降级 exit 0 不阻断注册）")
    ap.add_argument("--print-env", action="store_true",
                    help="额外输出 build job 环境（PATH/GOROOT），供 eval")
    a = ap.parse_args(argv)
    manifest = json.loads(pathlib.Path(a.manifest).read_text()) if a.manifest else None
    result = ensure_toolchain(
        manifest=manifest, root=a.root, cache_dir=a.cache_dir,
        only=a.only.split(",") if a.only else None)
    print(json.dumps(result, ensure_ascii=False, indent=1))
    if a.print_env:
        go = result["tools"].get("go", {})
        print(f'export PATH="{result["bin"]}:$PATH"')
        if go.get("ready") and go.get("source") != "system":
            print(f'export GOROOT="{os.path.join(a.root, "go-" + go["version"])}"')
        print('export GOTOOLCHAIN=local GOFLAGS=-mod=mod')
    if a.require and not result["ready"]:
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
