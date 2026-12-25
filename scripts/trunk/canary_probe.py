#!/usr/bin/env python3
"""Canary probe wiring + judge (local only; no SSH, no push).

Two gates, deliberately asymmetric:

- health gate: healthy / true_rows / flag_readback / fatal_count.
  PASS here is the only thing that allows enable. 200/healthy alone
  never PASSes: every check must be measured and green.
- effect gate: eth_mib_per_min / broker_bytes_60m / frames.
  Post-enable acceptance only, never a pre-condition for enable.
  health PASS + effect UNKNOWN  -> enable, then measure.
  health PASS + effect FAIL     -> rollback recommended.

UNKNOWN is never filled with 0. Missing signal, stale sample, probe
error, bad type, or a zero denominator (no session ran / no broker
requests / no agents) all stay UNKNOWN with value=None. A measured 0
with a real denominator is data and can FAIL.

Evidence layers: healthy/flag_readback = L1 (call/readback),
true_rows = L2 (state true row), fatal/eth/broker/frames = L3
(chain/log window). Health PASS therefore always carries L1+L2;
effect PASS adds L3.

Probe wiring (collect): each signal source is one of
disabled / literal / file_json / http_json / command_json, with a
dotted value_path into the JSON payload. Any probe failure yields
value=None + error, i.e. UNKNOWN downstream -- never 0.

CLI exit codes: 0 PASS, 1 FAIL, 2 UNKNOWN, 3 config/usage error.
UNKNOWN has its own code so a keeper cannot mistake it for PASS.
"""
import argparse
import json
import subprocess
import sys
import time
import urllib.request

HEALTH_CHECKS = ("healthy", "true_rows", "flag_readback", "fatal_count")
EFFECT_CHECKS = ("eth_mib_per_min", "broker_bytes_60m", "frames")
LAYERS = {
    "healthy": "L1", "flag_readback": "L1", "true_rows": "L2",
    "fatal_count": "L3", "eth_mib_per_min": "L3",
    "broker_bytes_60m": "L3", "frames": "L3",
}
SOURCE_TYPES = ("disabled", "literal", "file_json", "http_json", "command_json")
SOURCE_KEYS = {"type", "path", "url", "argv", "value", "value_path",
               "extra_paths", "extra", "observed_at_path", "timeout_seconds"}

DEFAULT_CONFIG = {
    "thresholds": {
        "true_rows_min": 1,
        "true_rows_window_minutes_min": 10,
        "fatal_count_max": 0,
        "eth_mib_per_min_max": 5.0,       # >= this: no multiplication
        "eth_window_minutes_min": 5,      # sustained, not an instant
        "broker_bytes_60m_max": 1_000_000,  # >= this fails
        "frames_min": 1,
    },
    # Flags the release intends to set; readback must match exactly.
    # Empty dict => flag check is UNKNOWN (nothing to verify against).
    "expected_flags": {"relay_zstd": "on", "direct_fetch": True},
    "max_age_seconds": 900,
    "signal_max_age_seconds": {},
    "sources": {},
}


class ConfigError(ValueError):
    pass


