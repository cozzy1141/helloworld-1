#!/usr/bin/env python3
"""ROOTFIX-ACCTPREP：account_prep 的离线测试（临时 vault/state，全程不碰生产）。"""

from __future__ import annotations

import contextlib
import io
import json
import socket
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import account_prep as ap  # noqa: E402
import cred  # noqa: E402

MANUAL = ("primary", "cozzy1141", "cozzy1147", "cozzy1149")
AUTO = ("cozzy1146", "cozzy1148", "cozzy1163", "cozzy1178", "cozzy1180")
ALL = MANUAL + AUTO


class Fixture:
    def __init__(self, root: Path, *, staged: int = 3, enabled_all: bool = True):
        self.root = root
        self.config = root / "config"
        self.state = root / "state"
        self.policy = root / "policy"
        for d in (self.config, self.state, self.policy):
            d.mkdir(parents=True, exist_ok=True)
        self.state_file = self.config / "state.json"
        self.vault = self.config / "vault.json"
        self.key = self.config / "master.key"
        self.rotation_config = self.config / "rotation.json"
        self.account_map = self.state / "account-backends.json"
        self.rotation_state = self.state / "rotation.json"
        self.journal = self.state / "acctprep-journal.json"
        self.keepalive = root / "keepalive.sh"

        self.rotation_config.write_text(
            json.dumps(
                {
                    "enabled": True,
                    "pool": {"enabled": False, "min_serving": 0},
                    "reserved_ports": [19020],
                }
            )
        )
        ports = {
            "primary": ("colab-a", 19002),
            "cozzy1141": ("colab-b", 19003),
            "cozzy1147": ("colab-c", 19004),
            "cozzy1149": ("colab-d", 19005),
            "cozzy1146": ("colab-e", 19007),
            "cozzy1148": ("colab-f", 19008),
            "cozzy1163": ("colab-g", 19009),
            "cozzy1178": ("colab-h", 19010),
            "cozzy1180": ("colab-i", 19011),
        }
        self.account_map.write_text(
            json.dumps(
                {
                    "version": 1,
                    "updated": 0.0,
                    "accounts": {
                        slug: {
                            "backend": ports[slug][0],
                            "port": ports[slug][1],
                            "source": "auto",
                            "assigned_at": 0.0,
                        }
                        for slug in AUTO
                    },
                    "migrations": {
                        "primary": {
                            "backend": "colab-a",
                            "from_port": 19002,
                            "to_port": 19006,
                            "state": "done",
                            "assigned_at": 0.0,
                            "activated_at": 0.0,
                        }
                    },
                }
            )
        )
        accounts = {}
        for slug in ALL:
            accounts[slug] = {
                "slug": slug,
                "email": f"{slug}@example.com",
                "enabled": enabled_all,
                "added_at": 0.0,
                "last_used": None,
                "consecutive_failures": 0,
                "cooldown_until": 0.0,
                "last_error": "",
            }
        # 休整目标带上冷却/失败计数，验证 rollback 是否原样恢复。
        accounts["cozzy1141"].update(
            cooldown_until=123.5, consecutive_failures=3, last_error="quota"
        )
        accounts["cozzy1147"].update(cooldown_until=456.5, consecutive_failures=1)
        self.state_file.write_text(json.dumps({"accounts": accounts, "jobs": [], "leases": {}}))
        self.rotation_state.write_text(
            json.dumps(
                {
                    "capacity": {
                        "accounts": 9,
                        "min_serving": 4,
                        "serviceable": 4,
                        "unreachable": [],
                    },
                    "budget_allocation": {
                        "accounts": 9,
                        "floor": 5,
                        "mean_lifetime_s": 5215.6,
                        "lifetime_source": "events",
                        "per_account_starts": 14,
                        "total_starts_24h": 126,
                    },
                }
            )
        )
        self.keepalive.write_text(
            "#!/usr/bin/env bash\npython3 colab_proxy.py \\\n"
            + " \\\n".join(
                f"  --upstream colab-{name}=127.0.0.1:{port}"
                for name, port in (
                    ("a", 19006),
                    ("b", 19003),
                    ("c", 19004),
                    ("d", 19005),
                    ("e", 19007),
                    ("f", 19008),
                    ("g", 19009),
                    ("h", 19010),
                    ("i", 19011),
                )
            )
            + "\n"
        )
        cred.Vault.init(self.vault, self.key)
        v = cred.Vault(self.vault, self.key)
        for slug in ALL:
            v.put(f"colab/account/{slug}", {"token": "SYNTHETIC", "refresh_token": "SYNTHETIC"})
        for slug in ap.RESERVED_SLUGS[:staged]:
            v.put(
                f"colab/account/{slug}",
                {
                    "token": "SYNTHETIC-STAGED",
                    "refresh_token": "SYNTHETIC",
                    "client_id": "client",
                    "client_secret": "secret",
                },
            )
        self.v = v

    def args(self, *extra: str) -> list[str]:
        return list(extra) + [
            "--config-dir",
            str(self.config),
            "--state-dir",
            str(self.state),
            "--policy-dir",
            str(self.policy),
            "--keepalive",
            str(self.keepalive),
            "--journal",
            str(self.journal),
        ]

    def run(self, *extra: str) -> tuple[int, str]:
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = ap.main(self.args(*extra))
        return rc, buf.getvalue()

    def accounts(self) -> dict[str, dict]:
        return json.loads(self.state_file.read_text())["accounts"]

    def mapping(self) -> dict:
        return json.loads(self.account_map.read_text())


class AccountPrepDryRunTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(Path(self.tmp.name))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_dry_run_reads_only(self) -> None:
        before_state = self.fx.state_file.read_bytes()
        before_map = self.fx.account_map.read_bytes()
        before_vault = self.fx.vault.read_bytes()
        before_policy = sorted(p.name for p in self.fx.policy.iterdir())
        rc, out = self.fx.run("--dry-run")
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.fx.state_file.read_bytes(), before_state)
        self.assertEqual(self.fx.account_map.read_bytes(), before_map)
        self.assertEqual(self.fx.vault.read_bytes(), before_vault)
        self.assertEqual(sorted(p.name for p in self.fx.policy.iterdir()), before_policy)
        self.assertIn("当前仅解析，未写任何文件", out)
        self.assertIn("cozzy1181", out)
        self.assertNotIn("SYNTHETIC", out)
        self.assertNotIn("secret", out)

    def test_json_has_sampling_contract(self) -> None:
        rc, out = self.fx.run("--dry-run", "--json")
        self.assertEqual(rc, 0)
        doc = json.loads(out)
        self.assertTrue(doc["ok"])
        self.assertEqual(doc["ready_new"], list(ap.RESERVED_SLUGS))
        sample = doc["serviceable_sampling"]
        self.assertEqual(sample["target_ratio"], 0.99)
        self.assertIn("capacity.serviceable", sample["fields"])
        self.assertEqual(doc["budget_after"]["accounts"], 9)

    def test_new_accounts_avoid_reserved_port(self) -> None:
        cfg = json.loads(self.fx.rotation_config.read_text())
        cfg["reserved_ports"] = [19012]
        self.fx.rotation_config.write_text(json.dumps(cfg))
        plan = ap.build_plan(ap.resolve_paths(ap.build_parser().parse_args(self.fx.args())))
        ports = {row.slug: row.port for row in plan.rows}
        self.assertNotIn(19012, ports.values())
        self.assertEqual([ports[s] for s in ap.RESERVED_SLUGS], [19013, 19014, 19015])
        self.assertEqual(
            [row.backend for row in plan.rows if row.slug in ap.RESERVED_SLUGS],
            ["colab-j", "colab-k", "colab-l"],
        )

    def test_new_accounts_avoid_bound_port(self) -> None:
        sock = socket.socket()
        try:
            sock.bind(("127.0.0.1", 19012))
            sock.listen(1)
        except OSError:
            sock.close()
            self.skipTest("19012 已被占用，跳过试绑避让用例")
        try:
            plan = ap.build_plan(ap.resolve_paths(ap.build_parser().parse_args(self.fx.args())))
            ports = [row.port for row in plan.rows if row.slug in ap.RESERVED_SLUGS]
            self.assertNotIn(19012, ports)
            self.assertEqual(ports, [19013, 19014, 19015])
        finally:
            sock.close()

    def test_budget_projection_uses_state_mean_lifetime(self) -> None:
        plan = ap.build_plan(ap.resolve_paths(ap.build_parser().parse_args(self.fx.args())))
        self.assertEqual(plan.budget_before["lifetime_source"], "events")
        self.assertAlmostEqual(plan.budget_before["mean_lifetime_s"], 5215.6)
        self.assertEqual(plan.budget_before["accounts"], 9)
        self.assertEqual(plan.budget_after["accounts"], 9)

    def test_proxy_coverage_gap_reported(self) -> None:
        plan = ap.build_plan(ap.resolve_paths(ap.build_parser().parse_args(self.fx.args())))
        self.assertTrue(any("colab-j" in gap for gap in plan.proxy_gaps))
        self.fx.keepalive.write_text(
            self.fx.keepalive.read_text()
            + "  --upstream colab-j=127.0.0.1:19012\n"
            + "  --upstream colab-k=127.0.0.1:19013\n"
            + "  --upstream colab-l=127.0.0.1:19014\n"
        )
        plan = ap.build_plan(ap.resolve_paths(ap.build_parser().parse_args(self.fx.args())))
        self.assertEqual([g for g in plan.proxy_gaps if "colab-" in g], [])

    def test_conflict_blocks_apply(self) -> None:
        accounts = self.fx.accounts()
        accounts["cozzy1181"] = dict(accounts["cozzy1180"], slug="cozzy1181", email="x@example.com")
        self.fx.state_file.write_text(json.dumps({"accounts": accounts}))
        rc, out = self.fx.run("--dry-run")
        self.assertEqual(rc, 1)
        self.assertIn("冲突", out)
        rc, out = self.fx.run("--apply", "--yes")
        self.assertEqual(rc, 1)
        self.assertIn("拒绝执行", out)
        self.assertTrue(self.fx.accounts()["cozzy1181"]["enabled"])

    def test_one_staged_blocks_apply(self) -> None:
        fx = Fixture(Path(self.tmp.name) / "one", staged=1)
        rc, out = fx.run("--apply", "--yes")
        self.assertEqual(rc, 1)
        self.assertIn("至少需要 2 个", out)
        self.assertTrue(fx.accounts()["cozzy1141"]["enabled"])


class AccountPrepApplyTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(Path(self.tmp.name))

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_apply_disables_rest_and_enables_new(self) -> None:
        rc, out = self.fx.run("--apply", "--yes", "--reason", "test")
        self.assertEqual(rc, 0, out)
        accounts = self.fx.accounts()
        for slug in ap.REST_SLUGS:
            self.assertFalse(accounts[slug]["enabled"], slug)
            self.assertTrue(self.fx.v.names().count(f"colab/account/{slug}") == 1)  # 凭据保留
        for slug in ap.RESERVED_SLUGS:
            self.assertTrue(accounts[slug]["enabled"], slug)
        mapping = self.fx.mapping()
        self.assertEqual(mapping["accounts"]["cozzy1181"]["backend"], "colab-j")
        self.assertEqual(mapping["accounts"]["cozzy1183"]["port"], 19014)
        # 手写账号的映射在 rotation.json 里，休整不改它（映射永不回收）
        cfg, configs, _ = ap.rc.load_rotation_config(
            self.fx.rotation_config, mapping_path=self.fx.account_map
        )
        self.assertEqual(configs["cozzy1141"].backend, "colab-b")
        self.assertEqual(configs["cozzy1141"].port, 19003)
        self.assertTrue((self.fx.policy / "colab-j.json").exists())
        self.assertTrue(self.fx.journal.exists())
        self.assertNotIn("SYNTHETIC", out)

    def test_apply_is_idempotent(self) -> None:
        self.fx.run("--apply", "--yes")
        snapshot = self.fx.state_file.read_bytes(), self.fx.account_map.read_bytes()
        rc, out = self.fx.run("--apply", "--yes")
        self.assertEqual(rc, 0, out)
        self.assertIn("无需变更", out)
        self.assertEqual(
            (self.fx.state_file.read_bytes(), self.fx.account_map.read_bytes()), snapshot
        )

    def test_apply_requires_yes(self) -> None:
        rc, out = self.fx.run("--apply")
        self.assertEqual(rc, 2)
        self.assertIn("--apply --yes", out)
        self.assertTrue(self.fx.accounts()["cozzy1141"]["enabled"])

    def test_rollback_restores_exact_prior(self) -> None:
        self.fx.run("--apply", "--yes")
        rc, out = self.fx.run("--rollback", "--yes")
        self.assertEqual(rc, 0, out)
        accounts = self.fx.accounts()
        for slug in ap.REST_SLUGS:
            self.assertTrue(accounts[slug]["enabled"], slug)
        self.assertEqual(accounts["cozzy1141"]["cooldown_until"], 123.5)
        self.assertEqual(accounts["cozzy1141"]["consecutive_failures"], 3)
        self.assertEqual(accounts["cozzy1141"]["last_error"], "quota")
        for slug in ap.RESERVED_SLUGS:
            self.assertFalse(accounts[slug]["enabled"], slug)
            self.assertIn(f"colab/account/{slug}", self.fx.v.names())
        self.assertIn("cozzy1181", self.fx.mapping()["accounts"])
        # 回滚幂等
        rc, out = self.fx.run("--rollback", "--yes")
        self.assertIn("无需变更", out)

    def test_reapply_reuses_mapping(self) -> None:
        self.fx.run("--apply", "--yes")
        mapping_first = self.fx.mapping()["accounts"]
        self.fx.run("--rollback", "--yes")
        self.fx.run("--apply", "--yes")
        mapping_second = self.fx.mapping()["accounts"]
        for slug in ap.RESERVED_SLUGS:
            self.assertEqual(mapping_first[slug], mapping_second[slug], slug)

    def test_adopt_admin_ui_created_account(self) -> None:
        accounts = self.fx.accounts()
        accounts["cozzy1181"] = dict(
            accounts["cozzy1180"], slug="cozzy1181", email="new@example.com", enabled=True
        )
        self.fx.state_file.write_text(json.dumps({"accounts": accounts}))
        rc, out = self.fx.run("--dry-run")
        self.assertEqual(rc, 1)
        self.assertIn("--adopt cozzy1181", out)
        rc, out = self.fx.run("--apply", "--yes", "--adopt", "cozzy1181")
        self.assertEqual(rc, 0, out)
        self.assertIn("接管 cozzy1181", out)
        self.assertEqual(out.count("已由 admin UI 启用"), 1)
        rc, out = self.fx.run("--rollback", "--yes")
        self.assertEqual(rc, 0, out)
        self.assertFalse(self.fx.accounts()["cozzy1181"]["enabled"])
        self.assertIn("colab/account/cozzy1181", self.fx.v.names())

    def test_list_stage(self) -> None:
        rc, out = self.fx.run("--list-stage")
        self.assertEqual(rc, 0)
        self.assertIn("cozzy1181", out)
        self.assertIn("目标：vault=是、enabled=否", out)


