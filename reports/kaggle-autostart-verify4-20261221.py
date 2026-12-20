#!/usr/bin/env python3
"""KAGGLE-AUTOSTART-VERIFY4 smoke: 真跑控制器一轮 + 真 CLI 子进程调用链。

覆盖：
  A. autostart 看门狗的 attempt 计数（launch_streak）在“拉起成功”时也递增，
     不是只在 spawn 失败时递增；健康 tick 归零。
  B. Kaggle 租约控制器整轮 ``reconcile``：全 lost 首台通过
     ``no_live_cold_start``，随后 ``CliKaggleApi`` 真的以子进程调用
     ``kaggle kernels push -p <workdir>``（最外层 kaggle 用桩，其余全真）。
  C. successor_attempts 计数探针：push 失败不计数（现存缺口，报告 §6），
     ``_pick_account`` 无号可用时计数并退避。

环境没有 Kaggle 凭据，故最外层 kaggle 可执行文件换成校验用的桩；不联网、
不读真实 token。输出不含任何凭据值。
"""

from __future__ import annotations

import contextlib
import io
import json
import os
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import kaggle_autostart as ka  # noqa: E402
import kaggle_lease as kl  # noqa: E402

T0 = 1_800_000_000.0
H = 3600
ALIVE_CMD = ["python3", "-u", "-m", "harness", "kaggle-lease", "run", "--interval", "60"]

FAKE_CLI = r'''#!/usr/bin/env python3
import json
import os
import sys
from pathlib import Path

argv = sys.argv[1:]
record_path = Path(os.environ["SMOKE_CLI_RECORD"])
mode_path = Path(os.environ.get("SMOKE_CLI_MODE", "")) if os.environ.get("SMOKE_CLI_MODE") else None
mode = mode_path.read_text().strip() if mode_path and mode_path.exists() else "ok"

with record_path.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": argv, "mode": mode}, sort_keys=True) + "\n")

if argv[:2] == ["kernels", "push"]:
    if len(argv) != 4 or argv[2] != "-p":
        print("unexpected push argv: " + repr(argv), file=sys.stderr)
        raise SystemExit(2)
    workdir = Path(argv[3])
    if not (workdir / "script.py").is_file() or not (workdir / "kernel-metadata.json").is_file():
        print("missing kernel files in " + str(workdir), file=sys.stderr)
        raise SystemExit(3)
    doc = json.loads((workdir / "kernel-metadata.json").read_text())
    if doc.get("code_file") != "script.py" or str(doc.get("id", "")).count("/") != 1:
        print("bad metadata: " + repr(doc), file=sys.stderr)
        raise SystemExit(4)
    if mode == "fail":
        print("SMOKE forced push rejection", file=sys.stderr)
        raise SystemExit(9)
    print("SMOKE stub accepted " + doc["id"])
    raise SystemExit(0)
if argv[:2] == ["kernels", "delete"]:
    print("SMOKE stub deleted")
    raise SystemExit(0)
if argv[:2] == ["kernels", "status"]:
    print("queued")
    raise SystemExit(0)
print("unexpected argv: " + repr(argv), file=sys.stderr)
raise SystemExit(2)
'''


class _Issuer:
    def issue(self, backend: str = "kaggle", ttl: int = 600) -> str:
        return "s" * 32


def _account(tmp: Path, *, max_starts: int = 10, max_concurrent: int = 1):
    token = tmp / "token-smoke"
    token.write_text("smoke-user:smoke-key-not-real\n")
    token.chmod(0o600)
    return kl.KaggleAccount(
        slug="balsercamps",
        username="smoke-user",
        token_file=str(token),
        enabled=True,
        max_starts_per_day=max_starts,
        max_concurrent=max_concurrent,
    )


def _controller(tmp: Path, fake_cli: Path, *, max_starts: int = 10, max_concurrent: int = 1):
    account = _account(tmp, max_starts=max_starts, max_concurrent=max_concurrent)
    cfg = kl.KaggleLeaseConfig(
        state_file=str(tmp / "lease.json"),
        state_dir=str(tmp / "state"),
        nonce_channel="env",
        claim_url="http://127.0.0.1:1/v1/executor/claim",
        claim_backend="kaggle",
        claim_ttl_s=60,
        dataset_settle_s=0.0,
        bootstrap_path=str(ROOT / "kaggle" / "bootstrap.py"),
        max_starts_per_day=max_starts,
        session_max_s=12 * H,
        drain_at_s=11 * H,
        drain_grace_s=300,
    )
    return kl.KaggleLeaseController(
        cfg,
        [account],
        api=kl.CliKaggleApi(bin=str(fake_cli)),
        store=kl.LeaseStore(tmp / "state.json"),
        budget=kl.StartBudget(tmp / "budget.json", max_starts),
        claimer=_Issuer(),
        channel=kl.KernelNonceChannel("env"),
        builder=kl.KernelBuilder(cfg.bootstrap_path, root=tmp / "kernels"),
        now=lambda: T0,
        sleep=lambda _s: None,
    )


