"""把 Pine 社区库（``import author/name/version``）落到本地，喂给 PineTS。

为什么需要
----------
G1 的失败桶里最大的一类是 ``needs_lib``：脚本 ``import wbburgin/utils/2``，
PineTS 没有 resolver 就直接放弃。而 TradingView 的库脚本本身就是公开源码，
我们的爬虫链路（suggest API → pine-facade）已经能拿到，于是自己拼一个
``FileImportResolver`` 的目录树：::

    data/pine_libs/<author>/<name>/<version>.pine

注意
----
* 只按**当前版本**落盘。策略若引用旧版（``/2`` 而库已到 ``/7``），我们会
  在缺失时用最新版兜底，并在结果的 ``shims`` 里标注 —— 语义可能有偏差，
  所以 G2（与 TradingView Strategy Tester 逐笔对账）必须再做一次。
* ``TradingView/ta/...`` 这类 TV 官方库不在社区库索引里，直接跳过。
"""

from __future__ import annotations

import json
import os
import re
import time

import httpx

from tvscrape import source as tvsource

SUGGEST = "https://www.tradingview.com/pubscripts-suggest-json/"

_IMPORT_RE = re.compile(r"^\s*import\s+([A-Za-z0-9_]+)/([A-Za-z0-9_]+)/(\d+)", re.M)


def scan_imports(code: str) -> list[tuple[str, str, int]]:
    """抽出源码里的全部库 import，返回 [(author, name, version), ...]。"""
    return [(m.group(1), m.group(2), int(m.group(3))) for m in _IMPORT_RE.finditer(code)]


def collect_imports(pine_paths: list[str]) -> dict[str, list[str]]:
    """目录级扫描：{author/name/version: [用到它的脚本, ...]}"""
    need: dict[str, list[str]] = {}
    for path in pine_paths:
        try:
            with open(path, encoding="utf-8", errors="replace") as fh:
                code = fh.read()
        except OSError:
            continue
        for author, name, ver in scan_imports(code):
            need.setdefault(f"{author}/{name}/{ver}", []).append(path)
    return need


def lib_root(data_dir: str = "data") -> str:
    d = os.path.join(data_dir, "pine_libs")
    os.makedirs(d, exist_ok=True)
    return d


def _lib_path(data_dir: str, author: str, name: str, version: int) -> str:
    return os.path.join(lib_root(data_dir), author, name, f"{version}.pine")


def ensure_libs(data_dir: str, imports: list[str], rate: float = 2.0,
                verbose: bool = True) -> dict[str, str]:
    """为 ``["wbburgin/utils/2", ...]`` 准备本地库文件。

    返回 {import_path: "ok" | "missing" | "builtin" | "fallback:<v>"}。
    """
    out: dict[str, str] = {}
    client = httpx.Client(timeout=30.0, follow_redirects=True,
                          headers={"User-Agent": "tvscrape-validate/0.1",
                                   "Referer": "https://www.tradingview.com/"})
    gap = 1.0 / max(rate, 0.1)
    last = 0.0
    try:
        for imp in imports:
            author, name, ver = imp.split("/")
            ver = int(ver)
            if author == "TradingView":
                out[imp] = "builtin"
                continue
            dest = _lib_path(data_dir, author, name, ver)
            if os.path.exists(dest) and os.path.getsize(dest) > 0:
                out[imp] = "ok"
                continue
            # 已有其它版本 → 兜底（不改文件名，让 import 能命中）
            for alt in _existing_versions(data_dir, author, name):
                _copy_as(data_dir, author, name, alt, ver)
                out[imp] = f"fallback:{alt}"
                if verbose:
                    print(f"  库 {imp}: 用 v{alt} 兜底")
                break
            else:
                wait = gap - (time.time() - last)
                if wait > 0:
                    time.sleep(wait)
                last = time.time()
                meta = _lookup(client, author, name)
                if not meta:
                    out[imp] = "missing"
                    if verbose:
                        print(f"  库 {imp}: 索引里没找到")
                    continue
                sid, fetched_ver = meta["part"], int(meta["version"])
                body = _fetch_source(client, sid, fetched_ver)
                if not body:
                    out[imp] = "missing"
                    if verbose:
                        print(f"  库 {imp}: 源码 401/404")
                    continue
                _write(dest, body)
                if fetched_ver != ver:
                    out[imp] = f"fallback:{fetched_ver}"
                    if verbose:
                        print(f"  库 {imp}: 索引只到 v{fetched_ver}，兜底")
                else:
                    out[imp] = "ok"
                    if verbose:
                        print(f"  库 {imp}: 落盘 {len(body)} 字节")
    finally:
        client.close()
    return out


def _existing_versions(data_dir: str, author: str, name: str) -> list[int]:
    d = os.path.join(lib_root(data_dir), author, name)
    if not os.path.isdir(d):
        return []
    out = []
    for f in os.listdir(d):
        if f.endswith(".pine") and f[:-5].isdigit():
            out.append(int(f[:-5]))
    return sorted(out)


def _copy_as(data_dir: str, author: str, name: str, src_v: int, dst_v: int) -> None:
    src = _lib_path(data_dir, author, name, src_v)
    dst = _lib_path(data_dir, author, name, dst_v)
    with open(src, encoding="utf-8", errors="replace") as fh:
        body = fh.read()
    _write(dst, body)


def _write(path: str, body: str) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(body)


def _lookup(client: httpx.Client, author: str, name: str) -> dict | None:
    """在 TV 的脚本搜索里按「库名」找，再用作者名核实。"""
    try:
        r = client.get(SUGGEST, params={"search": name})
        r.raise_for_status()
        results = r.json().get("results") or []
    except Exception:
        return None
    exact = [x for x in results
             if (x.get("shortTitle") or x.get("scriptName") or "").lower() == name.lower()]
    mine = [x for x in exact if (x.get("author") or {}).get("username", "").lower() == author.lower()]
    pick = (mine or exact or [None])[0]
    if not pick:
        return None
    return {"part": pick["scriptIdPart"].replace("PUB;", ""), "version": pick.get("version", 1),
            "name": pick.get("scriptName"), "author": (pick.get("author") or {}).get("username")}


def _fetch_source(client: httpx.Client, part: str, version: int) -> str:
    """pine-facade 返回的是 JSON（source 在字段里），不是裸 Pine 文本。"""
    url = (f"https://pine-facade.tradingview.com/pine-facade/get/"
           f"PUB%3B{part}/{version}/")
    try:
        r = client.get(url)
        if r.status_code != 200:
            return ""
        try:
            return r.json().get("source") or ""
        except ValueError:
            return r.text
    except Exception:
        return ""


def lib_report(res: dict[str, str]) -> str:
    okk = sum(1 for v in res.values() if v == "ok" or v.startswith("fallback"))
    return (f"库解析：{okk}/{len(res)} 可用"
            f"（builtin {sum(1 for v in res.values() if v == 'builtin')}，"
            f"兜底 {sum(1 for v in res.values() if v.startswith('fallback'))}，"
            f"缺 {sum(1 for v in res.values() if v == 'missing')}）")


if __name__ == "__main__":  # 手工调试：python -m validate.libs
    import sys

    paths = sys.argv[1:]
    need = collect_imports(paths)
    print(json.dumps({k: len(v) for k, v in sorted(need.items())}, indent=1, ensure_ascii=False))
    print(lib_report(ensure_libs("data", list(need))))