class _FakeCredentials:
    def to_json(self) -> str:
        return json.dumps(
            {
                "token": "SYNTHETIC",
                "refresh_token": "SYNTHETIC",
                "client_id": "cid",
                "client_secret": "csecret",
                "expiry": "2026-01-01T00:00:00Z",
            }
        )


class _FakeFlow:
    def __init__(self) -> None:
        self.redirect_uri = ""
        self.credentials = None

    @classmethod
    def from_client_config(cls, client_config, scopes):
        return cls()

    def authorization_url(self, **kwargs):
        assert kwargs.get("code_challenge_method") == "S256"
        return "https://accounts.example/auth?client_id=cid&state=STATE1", "STATE1"

    def fetch_token(self, authorization_response=None, code_verifier=None):
        assert code_verifier and "code=CODE1" in authorization_response
        self.credentials = _FakeCredentials()


class AccountPrepStageTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.fx = Fixture(Path(self.tmp.name), staged=0)
        self.patch = mock.patch.object(
            ap, "_oauth_modules", return_value=(_FakeFlow, {"installed": {}}, ["scope"])
        )
        self.patch.start()

    def tearDown(self) -> None:
        self.patch.stop()
        self.tmp.cleanup()

    def test_stage_writes_vault_only(self) -> None:
        state_before = self.fx.state_file.read_bytes()
        map_before = self.fx.account_map.read_bytes()
        rc, out = self.fx.run("--stage-start", "--slug", "cozzy1181")
        self.assertEqual(rc, 0, out)
        self.assertIn("https://accounts.example/auth", out)
        rc, out = self.fx.run(
            "--stage-finish",
            "--slug",
            "cozzy1181",
            "--redirect-url",
            "http://localhost:8765/?state=STATE1&code=CODE1",
        )
        self.assertEqual(rc, 0, out)
        self.assertIn("state.json / rotation.json / account-backends.json 均未改动", out)
        self.assertIn("colab/account/cozzy1181", self.fx.v.names())
        self.assertNotIn("SYNTHETIC", out)
        self.assertNotIn("csecret", out)
        self.assertEqual(self.fx.state_file.read_bytes(), state_before)
        self.assertEqual(self.fx.account_map.read_bytes(), map_before)
        self.assertEqual(self.fx.accounts().keys() & set(ap.RESERVED_SLUGS), set())
        rc, out = self.fx.run(
            "--stage-finish",
            "--slug",
            "cozzy1181",
            "--redirect-url",
            "http://localhost:8765/?state=STATE1&code=CODE1",
        )
        self.assertEqual(rc, 2)  # state 已消费

    def test_sample_serviceable(self) -> None:
        rc, out = self.fx.run("--sample-serviceable", "--duration", "0")
        self.assertEqual(rc, 0, out)
        self.assertIn("serviceable=4", out)
        self.assertIn("100.00%", out)


if __name__ == "__main__":
    unittest.main()