def _capture(fn):
    buf = io.StringIO()
    with contextlib.redirect_stderr(buf):
        value = fn()
    return value, buf.getvalue()


def _lines(text: str, *needles: str) -> list[str]:
    return [
        line
        for line in text.splitlines()
        if any(needle in line for needle in needles)
    ]


def _autostart_attempts() -> int:
    with tempfile.TemporaryDirectory(prefix="verify4-autostart-") as raw:
        tmp = Path(raw)
        lease = tmp / "kaggle-lease.json"
        lease.write_text(json.dumps({"version": 1, "updated": int(T0 - 1200), "leases": []}))
        os.utime(lease, (T0 - 1200, T0 - 1200))
        state = tmp / "state" / "kaggle-autostart.json"
        spawned: list[int] = []

        def spawn(cmd, *, cwd, log_path, env):
            spawned.append(len(spawned) + 1)
            return 42424

        def run(now: float, processes):
            return ka.run_once(
                lease_file=str(lease),
                state_dir=str(tmp / "state"),
                root=str(ROOT),
                log_path=str(tmp / "logs" / "kaggle-controller.log"),
                now=now,
                processes=list(processes),
                spawn=spawn,
                alert_interval_s=0,
            )

        r1 = run(T0, [])
        streak1 = json.loads(state.read_text())["launch_streak"]
        r2 = run(T0 + 10, [])
        streak2 = json.loads(state.read_text())["launch_streak"]
        r3 = run(T0 + 61, [])
        streak3 = json.loads(state.read_text())["launch_streak"]
        fresh = tmp / "fresh-lease.json"
        fresh.write_text(json.dumps({"version": 1, "updated": int(T0 + 61), "leases": []}))
        os.utime(fresh, (T0 + 61, T0 + 61))
        r4 = ka.run_once(
            lease_file=str(fresh),
            state_dir=str(tmp / "state"),
            root=str(ROOT),
            log_path=str(tmp / "logs" / "kaggle-controller.log"),
            now=T0 + 62,
            processes=[(4321, ALIVE_CMD)],
            spawn=spawn,
            alert_interval_s=0,
        )
        streak4 = json.loads(state.read_text())["launch_streak"]
        spawn_failed_state = tmp / "spawn-failed" / "kaggle-autostart.json"

        def spawn_raises(cmd, *, cwd, log_path, env):
            raise RuntimeError("smoke spawn failure")

        r5 = ka.run_once(
            lease_file=str(lease),
            state_dir=str(tmp / "spawn-failed"),
            root=str(ROOT),
            log_path=str(tmp / "logs" / "kaggle-controller.log"),
            now=T0 + 100,
            processes=[],
            spawn=spawn_raises,
            alert_interval_s=0,
        )
        streak5 = json.loads(spawn_failed_state.read_text())["launch_streak"]
        assert (r1["action"], r2["action"], r3["action"], r4["action"], r5["action"]) == (
            "launched",
            "backoff",
            "launched",
            "none",
            "spawn_failed",
        )
        assert (streak1, streak2, streak3, streak4, streak5) == (1, 1, 2, 0, 1)
        print(
            "AUTOSTART_ATTEMPT "
            f"launch1={streak1} backoff_keeps={streak2} launch2={streak3} "
            f"healthy_reset={streak4} spawn_failed={streak5} spawns={len(spawned)}"
        )
        return 0


