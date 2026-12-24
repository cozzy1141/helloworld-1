#!/usr/bin/env python3
"""channel-health 回滚：backends.json 拷回 enable.py 的 .bak-<ts>（dry-run 默认）。

--apply 前先把当前 backends 另存 .pre-rollback-<ts>（回滚本身可逆），
校验备份 JSON 合法才覆盖。dash env 去注入+重启由主会话执行，本脚本只打印
步骤不碰容器。decision log/DB 行保留作证据，不删。无备份=UNKNOWN rc3。
"""
import argparse, json, shutil, sys, time
from pathlib import Path

def find_bak(bp, explicit=""):
    if explicit:
        p = Path(explicit)
        return p if p.exists() else None
    cands = sorted(bp.parent.glob(bp.name + ".bak-*"),
                   key=lambda p: p.stat().st_mtime)
    return cands[-1] if cands else None

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--backends", required=True)
    ap.add_argument("--bak", default="", help="指定备份（缺省取最新 .bak-*）")
    ap.add_argument("--apply", action="store_true", help="真写（缺省 dry-run）")
    a = ap.parse_args(argv)
    bp = Path(a.backends)
    bak = find_bak(bp, a.bak)
    if bak is None:
        print(f"UNKNOWN 无备份可回滚: {bp}.bak-*（enable 未 --apply 过？）")
        return 3
    try:
        restored = json.loads(bak.read_text())
    except (json.JSONDecodeError, OSError) as e:
        print(f"FAIL 备份不可用 {bak}: {e}")
        return 1
    cur_has = bp.exists() and "channel_health" in bp.read_text()
    print(f"回滚计划: {bak} -> {bp}（当前含 channel_health={cur_has}，"
          f"备份含={'channel_health' in restored}）")
    print("后续（主会话）: dash env 去 BRIDGE_CHANNEL_HEALTH_CONFIG/TICKER 后重启 dash，"
          "回读日志无 ticker 启动行；decision log/DB 行保留")
    if not a.apply:
        print("dry-run，未写。确认后加 --apply")
        return 0
    if bp.exists():
        pre = bp.with_suffix(bp.suffix + f".pre-rollback-{int(time.time())}")
        shutil.copy2(bp, pre)
        print(f"当前版另存 {pre}")
    shutil.copy2(bak, bp)
    json.loads(bp.read_text())  # 回读校验
    print(f"已回滚 {bp} <- {bak}")
    return 0

if __name__ == "__main__":
    sys.exit(main())
