#!/usr/bin/env python3
"""Kaggle push FileNotFoundError 回归（2026-12-20）。

事故形态：控制器在 admin 容器内运行，每轮都 ``push_failed
account=balsercamps err=FileNotFoundError``，但日志没有文件名；镜像只
``COPY harness/``，``DEFAULT_BOOTSTRAP`` = ``harness/../kaggle/bootstrap.py``
在容器里根本不存在。

本测试钉住两件事：
1. Dockerfile 必须把 ``kaggle/`` 放到镜像内与 ``harness/`` 同级的位置，
   使默认 bootstrap 路径在容器形态下可解析；
2. push 失败时日志/``last_error`` 必须带确切缺失路径，而不是只有异常类型。
"""

from __future__ import annotations

import posixpath
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import kaggle_lease as kl  # noqa: E402

DOCKERFILE = ROOT / "Dockerfile"


def _dockerfile_instructions(text: str) -> list[tuple[str, str]]:
    out: list[tuple[str, str]] = []
    buf = ""
    for raw in text.splitlines():
        line = raw.strip()
        if not buf and (not line or line.startswith("#")):
            continue
        if line.endswith("\\"):
            buf += line[:-1].strip() + " "
            continue
        buf += line
        if buf:
            head, _, rest = buf.partition(" ")
            out.append((head.upper(), rest.strip()))
            buf = ""
    if buf:
        head, _, rest = buf.partition(" ")
        out.append((head.upper(), rest.strip()))
    return out


def _image_copy_dests(text: str, source: str) -> list[str]:
    """返回 Dockerfile 声明的 ``source`` 目录在镜像内的落点。"""
    workdir = "/app"
    dests: list[str] = []
    for name, args in _dockerfile_instructions(text):
        if name == "WORKDIR":
            workdir = args if args.startswith("/") else posixpath.join(workdir, args)
        elif name == "COPY":
            parts = [p for p in args.split() if not p.startswith("--")]
            if len(parts) < 2:
                continue
            srcs, dest = parts[:-1], parts[-1]
            if not any(src.rstrip("/") == source for src in srcs):
                continue
            base = dest if dest.startswith("/") else posixpath.join(workdir, dest)
            # 目录源是“拷贝内容”：落到 dest 本身，而不是 dest/<source>。
            dests.append(base)
    return [posixpath.normpath(d) for d in dests]


def test_dockerfile_ships_kaggle_bootstrap_at_default_path():
    """容器形态下 DEFAULT_BOOTSTRAP 必须真的存在，而不是只在 checkout 里。"""
    text = DOCKERFILE.read_text(encoding="utf-8")
    harness_dests = _image_copy_dests(text, "harness")
    assert harness_dests, "Dockerfile 没有 COPY harness/"
    kaggle_dests = _image_copy_dests(text, "kaggle")
    assert kaggle_dests, "Dockerfile 没有 COPY kaggle/：镜像内 bootstrap 不存在"
    # DEFAULT_BOOTSTRAP = harness 的上一级 + kaggle/bootstrap.py。
    expected = {
        posixpath.join(posixpath.dirname(h), "kaggle") for h in harness_dests
    }
    assert expected & set(kaggle_dests), (
        f"harness={harness_dests} kaggle={kaggle_dests}，默认 bootstrap 路径无法解析"
    )


def _make_ctrl(tmp_path: Path, *, bootstrap: Path, token_file: Path) -> kl.KaggleLeaseController:
    account = kl.KaggleAccount(
        slug="balsercamps",
        username="balsercamps",
        token_file=str(token_file),
        enabled=True,
        max_starts_per_day=10,
        max_concurrent=1,
    )
    cfg = kl.KaggleLeaseConfig(
        state_file=str(tmp_path / "kaggle-lease.json"),
        state_dir=str(tmp_path / "state"),
        nonce_channel="env",
        dataset_settle_s=0.0,
        bootstrap_path=str(bootstrap),
        max_starts_per_day=10,
    )

    class _Api:
        def push(self, spec, env):  # pragma: no cover - 缺文件时不应走到 push
            raise AssertionError(f"bootstrap 缺失时不应 push: {spec.ref}")

    class _Issuer:
        def issue(self, backend="kaggle", ttl=600):
            return "n" * 32

    return kl.KaggleLeaseController(
        cfg,
        [account],
        api=_Api(),
        store=kl.LeaseStore(tmp_path / "state.json"),
        budget=kl.StartBudget(tmp_path / "budget.json", 10),
        claimer=_Issuer(),
        channel=kl.KernelNonceChannel("env"),
        builder=kl.KernelBuilder(cfg.bootstrap_path, root=tmp_path / "kernels"),
    )


def test_push_failure_logs_exact_missing_bootstrap_path(tmp_path, capsys):
    token = tmp_path / "token"
    token.write_text("balsercamps:fake-key\n")
    missing = tmp_path / ("image-without-kaggle-" + "x" * 32) / "bootstrap.py"
    ctrl = _make_ctrl(tmp_path, bootstrap=missing, token_file=token)

    rec = ctrl._start_lease(ctrl.accounts[0], 1_800_000_000.0)

    assert rec is None
    err = capsys.readouterr().err
    assert "push_failed" in err
    assert "FileNotFoundError" in err
    assert str(missing) in err, f"日志必须带确切缺失路径，实际: {err!r}"
    assert str(missing) in ctrl._last_error


def test_push_failure_logs_exact_missing_token_path(tmp_path, capsys):
    missing_token = tmp_path / "no-such" / "token-staging-campsbalser"
    bootstrap = tmp_path / "bootstrap.py"
    bootstrap.write_text("# fixture\n")
    ctrl = _make_ctrl(tmp_path, bootstrap=bootstrap, token_file=missing_token)

    rec = ctrl._start_lease(ctrl.accounts[0], 1_800_000_000.0)

    assert rec is None
    err = capsys.readouterr().err
    assert str(missing_token) in err, f"日志必须带确切缺失路径，实际: {err!r}"
    assert str(missing_token) in ctrl._last_error


def test_builder_missing_bootstrap_sets_filename(tmp_path):
    missing = tmp_path / "nope.py"
    builder = kl.KernelBuilder(missing, root=tmp_path)
    account = kl.KaggleAccount(slug="balsercamps", username="balsercamps")
    with pytest.raises(FileNotFoundError) as excinfo:
        builder.build(account, "s", kl.KaggleLeaseConfig(), kl.KernelNonceChannel())
    assert excinfo.value.filename == str(missing)
