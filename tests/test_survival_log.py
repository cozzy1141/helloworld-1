#!/usr/bin/env python3
"""SNT1 生存日志：schema 校验、写入器幂等/fsync/截断容忍、fold、sessions join、三源钩子。"""

from __future__ import annotations

import json
import sys
import threading
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import survival_log as sl  # noqa: E402

T0 = 1_800_000_000.0


@pytest.fixture()
def log_path(tmp_path):
    return tmp_path / "survival-events.jsonl"


def test_event_schema_validate():
    good = {"ts": T0, "ts_iso": "x", "provider": "kaggle", "account": "a",
            "lease_id": "L1", "seq": 1, "event": "active", "data": {}}
    assert sl.validate_event(good) == []
    bad = dict(good)
    del bad["seq"]
    bad["provider"] = "nope"
    errs = sl.validate_event(bad)
    assert "missing:seq" in errs and any(e.startswith("bad_provider") for e in errs)


def test_write_read_roundtrip_and_schema(log_path):
    log = sl.SurvivalEventLog(log_path)
    assert log.append("kaggle", "acct", "L1", sl.EVENT_REGISTER_START, {"ref": "r"}, ts=T0)
    assert log.append("kaggle", "acct", "L1", sl.EVENT_ACTIVE, {}, ts=T0 + 5)
    evs = log.events("L1")
    assert [e["seq"] for e in evs] == [1, 2]
    assert all(sl.validate_event(e) == [] for e in evs)
    assert log.events("OTHER") == []
    assert log.lease_ids() == ["L1"]


def test_idempotent_lease_seq(log_path):
    log = sl.SurvivalEventLog(log_path)
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=3) is True
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=3) is False
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=2) is False
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=4) is True
    assert log.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0) is True  # auto seq=5
    assert len(log.events("L1")) == 3
    # 重开后幂等仍成立（索引从文件恢复）
    log2 = sl.SurvivalEventLog(log_path)
    assert log2.append("colab", "a", "L1", sl.EVENT_ALIVE, ts=T0, seq=5) is False
    assert len(log2.events("L1")) == 3


def test_truncated_tail_tolerated_and_repaired(log_path):
    log = sl.SurvivalEventLog(log_path)
    log.append("kaggle", "a", "L1", sl.EVENT_REGISTER_START, ts=T0)
    log.append("kaggle", "a", "L1", sl.EVENT_ACTIVE, ts=T0 + 1)
    with open(log_path, "ab") as fh:
        fh.write(b'{"ts": 99, "lease_id": "L1", "seq": 3, "ev')  # 截断尾行
    log2 = sl.SurvivalEventLog(log_path)
    assert [e["seq"] for e in log2.events("L1")] == [1, 2]
    assert log2.append("kaggle", "a", "L1", sl.EVENT_ALIVE, ts=T0 + 2) is True
    log3 = sl.SurvivalEventLog(log_path)
    assert [e["seq"] for e in log3.events("L1")] == [1, 2, 3]
    # 完整但缺换行的尾行：补换行而不是丢弃
    with open(log_path, "ab") as fh:
        fh.write(json.dumps({"ts": T0 + 3, "ts_iso": "x", "provider": "kaggle", "account": "a",
                             "lease_id": "L1", "seq": 4, "event": "alive", "data": {}}).encode())
    log4 = sl.SurvivalEventLog(log_path)
    assert [e["seq"] for e in log4.events("L1")] == [1, 2, 3, 4]


def test_missing_and_empty_file(log_path):
    log = sl.SurvivalEventLog(log_path)
    assert log.events() == [] and log.lease_ids() == [] and log.fold("NOPE") is not None
    log_path.write_text("")
    assert sl.SurvivalEventLog(log_path).events() == []


def test_concurrent_append_unique_seq(log_path):
    log = sl.SurvivalEventLog(log_path)
    def worker(n):
        for i in range(50):
            assert log.append("modelscope", "a", "L1", sl.EVENT_ALIVE, ts=T0 + i)
    threads = [threading.Thread(target=worker, args=(n,)) for n in range(4)]
    for t in threads: t.start()
    for t in threads: t.join()
    seqs = sorted(e["seq"] for e in log.events("L1"))
    assert seqs == list(range(1, 201))


def test_default_paths_are_provider_specific(tmp_path, monkeypatch):
    monkeypatch.delenv(sl.ENV_LOG_PATH, raising=False)
    monkeypatch.setattr(sl.Path, "home", staticmethod(lambda: tmp_path))
    assert sl.default_log_path("kaggle") == tmp_path / ".local/state/colab-lab/kaggle-survival.jsonl"
    assert sl.default_log_path("colab") == tmp_path / ".local/state/colab-lab/colab-survival.jsonl"
    assert sl.default_log_path("modelscope") == tmp_path / ".local/state/colab-lab/modelscope-survival.jsonl"


