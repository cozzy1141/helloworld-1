#!/usr/bin/env python3
import json, os, tempfile, time, pathlib, sys
ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import cred  # noqa
import replenish_r8 as r8  # noqa
import provider_status as ps  # noqa


def test_mirror_write_failure_does_not_kill_lease():
    td = tempfile.TemporaryDirectory()
    base = pathlib.Path(td.name)
    os.environ["COLAB_LAB_CONFIG"] = str(base / "cfg")
    os.environ["COLAB_LAB_STATE"] = str(base / "state")
    (base / "state").mkdir()
    vault_path = base / "vault.json"
    key_path = base / "master.key"
    v = cred.Vault.init(vault_path, key_path)
    # force DB unavailable by overriding db_path to nonexistent dir? use vault source
    os.environ["COLAB_LAB_CRED_SOURCE"] = "db"
    import cred_db
    orig_upsert = cred_db.upsert_vault_entry
    def boom(*a, **k):
        raise cred_db.CredDBError("db down", "db_error")
    cred_db.upsert_vault_entry = boom
    # ensure db_available true
    orig_avail = cred_db.db_available
    cred_db.db_available = lambda p: True
    try:
        v.put("colab/account/a", {"token": "t"})
    finally:
        cred_db.upsert_vault_entry = orig_upsert
        cred_db.db_available = orig_avail
    assert v.get("colab/account/a") == {"token": "t"}
    st = v.mirror_status()
    assert st["degraded"] is True
    assert st["consecutive_failures"] >= 1
    td.cleanup()


def test_infra_failure_does_not_increment_account():
    tr = r8.AccountFailureTracker()
    backoff = r8.InfraBackoff()
    before = tr.consecutive_failures(1)
    backoff.on_infra_failure()
    assert tr.consecutive_failures(1) == before
    assert backoff.infra_failures == 1
    assert backoff.interval_s > 30.0


def test_account_failure_increments_and_cooldown():
    tr = r8.AccountFailureTracker()
    n = tr.record_account_failure(2, cooldown_s=10.0)
    assert n == 1
    assert tr.consecutive_failures(2) == 1
    assert tr.is_in_cooldown(2)


def test_cold_start_heartbeat_advances():
    td = tempfile.TemporaryDirectory()
    p = pathlib.Path(td.name) / "ensure-events.jsonl"
    before = 0.0
    r8.write_cold_start_heartbeat(p, ts=100.0)
    assert r8.heartbeat_advanced(p, before) is True
    td.cleanup()


def test_missing_state_unknown_not_zero():
    obs = r8.ProviderStateObserver(pathlib.Path(tempfile.mkdtemp()) / "missing.json")
    assert obs.read() is None
    assert r8.ProviderStateObserver.status_for_missing_or_stale(None) == "UNKNOWN"


def test_provider_colab_attribution_count_matches_fixture():
    fixture = {"provider": "colab", "updated_at": time.time(), "backends": [
        {"name": "a", "state": "active", "colab": "1"},
        {"name": "b", "state": "creating", "colab_account": "2"},
        {"name": "c", "state": "failed", "colab_attribution": "3"},
        {"name": "d", "state": "lost", "account": "4"},
    ]}
    doc = ps.normalize_status_doc(fixture)
    assert doc is not None
    assert len(doc["backends"]) == 4
    states = [b.get("colab_state") for b in doc["backends"]]
    assert states == ["active", "creating", "failed", "lost"]


def test_default_limits_zero():
    assert r8.DEFAULT_CONCURRENCY_LIMIT == 0
    assert r8.DEFAULT_RETRY_LIMIT == 0
    assert r8.DEFAULT_QUEUE_LIMIT == 0
    assert r8.is_unlimited(0) is True


def test_reconciliation_difference_explained():
    r = r8.ProviderStateObserver.reconcile(2, 3)
    assert r["difference"] == 1
    assert r["explanation"] != ""
