#!/usr/bin/env python3
"""channel-health 启用准备（combined22 已合 beta 后的最后一公里工具）。

只做两件可逆的事，默认 dry-run：
1. 校验 channel-health.json（api_key_ref 必须 env 引用、禁裸 -1214/gptload-1214）。
2. 给 backends.json 注入/更新 channel_health 块（shadow 带 12h 内 cutover，
   或 enforce），--apply 才写，写前备份 .bak-<ts>，幂等。

dash 侧 env（主会话在 compose/env-file 注入，本脚本只打印不写）：
  BRIDGE_CHANNEL_HEALTH_CONFIG=<config 路径>   # 注入即开进程内 ticker(2m)
  BRIDGE_CHANNEL_HEALTH_TICKER=1               # 或显式强制开（无 config 用内置默认）
各 channel 的 $BRIDGE_CHANNEL_*_API_KEY 由 cred 注入，明文永不入 config。
"""
import argparse, json, re, shutil, sys, time
from pathlib import Path

ENV_REF = re.compile(r"^(\$[A-Za-z_][A-Za-z0-9_]*|\$\{[A-Za-z_][A-Za-z0-9_]*\}|\{env:[A-Za-z_][A-Za-z0-9_]*\}|env:[A-Za-z_][A-Za-z0-9_]*)$")
FORBIDDEN_MODELS = {"deepseek-v4.1-flash-1214", "gptload/deepseek-v4.1-flash-1214"}

def validate_config(cfg):
    errs = []
    chans = cfg.get("channels") or []
    if not chans:
        errs.append("channels 为空（无 config 文件时可走内置默认，勿传空文件）")
    for ch in chans:
        ref = str(ch.get("api_key_ref", ""))
        if not ENV_REF.match(ref):
            errs.append(f"channel {ch.get('id')}: api_key_ref 必须是 env 引用，禁止明文密钥")
        model = str(ch.get("model", ""))
        if model in FORBIDDEN_MODELS:
            errs.append(f"channel {ch.get('id')}: model {model} 已禁（wanai 全名不在禁列）")
        if not ch.get("id") or not ch.get("base_url"):
            errs.append(f"channel {ch.get('id')}: id/base_url 必填")
    return errs

def desired_block(config_path, state_path, mode, now_ms):
    # decision_log_path 写死显式值: verify/canary 路径确定, 不靠 env/默认推导
    block = {"enabled": True, "mode": mode, "config_path": config_path,
             "state_path": state_path, "unmapped": "allow",
             "decision_log_path": str(Path(state_path).with_name("channel-health-decisions.jsonl"))}
    if mode == "shadow":
        # 12h 出口：窗口内 honoured，超 24h/缺失代码侧立即 enforce，勿写滚动值
        block["cutover_at_ms"] = now_ms + 12 * 3600 * 1000
    return block

def plan(backends, block):
    cur = backends.get("channel_health")
    if cur == block:
        return "noop（已是目标块，幂等）", False
    # shadow 重跑不刷新 cutover，避免滚动延期永不 enforce
    if cur and block.get("mode") == "shadow" and cur.get("mode") == "shadow" \
            and cur.get("cutover_at_ms") and cur["cutover_at_ms"] < block["cutover_at_ms"]:
        block = dict(block, cutover_at_ms=cur["cutover_at_ms"])
        if cur == block:
            return "noop（保留既有 cutover，不滚动延期）", False
    return f"channel_health: {json.dumps(cur, ensure_ascii=False)} -> {json.dumps(block, ensure_ascii=False)}", True

def mapping_report(backends, channel_ids):
    """后端->channel 映射覆盖 (router: channel_id 显式或 name 大小写不敏感同名)。"""
    ids = {str(c).lower() for c in channel_ids}
    entries = backends.get("backends") if isinstance(backends, dict) else backends
    mapped, unmapped = [], []
    for b in entries or []:
        if not isinstance(b, dict):
            continue
        name = str(b.get("name", ""))
        cid = str(b.get("channel_id") or name).lower()
        (mapped if cid in ids else unmapped).append(name)
    return mapped, unmapped

def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--backends", required=True)
    ap.add_argument("--config", required=True, help="channel-health.json 路径（生产机上路径）")
    ap.add_argument("--state", default="", help="state 路径，缺省与 config 同目录 channel-health-state.json")
    ap.add_argument("--mode", choices=["shadow", "enforce"], default="shadow")
    ap.add_argument("--apply", action="store_true", help="真写（缺省 dry-run）")
    ap.add_argument("--allow-missing-config", action="store_true",
                    help="config 不在本地仍 apply (生产路径预置, 映射未核, 慎用)")
    ap.add_argument("--allow-unmapped", action="store_true",
                    help="零后端映射到 channel 仍 apply (gate 不会真过滤, 慎用)")
    a = ap.parse_args(argv)

    cfg_file = Path(a.config)
    channel_ids = []
    if cfg_file.exists():
        errs = validate_config(json.loads(cfg_file.read_text()))
        if errs:
            print("FAIL config 校验:\n- " + "\n- ".join(errs)); return 1
        print(f"config 校验 PASS: {a.config}")
        channel_ids = [str(c.get("id")) for c in json.loads(cfg_file.read_text()).get("channels") or []]
    else:
        print(f"UNKNOWN config 文件本地不存在（生产路径?): {a.config}，跳过校验")
        if a.apply and not a.allow_missing_config:
            print("FAIL --apply 拒绝: config 未校验 (映射/密钥引用未核); "
                  "确为生产路径预置加 --allow-missing-config")
            return 2

    state = a.state or str(Path(a.config).with_name("channel-health-state.json"))
    block = desired_block(a.config, state, a.mode, int(time.time() * 1000))
    bp = Path(a.backends)
    backends = json.loads(bp.read_text())
    if channel_ids:
        mapped, unmapped = mapping_report(backends, channel_ids)
        print(f"映射覆盖: mapped={mapped} unmapped={unmapped} (unmapped=allow, 记 UNKNOWN)")
        entries = backends.get("backends") or []
        if entries and not mapped and a.apply and not a.allow_unmapped:
            print("FAIL --apply 拒绝: 零后端映射到 channel, gate 永不真过滤; "
                  "先补 channel_id/同名, 或显式 --allow-unmapped")
            return 2
    msg, changed = plan(backends, block)
    print(msg)
    cur_cut = (backends.get("channel_health") or {}).get("cutover_at_ms") or 0
    if a.mode == "shadow" and cur_cut and cur_cut <= int(time.time() * 1000):
        print("WARN 既有 shadow cutover 已过期: 保留即立即 enforce, canary 窗口已关")
    print("dash env 注入（主会话执行）:")
    print(f"  BRIDGE_CHANNEL_HEALTH_CONFIG={a.config}")
    print(f"  BRIDGE_CHANNEL_HEALTH_TICKER=1")
    print("验收 (部署+30min 内):")
    print(f"  python3 canary.py --decision-log {block['decision_log_path']} "
          f"--db <bridge.db> --expect-mode {a.mode}")
    if not changed:
        return 0
    if not a.apply:
        print("dry-run，未写。确认后加 --apply"); return 0
    bak = bp.with_suffix(bp.suffix + f".bak-{int(time.time())}")
    shutil.copy2(bp, bak)
    backends["channel_health"] = block
    bp.write_text(json.dumps(backends, ensure_ascii=False, indent=2) + "\n")
    print(f"已写 {bp}，备份 {bak}；回滚=拷回备份+dash env 去注入")
    return 0

if __name__ == "__main__":
    sys.exit(main())