def _is_num(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def validate_config(config):
    if not isinstance(config, dict):
        raise ConfigError("config must be a JSON object")
    for key in config:
        if key.startswith("_"):
            continue
        if key not in DEFAULT_CONFIG:
            raise ConfigError(f"unknown config key: {key}")
    th = config.get("thresholds", {})
    if not isinstance(th, dict):
        raise ConfigError("thresholds must be an object")
    for key, val in th.items():
        if key not in DEFAULT_CONFIG["thresholds"]:
            raise ConfigError(f"unknown threshold: {key}")
        if not _is_num(val) or val < 0:
            raise ConfigError(f"threshold {key} must be a non-negative number")
    if not isinstance(config.get("expected_flags", {}), dict):
        raise ConfigError("expected_flags must be an object")
    sources = config.get("sources", {})
    if not isinstance(sources, dict):
        raise ConfigError("sources must be an object")
    for name, spec in sources.items():
        if name not in HEALTH_CHECKS + EFFECT_CHECKS:
            raise ConfigError(f"unknown signal source: {name}")
        if not isinstance(spec, dict):
            raise ConfigError(f"source {name} must be an object")
        for key in spec:
            if not key.startswith("_") and key not in SOURCE_KEYS:
                raise ConfigError(f"source {name}: unknown key {key}")
        stype = spec.get("type", "disabled")
        if stype not in SOURCE_TYPES:
            raise ConfigError(f"source {name}: unknown type {stype!r}")
        if stype == "command_json":
            argv = spec.get("argv")
            if not (isinstance(argv, list) and argv
                    and all(isinstance(a, str) for a in argv)):
                raise ConfigError(f"source {name}: argv must be a non-empty list of strings (no shell)")
        if stype == "http_json":
            url = spec.get("url", "")
            if not (isinstance(url, str) and url.startswith(("http://", "https://"))):
                raise ConfigError(f"source {name}: url must be http(s)")
        if stype == "file_json" and not isinstance(spec.get("path"), str):
            raise ConfigError(f"source {name}: path required")
    return config


def _merged(config):
    cfg = json.loads(json.dumps(DEFAULT_CONFIG))
    for key, val in (config or {}).items():
        if key.startswith("_"):
            continue
        if key == "expected_flags":
            cfg[key] = val  # replace wholesale; defaults must not leak in
        elif isinstance(val, dict) and isinstance(cfg.get(key), dict):
            cfg[key].update(val)
        else:
            cfg[key] = val
    return cfg


# ---------------------------------------------------------------- judge

def _check(name, verdict, value, reason, signal):
    return {
        "verdict": verdict,
        "value": value,
        "reason": reason,
        "layer": LAYERS[name],
        "source": (signal or {}).get("source"),
        "observed_at": (signal or {}).get("observed_at"),
    }


def _precheck(name, signals, cfg, now):
    """Return (signal, error_check). error_check set => UNKNOWN already."""
    sig = signals.get(name)
    if not isinstance(sig, dict) or sig.get("value") is None:
        reason = "missing"
        if isinstance(sig, dict) and sig.get("error"):
            reason = f"probe_error: {sig['error']}"
        elif isinstance(sig, dict) and sig.get("reason"):
            reason = sig["reason"]
        return sig, _check(name, "UNKNOWN", None, reason, sig)
    observed = sig.get("observed_at")
    if not _is_num(observed):
        return sig, _check(name, "UNKNOWN", None, "no_observed_at", sig)
    max_age = cfg["signal_max_age_seconds"].get(name, cfg["max_age_seconds"])
    age = now - observed
    if age > max_age:
        return sig, _check(name, "UNKNOWN", None,
                           f"stale: age {age:.0f}s > {max_age}s", sig)
    if age < -300:
        return sig, _check(name, "UNKNOWN", None,
                           f"future_sample: age {age:.0f}s", sig)
    return sig, None


def _num_check(name, signals, cfg, now):
    sig, err = _precheck(name, signals, cfg, now)
    if err:
        return sig, err
    if not _is_num(sig["value"]) or sig["value"] < 0:
        return sig, _check(name, "UNKNOWN", None,
                           f"bad_value: {sig['value']!r}", sig)
    return sig, None


def _judge_healthy(signals, cfg, now):
    sig, err = _precheck("healthy", signals, cfg, now)
    if err:
        return err
    if not isinstance(sig["value"], bool):
        return _check("healthy", "UNKNOWN", None,
                      f"bad_value: {sig['value']!r}", sig)
    return _check("healthy", "PASS" if sig["value"] else "FAIL",
                  sig["value"], "healthy" if sig["value"] else "unhealthy", sig)


def _judge_true_rows(signals, cfg, now):
    sig, err = _num_check("true_rows", signals, cfg, now)
    if err:
        return err
    th = cfg["thresholds"]
    window = sig.get("window_minutes")
    if not _is_num(window) or window < th["true_rows_window_minutes_min"]:
        return _check("true_rows", "UNKNOWN", None,
                      f"window_too_short: {window!r} < {th['true_rows_window_minutes_min']}min", sig)
    denom = sig.get("denominator_sessions")
    if not _is_num(denom) or denom <= 0:
        return _check("true_rows", "UNKNOWN", None,
                      "no_denominator: no session ran in window", sig)
    ok = sig["value"] >= th["true_rows_min"]
    return _check("true_rows", "PASS" if ok else "FAIL", sig["value"],
                  f"{sig['value']} rows / {denom} sessions / {window}min", sig)


def _judge_flags(signals, cfg, now):
    sig, err = _precheck("flag_readback", signals, cfg, now)
    if err:
        return err
    expected = {k: v for k, v in cfg["expected_flags"].items()
                if not k.startswith("_")}
    if not expected:
        return _check("flag_readback", "UNKNOWN", None,
                      "no_expected_flags_configured", sig)
    actual = sig["value"]
    if not isinstance(actual, dict):
        return _check("flag_readback", "UNKNOWN", None,
                      f"bad_value: {actual!r}", sig)
    missing = [k for k in expected if k not in actual]
    if missing:
        return _check("flag_readback", "UNKNOWN", None,
                      f"readback_missing_keys: {missing}", sig)
    mismatched = {k: {"expected": expected[k], "actual": actual[k]}
                  for k in expected if actual[k] != expected[k]}
    if mismatched:
        return _check("flag_readback", "FAIL", actual,
                      f"mismatch: {mismatched}", sig)
    return _check("flag_readback", "PASS", actual, "readback matches", sig)


def _judge_fatal(signals, cfg, now):
    sig, err = _num_check("fatal_count", signals, cfg, now)
    if err:
        return err
    if sig.get("window_covered") is not True:
        return _check("fatal_count", "UNKNOWN", None,
                      "log_window_not_covered", sig)
    ok = sig["value"] <= cfg["thresholds"]["fatal_count_max"]
    return _check("fatal_count", "PASS" if ok else "FAIL", sig["value"],
                  f"{sig['value']} fatal in covered window", sig)


def _judge_eth(signals, cfg, now):
    sig, err = _num_check("eth_mib_per_min", signals, cfg, now)
    if err:
        return err
    th = cfg["thresholds"]
    window = sig.get("window_minutes")
    if not _is_num(window) or window < th["eth_window_minutes_min"]:
        return _check("eth_mib_per_min", "UNKNOWN", None,
                      f"window_too_short: {window!r} < {th['eth_window_minutes_min']}min", sig)
    ok = sig["value"] < th["eth_mib_per_min_max"]
    return _check("eth_mib_per_min", "PASS" if ok else "FAIL", sig["value"],
                  f"{sig['value']} MiB/min over {window}min "
                  f"(gate < {th['eth_mib_per_min_max']})", sig)


def _judge_broker(signals, cfg, now):
    sig, err = _num_check("broker_bytes_60m", signals, cfg, now)
    if err:
        return err
    requests = sig.get("requests_60m")
    if not _is_num(requests) or requests <= 0:
        return _check("broker_bytes_60m", "UNKNOWN", None,
                      "no_denominator: requests_60m is 0/missing", sig)
    ok = sig["value"] < cfg["thresholds"]["broker_bytes_60m_max"]
    return _check("broker_bytes_60m", "PASS" if ok else "FAIL", sig["value"],
                  f"{sig['value']} bytes / {requests} requests / 60m "
                  f"(gate < {cfg['thresholds']['broker_bytes_60m_max']})", sig)


def _judge_frames(signals, cfg, now):
    sig, err = _num_check("frames", signals, cfg, now)
    if err:
        return err
    agents = sig.get("agents")
    if not _is_num(agents) or agents <= 0:
        return _check("frames", "UNKNOWN", None,
                      "no_denominator: no agents registered", sig)
    ok = sig["value"] >= cfg["thresholds"]["frames_min"]
    return _check("frames", "PASS" if ok else "FAIL", sig["value"],
                  f"{sig['value']} frames / {agents} agents", sig)


_JUDGES = {
    "healthy": _judge_healthy, "true_rows": _judge_true_rows,
    "flag_readback": _judge_flags, "fatal_count": _judge_fatal,
    "eth_mib_per_min": _judge_eth, "broker_bytes_60m": _judge_broker,
    "frames": _judge_frames,
}


def _aggregate(checks):
    verdicts = {c["verdict"] for c in checks.values()}
    if "FAIL" in verdicts:
        return "FAIL"
    if "UNKNOWN" in verdicts:
        return "UNKNOWN"
    return "PASS"


def judge(signals, config=None, now=None):
    """Pure verdict over already-collected signals. No I/O."""
    validate_config(config or {})
    cfg = _merged(config)
    now = time.time() if now is None else now
    signals = signals or {}
    health = {n: _JUDGES[n](signals, cfg, now) for n in HEALTH_CHECKS}
    effect = {n: _JUDGES[n](signals, cfg, now) for n in EFFECT_CHECKS}
    health_v, effect_v = _aggregate(health), _aggregate(effect)
    enable_allowed = health_v == "PASS"
    if health_v == "FAIL":
        overall, action = "FAIL", "do_not_enable_fix_health"
    elif health_v == "UNKNOWN":
        overall, action = "UNKNOWN", "do_not_enable_collect_health_evidence"
    elif effect_v == "FAIL":
        overall, action = "FAIL", "rollback_recommended"
    elif effect_v == "UNKNOWN":
        overall, action = "UNKNOWN", "enable_then_measure_effect"
    else:
        overall, action = "PASS", "enable_allowed_effect_pass"
    layers = sorted({c["layer"] for c in {**health, **effect}.values()
                     if c["verdict"] == "PASS"})
    return {
        "overall": overall,
        "action": action,
        "enable_allowed": enable_allowed,
        "health": {"verdict": health_v, "checks": health},
        "effect": {"verdict": effect_v, "checks": effect},
        "evidence_layers_passing": layers,
        "judged_at": now,
    }


# -------------------------------------------------------------- collect

def _dig(payload, path):
    cur = payload
    for part in (path or "").split("."):
        if not part:
            continue
        if not isinstance(cur, dict) or part not in cur:
            raise KeyError(path)
        cur = cur[part]
    return cur


def _fetch_payload(spec):
    stype = spec.get("type", "disabled")
    timeout = spec.get("timeout_seconds", 10)
    if stype == "file_json":
        with open(spec["path"], encoding="utf-8") as fh:
            return json.load(fh)
    if stype == "http_json":
        req = urllib.request.Request(spec["url"],
                                     headers={"User-Agent": "canary-probe/1"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    if stype == "command_json":
        proc = subprocess.run(spec["argv"], capture_output=True, text=True,
                              timeout=timeout)
        if proc.returncode != 0:
            raise RuntimeError(
                f"exit {proc.returncode}: {proc.stderr.strip()[:200]}")
        return json.loads(proc.stdout)
    raise ConfigError(f"cannot fetch type {stype}")


def collect(config, now=None):
    """Run wired probes. Every failure -> value=None (UNKNOWN), never 0."""
    validate_config(config or {})
    cfg = _merged(config)
    now = time.time() if now is None else now
    signals = {}
    for name in HEALTH_CHECKS + EFFECT_CHECKS:
        spec = cfg["sources"].get(name)
        if not spec or spec.get("type", "disabled") == "disabled":
            signals[name] = {"value": None, "observed_at": None,
                             "source": "unwired", "reason": "not_wired"}
            continue
        try:
            if spec["type"] == "literal":
                value, payload = spec.get("value"), {}
            else:
                payload = _fetch_payload(spec)
                value = _dig(payload, spec.get("value_path", ""))
            sig = {"value": value, "observed_at": now,
                   "source": f"{spec['type']}:{name}"}
            if spec.get("observed_at_path"):
                sig["observed_at"] = _dig(payload, spec["observed_at_path"])
            for extra_key, extra_path in (spec.get("extra_paths") or {}).items():
                sig[extra_key] = _dig(payload, extra_path)
            sig.update(spec.get("extra") or {})
            signals[name] = sig
        except Exception as exc:  # probe failure is UNKNOWN, never 0
            signals[name] = {"value": None, "observed_at": None,
                             "source": f"{spec.get('type')}:{name}",
                             "error": f"{type(exc).__name__}: {exc}"[:300]}
    return signals


# ------------------------------------------------------------------ CLI

def _render_text(result):
    lines = [f"overall={result['overall']} action={result['action']} "
             f"enable_allowed={result['enable_allowed']} "
             f"layers={','.join(result['evidence_layers_passing']) or '-'}"]
    for gate in ("health", "effect"):
        lines.append(f"{gate}: {result[gate]['verdict']}")
        for name, check in result[gate]["checks"].items():
            lines.append(f"  [{check['layer']}] {name}: {check['verdict']} "
                         f"value={check['value']!r} ({check['reason']})")
    return "\n".join(lines)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_judge = sub.add_parser("judge", help="judge a signals JSON file")
    p_judge.add_argument("--input", required=True)
    p_judge.add_argument("--config")
    p_judge.add_argument("--format", choices=("json", "text"), default="json")
    p_collect = sub.add_parser("collect", help="run wired probes, then judge")
    p_collect.add_argument("--config", required=True)
    p_collect.add_argument("--format", choices=("json", "text"), default="json")
    args = parser.parse_args(argv)
    try:
        config = {}
        if getattr(args, "config", None):
            with open(args.config, encoding="utf-8") as fh:
                config = json.load(fh)
        if args.cmd == "judge":
            with open(args.input, encoding="utf-8") as fh:
                payload = json.load(fh)
            signals = payload.get("signals", payload)
            result = judge(signals, config, now=payload.get("now"))
        else:
            result = judge(collect(config), config)
    except (ConfigError, OSError, json.JSONDecodeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 3
    print(_render_text(result) if args.format == "text"
          else json.dumps(result, ensure_ascii=False, indent=2))
    return {"PASS": 0, "FAIL": 1, "UNKNOWN": 2}[result["overall"]]


if __name__ == "__main__":
    sys.exit(main())
