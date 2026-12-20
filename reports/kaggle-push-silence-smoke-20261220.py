#!/usr/bin/env python3
"""Kaggle push-silence smoke (2026-12-20).

真控制器一轮 + 全 lost fixture（无网络、无真实 Kaggle 凭据、无真实 token）。
FakeApi 只记录 push；KernelBuilder 用仓内真实 kaggle/bootstrap.py。

    python3 reports/kaggle-push-silence-smoke-20261220.py

退出码 0 = 一轮 reconcile 完成，且决策行/首台 push 都出现。
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import kaggle_lease as kl  # noqa: E402

T0 = 1_800_000_000.0
H = 3600


class FakeApi:
    def __init__(self) -> None:
        self.pushed: list[str] = []
        self.deleted: list[str] = []

    def push(self, spec, env) -> None:  # noqa: ANN001 - smoke stub
        self.pushed.append(spec.ref)

    def delete(self, ref: str, env) -> None:  # noqa: ANN001 - smoke stub
        self.deleted.append(ref)

    def status(self, ref: str, env) -> str:  # noqa: ANN001 - smoke stub
        return "queued"


class FakeIssuer:
    def issue(self, backend: str = "kaggle", ttl: int = 600) -> str:
        return "n" * 32


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="kaggle-push-silence-smoke-") as td:
        tmp = Path(td)
        token = tmp / "token"
        token.write_text("smoke-user:fake-key-not-real\n")
        token.chmod(0o600)
        account = kl.KaggleAccount(
            slug="balsercamps",
            username="balsercamps",
            token_file=str(token),
            enabled=True,
            max_starts_per_day=10,
            max_concurrent=5,
        )
        cfg = kl.KaggleLeaseConfig(
            state_file=str(tmp / "kaggle-lease.json"),
            state_dir=str(tmp / "state"),
            claim_url="http://127.0.0.1:8790/v1/executor/claim",
            claim_backend="kaggle",
            nonce_channel="env",
            dataset_settle_s=0.0,
            bootstrap_path=str(ROOT / "kaggle" / "bootstrap.py"),
            max_starts_per_day=10,
            stagger_queue_est_s=5 * H,
        )
        api = FakeApi()
        ctrl = kl.KaggleLeaseController(
            cfg,
            [account],
            api=api,
            store=kl.LeaseStore(tmp / "state.json"),
            budget=kl.StartBudget(tmp / "budget.json", 10),
            claimer=FakeIssuer(),
            channel=kl.KernelNonceChannel("env"),
            builder=kl.KernelBuilder(cfg.bootstrap_path, root=tmp / "kernels"),
        )
        now = T0 + 8 * H
        # 全 lost：最近一次提交在 4h 整形硬底内（修复前这里会零 push、零决策行）。
        for slot in range(5):
            rec = ctrl._start_lease(account, now - H, slot=slot)
            assert rec is not None
            ctrl._retire(ctrl.store.get(rec["id"]), "queue_timeout", now - H + 1, lost=True)
        before = len(api.pushed)
        snap = ctrl.reconcile(now=now)
        new_pushes = len(api.pushed) - before
        print(
            f"SMOKE all_lost started={snap['started']} new_pushes={new_pushes} "
            f"store_rows={len(ctrl.store.all())}"
        )
        ok = snap["started"] == 1 and new_pushes == 1
        print(f"SMOKE_RC={0 if ok else 1}")
        return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
