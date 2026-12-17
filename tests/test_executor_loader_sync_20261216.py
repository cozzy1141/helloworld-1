#!/usr/bin/env python3
"""控制面 loader 同步工具回归（2026-12-16 lane，EXECUTOR-UNITSLINE-SYNC-0633）。

覆盖：

* 新 loader 的行为探针确实产出 ``__EXECUTOR_UNITS__`` + ``evidence.line`` +
  ``evidence.json.evidence_line`` + ``state.json.evidence_line_ok``；
* 旧 loader（无 evidence.line）探针失败，``--apply`` 拒绝覆盖；
* ``--check`` 只读报 STALE，``--apply`` 备份 + 原子替换 + 复核，``--rollback`` 还原；
* target 已产出 evidence.line 但字节不同时默认拒绝覆盖（``--force`` 才允许）；
* bootstrap 取源路径正是 ``executor_loader.__file__``：把该文件同步后，
  ``_executor_bundle()["source"]`` 立即包含新 loader，并能真实产出 evidence.line。

全部离线：只写 tmp_path，不碰真实 /work/.executor 或控制面文件。
"""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_lease as el  # noqa: E402
import sync_executor_loader as sync  # noqa: E402

LOADER = ROOT / "harness" / "executor_loader.py"

# 模拟 pre-703a323 loader：能 import / 能完成空装载，但没有 evidence.line 契约。
STALE_LOADER = '''\
class ExecutorLoader:
    def __init__(self, config, *, config_dir=None, manifests=None, overlay_dir="", origin=None):
        self.config = config
        self.origin = origin or {}

    def install(self, profile="", *, installers=None, facts=None, state_path=None,
                skip_sections=(), emit=print, warmup=False):
        import json
        from pathlib import Path
        state = Path(state_path)
        state.parent.mkdir(parents=True, exist_ok=True)
        state.write_text(json.dumps({"profile": "default", "evidence_line_ok": False}))
        (state.parent / "evidence.json").write_text(json.dumps({"profile": "default"}))
        emit("__EXECUTOR_PROFILE__ default")
        return {"fatal": [], "units": []}
'''


def _write_stale(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(STALE_LOADER, encoding="utf-8")


def test_probe_new_loader_reports_evidence_line_contract():
    report = sync.probe_loader(LOADER)
    assert report["loader_import_ok"] is True
    assert report["install_ok"] is True
    assert report["evidence_line"] is True
    assert report["evidence_line_file"] is True
    assert report["evidence_json_line"] is True
    assert report["evidence_line_ok"] is True
    assert report["stdout_units_lines"] == 1
    assert sync.evidence_contract(report) is True


def test_probe_rejects_pre_703a323_loader_without_evidence_line(tmp_path: Path):
    stale = tmp_path / "executor_loader.py"
    _write_stale(stale)
    report = sync.probe_loader(stale)
    assert report["loader_import_ok"] is True
    assert report["install_ok"] is True
    assert report["evidence_line"] is False
    assert report["evidence_line_file"] is False
    assert report["evidence_json_line"] is False
    assert sync.evidence_contract(report) is False


def test_check_stale_apply_backup_then_rollback(tmp_path: Path, capsys):
    target = tmp_path / "live" / "harness" / "executor_loader.py"
    _write_stale(target)
    backup = tmp_path / "executor_loader.py.bak-test"

    rc = sync.main(["--check", "--target", str(target), "--source", str(LOADER)])
    assert rc == 1
    check_out = capsys.readouterr().out
    assert "status: STALE" in check_out
    assert target.read_text(encoding="utf-8") == STALE_LOADER

    rc = sync.main(
        [
            "--apply",
            "--target",
            str(target),
            "--source",
            str(LOADER),
            "--backup",
            str(backup),
        ]
    )
    assert rc == 0
    apply_out = capsys.readouterr().out
    assert f"backup: {backup}" in apply_out
    assert "contract: PASS" in apply_out
    assert target.read_bytes() == LOADER.read_bytes()
    assert backup.read_bytes() == STALE_LOADER.encode("utf-8")
    assert not (tmp_path / "live" / "harness" / "executor_loader.py.tmp").exists()

    rc = sync.main(["--check", "--target", str(target), "--source", str(LOADER)])
    assert rc == 0
    assert "status: UP_TO_DATE" in capsys.readouterr().out

    rc = sync.main(
        ["--rollback", "--target", str(target), "--backup", str(backup)]
    )
    assert rc == 0
    rollback_out = capsys.readouterr().out
    assert "rolled back" in rollback_out
    assert "该备份是旧 loader" in rollback_out
    assert target.read_text(encoding="utf-8") == STALE_LOADER


def test_apply_refuses_evidence_capable_target_without_force(tmp_path: Path, capsys):
    target = tmp_path / "harness" / "executor_loader.py"
    target.parent.mkdir(parents=True)
    target.write_text(
        LOADER.read_text(encoding="utf-8") + "\n# local newer comment\n",
        encoding="utf-8",
    )
    before = target.read_bytes()

    rc = sync.main(["--apply", "--target", str(target), "--source", str(LOADER)])
    assert rc == 2
    assert "--force" in capsys.readouterr().err
    assert target.read_bytes() == before

    rc = sync.main(
        ["--apply", "--target", str(target), "--source", str(LOADER), "--force"]
    )
    assert rc == 0
    assert target.read_bytes() == LOADER.read_bytes()


def test_apply_refuses_stale_source_and_keeps_target(tmp_path: Path, capsys):
    source = tmp_path / "stale_source.py"
    _write_stale(source)
    target = tmp_path / "live" / "harness" / "executor_loader.py"
    _write_stale(target)
    before = target.read_bytes()

    rc = sync.main(["--apply", "--target", str(target), "--source", str(source)])
    assert rc == 2
    assert "未通过 evidence.line 探针" in capsys.readouterr().err
    assert target.read_bytes() == before


def test_synced_live_file_is_what_bootstrap_embeds(tmp_path: Path, monkeypatch):
    target = tmp_path / "live" / "harness" / "executor_loader.py"
    _write_stale(target)
    assert (
        sync.main(["--apply", "--target", str(target), "--source", str(LOADER)])
        == 0
    )

    # `_executor_bundle()` 的取源点：Path(executor_loader.__file__).read_text()。
    monkeypatch.setattr(el.executor_loader, "__file__", str(target))
    bundle = el._executor_bundle(el.LeaseConfig())
    assert "EVIDENCE_LINE_FILE_NAME" in bundle["source"]
    assert "units_evidence_payload" in bundle["source"]

    embedded = tmp_path / "embedded_loader.py"
    embedded.write_text(bundle["source"], encoding="utf-8")
    report = sync.probe_loader(embedded)
    assert sync.evidence_contract(report) is True

    # 探针生成的证据字段与 loader 契约一致（不是只看源码字符串）。
    assert report["evidence_line_ok"] is True
    assert report["evidence_line"] is True
    assert report["evidence_json_line"] is True
