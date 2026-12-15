#!/usr/bin/env python3
"""OKX 大仓磁盘卫生三件套（2026-12-10 租约磁盘写满根治，branch-only）。

背景：此前每个 okx lane 各自 ``git clone`` 一份完整大仓：``data/market``
14567 个文件（约 11.4 GB）是 git 跟踪的**工作树**文件，object DB 里另有
约 11 GB pack；三份克隆 = 同一份数据三份物理副本。仅做 sparse checkout
不省 object，仅做共享 object 不省工作树。

本模块给出三件套（均可单独调用，CLI 见文件末尾）：

1. 共享只读参考：``prepare_shared()`` 在租约级路径 ``/work/ref/okx.git``
   建 bare mirror（本地 clone，objects 走硬链接/共享，字节不翻倍）；
   ``/work/ref/okx-data/market`` 用硬链接保存唯一一份数据工作树。
   ``clone_lane()`` 用 ``git clone --shared`` 指向 mirror（objects 走
   alternates，零 object 增量），sparse checkout 排除 ``data/market``，
   再把该目录里的文件硬链接到共享只读数据（工作树路径与 git 索引完全一致，
   git status 干净，物理字节不复制）。lane 得到隔离可写工作区，
   但 objects 与 data/market 全租约只有一份。
2. 启动前磁盘检查：``check_free_space()``（默认 <20 GiB 即 BLOCKED），
   只在 OKX lane 的派发入口 ``clone_lane()`` 第一步调用；bootstrap **不再**
   内嵌同阈值预检（2026-12-11 #43：门放错层，非 OKX 租约被 /work 余量整条拒掉）。
   因此非 OKX lane 不经过这里，不会因 /work 大小被拒；OKX lane 阈值不变。
3. 结束清理：``finish_lane()`` / ``sweep()`` 只删本模块在
   ``/work/.okx-lanes/`` 下登记且带 marker 的隔离 clone；
   常驻 ``/work/<repo>``、``/work/ref`` 与凭据目录永不触碰。
   bootstrap 每次启动时回收一次；**租约生命期内**由
   ``maintenance_sweep()`` / ``maintenance_code()`` 接入控制面 monitor
   周期维护（默认 60s），并在 /work 可用 <25 GiB 时当轮立即触发压力回收。
   未登记且无 marker 的 ``/work/okx-merge-*`` 只报告、绝不删除。

4. lane 取码：所有 OKX lane 必须调 ``clone_lane()``（CLI: ``clone``），
   结束调 ``finish_lane()``；``lane_instructions()`` 给出可直接贴进任务书的
   最小用法。禁止 lane 自己手写 ``git clone ... /work/okx-merge-*``。

不依赖第三方包；可在租约上直接 ``python3 harness/okx_hygiene.py --help``。
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable

DEFAULT_REPO = "okx"
DEFAULT_REF_ROOT = "/work/ref"
DEFAULT_LANE_ROOT = "/work/.okx-lanes"
DEFAULT_ORIGIN = "https://github.com/stickland1101/okx.git"
DEFAULT_MIN_FREE_GIB = 20.0
#: 周期维护里的磁盘压力线：低于它当轮立即跑一次 sweep（告警 + 回收已过期登记 clone）。
#: 与 clone_lane 的 20 GiB 启动闸门是两个不同语义：门拦新 lane，压力线催回收。
DEFAULT_PRESSURE_FREE_GIB = 25.0
DEFAULT_TTL_S = 6 * 3600
#: 未登记全量克隆的报告前缀（只报告，不删）。
LEGACY_CLONE_PREFIX = "okx-merge-"
SWEEP_MARKER = "__BRIDGE_OKX_SWEEP__"
SWEEP_LOG = "OKX-LANE-SWEEP"
PRESSURE_LOG = "OKX-DISK-PRESSURE"
UNREGISTERED_LOG = "OKX-LANE-UNREGISTERED"
#: 老 lane 的全量克隆目录（只读数据来源，不删、不改）。
LEGACY_DATA_SOURCES = (
    "/work/okx-btmerge-20261210",
    "/work/okx-full-baseline-20261210",
    "/work/okx-p1query-merge",
    "/work/okx",
)
MARKER_NAME = ".okx-lane-hygiene.json"
REGISTRY_NAME = "okx-lane-registry.json"

Runner = Callable[..., subprocess.CompletedProcess[str]]


class DiskSpaceBlocked(RuntimeError):
    """剩余空间低于阈值；调用方应以 BLOCKED 终止 lane，不得继续 clone。"""


def _run(cmd: list[str], runner: Runner | None = None) -> subprocess.CompletedProcess[str]:
    fn = runner or subprocess.run
    proc = fn(cmd, text=True, capture_output=True)
    if proc.returncode != 0:
        raise RuntimeError(
            "command failed rc=%s: %s\n%s"
            % (proc.returncode, " ".join(cmd), (proc.stderr or proc.stdout or "")[-2000:])
        )
    return proc


def free_gib(path: str | Path = "/work") -> float:
    """``path`` 所在文件系统的可用 GiB。"""
    return shutil.disk_usage(str(path)).free / (1024**3)


def check_free_space(
    path: str | Path = "/work",
    min_free_gib: float = DEFAULT_MIN_FREE_GIB,
    usage_fn: Callable[[str], Any] | None = None,
) -> dict[str, Any]:
    """启动前磁盘闸门；不足抛 ``DiskSpaceBlocked``（消息含 BLOCKED）。

    ``usage_fn`` 可注入（测试用假值），签名与 ``shutil.disk_usage`` 一致。
    """
    usage = usage_fn or shutil.disk_usage
    free = float(usage(str(path)).free) / (1024**3)
    state = {
        "path": str(path),
        "free_gib": round(free, 3),
        "min_free_gib": float(min_free_gib),
        "ok": free >= float(min_free_gib),
    }
    if not state["ok"]:
        raise DiskSpaceBlocked(
            "BLOCKED: %s 可用 %.2f GiB < %.2f GiB（OKX lane 启动前磁盘闸门）"
            % (path, free, min_free_gib)
        )
    return state


def _registry_path(ref_root: str | Path = DEFAULT_REF_ROOT) -> Path:
    return Path(ref_root) / REGISTRY_NAME


def _load_registry(ref_root: str | Path = DEFAULT_REF_ROOT) -> dict[str, Any]:
    path = _registry_path(ref_root)
    try:
        doc = json.loads(path.read_text())
    except (OSError, ValueError):
        return {"version": 1, "lanes": {}}
    if not isinstance(doc, dict) or not isinstance(doc.get("lanes"), dict):
        return {"version": 1, "lanes": {}}
    return doc


def _save_registry(doc: dict[str, Any], ref_root: str | Path = DEFAULT_REF_ROOT) -> None:
    path = _registry_path(ref_root)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2, sort_keys=True))
    os.replace(tmp, path)


def _safe_lane_dir(path: str | Path, lane_root: str | Path = DEFAULT_LANE_ROOT) -> Path:
    """只接受 lane 根下的直接子目录；拒绝 ``..``、符号链接目录与常驻仓库。"""
    root = Path(lane_root).resolve()
    dest = Path(path).resolve()
    if dest == root or root not in dest.parents or len(dest.relative_to(root).parts) != 1:
        raise ValueError("lane 目录必须在 %s 的直接子层：%s" % (root, dest))
    return dest


def _free_value(
    path: str | Path = "/work", usage_fn: Callable[[str], Any] | None = None
) -> float:
    """可用 GiB；``usage_fn`` 注入与 ``check_free_space`` 同款。"""
    usage = usage_fn or shutil.disk_usage
    return float(usage(str(path)).free) / (1024**3)


def _unregistered_clones(
    work_root: str | Path = "/work",
    *,
    ref_root: str | Path = DEFAULT_REF_ROOT,
    lane_root: str | Path = DEFAULT_LANE_ROOT,
) -> list[str]:
    """报告 /work 下无 marker、未登记的 OKX 全量克隆目录（只读，绝不删）。

    典型目标是历史任务书留下的 ``/work/okx-merge-*``。常驻数据仓
    （``LEGACY_DATA_SOURCES``）、共享 ref、登记目录与带 marker 的目录都跳过。
    """
    work = Path(work_root)
    if not work.is_dir():
        return []
    try:
        lane = Path(lane_root).resolve()
    except OSError:
        lane = Path(lane_root)
    known = {str(Path(p).resolve()) for p in LEGACY_DATA_SOURCES}
    registered_dest = set()
    for entry in _load_registry(ref_root)["lanes"].values():
        if isinstance(entry, dict) and entry.get("dest"):
            registered_dest.add(str(Path(str(entry["dest"])).resolve()))
    found: list[str] = []
    candidates = set(work.glob(LEGACY_CLONE_PREFIX + "*"))
    candidates.update(p for p in work.glob("okx-*") if (p / ".git").exists())
    for p in sorted(candidates, key=lambda q: str(q)):
        if not p.is_dir() or p.is_symlink():
            continue
        try:
            rp = p.resolve()
        except OSError:
            continue
        if str(rp) in known or str(rp) in registered_dest:
            continue
        if rp == lane or lane in rp.parents:
            continue
        if (p / ".git" / MARKER_NAME).is_file():
            continue
        found.append(str(p))
    return found


def prepare_shared(
    repo: str = DEFAULT_REPO,
    ref_root: str | Path = DEFAULT_REF_ROOT,
    *,
    mirror_src: str | Path = "",
    data_src: str | Path = "",
    runner: Runner | None = None,
) -> dict[str, Any]:
    """建租约级只读 mirror 与唯一一份 data/market 硬链接副本（幂等）。

    ``mirror_src`` 默认依次尝试已有的 okx 全量克隆；``data_src`` 默认取
    ``<mirror_src>/data/market``。硬链接只在同文件系统生效（``/work`` 单一
    overlay）；跨设备时 ``cp -al`` 会失败，本函数抛错，不静默退回复制。
    """
    ref = Path(ref_root)
    ref.mkdir(parents=True, exist_ok=True)
    mirror = ref / (repo + ".git")
    data_root = ref / (repo + "-data")
    data = data_root / "market"

    src = Path(mirror_src) if mirror_src else None
    mirror_missing = not (mirror / "HEAD").exists()
    data_missing = not data.is_dir()
    # 只在确实需要建 mirror/data 时才要求源仓：mirror 与 data 都已存在时
    # 本函数是纯幂等返回（此前会因源仓不可达而先报错，违背“幂等”契约）。
    if src is None and (mirror_missing or data_missing):
        for cand in LEGACY_DATA_SOURCES:
            if (Path(cand) / ".git").exists():
                src = Path(cand)
                break
    if src is not None and not (src / ".git").exists():
        src = None
    if mirror_missing and src is None:
        raise RuntimeError("找不到可用的 %s 源仓库（只读复核用）" % repo)

    if mirror_missing:
        _run(["git", "clone", "--bare", "--local", str(src), str(mirror)], runner)
    if not (mirror / "HEAD").exists():
        raise RuntimeError("bare mirror 未生成：%s" % mirror)

    if data_missing:
        source_data = Path(data_src) if data_src else (
            src / "data" / "market" if src is not None else None
        )
        if source_data is None or not source_data.is_dir():
            raise RuntimeError("共享 data/market 源不存在：%s" % source_data)
        data_root.mkdir(parents=True, exist_ok=True)
        _run(["cp", "-al", str(source_data) + "/.", str(data) + "/"], runner)
    if not data.is_dir():
        raise RuntimeError("共享 data/market 未生成：%s" % data)

    # 只读是约定 + 权限双保险：lane 代码只读取，不写这两个路径。
    for p in (mirror, data):
        try:
            p.chmod(0o555)
        except OSError:
            pass
    return {
        "mirror": str(mirror),
        "shared_data": str(data),
        "source_repo": str(src) if src is not None else "",
        "source_data": str(data_src) if data_src else (
            str(src / "data" / "market") if src is not None else ""
        ),
    }


def clone_lane(
    repo: str = DEFAULT_REPO,
    lane_id: str = "",
    dest: str | Path = "",
    *,
    ref_root: str | Path = DEFAULT_REF_ROOT,
    lane_root: str | Path = DEFAULT_LANE_ROOT,
    origin: str = DEFAULT_ORIGIN,
    branch: str = "",
    min_free_gib: float = DEFAULT_MIN_FREE_GIB,
    ttl_s: float = DEFAULT_TTL_S,
    lease_id: str = "",
    runner: Runner | None = None,
    usage_fn: Callable[[str], Any] | None = None,
    now_fn: Callable[[], float] = time.time,
    prepare: bool = True,
) -> dict[str, Any]:
    """一次新 lane clone：先查磁盘，再共享 objects + sparse checkout + 共享数据。

    磁盘闸门只在这里（OKX lane 派发层）执行，是 20 GiB /work 门的唯一落点；
    租约 bootstrap 不再检查 /work，非 OKX lane 不会被误拒。

    返回 ``free_before_gib`` / ``free_after_gib`` 供实测增量占用。
    """
    if not lane_id:
        raise ValueError("lane_id 必填（用于隔离目录与登记清理）")
    preflight = check_free_space("/work", min_free_gib, usage_fn)
    shared = prepare_shared(repo, ref_root, runner=runner) if prepare else {
        "mirror": str(Path(ref_root) / (repo + ".git")),
        "shared_data": str(Path(ref_root) / (repo + "-data") / "market"),
    }
    target = Path(dest) if dest else Path(lane_root) / ("%s-%s" % (repo, lane_id))
    target = _safe_lane_dir(target, lane_root)
    if target.exists():
        raise RuntimeError("lane 目录已存在，拒绝覆盖：%s" % target)
    target.parent.mkdir(parents=True, exist_ok=True)

    # --shared：objects 走 alternates 指向只读 mirror，lane 内零 pack 副本。
    cmd = ["git", "clone", "--no-checkout", "--shared", shared["mirror"], str(target)]
    _run(cmd, runner)
    # 非 cone 模式：保留所有顶层路径，只排除 data/market（cone 无法表达“父目录
    # 保留、单个子目录排除”）。**必须在 checkout 之前设置**，否则大仓首检
    # 仍会把 11G data/market 写进 lane 工作树。skip-worktree 只影响工作树，
    # 不改变 git 索引与提交语义。
    _run(
        ["git", "-C", str(target), "sparse-checkout", "set", "--no-cone",
         "/*", "!/data/market/"],
        runner,
    )
    if branch:
        _run(["git", "-C", str(target), "checkout", "-B", lane_id, branch], runner)
    else:
        _run(["git", "-C", str(target), "checkout", "-f", "HEAD"], runner)
    # checkout 会重置 skip-worktree 位；再 set 一次同一组 pattern 才真正把
    # data/market 标成 S（实测 reapply 对 clone --no-checkout 流程无效），
    # 否则 git status 会把共享目录里的文件全报成 D。
    _run(
        ["git", "-C", str(target), "sparse-checkout", "set", "--no-cone",
         "/*", "!/data/market/"],
        runner,
    )
    _run(["git", "-C", str(target), "remote", "set-url", "origin", origin], runner)

    data_dir = target / "data" / "market"
    if data_dir.exists():
        # sparse 排除后此路径不应有工作树文件；有则说明 sparse 没生效。
        raise RuntimeError("sparse checkout 未排除 data/market，拒绝覆盖：%s" % data_dir)
    data_dir.mkdir(parents=True, exist_ok=True)
    # 硬链接而非目录符号链接：git 对目录 symlink 会清掉 data/market 的
    # skip-worktree 位并把 14567 个文件报成 D（实测）；硬链接文件与索引
    # 类型一致、status 干净，且与共享副本共用 inode（物理副本仍只有一份）。
    _run(["cp", "-al", shared["shared_data"] + "/.", str(data_dir) + "/"], runner)

    marker = {
        "kind": "okx-lane-hygiene",
        "repo": repo,
        "lane_id": lane_id,
        "lease_id": lease_id,
        "created_at": now_fn(),
        "ttl_s": ttl_s,
        "dest": str(target),
        "mirror": shared["mirror"],
        "shared_data": shared["shared_data"],
        "origin": origin,
    }
    # marker 放在 .git 内（不进工作树），lane 的 git status 保持干净。
    (target / ".git" / MARKER_NAME).write_text(
        json.dumps(marker, ensure_ascii=False, indent=2)
    )
    registry = _load_registry(ref_root)
    registry["lanes"][lane_id] = marker
    _save_registry(registry, ref_root)

    return {
        "lane_id": lane_id,
        "dest": str(target),
        "mirror": shared["mirror"],
        "shared_data": shared["shared_data"],
        "preflight": preflight,
        "free_before_gib": round(preflight["free_gib"], 3),
        "free_after_gib": round(free_gib("/work") if usage_fn is None else
                                float(usage_fn("/work").free) / (1024**3), 3),
    }


def finish_lane(
    lane_id: str,
    *,
    ref_root: str | Path = DEFAULT_REF_ROOT,
    lane_root: str | Path = DEFAULT_LANE_ROOT,
    now_fn: Callable[[], float] = time.time,
) -> dict[str, Any]:
    """lane 结束钩子：只删自己登记且带 marker 的隔离 clone。"""
    registry = _load_registry(ref_root)
    entry = registry["lanes"].get(lane_id)
    if not isinstance(entry, dict):
        return {"lane_id": lane_id, "removed": False, "reason": "not-registered"}
    dest = _safe_lane_dir(entry.get("dest", ""), lane_root)
    marker_path = dest / ".git" / MARKER_NAME
    try:
        marker = json.loads(marker_path.read_text())
    except (OSError, ValueError):
        return {"lane_id": lane_id, "removed": False, "reason": "marker-missing"}
    if marker.get("lane_id") != lane_id or marker.get("dest") != str(dest):
        return {"lane_id": lane_id, "removed": False, "reason": "marker-mismatch"}
    shutil.rmtree(dest)
    registry["lanes"].pop(lane_id, None)
    _save_registry(registry, ref_root)
    return {"lane_id": lane_id, "removed": True, "dest": str(dest), "at": now_fn()}


def sweep(
    *,
    ref_root: str | Path = DEFAULT_REF_ROOT,
    lane_root: str | Path = DEFAULT_LANE_ROOT,
    lease_id: str = "",
    max_age_s: float = DEFAULT_TTL_S,
    now_fn: Callable[[], float] = time.time,
    trigger: str = "manual",
) -> dict[str, Any]:
    """回收过期登记 lane（周期/压力/bootstrap 都走这里）。

    ``lease_id`` 只在**租约已结束时**显式传入以清掉该租约遗留；周期维护
    绝不传它，否则会把同一租约正在跑的 lane 一起删掉。
    """
    now = now_fn()
    registry = _load_registry(ref_root)
    removed: list[str] = []
    kept: list[str] = []
    for lane_id, entry in list(registry["lanes"].items()):
        if not isinstance(entry, dict):
            kept.append(lane_id)
            continue
        age = now - float(entry.get("created_at", now))
        expired = age >= max_age_s or float(entry.get("ttl_s", max_age_s)) <= age
        mine = bool(lease_id) and entry.get("lease_id") == lease_id
        if not (expired or mine):
            kept.append(lane_id)
            continue
        res = finish_lane(lane_id, ref_root=ref_root, lane_root=lane_root, now_fn=now_fn)
        (removed if res["removed"] else kept).append(lane_id)
    return {"removed": removed, "kept": kept, "now": now, "trigger": trigger}


def maintenance_sweep(
    *,
    ref_root: str | Path = DEFAULT_REF_ROOT,
    lane_root: str | Path = DEFAULT_LANE_ROOT,
    work_root: str | Path = "/work",
    pressure_free_gib: float = DEFAULT_PRESSURE_FREE_GIB,
    max_age_s: float = DEFAULT_TTL_S,
    usage_fn: Callable[[str], Any] | None = None,
    now_fn: Callable[[], float] = time.time,
    log_fn: Callable[[str], None] | None = print,
) -> dict[str, Any]:
    """租约生命期内的周期/压力维护钩子；内部只调既有 ``sweep()``。

    - 每轮读 /work 可用：低于 ``pressure_free_gib`` 记告警并立即 sweep；
      否则也 sweep（周期回收），两者都只删登记且带 marker 的过期 clone。
    - 返回给调用方的报告含回收数、释放 GiB、剩余 GiB、未登记目录清单。
    - ``log_fn=None`` 可静默（CLI 用）；默认 print，便于 kernel cell 回传。
    """
    free_before = round(_free_value(work_root, usage_fn), 3)
    pressure = free_before < float(pressure_free_gib)
    trigger = "pressure" if pressure else "periodic"
    if pressure and log_fn is not None:
        log_fn(
            "%s ALERT: %s 可用 %.2f GiB < %.2f GiB，立即执行激进 sweep"
            "（仅回收登记且过期的隔离 clone）"
            % (PRESSURE_LOG, work_root, free_before, float(pressure_free_gib))
        )
    res = sweep(
        ref_root=ref_root, lane_root=lane_root, max_age_s=max_age_s,
        now_fn=now_fn, trigger=trigger,
    )
    free_after = round(_free_value(work_root, usage_fn), 3)
    unregistered = _unregistered_clones(
        work_root, ref_root=ref_root, lane_root=lane_root
    )
    report = {
        "trigger": trigger,
        "pressure": pressure,
        "pressure_free_gib": float(pressure_free_gib),
        "removed_count": len(res["removed"]),
        "kept_count": len(res["kept"]),
        "removed": res["removed"],
        "kept": res["kept"],
        "freed_gib": round(max(0.0, free_after - free_before), 3),
        "free_before_gib": free_before,
        "free_gib": free_after,
        "unregistered": unregistered,
        "unregistered_count": len(unregistered),
        "now": res["now"],
    }
    if log_fn is not None:
        log_fn(
            "%s trigger=%s removed=%d kept=%d freed_gib=%.3f free_gib=%.3f"
            % (SWEEP_LOG, trigger, report["removed_count"], report["kept_count"],
               report["freed_gib"], report["free_gib"])
        )
        if unregistered:
            log_fn(
                "%s ALERT: 未登记 OKX 全量克隆 %d 个（只报告不删除）：%s"
                % (UNREGISTERED_LOG, len(unregistered), ",".join(unregistered[:5]))
            )
    return report


def maintenance_code(
    *,
    ref_root: str | Path = DEFAULT_REF_ROOT,
    lane_root: str | Path = DEFAULT_LANE_ROOT,
    work_root: str | Path = "/work",
    pressure_free_gib: float = DEFAULT_PRESSURE_FREE_GIB,
    max_age_s: float = DEFAULT_TTL_S,
    source: str = "",
) -> str:
    """生成控制面 monitor 发到租约 kernel 的自包含维护 cell。

    单文件自包含：把本模块源码 base64 内嵌，kernel 里 exec 后调用
    ``maintenance_sweep()``，最后打印 ``__BRIDGE_OKX_SWEEP__`` 供控制面解析。
    不依赖租约上是否已部署 colab-lab 仓；``source`` 只供测试注入。
    """
    src = source or Path(__file__).read_text(encoding="utf-8")
    encoded = base64.b64encode(src.encode("utf-8")).decode("ascii")
    return (
        "import base64, json\n"
        "_OKX_HYGIENE_SRC = " + repr(encoded) + "\n"
        "_OKX_HYGIENE_NS = {'__name__': 'okx_hygiene'}\n"
        "exec(compile(base64.b64decode(_OKX_HYGIENE_SRC), '<okx_hygiene>', 'exec'),"
        " _OKX_HYGIENE_NS)\n"
        "_OKX_SWEEP_REPORT = _OKX_HYGIENE_NS['maintenance_sweep']("
        "ref_root=" + repr(str(ref_root)) + ", lane_root=" + repr(str(lane_root)) +
        ", work_root=" + repr(str(work_root)) +
        ", pressure_free_gib=" + repr(float(pressure_free_gib)) +
        ", max_age_s=" + repr(float(max_age_s)) + ", log_fn=print)\n"
        "print(" + repr(SWEEP_MARKER) +
        ", json.dumps(_OKX_SWEEP_REPORT, sort_keys=True))\n"
    )


#: 默认 harness 路径（任务独占 colab-lab 克隆）与 bootstrap 预置的租约 staging。
DEFAULT_HARNESS_DIR = "/work/colab-lab/harness"
STAGED_HARNESS_DIR = "/work/.colab-lab/harness"


def lane_instructions(
    lane_id: str,
    branch: str = "",
    *,
    ref_root: str | Path = DEFAULT_REF_ROOT,
    lane_root: str | Path = DEFAULT_LANE_ROOT,
    lease_id: str = "",
    harness_dir: str = DEFAULT_HARNESS_DIR,
) -> str:
    """OKX lane 任务书必贴的最小取码/收尾命令（唯一合法路径）。

    凭据不进 argv/不贴 token：clone 本身只读租约内共享 mirror；需要补取
    远端分支时用 ``git -C <lane> -c credential.helper=... fetch``。
    capability-only 模式（``BRIDGE_CRED_TOKEN`` 在 lane 环境里）提示改用
    ``!cred-git-helper``；默认无该 env 时文字与旧版完全一致。
    """
    if not lane_id:
        raise ValueError("lane_id 必填")
    # 新租约 bootstrap 已把 okx_hygiene 落到 staging 目录；未显式指定且
    # 任务独占克隆不存在时优先用它，避免轮换后缺模块整轮 BLOCKED。
    if (
        harness_dir == DEFAULT_HARNESS_DIR
        and os.path.isfile(os.path.join(STAGED_HARNESS_DIR, "okx_hygiene.py"))
    ):
        harness_dir = STAGED_HARNESS_DIR
    capability = bool(str(os.environ.get("BRIDGE_CRED_TOKEN", "")).strip())
    if capability:
        fetch_note = "# 远端分支若不在共享 mirror：定向 fetch，capability-only，不传 token：\n"
        fetch_helper = " -c credential.helper='!cred-git-helper' \\\n"
    else:
        fetch_note = "# 远端分支若不在共享 mirror：定向 fetch，沿用租约 staged 凭据，不传 token：\n"
        fetch_helper = (
            " -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' \\\n"
        )
    lease_arg = ("    lease_id=" + repr(lease_id) + ",\n") if lease_id else ""
    cli_lease = (" --lease-id " + lease_id) if lease_id else ""
    return (
        "# FIX-DISK-ROOT-20261211：OKX lane 必须走 clone_lane()/finish_lane()，\n"
        "# 禁止手写 git clone ... /work/okx-merge-*（会复制 12G objects + 11.4G 数据）。\n"
        "# harness_dir 换成你本次任务独占 colab-lab 克隆的 harness 目录。\n"
        "import sys; sys.path.insert(0, " + repr(harness_dir) + ")\n"
        "from okx_hygiene import clone_lane, finish_lane\n"
        "lane = clone_lane(\n"
        "    'okx', lane_id=" + repr(lane_id) + ", branch=" + (repr(branch) if branch else "''") +
        ",\n"
        "    ref_root=" + repr(str(ref_root)) + ", lane_root=" + repr(str(lane_root)) +
        ",\n" + lease_arg +
        "    origin='https://github.com/stickland1101/okx.git',\n"
        ")\n"
        "workdir = lane['dest']  # 隔离工作区；objects 走 /work/ref/okx.git，data/market 硬链接\n"
        + fetch_note
        + "# git -C " + repr(str(Path(lane_root) / ("okx-" + lane_id)))
        + fetch_helper
        + "#     fetch origin " + (branch or "<branch>") + "\n"
        "# lane 结束（含失败 finally）：finish_lane(" + repr(lane_id) + \
        ") 立刻释放隔离目录。\n"
        "# CLI 等价（同样只走 clone_lane）：python3 " + repr(harness_dir + "/okx_hygiene.py") +
        " clone --lane-id " + lane_id + " --branch " + (branch or "<branch>") +
        cli_lease + "\n"
    )


def status(*, ref_root: str | Path = DEFAULT_REF_ROOT) -> dict[str, Any]:
    """只读状态：磁盘余量 + 登记 lane + 共享路径是否存在。"""
    ref = Path(ref_root)
    return {
        "free_gib": round(free_gib("/work"), 3),
        "min_free_gib": DEFAULT_MIN_FREE_GIB,
        "mirror": str(ref / (DEFAULT_REPO + ".git")),
        "mirror_exists": (ref / (DEFAULT_REPO + ".git") / "HEAD").exists(),
        "shared_data": str(ref / (DEFAULT_REPO + "-data") / "market"),
        "shared_data_exists": (ref / (DEFAULT_REPO + "-data") / "market").is_dir(),
        "lanes": _load_registry(ref)["lanes"],
    }


def _main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("status")
    sub.add_parser("preflight")
    p = sub.add_parser("prepare")
    p.add_argument("--repo", default=DEFAULT_REPO)
    p.add_argument("--ref-root", default=DEFAULT_REF_ROOT)
    p.add_argument("--mirror-src", default="")
    p.add_argument("--data-src", default="")
    p = sub.add_parser("clone")
    p.add_argument("--repo", default=DEFAULT_REPO)
    p.add_argument("--lane-id", required=True)
    p.add_argument("--dest", default="")
    p.add_argument("--ref-root", default=DEFAULT_REF_ROOT)
    p.add_argument("--lane-root", default=DEFAULT_LANE_ROOT)
    p.add_argument("--origin", default=DEFAULT_ORIGIN)
    p.add_argument("--branch", default="")
    p.add_argument("--lease-id", default="")
    p.add_argument("--min-free-gib", type=float, default=DEFAULT_MIN_FREE_GIB)
    p.add_argument("--no-prepare", action="store_true")
    p = sub.add_parser("finish")
    p.add_argument("--lane-id", required=True)
    p.add_argument("--ref-root", default=DEFAULT_REF_ROOT)
    p.add_argument("--lane-root", default=DEFAULT_LANE_ROOT)
    p = sub.add_parser("sweep")
    p.add_argument("--ref-root", default=DEFAULT_REF_ROOT)
    p.add_argument("--lane-root", default=DEFAULT_LANE_ROOT)
    p.add_argument("--lease-id", default="")
    p.add_argument("--max-age-s", type=float, default=DEFAULT_TTL_S)
    p = sub.add_parser("maintenance", help="周期/压力维护 sweep（带日志报告）")
    p.add_argument("--ref-root", default=DEFAULT_REF_ROOT)
    p.add_argument("--lane-root", default=DEFAULT_LANE_ROOT)
    p.add_argument("--work-root", default="/work")
    p.add_argument("--pressure-free-gib", type=float, default=DEFAULT_PRESSURE_FREE_GIB)
    p.add_argument("--max-age-s", type=float, default=DEFAULT_TTL_S)
    p.add_argument("--quiet", action="store_true")
    p = sub.add_parser("lane-instructions", help="打印 OKX lane 必贴的最小 clone_lane 用法")
    p.add_argument("--lane-id", required=True)
    p.add_argument("--branch", default="")
    p.add_argument("--lease-id", default="")
    p.add_argument("--harness-dir", default="/work/colab-lab/harness")
    p.add_argument("--ref-root", default=DEFAULT_REF_ROOT)
    p.add_argument("--lane-root", default=DEFAULT_LANE_ROOT)
    args = ap.parse_args(argv)
    try:
        if args.cmd == "status":
            out = status(ref_root=DEFAULT_REF_ROOT)
        elif args.cmd == "preflight":
            out = check_free_space("/work")
        elif args.cmd == "prepare":
            out = prepare_shared(
                args.repo, args.ref_root, mirror_src=args.mirror_src, data_src=args.data_src
            )
        elif args.cmd == "clone":
            out = clone_lane(
                args.repo, args.lane_id, args.dest, ref_root=args.ref_root,
                lane_root=args.lane_root, origin=args.origin, branch=args.branch,
                lease_id=args.lease_id, min_free_gib=args.min_free_gib,
                prepare=not args.no_prepare,
            )
        elif args.cmd == "finish":
            out = finish_lane(args.lane_id, ref_root=args.ref_root, lane_root=args.lane_root)
        elif args.cmd == "maintenance":
            out = maintenance_sweep(
                ref_root=args.ref_root, lane_root=args.lane_root,
                work_root=args.work_root,
                pressure_free_gib=args.pressure_free_gib,
                max_age_s=args.max_age_s,
                log_fn=None if args.quiet else print,
            )
        elif args.cmd == "lane-instructions":
            print(lane_instructions(
                args.lane_id, args.branch, ref_root=args.ref_root,
                lane_root=args.lane_root, lease_id=args.lease_id,
                harness_dir=args.harness_dir,
            ))
            return 0
        else:
            out = sweep(
                ref_root=args.ref_root, lane_root=args.lane_root,
                lease_id=args.lease_id, max_age_s=args.max_age_s,
            )
    except DiskSpaceBlocked as exc:
        print("OKX-DISK-HYGIENE-BLOCKED: %s" % exc, file=sys.stderr)
        return 2
    except (RuntimeError, ValueError, OSError) as exc:
        print("OKX-DISK-HYGIENE-ERROR: %s" % exc, file=sys.stderr)
        return 1
    print(json.dumps(out, ensure_ascii=False, indent=2, sort_keys=True))
    return 0


if __name__ == "__main__":
    raise SystemExit(_main())