def test_record_defaults_follow_provider(tmp_path, monkeypatch):
    monkeypatch.delenv(sl.ENV_LOG_PATH, raising=False)
    monkeypatch.setattr(sl.Path, "home", staticmethod(lambda: tmp_path))
    sl._LOGS.clear()
    for provider in sl.PROVIDERS:
        assert sl.record(provider, "acct", provider, sl.EVENT_ACTIVE, ts=T0)
        path = sl.default_log_path(provider)
        assert path.name == f"{provider}-survival.jsonl"
        assert sl.SurvivalEventLog(path).events(provider)[0]["provider"] == provider
    sl._LOGS.clear()


def test_record_never_raises(log_path):
    assert sl.record("kaggle", "a", "L1", sl.EVENT_ACTIVE, path=log_path, ts=T0) is True
    # 父路径是普通文件 → mkdir/open 必然失败，record 必须吞掉异常返回 False
    blocker = log_path.parent / "blocker"
    blocker.write_text("x")
    assert sl.record("kaggle", "a", "L2", sl.EVENT_ACTIVE, path=blocker / "f.jsonl") is False


def _full_lease_log(log_path):
    log = sl.SurvivalEventLog(log_path)
    log.append("kaggle", "acct", "L1", sl.EVENT_REGISTER_START, ts=T0)
    log.append("kaggle", "acct", "L1", sl.EVENT_QUEUED, ts=T0 + 60)
    log.append("kaggle", "acct", "L1", sl.EVENT_RUNNING, ts=T0 + 540)
    log.append("kaggle", "acct", "L1", sl.EVENT_ACTIVE, ts=T0 + 600)
    log.append("kaggle", "acct", "L1", sl.EVENT_ALIVE, ts=T0 + 1200)
    log.append("kaggle", "acct", "L1", sl.EVENT_DEATH, {"cause": "kernel_error", "lost": True}, ts=T0 + 5000)
    log.append("kaggle", "acct", "L1", sl.EVENT_SUCCESSOR, {"successor_id": "L2", "gap_s": 45}, ts=T0 + 5045)
    return log


def test_fold_full_record(log_path):
    log = _full_lease_log(log_path)
    rec = log.fold("L1", now=T0 + 6000)
    canonical = {
        "lease_id", "provider", "account", "generation", "t_allocate",
        "t_kernel_start", "queue_s", "t_register", "setup_s", "state_timeline",
        "starts_24h_at_alloc", "quota_tier", "last_alive_probe", "first_dead_probe",
        "death_cause", "successor", "sessions",
    }
    assert canonical <= rec.keys()
    assert rec["provider"] == "kaggle" and rec["account"] == "acct" and rec["lease_id"] == "L1"
    assert rec["generation"] is None and rec["quota_tier"] is None
    assert rec["successor"] == {"lease_id": "L2", "gap_s": 45.0}
    assert rec["queue_s"] == 540.0 and rec["register_s"] == 600.0 and rec["t_register"] == T0 + 600
    assert rec["last_alive"] == T0 + 1200
    assert rec["death_interval"] == 4400.0 and rec["death_cause"] == "kernel_error"
    assert rec["successor_gap"] == 45.0
    assert rec["busy_timeline"] == [[T0 + 600, T0 + 5000]]
    assert rec["starts_24h"] == 1 and rec["regime"] == "lost"
    assert rec["sessions"] == [] and rec["checkpoint_loss_min"] is None


def test_fold_death_interval_and_planned_regime(log_path):
    log = sl.SurvivalEventLog(log_path)
    log.append("colab", "acct", "C1", sl.EVENT_REGISTER_START, ts=T0)
    log.append("colab", "acct", "C1", sl.EVENT_ACTIVE, {"pi_version": "0.9.1"}, ts=T0 + 30)
    log.append("colab", "acct", "C1", sl.EVENT_DRAINING, ts=T0 + 39600)
    log.append("colab", "acct", "C1", sl.EVENT_DEATH, {"cause": "drained", "lost": False}, ts=T0 + 39900)
    rec = log.fold("C1", now=T0 + 40000)
    # colab 无排队事件：queue_s=0，register_s=注册总耗时
    assert rec["queue_s"] == 0.0 and rec["register_s"] == 30.0
    assert rec["death_interval"] == 39870.0 and rec["regime"] == "planned"
    assert rec["busy_timeline"] == [[T0 + 30, T0 + 39900]]
    assert rec["pi_version"] == "0.9.1"