def _lease_rounds() -> int:
    with tempfile.TemporaryDirectory(prefix="verify4-lease-") as raw:
        tmp = Path(raw)
        record = tmp / "cli-record.jsonl"
        mode = tmp / "cli-mode"
        mode.write_text("ok")
        fake = tmp / "kaggle"
        fake.write_text(FAKE_CLI)
        fake.chmod(0o755)
        os.environ["SMOKE_CLI_RECORD"] = str(record)
        os.environ["SMOKE_CLI_MODE"] = str(mode)
        os.environ["SURVIVAL_LOG_PATH"] = str(tmp / "survival.jsonl")
        os.environ["COLAB_LAB_SENTINEL_STATE"] = str(tmp / "sentinel.json")
        ctrl = _controller(tmp, fake, max_starts=10, max_concurrent=5)

        snap1, err1 = _capture(lambda: ctrl.reconcile(now=T0))
        rec1 = ctrl.store.all()[0]
        assert snap1["started"] == 1 and rec1["status"] == kl.LEASE_STARTING
        ctrl._retire(ctrl.store.get(rec1["id"]), "queue_timeout", T0 + 1, lost=True)
        lost = ctrl.store.get(rec1["id"])
        allowed, gate = ctrl._stagger_gate(ctrl.accounts[0], 0, T0 + H, ctrl.store.all())
        snap2, err2 = _capture(lambda: ctrl.reconcile(now=T0 + H))
        rows_after_round2 = [json.loads(line) for line in record.read_text().splitlines()]
        pushes_after_round2 = sum(
            1 for row in rows_after_round2 if row["argv"][:2] == ["kernels", "push"]
        )
        assert allowed and gate["reason"] == "no_live_cold_start"
        assert snap2["started"] == 1 and pushes_after_round2 == 2
        live = [r for r in ctrl.store.all() if r["status"] in kl.LIVE_STATUSES]
        allowed_live, gate_live = ctrl._stagger_gate(
            ctrl.accounts[0], 1, T0 + H, ctrl.store.all()
        )
        assert not allowed_live and gate_live["reason"] in {"phase_pace", "min_push_gap"}

        # C1: push 失败不累计 successor_attempts / 不退避（现存缺口）。
        rec2 = live[0]
        ctrl._retire(ctrl.store.get(rec2["id"]), "queue_timeout", T0 + H + 1, lost=True)
        mode.write_text("fail")
        snap3, err3 = _capture(lambda: ctrl.reconcile(now=T0 + 2 * H))
        pred = ctrl.store.get(rec2["id"])
        push_failed_attempts = int(pred.get("successor_attempts") or 0)
        push_failed_next_at = int(pred.get("successor_next_at") or 0)
        assert snap3["started"] == 0 and push_failed_attempts == 0

        # C2: 无号可用（预算耗尽）时 successor_attempts 才递增并设退避。
        mode.write_text("ok")
        while ctrl.budget.consume("balsercamps", T0 + 2 * H, 10):
            pass
        snap4, err4 = _capture(lambda: ctrl.reconcile(now=T0 + 3 * H))
        pred = ctrl.store.get(rec2["id"])
        no_account_attempts = int(pred.get("successor_attempts") or 0)
        no_account_next_at = int(pred.get("successor_next_at") or 0)
        assert snap4["started"] == 0 and no_account_attempts == 1
        assert no_account_next_at == int(T0 + 3 * H + ctrl.cfg.successor_backoff_s)

        records = [json.loads(line) for line in record.read_text().splitlines()]
        push_records = [r for r in records if r["argv"][:2] == ["kernels", "push"]]
        assert len(push_records) >= 2
        assert any(r["argv"][:2] == ["kernels", "delete"] for r in records)
        decision2 = _lines(err2, "kaggle_decision")
        decision3 = _lines(err3, "kaggle_decision")
        decision4 = _lines(err4, "kaggle_decision")
        assert decision2 and "action=push" in decision2[0] and "result=ok" in decision2[0]
        assert decision3 and "result=failed" in decision3[0]
        assert decision4 and "reason=budget_exhausted" in decision4[0]
        print(
            "LEASE_ROUND "
            f"round1_started={snap1['started']} round2_started={snap2['started']} "
            f"cli_pushes={sum(1 for r in records if r['argv'][:2] == ['kernels', 'push'])} "
            f"gate_all_lost={gate['reason']} gate_with_live={gate_live['reason']}"
        )
        print("LEASE_ATTEMPT " f"push_failed_attempts={push_failed_attempts} "
              f"push_failed_next_at={push_failed_next_at} "
              f"no_account_attempts={no_account_attempts} no_account_next_at={no_account_next_at}")
        print("LEASE_DECISION " + decision2[0].split("] ", 1)[-1])
        print("LEASE_DECISION " + decision3[0].split("] ", 1)[-1])
        print("LEASE_DECISION " + decision4[0].split("] ", 1)[-1])
        return 0


def main() -> int:
    rc = _autostart_attempts()
    if rc == 0:
        rc = _lease_rounds()
    return rc


if __name__ == "__main__":
    raise SystemExit(main())