def test_sessions_join_and_checkpoint_loss(log_path):
    log = _full_lease_log(log_path)
    sessions = [
        {"session_id": "s1", "lease_id": "L1", "started_at": T0 + 700,
         "last_checkpoint_at": T0 + 4800, "pi_version": "0.9.1"},
        {"session_id": "s2", "lease_id": "OTHER", "started_at": T0, "last_checkpoint_at": T0},
    ]
    rec = log.fold("L1", sessions=sessions, now=T0 + 6000)
    assert [s["session_id"] for s in rec["sessions"]] == ["s1"]
    assert abs(rec["checkpoint_loss_min"] - (5000 - 4800) / 60.0) < 1e-3
    assert rec["pi_version"] == "0.9.1"


def test_load_sessions_skips_bad_lines(tmp_path):
    sp = tmp_path / "sessions.jsonl"
    sp.write_text('{"session_id": "s1", "lease_id": "L1"}\nnot-json\n{"session_id": "s2"}\n')
    sess = sl.load_sessions(sp)
    assert [s["session_id"] for s in sess] == ["s1", "s2"]
    assert sl.load_sessions(tmp_path / "missing.jsonl") == []


def test_t104708_fixture_fold():
    """真实 Kaggle T104708 事件序列 fixture 的离线 fold 证据。"""
    fixture = ROOT / "tests" / "fixtures" / "survival-t104708-events.jsonl"
    log = sl.SurvivalEventLog(fixture)
    rec = log.fold("T104708", now=T0 + 40000)
    assert rec["provider"] == "kaggle" and rec["account"] == "kaggle-acct-a"
    assert rec["queue_s"] == 540.0 and rec["setup_s"] == 600.0
    assert rec["register_s"] == rec["setup_s"] == 600.0
    assert rec["t_register"] == T0 + 600 and rec["last_alive_probe"] == T0 + 1800
    assert rec["first_dead_probe"] == T0 + 39900
    assert rec["death_cause"] == "drained" and rec["regime"] == "planned"
    assert rec["death_interval"] == 39300.0
    assert rec["successor_gap"] == 62.0
    assert rec["successor"] == {"lease_id": "T104709", "gap_s": 62.0}
    assert rec["state_timeline"] == [[T0 + 600, T0 + 39900]]
    assert rec["busy_timeline"] == rec["state_timeline"]
    assert rec["starts_24h_at_alloc"] == rec["starts_24h"] == 2  # T104708 + T104709
    all_recs = log.fold_all(now=T0 + 40000)
    assert set(all_recs) == {"T104708", "T104709"}
    assert all_recs["T104709"]["regime"] == "active"


# ── 三源钩子定向测试 ─────────────────────────────────────────────────────

@pytest.fixture()
def survival_env(tmp_path, monkeypatch):
    p = tmp_path / "hook-events.jsonl"
    monkeypatch.setenv(sl.ENV_LOG_PATH, str(p))
    sl._LOGS.clear()
    yield p
    sl._LOGS.clear()


def test_kaggle_hooks_write_events(tmp_path, survival_env):
    import kaggle_lease as kl

    token = tmp_path / "token"
    token.write_text("a:fake\n")
    acct = kl.KaggleAccount(slug="a", username="a", token_file=str(token), enabled=True,
                            max_starts_per_day=10, max_concurrent=1)
    cfg = kl.KaggleLeaseConfig(
        state_file=str(tmp_path / "lease.json"), claim_url="http://x", claim_backend="kaggle",
        claim_ttl_s=600, nonce_channel="env", session_max_s=43200, drain_at_s=39600,
        drain_grace_s=300, register_timeout_s=1800, max_starts_per_day=10,
        bootstrap_path=str(ROOT / "kaggle" / "bootstrap.py"),
    )

    class Api:
        def push(self, spec, env): self.ref = spec.ref
        def status(self, ref, env): return "running"
        def delete(self, ref, env): pass
        def datasets_upsert(self, d, env): pass
        def datasets_delete(self, ref, env): pass

    class Issuer:
        def issue(self, backend="kaggle", ttl=600): return "n"

    ctrl = kl.KaggleLeaseController(
        cfg, [acct], api=Api(), store=kl.LeaseStore(tmp_path / "state.json"),
        budget=kl.StartBudget(tmp_path / "budget.json", 10), claimer=Issuer(),
        channel=kl.KernelNonceChannel("env"),
        builder=kl.KernelBuilder(cfg.bootstrap_path, root=tmp_path / "k"), now=lambda: T0,
    )
    rec = ctrl._start_lease(acct, T0)
    assert rec is not None
    ctrl._tick_lease(rec, T0 + 600)   # queued -> running -> active
    ctrl._retire(rec, "kernel_error", T0 + 5000, lost=True)
    log = sl.SurvivalEventLog(survival_env)
    names = [e["event"] for e in log.events(rec["id"])]
    assert names == [sl.EVENT_REGISTER_START, sl.EVENT_RUNNING, sl.EVENT_ACTIVE, sl.EVENT_DEATH]
    death = log.events(rec["id"])[-1]
    assert death["data"]["cause"] == "kernel_error" and death["data"]["lost"] is True


def test_modelscope_hooks_write_events(tmp_path, survival_env):
    import modelscope_lease as ml

    site = ml.SiteConfig(name="www", api_base="https://www.modelscope.cn/api/v1",
                         studio_git_base="https://www.modelscope.cn",
                         app_domain="modelscope.cn", hardware="cpu")
    acct = ml.MsAccount(slug="stickland", site="www", owner="stickland", enabled=True,
                        max_deploys_per_day=20, max_concurrent=1)
    table = ml.SiteTable(sites=[site], accounts=[acct])
    cfg = ml.MsLeaseConfig(state_file=str(tmp_path / "ms.json"), session_max_s=43200,
                           drain_at_s=39600, drain_grace_s=300, register_timeout_s=1800,
                           max_deploys_per_day=20, claim_url="http://x", claim_backend="modelscope",
                           claim_ttl_s=600, max_wake_attempts=3, max_probe_failures=5)

    class Api:
        def stop(self, space): pass

    class Issuer:
        def issue(self, backend="modelscope", ttl=600): return "n"

    ctrl = ml.ModelscopeLeaseController(
        cfg, table, api_factory=lambda a, s: Api(), store=ml.LeaseStore(tmp_path / "st.json"),
        budget=ml.DeployBudget(tmp_path / "b.json", 20), claimer=Issuer(),
        channel=ml.StudioNonceChannel("env"), builder=object(), pusher=object(),
        token_loader=lambda p: "t", now=lambda: T0,
    )
    rec = {"id": "stickland/bridge-ms-stickland#g1", "account": "stickland", "owner": "stickland",
           "repo": "bridge-ms-stickland", "status": ml.LEASE_ACTIVE, "started": T0}
    ctrl._retire(rec, "platform_stopped", T0 + 100, lost=True)
    log = sl.SurvivalEventLog(survival_env)
    evs = log.events(rec["id"])
    assert [e["event"] for e in evs] == [sl.EVENT_DEATH]
    assert evs[0]["provider"] == "modelscope" and evs[0]["data"]["cause"] == "platform_stopped"


def test_colab_hooks_write_events(tmp_path, survival_env):
    import executor_lease as el
    import scheduler as sch  # StateStore 与既有测试一致

    OK_STDOUT = ("__BRIDGE_PID__ 4242\n__BRIDGE_NODE__ 22.23.4\n__BRIDGE_PI__ 1.5.2\n"
                 "__BRIDGE_BOOTSTRAP__ ok\n")

    class RT:
        def allocate(self, token, accelerator, notebook_hash=None):
            return {"endpoint": "m-s-test", "proxy_url": "https://p.invalid",
                    "proxy_token": "pt"}
        def start_keepalive(self, token, endpoint):
            return threading.Event()
        def create_session(self, proxy_url, proxy_token):
            return "k1"
        def execute_code(self, proxy_url, proxy_token, kernel_id, code, **kw):
            return OK_STDOUT, "", 0
        def unassign(self, token, endpoint):
            pass
        def allocate_existing(self, token, accelerator, notebook_hash=None, *, endpoint=""):
            return {"endpoint": "m-s-test", "proxy_url": "https://p.invalid",
                    "proxy_token": "pt"}

    store = sch.StateStore(tmp_path / "state.json")
    cfg = el.LeaseConfig(bridge_url="https://x/bridge", bridge_sha256="deadbeef",
                         ttl_s=3600, monitor_interval_s=60, sync_workspace=False,
                         # create() 预检源头凭据：临时根 + 假凭据，不碰真实文件。
                         workspace_src_root=str(tmp_path))
    cred_dir = tmp_path / "newapi" / ".secrets"
    cred_dir.mkdir(parents=True, exist_ok=True)
    (cred_dir / "git-credentials").write_text(
        "https://sentinel-user:sentinel-pass@github.com\n"
    )
    rt = RT()
    mgr2 = el.LeaseManager(
        store, token_for=lambda slug: "t", relay_token="relay",
        config=cfg, allocate=rt.allocate, start_keepalive=rt.start_keepalive,
        create_session=rt.create_session, execute_code=rt.execute_code,
        unassign=rt.unassign, allocate_existing=rt.allocate_existing,
    )
    rec = mgr2.create("primary", async_=False)
    assert rec["status"] == el.LEASE_ACTIVE
    mgr2.stop(rec["id"], reason="ttl", async_=False)
    log = sl.SurvivalEventLog(survival_env)
    names = [e["event"] for e in log.events(rec["id"])]
    assert names == [sl.EVENT_REGISTER_START, sl.EVENT_ACTIVE, sl.EVENT_DEATH]
    assert log.events(rec["id"])[1]["data"]["pi_version"] == "1.5.2"
    assert log.events(rec["id"])[-1]["data"]["cause"] == "ttl"
    mgr2.shutdown()
