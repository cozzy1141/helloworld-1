#!/usr/bin/env python3
"""魔搭租约控制器（``harness/modelscope_lease.py``）的离线测试。

全部 mock：不触网、不调用真实魔搭 API、**不读任何 staging token 值**
（token 加载器一律注入假串，用来断言它不会出现在任何落盘/日志面）。
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

import sys

REPO = Path(__file__).resolve().parents[1]
if str(REPO / "harness") not in sys.path:
    sys.path.insert(0, str(REPO / "harness"))

import modelscope_lease as ml  # noqa: E402

CONFIG = REPO / "harness" / "modelscope-accounts.json"
TOKEN_SENTINEL = "ms-TOKEN-SENTINEL-do-not-leak"
NONCE_SENTINEL = "NONCE-PLAINTEXT-SENTINEL"


class FakeClaimer:
    """假签发器：可预测的 nonce 明文，便于断言「不出现在任何持久面」。"""

    def __init__(self, prefix: str = ""):
        self.prefix = prefix or NONCE_SENTINEL
        self.issued: list[str] = []

    def issue(self, backend: str = "modelscope", ttl: int = 600) -> str:
        nonce = f"{self.prefix}-{len(self.issued) + 1}"
        self.issued.append(nonce)
        return nonce


class FakeStudioApi:
    """内存版平台 API：记录调用序，secrets/variables 值只留在内存。"""

    def __init__(self, status: str = "running", host: str = ""):
        self.status_value = status
        self.host = host
        self.calls: list[tuple[str, str]] = []
        self.secret_values: dict[str, dict[str, str]] = {}
        self.variable_values: dict[str, dict[str, str]] = {}
        self.created: set[str] = set()
        self.failures: dict[str, Exception] = {}
        self.created_count = 0

    # —— 记录 ——
    def _record(self, op: str, space) -> None:
        self.calls.append((op, space.name))
        if op in self.failures:
            raise self.failures[op]

    def ops(self) -> list[str]:
        return [op for op, _ in self.calls]

    def count(self, op: str) -> int:
        return self.ops().count(op)

    # —— 平台操作 ——
    def create(self, space, cfg) -> bool:
        self._record("create", space)
        self.created_count += 1
        fresh = space.name not in self.created
        self.created.add(space.name)
        return fresh

    def deploy(self, space) -> None:
        self._record("deploy", space)
        self.status_value = "deploying"

    def stop(self, space) -> None:
        self._record("stop", space)
        self.status_value = "stopped"

    def status(self, space):
        self._record("status", space)
        return ml.StudioInfo(
            status=self.status_value, host=self.host, app_port=7860, raw={}
        )

    def put_secret(self, space, key: str, value: str) -> None:
        self._record("put_secret", space)
        self.secret_values.setdefault(space.name, {})[key] = value

    def put_variable(self, space, key: str, value: str) -> None:
        self._record("put_variable", space)
        self.variable_values.setdefault(space.name, {})[key] = value

    def secrets(self, space) -> list[str]:
        self._record("secrets", space)
        return sorted(self.secret_values.get(space.name, {}))

    def log_tail(self, space, kind: str = "run", lines: int = 200) -> str:
        self._record("log_tail", space)
        return ""


class FakePusher:
    """假 git 推送：只记录目标 URL 与「是否带了凭据」，绝不留明文。"""

    def __init__(self):
        self.pushes: list[tuple[str, bool]] = []

    def push(self, spec, token: str) -> None:
        self.pushes.append((spec.git_url, bool(token)))


class ControllerTestBase(unittest.TestCase):
    max_deploys_per_day = 20

    def setUp(self) -> None:
        # 离线测试不触网：generation 构建期预装缓存开关默认关闭。
        vendor_off = mock.patch.dict(os.environ, {"MS_BOOTSTRAP_VENDOR": "0"})
        vendor_off.start()
        self.addCleanup(vendor_off.stop)
        self._tmp = tempfile.TemporaryDirectory(prefix="ms-lease-test-")
        self.addCleanup(self._tmp.cleanup)
        self.base = Path(self._tmp.name)
        self.state_dir = self.base / "state"
        self.lease_file = self.base / "modelscope-lease.json"
        self.sites_path = self.base / "sites.json"
        doc = json.loads(CONFIG.read_text())
        # 把 token 路径指到本地假文件：加载器是注入的，这里只是让路径存在。
        self.token_file = self.base / "token-staging"
        self.token_file.write_text(TOKEN_SENTINEL)
        self.sites_path.write_text(json.dumps(doc))
        self.table = ml.load_sites(self.sites_path)
        self.cfg = ml.MsLeaseConfig(
            sites_file=str(self.sites_path),
            state_dir=str(self.state_dir),
            state_file=str(self.lease_file),
            nonce_channel="secrets",
        )
        self.api = FakeStudioApi()
        self.store = ml.LeaseStore(self.state_dir / ml.STATE_FILENAME)
        self.budget = ml.DeployBudget(
            self.state_dir / ml.BUDGET_FILENAME, self.max_deploys_per_day
        )
        self.claimer = FakeClaimer()
        self.channel = ml.StudioNonceChannel("secrets")
        self.builder = ml.SpaceBuilder(root=self.base / "spaces")
        self.pusher = FakePusher()
        self.clock = [1_700_000_000.0]
        self.ctrl = ml.ModelscopeLeaseController(
            self.cfg,
            self.table,
            api_factory=lambda account, site: self.api,
            store=self.store,
            budget=self.budget,
            claimer=self.claimer,
            channel=self.channel,
            builder=self.builder,
            pusher=self.pusher,
            token_loader=lambda path: TOKEN_SENTINEL,
            now=lambda: self.clock[0],
        )

    # —— 工具 ——
    @property
    def stickland(self) -> ml.MsAccount:
        return self.table.account("stickland")

    @property
    def cozzy(self) -> ml.MsAccount:
        return self.table.account("cozzy1146")

    def advance(self, seconds: float) -> None:
        self.clock[0] += float(seconds)

    def start_first(self, slug: str = "stickland", slot: int = 0):
        rec = self.ctrl.start_lease(slug, now=self.clock[0], slot=slot)
        self.assertIsNotNone(rec, "起租失败")
        return rec

    def space_for(self, account: ml.MsAccount, slot: int = 0) -> str:
        return f"{account.account_owner}/{ml.space_name(account.slug, slot)}"

    def workdir_for(self, account: ml.MsAccount, slot: int = 0) -> Path:
        return self.base / "spaces" / ml.space_name(account.slug, slot)

    def read_all_space_files(self, account: ml.MsAccount, slot: int = 0) -> str:
        workdir = self.workdir_for(account, slot)
        chunks = []
        for path in sorted(workdir.rglob("*")):
            if path.is_file():
                chunks.append(path.read_text(errors="replace"))
        return "\n".join(chunks)


# —— 1. 双站配置 ——


class DualSiteConfigTest(ControllerTestBase):
    def test_two_sites_differ_in_urls_hardware_and_token_path(self):
        self.assertEqual(set(self.table.sites), {"cn", "ai"})
        cn, ai = self.table.site("cn"), self.table.site("ai")
        self.assertEqual(cn.api_base, "https://modelscope.cn/openapi/v1")
        self.assertEqual(ai.api_base, "https://www.modelscope.ai/openapi/v1")
        self.assertNotEqual(cn.api_base, ai.api_base)
        self.assertEqual(cn.studio_git_base, "https://modelscope.cn/studios")
        self.assertEqual(ai.studio_git_base, "https://www.modelscope.ai/studios")
        self.assertEqual((cn.app_domain, ai.app_domain), ("ms.show", "ms.fun"))
        self.assertEqual(cn.hardware, "platform/2v-cpu-8g-mem")
        self.assertEqual(ai.hardware, "platform/2v-cpu-16g-mem")
        self.assertNotEqual(cn.token_file, ai.token_file)
        self.assertEqual((cn.app_port, ai.app_port), (7860, 7860))

    def test_accounts_map_to_sites_and_backend_names(self):
        self.assertEqual(self.stickland.site, "cn")
        self.assertEqual(self.cozzy.site, "ai")
        self.assertTrue(self.stickland.enabled)
        self.assertTrue(self.cozzy.enabled)
        self.assertEqual(ml.backend_name(self.stickland), "modelscope-cn-stickland")
        self.assertEqual(ml.backend_name(self.cozzy), "modelscope-ai-cozzy1146")
        self.assertEqual(
            ml.backend_name(self.stickland, 1), "modelscope-cn-stickland-2"
        )

    def test_site_url_builders(self):
        cn, ai = self.table.site("cn"), self.table.site("ai")
        self.assertEqual(
            cn.api("studios", "stickland", "bridge-ms-stickland", "deploy"),
            "https://modelscope.cn/openapi/v1/studios/stickland/bridge-ms-stickland/deploy",
        )
        self.assertEqual(
            ai.api("studios"),
            "https://www.modelscope.ai/openapi/v1/studios",
        )
        self.assertEqual(
            cn.git_url("stickland", "bridge-ms-stickland"),
            "https://modelscope.cn/studios/stickland/bridge-ms-stickland.git",
        )
        self.assertEqual(
            ai.git_url("cozzy1146", "bridge-ms-cozzy1146"),
            "https://www.modelscope.ai/studios/cozzy1146/bridge-ms-cozzy1146.git",
        )
        self.assertEqual(
            cn.app_url("stickland", "bridge-ms-stickland"),
            "https://stickland-bridge-ms-stickland.ms.show",
        )
        self.assertEqual(
            ai.app_url("cozzy1146", "Bridge_MS"),
            "https://cozzy1146-bridge-ms.ms.fun",
        )

    def test_load_sites_never_reads_token_values(self):
        with mock.patch.object(ml, "load_token", side_effect=AssertionError("不该读 token")):
            table = ml.load_sites(self.sites_path)
        blob = json.dumps(
            {
                "sites": {name: site.__dict__ for name, site in table.sites.items()},
                "accounts": [acct.__dict__ for acct in table.accounts],
            },
            ensure_ascii=False,
        )
        self.assertNotIn(TOKEN_SENTINEL, blob)
        self.assertNotIn(TOKEN_SENTINEL, repr(table))

    def test_account_with_unknown_site_is_dropped(self):
        doc = json.loads(self.sites_path.read_text())
        doc["accounts"].append({"slug": "ghost", "site": "nowhere"})
        self.sites_path.write_text(json.dumps(doc))
        table = ml.load_sites(self.sites_path)
        self.assertIsNone(table.account("ghost"))


# —— 2. API 适配层（URL / 401 脱敏 / 响应解析） ——


class HttpStudioApiTest(ControllerTestBase):
    def make_api(self, site_name: str = "cn"):
        seen: list[dict] = []

        def transport(method, url, headers, body):
            seen.append(
                {
                    "method": method,
                    "url": url,
                    "headers": dict(headers),
                    "body": json.loads(body) if body else None,
                }
            )
            if url.endswith("/status-401"):
                return 401, json.dumps(
                    {"code": "InvalidAuthentication", "message": "bad token"}
                )
            return 200, json.dumps({"status": "Running"})

        api = ml.HttpStudioApi(self.table.site(site_name), TOKEN_SENTINEL, transport=transport)
        return api, seen

    def test_cn_endpoints_and_headers(self):
        api, seen = self.make_api("cn")
        space = ml.SpaceRef("stickland", "bridge-ms-stickland")
        api.create(space, self.cfg)
        api.deploy(space)
        api.stop(space)
        api.status(space)
        api.put_secret(space, "BRIDGE_CLAIM_NONCE", "x")
        api.put_variable(space, "BRIDGE_CLAIM_BACKEND", "modelscope")
        urls = [row["url"] for row in seen]
        self.assertEqual(urls[0], "https://modelscope.cn/openapi/v1/studios")
        self.assertEqual(
            urls[1],
            "https://modelscope.cn/openapi/v1/studios/stickland/bridge-ms-stickland/deploy",
        )
        self.assertTrue(urls[2].endswith("/stop"))
        self.assertTrue(urls[3].endswith("/studios/stickland/bridge-ms-stickland"))
        self.assertTrue(urls[4].endswith("/secrets"))
        self.assertTrue(urls[5].endswith("/variables"))
        created = seen[0]
        self.assertEqual(created["method"], "POST")
        self.assertEqual(created["body"]["sdk_type"], "docker")
        self.assertEqual(created["body"]["sdk_version"], "")
        self.assertEqual(created["body"]["hardware"], "platform/2v-cpu-8g-mem")
        for row in seen:
            self.assertEqual(row["headers"]["Authorization"], f"Bearer {TOKEN_SENTINEL}")

    def test_ai_endpoints_use_intl_host_and_hardware(self):
        api, seen = self.make_api("ai")
        space = ml.SpaceRef("cozzy1146", "bridge-ms-cozzy1146")
        api.create(space, self.cfg)
        self.assertTrue(seen[0]["url"].startswith("https://www.modelscope.ai/openapi/v1/"))
        self.assertEqual(seen[0]["body"]["hardware"], "platform/2v-cpu-16g-mem")

    def test_error_message_never_contains_token(self):
        api = ml.HttpStudioApi(
            self.table.site("cn"),
            TOKEN_SENTINEL,
            transport=lambda *a: (401, json.dumps({"code": "InvalidAuthentication"})),
        )
        with self.assertRaises(ml.StudioApiError) as ctx:
            api.status(ml.SpaceRef("stickland", "x"))
        self.assertEqual(ctx.exception.code, "InvalidAuthentication")
        self.assertNotIn(TOKEN_SENTINEL, str(ctx.exception))

    # —— secret 409 → PUT 回落（CN 实测：空间重启时旧 secret 仍在） ——

    def _dup_api(self, seen: list[dict], *, duplicate_code: str | None = "DuplicateEntity"):
        """POST /secrets 一律 409，PUT /secrets 成功；记录每次请求。"""

        def transport(method, url, headers, body):
            payload = json.loads(body) if body else None
            seen.append({"method": method, "url": url, "body": payload})
            if not url.endswith("/secrets"):
                return 200, json.dumps({"status": "Running"})
            if method == "POST":
                doc = {"message": "secret already exists"}
                if duplicate_code is not None:
                    doc["code"] = duplicate_code
                return 409, json.dumps(doc)
            if method == "PUT":
                return 200, json.dumps({"success": True})
            return 405, json.dumps({"message": "method not allowed"})

        api = ml.HttpStudioApi(self.table.site("cn"), TOKEN_SENTINEL, transport=transport)
        return api

    def test_put_secret_409_duplicate_falls_back_to_put(self):
        seen: list[dict] = []
        api = self._dup_api(seen)
        space = ml.SpaceRef("stickland", "bridge-ms-stickland")
        api.put_secret(space, "BRIDGE_CLAIM_NONCE", NONCE_SENTINEL)
        self.assertEqual([row["method"] for row in seen], ["POST", "PUT"])
        self.assertEqual(seen[0]["url"], seen[1]["url"], "PUT 走同一路径更新同名 key")
        self.assertTrue(seen[1]["url"].endswith("/studios/stickland/bridge-ms-stickland/secrets"))
        self.assertEqual(seen[0]["body"], {"key": "BRIDGE_CLAIM_NONCE", "value": NONCE_SENTINEL})
        self.assertEqual(seen[1]["body"], {"key": "BRIDGE_CLAIM_NONCE", "value": NONCE_SENTINEL})
        for row in seen:
            self.assertEqual(row["url"].split("/studios/")[0], "https://modelscope.cn/openapi/v1")

    def test_put_secret_409_without_platform_code_also_falls_back(self):
        """平台只回 HTTP 409（无 code）时，_request 回落成 http_409，也要走 PUT。"""
        seen: list[dict] = []
        api = self._dup_api(seen, duplicate_code=None)
        api.put_secret(ml.SpaceRef("stickland", "bridge-ms-stickland"), "K", "v")
        self.assertEqual([row["method"] for row in seen], ["POST", "PUT"])

    def test_put_secret_non_409_error_still_raises(self):
        seen: list[dict] = []

        def transport(method, url, headers, body):
            seen.append({"method": method, "url": url})
            return 403, json.dumps({"code": "PermissionDenied", "message": "no"})

        api = ml.HttpStudioApi(self.table.site("cn"), TOKEN_SENTINEL, transport=transport)
        with self.assertRaises(ml.StudioApiError) as ctx:
            api.put_secret(ml.SpaceRef("stickland", "x"), "K", "v")
        self.assertEqual(ctx.exception.code, "PermissionDenied")
        self.assertEqual([row["method"] for row in seen], ["POST"], "非 409 不重试、不改写")

    def test_put_secret_success_does_not_send_put(self):
        seen: list[dict] = []

        def transport(method, url, headers, body):
            seen.append({"method": method, "url": url})
            return 200, json.dumps({"success": True})

        api = ml.HttpStudioApi(self.table.site("cn"), TOKEN_SENTINEL, transport=transport)
        api.put_secret(ml.SpaceRef("stickland", "x"), "K", "v")
        self.assertEqual([row["method"] for row in seen], ["POST"])

    def test_duplicate_entity_classifier(self):
        self.assertTrue(ml._is_duplicate_entity(ml.StudioApiError("DuplicateEntity", "")))
        self.assertTrue(ml._is_duplicate_entity(ml.StudioApiError("http_409", "")))
        self.assertTrue(
            ml._is_duplicate_entity(ml.StudioApiError("ServerError", "HTTP 409 DuplicateEntity"))
        )
        self.assertTrue(ml._is_duplicate_entity(ml.StudioApiError("X", "secret already exists")))
        self.assertFalse(ml._is_duplicate_entity(ml.StudioApiError("InvalidAuthentication", "")))
        self.assertFalse(ml._is_duplicate_entity(ml.StudioApiError("http_500", "HTTP 500")))

    def test_create_duplicate_entity_is_idempotent(self):
        seen: list[tuple[str, str]] = []

        def transport(method, url, headers, body):
            seen.append((method, url))
            return 409, json.dumps(
                {"code": "DuplicateEntity", "message": "duplicate entity"}
            )

        api = ml.HttpStudioApi(self.table.site("cn"), TOKEN_SENTINEL, transport=transport)
        space = ml.SpaceRef("stickland", "bridge-ms-stickland")
        self.assertFalse(api.create(space, self.cfg))
        self.assertEqual([m for m, _ in seen], ["POST"])
        self.assertTrue(seen[0][1].endswith("/openapi/v1/studios"))

    def test_create_http_409_without_code_is_idempotent(self):
        seen: list[tuple[str, str]] = []

        def transport(method, url, headers, body):
            seen.append((method, url))
            return 409, json.dumps({"message": "conflict"})

        api = ml.HttpStudioApi(self.table.site("cn"), TOKEN_SENTINEL, transport=transport)
        space = ml.SpaceRef("stickland", "bridge-ms-stickland")
        self.assertFalse(api.create(space, self.cfg))
        self.assertEqual([m for m, _ in seen], ["POST"])

    def test_create_non_duplicate_error_still_raises_with_http_status(self):
        def transport(method, url, headers, body):
            return 401, json.dumps(
                {"code": "InvalidAuthentication", "message": "bad token"}
            )

        api = ml.HttpStudioApi(self.table.site("cn"), TOKEN_SENTINEL, transport=transport)
        with self.assertRaises(ml.StudioApiError) as ctx:
            api.create(ml.SpaceRef("stickland", "bridge-ms-stickland"), self.cfg)
        self.assertEqual(ctx.exception.code, "InvalidAuthentication")
        self.assertEqual(ctx.exception.http_status, 401)
        self.assertNotIn(TOKEN_SENTINEL, str(ctx.exception))

    def test_parse_status_envelope_and_runtime(self):
        info = ml.parse_studio_info({"data": {"status": "Sleeping", "app_port": 7860}})
        self.assertEqual(info.status, "sleeping")
        self.assertEqual(info.app_port, 7860)
        info = ml.parse_studio_info({"status": "Running", "runtime": {"status": "Building"}})
        self.assertEqual(info.status, "running")
        info = ml.parse_studio_info({"runtime": {"status": "Deploying", "host": "https://x.ms.fun"}})
        self.assertEqual(info.status, "deploying")
        self.assertEqual(info.host, "https://x.ms.fun")


class StatusNormalizeTest(unittest.TestCase):
    def test_eight_platform_states(self):
        for raw in (
            "Running",
            "Stopped",
            "Initialized",
            "Sleeping",
            "Building",
            "Deploying",
            "DeployFailed",
            "BuildFailed",
        ):
            with self.subTest(raw=raw):
                self.assertIn(ml.normalize_status(raw), ml.PLATFORM_STATUSES)
        self.assertEqual(ml.normalize_status("Running"), "running")
        self.assertEqual(ml.normalize_status("DeployFailed"), "deployfailed")
        self.assertEqual(ml.normalize_status(""), "unknown")
        self.assertEqual(ml.normalize_status("something-else"), "unknown")

# —— 3. 起租 / 状态机 / 租约文件 ——


class StartAndLeaseFileTest(ControllerTestBase):
    def test_start_calls_platform_in_order_and_records_starting(self):
        rec = self.start_first()
        self.assertEqual(rec["status"], ml.LEASE_STARTING)
        self.assertEqual(rec["backend"], "modelscope-cn-stickland")
        self.assertEqual(rec["generation"], 1)
        self.assertEqual(rec["id"], "stickland/bridge-ms-stickland#g1")
        self.assertEqual(
            [op for op in self.api.ops() if op != "status"],
            [
                "create",
                "put_secret",
                "put_secret",
                "put_secret",
                "put_secret",
                "put_secret",
                "deploy",
            ],
        )
        self.assertEqual(len(self.pusher.pushes), 1)
        self.assertEqual(
            self.pusher.pushes[0][0],
            "https://modelscope.cn/studios/stickland/bridge-ms-stickland.git",
        )
        self.assertTrue(self.pusher.pushes[0][1], "push 应携带凭据但不明文留痕")

    def test_start_failure_records_platform_code_and_http_status(self):
        self.api.failures["create"] = ml.StudioApiError(
            "DuplicateEntity", "HTTP 409 duplicate entity", http_status=409
        )
        self.assertIsNone(self.ctrl.start_lease("stickland", now=self.clock[0]))
        self.assertIn("code=DuplicateEntity", self.ctrl._last_error)
        self.assertIn("http=409", self.ctrl._last_error)
        self.assertNotIn(TOKEN_SENTINEL, self.ctrl._last_error)

    def test_running_promotes_to_active_with_12h_ceiling(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        rec = self.store.all()[0]
        self.assertEqual(rec["status"], ml.LEASE_ACTIVE)
        self.assertEqual(rec["started"], int(self.clock[0]))
        self.assertEqual(rec["expires_at"], int(self.clock[0] + ml.SESSION_MAX_S))
        self.assertEqual(rec["drain_at"], int(self.clock[0] + ml.DRAIN_AT_S))

    def test_published_lease_matches_colab_schema(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        doc = json.loads(self.lease_file.read_text())
        self.assertEqual(doc["version"], 1)
        self.assertIsInstance(doc["updated"], int)
        self.assertEqual(len(doc["leases"]), 1)
        row = doc["leases"][0]
        for key in (
            "backend",
            "account",
            "id",
            "status",
            "accelerator",
            "degraded",
            "role",
            "draining",
            "draining_since",
            "expires_at",
            "started",
            "updated",
            "probe_failures",
            "last_probe_at",
            "last_error",
            "lost_reason",
            "endpoint",
        ):
            self.assertIn(key, row)
        self.assertEqual(row["backend"], "modelscope-cn-stickland")
        self.assertEqual(row["account"], "stickland")
        self.assertEqual(row["kind"], "modelscope")
        self.assertEqual(row["site"], "cn")
        self.assertEqual(row["status"], ml.LEASE_ACTIVE)
        self.assertEqual(row["role"], "active")
        self.assertIs(row["draining"], False)
        self.assertIsInstance(row["expires_at"], int, "bridge 按 int64 解析 expires_at")
        self.assertIsInstance(row["started"], int)
        self.assertGreater(row["expires_at"], int(self.clock[0]))
        self.assertEqual(row["generation"], 1)
        self.assertEqual(row["space"], "stickland/bridge-ms-stickland")
        self.assertEqual(row["endpoint"], "https://stickland-bridge-ms-stickland.ms.show")
        self.assertEqual(stat.S_IMODE(os.stat(self.lease_file).st_mode), 0o600)

    def test_ai_site_lease_uses_intl_backend_and_domain(self):
        self.start_first("cozzy1146")
        self.api.status_value = "running"
        self.ctrl.reconcile()
        row = json.loads(self.lease_file.read_text())["leases"][0]
        self.assertEqual(row["site"], "ai")
        self.assertEqual(row["backend"], "modelscope-ai-cozzy1146")
        self.assertEqual(row["endpoint"], "https://cozzy1146-bridge-ms-cozzy1146.ms.fun")
        self.assertTrue(
            self.pusher.pushes[0][0].startswith("https://www.modelscope.ai/studios/")
        )

    def test_register_timeout_kills_and_starts_successor(self):
        self.start_first()
        self.api.status_value = "building"
        self.advance(self.cfg.register_timeout_s + 1)
        self.api.status_value = "building"
        self.ctrl.reconcile()
        records = {rec["id"]: rec for rec in self.store.all()}
        first = records["stickland/bridge-ms-stickland#g1"]
        self.assertEqual(first["status"], ml.LEASE_LOST)
        self.assertEqual(first["lost_reason"], "register_timeout")
        self.assertEqual(self.api.count("stop"), 1)
        successor = [r for r in self.store.all() if r["generation"] == 2]
        self.assertEqual(len(successor), 1)
        self.assertEqual(
            successor[0]["predecessor"], "stickland/bridge-ms-stickland#g1"
        )
        self.assertEqual(successor[0]["status"], ml.LEASE_STARTING)
        self.assertEqual(first["successor_id"], successor[0]["id"])


class StatusProbeTest(ControllerTestBase):
    def test_two_failures_mark_degraded_then_death(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        self.api.failures["status"] = RuntimeError("boom")
        self.ctrl.reconcile()
        rec = self.store.all()[0]
        self.assertEqual(rec["probe_failures"], 1)
        self.assertFalse(rec["degraded"])
        self.ctrl.reconcile()
        rec = self.store.all()[0]
        self.assertTrue(rec["degraded"])
        self.assertEqual(rec["status"], ml.LEASE_ACTIVE, "探活失败不能立刻判死")
        for _ in range(self.cfg.max_probe_failures):
            self.ctrl.reconcile()
        reasons = {r["id"]: r["lost_reason"] for r in self.store.all()}
        self.assertEqual(
            reasons["stickland/bridge-ms-stickland#g1"], "status_probe_failed"
        )


# —— 4. secrets 注入（硬约束：明文不出现在任何持久面） ——


class SecretsInjectionTest(ControllerTestBase):
    def test_nonce_goes_through_studio_secrets_only(self):
        rec = self.start_first()
        space = self.space_for(self.stickland)
        values = self.api.secret_values[space]
        self.assertEqual(values["BRIDGE_CLAIM_NONCE"], self.claimer.issued[0])
        self.assertEqual(values["BRIDGE_CLAIM_BACKEND"], "modelscope")
        self.assertEqual(values["BRIDGE_CLAIM_URL"], self.cfg.claim_url)
        self.assertEqual(self.api.variable_values, {}, "默认走 secrets，不走明文变量")
        self.assertIn("put_secret", self.api.ops())

    def test_lease_and_runtime_ids_injected_per_generation(self):
        rec = self.start_first()
        values = self.api.secret_values[self.space_for(self.stickland)]
        # 一代一个 lease id + runtime id，且注入值与本地记录逐字一致。
        self.assertEqual(values["BRIDGE_LEASE_ID"], rec["id"])
        self.assertEqual(values["BRIDGE_RUNTIME_ID"], rec["runtime_id"])
        self.assertEqual(rec["runtime_id"], "modelscope-cn-stickland-g1")
        self.assertNotEqual(values["BRIDGE_LEASE_ID"], values["BRIDGE_RUNTIME_ID"])
        self.assertNotIn(values["BRIDGE_LEASE_ID"], self.read_all_space_files(self.stickland))
        self.assertNotIn(rec["runtime_id"], self.read_all_space_files(self.stickland))

    def test_successor_generation_injects_new_ids(self):
        first = self.start_first()
        second = self.ctrl._start_lease(
            self.stickland, self.clock[0], predecessor=first
        )
        self.assertIsNotNone(second)
        self.assertEqual(second["generation"], 2)
        values = self.api.secret_values[self.space_for(self.stickland)]
        self.assertEqual(values["BRIDGE_LEASE_ID"], second["id"])
        self.assertEqual(values["BRIDGE_RUNTIME_ID"], "modelscope-cn-stickland-g2")
        self.assertNotEqual(second["id"], first["id"])
        self.assertNotEqual(second["runtime_id"], first["runtime_id"])

    def test_nonce_plaintext_never_reaches_space_files_or_state(self):
        rec = self.start_first()
        nonce = self.claimer.issued[0]
        self.api.status_value = "running"
        self.ctrl.reconcile()
        # 空间文件（Dockerfile/app.py/git 目录）
        files = self.read_all_space_files(self.stickland)
        self.assertIn("Dockerfile", "".join(
            p.name for p in self.workdir_for(self.stickland).iterdir()
        ))
        self.assertNotIn(nonce, files)
        self.assertNotIn(TOKEN_SENTINEL, files)
        self.assertIn("7860", files)
        self.assertIn("/health", files)
        # 状态文件 / 租约文件 / 快照 / 记录 repr
        state_files = [self.state_dir / ml.STATE_FILENAME, self.lease_file]
        blob = "\n".join(p.read_text() for p in state_files if p.exists())
        self.assertNotIn(nonce, blob)
        self.assertNotIn(TOKEN_SENTINEL, blob)
        snapshot = json.dumps(self.ctrl.snapshot(), ensure_ascii=False)
        self.assertNotIn(nonce, snapshot)
        self.assertNotIn(TOKEN_SENTINEL, snapshot)
        self.assertNotIn(nonce, str(self.store.all()))
        # 只有 secrets 通道里有明文
        self.assertEqual(
            self.api.secret_values[self.space_for(self.stickland)]["BRIDGE_CLAIM_NONCE"],
            nonce,
        )

    def test_variables_mode_also_keeps_files_clean(self):
        self.channel = ml.StudioNonceChannel("variables")
        self.ctrl.channel = self.channel
        self.start_first()
        nonce = self.claimer.issued[0]
        values = self.api.variable_values[self.space_for(self.stickland)]
        self.assertEqual(values["BRIDGE_CLAIM_NONCE"], nonce)
        self.assertEqual(values["BRIDGE_LEASE_ID"], self.store.all()[0]["id"])
        self.assertEqual(
            values["BRIDGE_RUNTIME_ID"], self.store.all()[0]["runtime_id"]
        )
        self.assertNotIn(nonce, self.read_all_space_files(self.stickland))

    def test_generated_app_reads_secrets_channel_at_runtime(self):
        self.start_first()
        app = (self.workdir_for(self.stickland) / "app.py").read_text()
        self.assertIn("BRIDGE_CLAIM_NONCE", app, "容器侧从环境/secrets 读取，不写死")
        self.assertIn("def claim_config", app)
        self.assertIn('env.pop("BRIDGE_CLAIM_NONCE"', app)
        self.assertIn('env["BRIDGE_TOKEN"] = cfg["relay_token"]', app)
        # 每代租约/运行时标识从平台 secrets（容器 env）读入并显式传给 bridge。
        self.assertIn('env["BRIDGE_RUNTIME_KIND"] = "modelscope"', app)
        self.assertIn('env["BRIDGE_LEASE_ID"] = os.environ.get("BRIDGE_LEASE_ID") or ""', app)
        self.assertIn(
            'env["BRIDGE_RUNTIME_ID"] = os.environ.get("BRIDGE_RUNTIME_ID") or ""', app
        )
        compile(app, "app.py", "exec")


# —— 4b. 新一代执行端 bootstrap（curl + pi-acp-pkg 双文件） ——


class GeneratedAppBootstrapTest(ControllerTestBase):
    """模板 bootstrap 的离线验证：字符串断言 + ``file://`` 本地下载，不触网。"""

    def rendered_app(self) -> str:
        self.start_first()
        return (self.workdir_for(self.stickland) / "app.py").read_text()

    def load_app_namespace(self, env: dict[str, str] | None = None) -> dict:
        src = self.rendered_app()
        compile(src, "app.py", "exec")
        patcher = mock.patch.dict(os.environ, env or {}, clear=False)
        patcher.start()
        self.addCleanup(patcher.stop)
        ns: dict = {"__name__": "ms_app_under_test"}
        exec(compile(src, "app.py", "exec"), ns)  # noqa: S102 — 只执行模板定义
        return ns

    def _bundle(self, payload: bytes = b"module.exports = {v: 1};\n") -> tuple[Path, str]:
        path = self.base / "bundle-pi-acp.cjs"
        path.write_bytes(payload)
        return path, hashlib.sha256(payload).hexdigest()

    def _work_env(self, url: str, sha: str) -> dict[str, str]:
        work = self.base / "work"
        work.mkdir(exist_ok=True)
        return {
            "PI_ACP_CJS": str(work / "pi-acp-pkg.cjs"),
            "PI_ACP_MJS": str(work / "pi-acp-pkg.mjs"),
            "PI_ACP_URL": url,
            "PI_ACP_SHA256": sha,
        }

    def test_install_pi_acp_pkg_creates_missing_work_parent(self):
        """S5 复现：新容器 /work 不存在时，cjs/mjs 两条路径都要能落盘。"""
        bundle, sha = self._bundle()
        work = self.base / "work-recreated"
        env = {
            "PI_ACP_CJS": str(work / "pi-acp-pkg.cjs"),
            "PI_ACP_MJS": str(work / "pi-acp-pkg.mjs"),
            "PI_ACP_URL": bundle.as_uri(),
            "PI_ACP_SHA256": sha,
        }
        self.assertFalse(work.exists(), "前置：模拟唤醒新容器里 /work 缺失")
        ns = self.load_app_namespace(env)
        self.assertEqual(ns["install_pi_acp_pkg"](), env["PI_ACP_MJS"])
        self.assertEqual(Path(env["PI_ACP_CJS"]).read_bytes(), bundle.read_bytes())
        self.assertTrue(Path(env["PI_ACP_MJS"]).is_file())

    def test_template_installs_curl_and_pi_acp_pair(self):
        app = self.rendered_app()
        self.assertIn("def ensure_curl", app)
        self.assertIn('"apt-get", "install", "-y", "--no-install-recommends", "curl"', app)
        self.assertIn("def install_pi_acp_pkg", app)
        self.assertIn("def bootstrap_tooling", app)
        self.assertIn("bootstrap_tooling()", app.split("def boot()")[1])
        self.assertIn(ml.PI_ACP_PKG_SHA256, app)
        self.assertIn("createRequire", app)
        self.assertIn("/work/pi-acp-pkg.cjs", app)
        self.assertIn("/work/pi-acp-pkg.mjs", app)
        self.assertNotIn(TOKEN_SENTINEL, app)
        self.assertNotIn(NONCE_SENTINEL, app)
        self.assertNotIn("@@BACKEND@@", app)

    def test_pi_acp_asset_matches_artifacts_manifest(self):
        doc = json.loads((REPO / "harness" / "artifacts-colab.json").read_text())
        row = {item["name"]: item for item in doc["artifacts"]}["pi-acp-pkg"]
        self.assertEqual(row["sha256"], ml.PI_ACP_PKG_SHA256)
        self.assertEqual(row["url"], ml.PI_ACP_PKG_URL)
        self.assertEqual(row["dest"], ml.PI_ACP_PKG_CJS)

    def test_install_pi_acp_pkg_writes_cjs_and_wrapper_idempotently(self):
        bundle, sha = self._bundle()
        env = self._work_env(bundle.as_uri(), sha)
        ns = self.load_app_namespace(env)
        self.assertEqual(ns["install_pi_acp_pkg"](), env["PI_ACP_MJS"])
        self.assertEqual(Path(env["PI_ACP_CJS"]).read_bytes(), bundle.read_bytes())
        wrapper = Path(env["PI_ACP_MJS"]).read_text()
        # pi 适配器按可执行文件 execve：首行必须 shebang，否则 exit 126。
        self.assertTrue(wrapper.startswith("#!/usr/bin/env node\n"), wrapper[:40])
        self.assertIn("import { createRequire } from 'node:module';", wrapper)
        self.assertIn("createRequire(import.meta.url)", wrapper)
        self.assertIn(env["PI_ACP_CJS"], wrapper)
        self.assertIn("export default pkg;", wrapper)
        self.assertEqual(
            stat.S_IMODE(os.stat(env["PI_ACP_MJS"]).st_mode), 0o755, "包装器要可执行"
        )
        self.assertEqual(
            stat.S_IMODE(os.stat(env["PI_ACP_CJS"]).st_mode), 0o644, "CJS 是库文件"
        )
        # 幂等：已装好就不再下载（下载器被换成必炸的也仍成功）。
        ns["_download"] = lambda *a, **k: (_ for _ in ()).throw(AssertionError("不该重下"))
        self.assertEqual(ns["install_pi_acp_pkg"](), env["PI_ACP_MJS"])

    def test_download_sets_exec_mode_by_extension(self):
        payload = b"#!/usr/bin/env node\n"
        src = self.base / "payload.bin"
        src.write_bytes(payload)
        sha = hashlib.sha256(payload).hexdigest()
        ns = self.load_app_namespace()
        target = self.base / "dl"
        target.mkdir()
        mjs, cjs = target / "wrapper.mjs", target / "lib.cjs"
        ns["_download"](src.as_uri(), str(mjs), sha)
        ns["_download"](src.as_uri(), str(cjs), sha)
        self.assertEqual(stat.S_IMODE(os.stat(mjs).st_mode), 0o755, "包装器可执行")
        self.assertEqual(stat.S_IMODE(os.stat(cjs).st_mode), 0o644, "库文件非可执行")

    def test_install_pi_acp_pkg_repairs_wrapper_mode(self):
        bundle, sha = self._bundle()
        env = self._work_env(bundle.as_uri(), sha)
        ns = self.load_app_namespace(env)
        ns["install_pi_acp_pkg"]()
        # 模拟历史版本留下的 0644 残留：内容不变也必须把执行位补回来。
        os.chmod(env["PI_ACP_MJS"], 0o644)
        ns["_download"] = lambda *a, **k: (_ for _ in ()).throw(AssertionError("不该重下"))
        self.assertEqual(ns["install_pi_acp_pkg"](), env["PI_ACP_MJS"])
        self.assertEqual(stat.S_IMODE(os.stat(env["PI_ACP_MJS"]).st_mode), 0o755)

    def test_install_pi_acp_pkg_rejects_bad_sha(self):
        bundle, _ = self._bundle()
        env = self._work_env(bundle.as_uri(), "0" * 64)
        ns = self.load_app_namespace(env)
        with self.assertRaises(RuntimeError) as ctx:
            ns["install_pi_acp_pkg"]()
        self.assertIn("sha256", str(ctx.exception))
        self.assertFalse(Path(env["PI_ACP_CJS"]).exists(), "校验失败不留半成品")
        self.assertFalse(Path(env["PI_ACP_CJS"] + ".tmp").exists())
        self.assertFalse(Path(env["PI_ACP_MJS"]).exists(), "bundle 未就绪就不生成包装器")

    def test_ensure_curl_returns_existing_binary_without_apt(self):
        ns = self.load_app_namespace(
            {"BRIDGE_CURL_URL": "", "BRIDGE_CURL_SHA256": "", "BRIDGE_CURL_BIN": ""}
        )
        with mock.patch.object(ns["shutil"], "which", return_value="/usr/bin/curl") as which:
            with mock.patch.object(ns["subprocess"], "run") as run:
                self.assertEqual(ns["ensure_curl"](), "/usr/bin/curl")
                self.assertEqual(which.call_args[0][0], "curl")
                run.assert_not_called()

    def test_ensure_curl_python_fast_path_before_apt(self):
        curl_bytes = b"#!/bin/sh\nexit 0\n"
        curl_src = self.base / "curl-static"
        curl_src.write_bytes(curl_bytes)
        dest = self.base / "bin" / "curl"
        dest.parent.mkdir()
        ns = self.load_app_namespace(
            {
                "BRIDGE_CURL_URL": curl_src.as_uri(),
                "BRIDGE_CURL_SHA256": hashlib.sha256(curl_bytes).hexdigest(),
                "BRIDGE_CURL_BIN": str(dest),
            }
        )
        # which 始终 None：模拟「没有 curl」；静态快路径必须先命中，apt 不被调用。
        with mock.patch.object(ns["shutil"], "which", return_value=None):
            with mock.patch.object(
                ns["subprocess"], "run", side_effect=AssertionError("不该跑 apt")
            ) as run:
                self.assertEqual(ns["ensure_curl"](), str(dest))
                run.assert_not_called()
        self.assertEqual(dest.read_bytes(), curl_bytes)
        self.assertTrue(os.access(dest, os.X_OK))

    def test_ensure_curl_falls_back_to_apt_when_fast_path_unavailable(self):
        ns = self.load_app_namespace({"BRIDGE_CURL_URL": "", "BRIDGE_CURL_SHA256": ""})
        with mock.patch.object(ns["shutil"], "which", return_value=None):
            with mock.patch.object(
                ns["subprocess"], "run", side_effect=FileNotFoundError("no apt-get")
            ) as run:
                self.assertEqual(ns["ensure_curl"](), "")
                self.assertEqual(run.call_count, 1, "快路径不可用时才走 apt 兜底")

    def test_ensure_curl_missing_is_recorded_not_fatal(self):
        ns = self.load_app_namespace(
            {"BRIDGE_CURL_URL": "", "BRIDGE_CURL_SHA256": "", "BRIDGE_CURL_BIN": ""}
        )
        with mock.patch.object(ns["shutil"], "which", return_value=None):
            with mock.patch.object(
                ns["subprocess"], "run", side_effect=FileNotFoundError("no apt-get")
            ):
                self.assertEqual(ns["ensure_curl"](), "")
        ns["install_pi_acp_pkg"] = lambda: (_ for _ in ()).throw(RuntimeError("x"))
        with mock.patch.object(ns["shutil"], "which", return_value=None):
            with mock.patch.object(
                ns["subprocess"], "run", side_effect=FileNotFoundError("no apt-get")
            ):
                self.assertEqual(ns["bootstrap_tooling"](), "")
        self.assertEqual(ns["STATE"]["curl"], "missing")
        self.assertTrue(ns["STATE"]["pi_acp"].startswith("failed:"))

    def test_bootstrap_tooling_records_state_and_survives_asset_failure(self):
        bundle, sha = self._bundle()
        env = self._work_env(bundle.as_uri(), sha)
        env.update({"BRIDGE_CURL_URL": "", "BRIDGE_CURL_SHA256": "", "BRIDGE_CURL_BIN": ""})
        ns = self.load_app_namespace(env)
        with mock.patch.object(
            ns["shutil"], "which", return_value="/usr/bin/curl"
        ):
            self.assertEqual(ns["bootstrap_tooling"](), "/usr/bin/curl")
        self.assertEqual(ns["STATE"]["curl"], "/usr/bin/curl")
        self.assertEqual(ns["STATE"]["pi_acp"], "ok")
        # 资产不可达时只记 failed，不抛（bridge 仍可启动）。
        ns["install_pi_acp_pkg"] = lambda: (_ for _ in ()).throw(RuntimeError("boom"))
        with mock.patch.object(ns["shutil"], "which", return_value="/usr/bin/curl"):
            self.assertEqual(ns["bootstrap_tooling"](), "/usr/bin/curl")
        self.assertTrue(ns["STATE"]["pi_acp"].startswith("failed:"))
        self.assertIn("curl", ns["status_doc"]())
        self.assertIn("pi_acp", ns["status_doc"]())

    def test_bootstrap_tooling_records_timing_ms(self):
        bundle, sha = self._bundle()
        env = self._work_env(bundle.as_uri(), sha)
        env.update({"BRIDGE_CURL_URL": "", "BRIDGE_CURL_SHA256": ""})
        ns = self.load_app_namespace(env)
        ns["ensure_vendored_artifacts"] = lambda: "none"
        with mock.patch.object(ns["shutil"], "which", return_value="/usr/bin/curl"):
            ns["bootstrap_tooling"]()
        doc = ns["status_doc"]()
        for key in ("vendor", "vendor_s", "curl_s", "pi_acp_s", "bootstrap_s"):
            self.assertIn(key, doc)
        self.assertGreaterEqual(doc["bootstrap_s"], doc["curl_s"])

    def test_vendor_local_extract_is_fast_and_idempotent(self):
        import tarfile

        vendor = self.base / "vendor"
        vendor.mkdir()
        curl = vendor / "curl-static"
        curl.write_bytes(b"static-curl")
        curl_sha = hashlib.sha256(curl.read_bytes()).hexdigest()

        def make_tar(name: str, root: str, files: dict[str, bytes]) -> Path:
            path = vendor / name
            with tarfile.open(path, "w:xz" if name.endswith(".xz") else "w:gz") as tf:
                for rel, payload in files.items():
                    info = tarfile.TarInfo(root + "/" + rel)
                    info.size = len(payload)
                    info.mode = 0o644  # npm tarball 常见权限：执行位要靠 bootstrap 补
                    tf.addfile(info, __import__("io").BytesIO(payload))
            return path

        node_tar = make_tar(
            "node.tar.xz", "node-v22.14.0-linux-x64", {"bin/node": b"node-bin"}
        )
        pi_tar = make_tar(
            "pi.tgz", "package", {"package.json": b"{}", "dist/bundle/cli.js": b"pi"}
        )

        def spec(name, kind, path, sha, dest, marker, links=()):
            return {
                "name": name, "kind": kind, "path": str(path), "sha256": sha,
                "dest": str(dest), "marker": marker, "links": list(links),
            }

        node_dest = self.base / "installed" / "node-root"
        pi_dest = self.base / "installed" / "pi-root"
        bin_dir = self.base / "installed" / "bin"
        specs = [
            spec("curl", "file", curl, curl_sha, bin_dir / "curl", ""),
            spec(
                "node", "tar.xz", node_tar,
                hashlib.sha256(node_tar.read_bytes()).hexdigest(),
                node_dest, "bin/node",
                [{"name": "node", "target": str(node_dest / "bin/node")}],
            ),
            spec(
                "pi", "tar.gz", pi_tar,
                hashlib.sha256(pi_tar.read_bytes()).hexdigest(),
                pi_dest, "package.json",
                [{"name": "pi", "target": str(pi_dest / "dist/bundle/cli.js")}],
            ),
        ]
        env = {
            "MS_VENDOR_DIR": str(vendor),
            "MS_VENDOR_SPECS": json.dumps(specs),
            "MS_BIN_DIR": str(bin_dir),
        }
        ns = self.load_app_namespace(env)
        t0 = time.monotonic()
        result = ns["ensure_vendored_artifacts"]()
        elapsed = time.monotonic() - t0
        self.assertLess(elapsed, 30, "本地解压必须在 30s 内")
        for token in ("curl:installed", "node:installed", "pi:installed"):
            self.assertIn(token, result)
        self.assertTrue((bin_dir / "curl").is_file())
        self.assertTrue((node_dest / "bin/node").is_file())
        self.assertTrue((pi_dest / "package.json").is_file())
        self.assertTrue((bin_dir / "node").is_symlink())
        self.assertTrue((bin_dir / "pi").is_symlink())
        self.assertTrue(os.access(bin_dir / "node", os.X_OK))
        self.assertTrue(os.access(bin_dir / "pi", os.X_OK))
        # 第二次命中 marker，不重复解压。
        self.assertIn("node:cached", ns["ensure_vendored_artifacts"]())

    def test_generation_injects_curl_and_vendor_specs(self):
        fake_specs = [{"name": "curl", "kind": "file"}]
        with mock.patch.object(
            ml, "build_vendor_specs",
            return_value=(fake_specs, "https://example.test/curl", "a" * 64),
        ):
            self.start_first()
        app = (self.workdir_for(self.stickland) / "app.py").read_text()
        dockerfile = (self.workdir_for(self.stickland) / "Dockerfile").read_text()
        self.assertIn("https://example.test/curl", app)
        self.assertIn("a" * 64, app)
        self.assertIn(json.dumps(fake_specs, sort_keys=True), app)
        self.assertIn("COPY .ms-bootstrap /app/.ms-bootstrap", dockerfile)
        self.assertNotIn("@@BRIDGE_CURL_URL@@", app)
        self.assertNotIn("@@MS_VENDOR_SPECS@@", app)
        self.assertNotIn("@@VENDOR_COPY@@", dockerfile)


# —— 5. Sleeping 重建 ——


class SleepingWakeTest(ControllerTestBase):
    def test_sleeping_triggers_deploy_rebuild_with_fresh_nonce(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        first_nonce = self.claimer.issued[0]
        self.api.calls.clear()
        self.api.status_value = "sleeping"
        self.ctrl.reconcile()
        rec = self.store.all()[0]
        self.assertEqual(rec["status"], ml.LEASE_STARTING, "Sleeping = 销毁，回 starting")
        self.assertEqual(rec["wake_attempts"], 1)
        self.assertEqual(rec["sleeping_at"], int(self.clock[0]))
        self.assertEqual(rec["wake_reason"], "sleeping")
        self.assertEqual(rec["last_platform_status"], "deploying", "唤醒即在重建")
        self.assertEqual(self.api.count("deploy"), 1)
        self.assertEqual(self.api.count("stop"), 0, "唤醒不走 stop（省一次配额与时间）")
        second_nonce = self.claimer.issued[1]
        self.assertNotEqual(first_nonce, second_nonce)
        self.assertEqual(
            self.api.secret_values[self.space_for(self.stickland)]["BRIDGE_CLAIM_NONCE"],
            second_nonce,
            "重建必须换一枚新 nonce（旧实例已消费）",
        )
        self.assertEqual(rec["nonce_issued_at"], int(self.clock[0]))
        self.assertNotIn(second_nonce, self.lease_file.read_text())

    def test_wake_keeps_same_lease_and_runtime_ids(self):
        rec = self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        self.api.status_value = "sleeping"
        self.ctrl.reconcile()
        after = self.store.all()[0]
        values = self.api.secret_values[self.space_for(self.stickland)]
        # wake 是同一代重建：沿用既有记录 id / runtime_id，不换身份。
        self.assertEqual(after["id"], rec["id"])
        self.assertEqual(after["runtime_id"], rec["runtime_id"])
        self.assertEqual(values["BRIDGE_LEASE_ID"], rec["id"])
        self.assertEqual(values["BRIDGE_RUNTIME_ID"], rec["runtime_id"])
        self.assertEqual(self.claimer.issued[-1], values["BRIDGE_CLAIM_NONCE"])

    def test_wake_exhaustion_retires_and_starts_successor(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        for _ in range(self.cfg.max_wake_attempts + 1):
            self.api.status_value = "sleeping"
            self.ctrl.reconcile()
        records = {rec["id"]: rec for rec in self.store.all()}
        first = records["stickland/bridge-ms-stickland#g1"]
        self.assertEqual(first["status"], ml.LEASE_LOST)
        self.assertEqual(first["lost_reason"], "wake_exhausted")
        self.assertEqual(self.api.count("stop"), 1)
        self.assertIn("stickland/bridge-ms-stickland#g2", records)

    def test_wake_deploy_failure_retires(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        self.api.status_value = "sleeping"
        self.api.failures["deploy"] = RuntimeError("quota")
        self.ctrl.reconcile()
        first = self.store.all()[0]
        self.assertEqual(first["status"], ml.LEASE_LOST)
        self.assertEqual(first["lost_reason"], "wake_failed")


# —— 6. 接班 / 排空 / 预算 ——


class TakeoverTest(ControllerTestBase):
    def test_record_marker_logs_loss_and_disables_successor(self):
        """V3 调和：哨兵 lost 事件必须经 SNT-1 ``survival_log.record`` 落统一生存日志。

        同时断言旧旁路文件（``COLAB_LAB_SENTINEL_EVENT_LOG``）**未被创建**，
        即接线点不再开并行通道。
        """
        import os

        import survival_log

        marker = self.base / "sentinel.json"
        survival = self.base / "survival-events.jsonl"
        bypass = self.base / "legacy-sentinel-events.jsonl"
        os.environ["COLAB_LAB_SENTINEL_STATE"] = str(marker)
        os.environ["SURVIVAL_LOG_PATH"] = str(survival)
        os.environ["COLAB_LAB_SENTINEL_EVENT_LOG"] = str(bypass)
        for key in ("COLAB_LAB_SENTINEL_STATE", "SURVIVAL_LOG_PATH", "COLAB_LAB_SENTINEL_EVENT_LOG"):
            self.addCleanup(os.environ.pop, key, None)
        survival_log._LOGS.pop(str(survival), None)
        self.addCleanup(survival_log._LOGS.pop, str(survival), None)
        rec = self.start_first()
        marker.write_text(json.dumps({"leases": {rec["id"]: {"provider": "modelscope", "mode": "busy"}}}))
        self.api.status_value = "deployfailed"
        self.ctrl.reconcile()
        stored = self.store.get(rec["id"])
        self.assertEqual(stored["status"], ml.LEASE_LOST)
        self.assertFalse(stored["successor_needed"])
        rows = [json.loads(line) for line in survival.read_text().splitlines()]
        names = [row["event"] for row in rows]
        # lost 且 successor 抑制 → sentinel_lost（不走 EVENT_DEATH，不重复计数）。
        # 注：本用例 marker 在起租后写入，故不起 regime 行（见下一条用例）。
        self.assertIn("sentinel_lost", names)
        last = rows[-1]
        self.assertEqual(last["event"], "sentinel_lost")
        self.assertEqual(last["provider"], "modelscope")
        self.assertEqual(last["lease_id"], rec["id"])
        self.assertTrue(last["data"]["sentinel"])
        self.assertTrue(last["data"]["lost"])
        self.assertFalse(last["data"]["successor_needed"])
        # SNT-1 schema 契约字段齐备（seq 单调、data 为 dict）。
        for row in rows:
            self.assertEqual(survival_log.validate_event(row), [])
        # 无旁路文件（V3：不新造并行通道）。
        self.assertFalse(bypass.exists(), "接线点仍写 COLAB_LAB_SENTINEL_EVENT_LOG 旁路文件")

    def test_sentinel_regime_event_lands_in_survival_log(self):
        """V3 调和：起租时的哨兵 regime 记账也走 survival_log.record（无旁路文件）。"""
        import os

        import sentinel
        import survival_log

        marker = self.base / "sentinel.json"
        survival = self.base / "survival-events.jsonl"
        bypass = self.base / "legacy-sentinel-events.jsonl"
        # 租约 id 可预测（账号#g1），故 marker 先写好再起租。
        lease_id = "stickland/bridge-ms-stickland#g1"
        marker.write_text(json.dumps({"leases": {lease_id: {"provider": "modelscope", "mode": "busy"}}}))
        os.environ["COLAB_LAB_SENTINEL_STATE"] = str(marker)
        os.environ["SURVIVAL_LOG_PATH"] = str(survival)
        os.environ["COLAB_LAB_SENTINEL_EVENT_LOG"] = str(bypass)
        for key in ("COLAB_LAB_SENTINEL_STATE", "SURVIVAL_LOG_PATH", "COLAB_LAB_SENTINEL_EVENT_LOG"):
            self.addCleanup(os.environ.pop, key, None)
        survival_log._LOGS.pop(str(survival), None)
        self.addCleanup(survival_log._LOGS.pop, str(survival), None)
        rec = self.start_first()
        rows = [json.loads(line) for line in survival.read_text().splitlines()]
        regime = [row for row in rows if row["event"] == sentinel.SENTINEL_EVENT_REGIME]
        self.assertEqual(len(regime), 1, rows)
        self.assertEqual(regime[0]["provider"], "modelscope")
        self.assertEqual(regime[0]["lease_id"], rec["id"])
        self.assertEqual(regime[0]["data"]["regime"], "record")
        self.assertEqual(regime[0]["data"]["mode"], "busy")
        self.assertTrue(regime[0]["data"]["sentinel"])
        self.assertFalse(bypass.exists(), "接线点仍写 COLAB_LAB_SENTINEL_EVENT_LOG 旁路文件")

    def test_platform_failure_stops_then_redeploys_same_space(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        self.api.calls.clear()
        self.api.status_value = "deployfailed"
        self.ctrl.reconcile()
        records = {rec["id"]: rec for rec in self.store.all()}
        first = records["stickland/bridge-ms-stickland#g1"]
        self.assertEqual(first["status"], ml.LEASE_LOST)
        self.assertEqual(first["lost_reason"], "platform_deployfailed")
        self.assertEqual(self.api.ops()[:2], ["status", "stop"])
        self.assertIn("stickland/bridge-ms-stickland#g2", records)
        second = records["stickland/bridge-ms-stickland#g2"]
        self.assertEqual(second["predecessor"], first["id"])
        self.assertEqual(second["generation"], 2)
        self.assertEqual(second["backend"], first["backend"])
        self.assertEqual(second["repo"], first["repo"], "槽位复用（无删空间路由）")
        self.assertEqual(second["status"], ml.LEASE_STARTING)
        self.assertEqual(self.api.count("deploy"), 1)
        self.assertEqual(self.claimer.issued[1],
                         self.api.secret_values[self.space_for(self.stickland)]["BRIDGE_CLAIM_NONCE"])

    def test_draining_at_11h_then_stop_after_grace(self):
        self.cfg.drain_grace_s = 0
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        self.advance(ml.DRAIN_AT_S + 1)
        self.ctrl.reconcile()
        first = self.store.get("stickland/bridge-ms-stickland#g1")
        self.assertEqual(first["status"], ml.LEASE_STOPPED)
        self.assertEqual(first["lost_reason"], "drained")
        self.assertFalse(first["draining"])

    def test_12h_hard_ceiling_stops_lease(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        self.advance(ml.SESSION_MAX_S + 1)
        self.ctrl.reconcile()
        first = self.store.get("stickland/bridge-ms-stickland#g1")
        self.assertEqual(first["status"], ml.LEASE_STOPPED)
        self.assertEqual(first["lost_reason"], "session_max")

    def test_budget_exhaustion_blocks_successor(self):
        stingy = ml.SiteTable(
            sites=self.table.sites,
            accounts=[
                ml.MsAccount(
                    slug=acct.slug,
                    site=acct.site,
                    owner=acct.owner,
                    enabled=acct.enabled,
                    max_deploys_per_day=1,
                    max_concurrent=acct.max_concurrent,
                )
                for acct in self.table.accounts
                if acct.slug == "stickland"
            ],
        )
        self.ctrl = ml.ModelscopeLeaseController(
            self.cfg,
            stingy,
            api_factory=lambda account, site: self.api,
            store=self.store,
            budget=ml.DeployBudget(self.state_dir / ml.BUDGET_FILENAME, 1),
            claimer=self.claimer,
            channel=self.channel,
            builder=self.builder,
            pusher=self.pusher,
            token_loader=lambda path: TOKEN_SENTINEL,
            now=lambda: self.clock[0],
        )
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        self.api.status_value = "stopped"
        self.ctrl.reconcile()
        records = self.store.all()
        self.assertEqual(len(records), 1, "预算耗尽不能再起一代")
        self.assertEqual(records[0]["lost_reason"], "platform_stopped")
        self.assertTrue(records[0]["successor_needed"])
        self.assertEqual(records[0]["successor_attempts"], 1)




    def test_account_exhaustion_after_deploy_blocks_redeploy(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        # 把当天额度用尽（账户上限 20）：下一次 deploy（= 重建）应被拒绝
        for _ in range(20):
            self.budget.consume("stickland", self.clock[0], 20)
        self.api.status_value = "sleeping"
        self.ctrl.reconcile()
        rec = self.store.get("stickland/bridge-ms-stickland#g1")
        self.assertEqual(rec["lost_reason"], "budget_exhausted")
        self.assertEqual(rec["status"], ml.LEASE_LOST)
        # 唯一一次 deploy 来自接班到另一个账号（stickland 自己不再重建）
        target = self.store.get("stickland/bridge-ms-stickland#g1")["successor_id"]
        self.assertEqual(target, "cozzy1146/bridge-ms-cozzy1146#g2")
        self.assertEqual(self.api.count("stop"), 1)


class CrossAccountFailoverTest(ControllerTestBase):
    def _controller_with_limits(self, limits: dict[str, int], accounts=None):
        table = ml.SiteTable(
            sites=self.table.sites,
            accounts=accounts
            if accounts is not None
            else [
                ml.MsAccount(
                    slug=acct.slug,
                    site=acct.site,
                    owner=acct.owner,
                    enabled=acct.enabled,
                    max_deploys_per_day=limits.get(acct.slug, 20),
                    max_concurrent=acct.max_concurrent,
                )
                for acct in self.table.accounts
            ],
        )
        return table, ml.ModelscopeLeaseController(
            self.cfg,
            table,
            api_factory=lambda account, site: self.api,
            store=self.store,
            budget=self.budget,
            claimer=self.claimer,
            channel=self.channel,
            builder=self.builder,
            pusher=self.pusher,
            token_loader=lambda path: TOKEN_SENTINEL,
            now=lambda: self.clock[0],
        )

    def test_exhausted_preferred_account_fails_over_to_other_site(self):
        _table, self.ctrl = self._controller_with_limits({"stickland": 1, "cozzy1146": 5})
        self.start_first("stickland")
        self.api.status_value = "running"
        self.ctrl.reconcile()
        self.api.status_value = "deployfailed"
        self.ctrl.reconcile()
        rows = {rec["id"]: rec for rec in self.store.all()}
        self.assertEqual(len(rows), 2)
        successor = rows["cozzy1146/bridge-ms-cozzy1146#g2"]
        self.assertEqual(successor["account"], "cozzy1146")
        self.assertEqual(successor["site"], "ai")
        self.assertEqual(successor["backend"], "modelscope-ai-cozzy1146")
        self.assertEqual(successor["predecessor"], "stickland/bridge-ms-stickland#g1")
        self.assertEqual(
            successor["endpoint"], "https://cozzy1146-bridge-ms-cozzy1146.ms.fun"
        )
        self.assertEqual(self.api.count("deploy"), 2)

    def test_no_successor_when_every_account_is_disabled(self):
        disabled = [
            ml.MsAccount(slug=acct.slug, site=acct.site, enabled=False)
            for acct in self.table.accounts
        ]
        _table, self.ctrl = self._controller_with_limits({}, accounts=disabled)
        self.assertIsNone(self.ctrl.start_lease("stickland", now=self.clock[0]))
        self.assertEqual(self.store.all(), [])
        self.assertEqual(self.api.calls, [])


# —— 7. CLI / 快照 ——

# —— 7. 冷启动（零活租约） ——


class ColdStartTest(ControllerTestBase):
    def test_zero_live_leases_tick_cold_starts_cn_space(self):
        snap = self.ctrl.reconcile()
        self.assertEqual(snap["started"], 1)
        rows = self.store.all()
        self.assertEqual(len(rows), 1)
        rec = rows[0]
        self.assertEqual(rec["site"], "cn")
        self.assertEqual(rec["account"], "stickland")
        self.assertEqual(rec["backend"], "modelscope-cn-stickland")
        self.assertEqual(rec["status"], ml.LEASE_STARTING)
        self.assertEqual(rec["endpoint"], "https://stickland-bridge-ms-stickland.ms.show")
        self.assertIn("deploy", self.api.ops())
        self.assertEqual(self.budget.used("stickland", self.clock[0]), 1)
        published = json.loads(self.lease_file.read_text())["leases"]
        self.assertEqual(len(published), 1)
        self.assertEqual(published[0]["site"], "cn")
        self.assertNotIn(NONCE_SENTINEL, json.dumps(published))
        self.assertNotIn(TOKEN_SENTINEL, json.dumps(published))

    def test_manual_stop_then_tick_cold_starts_next_generation(self):
        first = self.start_first()
        self.ctrl._retire(first, "manual_stop", self.clock[0], lost=False, successor=False)
        self.assertFalse(first["successor_needed"])
        snap = self.ctrl.reconcile()
        self.assertEqual(snap["started"], 1)
        rows = {rec["id"]: rec for rec in self.store.all()}
        self.assertEqual(len(rows), 2)
        self.assertEqual(rows[first["id"]]["status"], ml.LEASE_STOPPED)
        new = rows["stickland/bridge-ms-stickland#g2"]
        self.assertEqual(new["predecessor"], first["id"])
        self.assertEqual(new["status"], ml.LEASE_STARTING)
        self.assertEqual(new["site"], "cn")

    def test_cold_start_requires_budget_headroom(self):
        for acct in self.table.accounts:
            for _ in range(self.max_deploys_per_day):
                self.budget.consume(acct.slug, self.clock[0], self.max_deploys_per_day)
        snap = self.ctrl.reconcile()
        self.assertEqual(snap["started"], 0)
        self.assertEqual(self.store.all(), [])
        self.assertEqual(self.api.calls, [])
        self.assertEqual(self.pusher.pushes, [])

    def test_live_lease_blocks_cold_start(self):
        self.start_first()
        self.api.status_value = "running"
        snap = self.ctrl.reconcile()
        self.assertEqual(snap["started"], 0)
        self.assertEqual(len(self.store.all()), 1)
        self.assertEqual(self.api.count("deploy"), 1)

    def test_pending_successor_suppresses_cold_start(self):
        first = self.start_first()
        self.ctrl._retire(first, "manual_stop", self.clock[0], lost=False, successor=True)
        with mock.patch.object(self.ctrl, "_start_successors", return_value=0), mock.patch.object(
            self.ctrl, "_start_cold", wraps=self.ctrl._start_cold
        ) as cold:
            snap = self.ctrl.reconcile()
        cold.assert_not_called()
        self.assertEqual(snap["started"], 0)
        self.assertEqual(len(self.store.all()), 1)

    def test_cold_start_never_exceeds_daily_deploy_cap(self):
        for _ in range(self.max_deploys_per_day + 5):
            snap = self.ctrl.reconcile()
            self.assertEqual(snap["started"], 1)
            for rec in self.store.all():
                if rec["status"] in ml.LIVE_STATUSES:
                    self.ctrl._retire(
                        rec, "manual_stop", self.clock[0], lost=False, successor=False
                    )
        self.assertEqual(self.budget.used("stickland", self.clock[0]), 20)
        self.assertEqual(self.budget.used("cozzy1146", self.clock[0]), 5)
        self.assertEqual(len(self.store.all()), 25)


# —— 8. CLI / 快照 ——


class CliAndSnapshotTest(ControllerTestBase):
    def test_status_snapshot_has_no_secrets(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        snap = self.ctrl.snapshot()
        self.assertEqual(snap["secret_channel"], "secrets")
        self.assertEqual(set(snap["sites"]), {"cn", "ai"})
        self.assertEqual(len(snap["leases"]), 1)
        blob = json.dumps(snap, ensure_ascii=False)
        self.assertNotIn(self.claimer.issued[0], blob)
        self.assertNotIn(TOKEN_SENTINEL, blob)

    def test_cli_status_reads_store_without_network(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        argv = [
            "--config",
            str(self.sites_path),
            "--state-dir",
            str(self.state_dir),
            "--lease-file",
            str(self.lease_file),
            "status",
        ]
        with mock.patch("sys.stdout") as out:
            rc = ml.main(argv)
        self.assertEqual(rc, 0)
        printed = "".join(call.args[0] for call in out.write.call_args_list)
        payload = json.loads(printed)
        self.assertEqual(len(payload["leases"]), 1)
        self.assertNotIn(TOKEN_SENTINEL, printed)

    def test_manual_stop_does_not_start_successor(self):
        self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        argv = [
            "--config",
            str(self.sites_path),
            "--state-dir",
            str(self.state_dir),
            "--lease-file",
            str(self.lease_file),
            "stop",
            "--id",
            "stickland/bridge-ms-stickland#g1",
        ]
        self.assertEqual(ml.main(argv), 0)
        rec = self.store.get("stickland/bridge-ms-stickland#g1")
        self.assertEqual(rec["status"], ml.LEASE_STOPPED)
        self.assertFalse(rec["successor_needed"])
        row = json.loads(self.lease_file.read_text())["leases"][0]
        self.assertEqual(row["status"], ml.LEASE_STOPPED)

    def test_snapshot_excludes_unknown_site_accounts(self):
        table = ml.SiteTable(
            sites=self.table.sites,
            accounts=[ml.MsAccount(slug="ghost", site="nowhere", owner="ghost")],
        )
        ctrl = ml.ModelscopeLeaseController(
            self.cfg,
            table,
            api_factory=lambda account, site: self.api,
            store=self.store,
            budget=self.budget,
            claimer=self.claimer,
            channel=self.channel,
            builder=self.builder,
            pusher=self.pusher,
            token_loader=lambda path: TOKEN_SENTINEL,
            now=lambda: self.clock[0],
        )
        self.assertIsNone(ctrl.start_lease("ghost", now=self.clock[0]))


# —— 挂载探针：平台 running 但 relay 无执行端挂载（2026-12-10 盲区事故） ——


class MountProbeTest(ControllerTestBase):
    """fake 挂载状态注入：时钟全走 self.clock 推进，无 sleep、无重试、无放宽。"""

    def setUp(self) -> None:
        super().setUp()
        import survival_log

        self.survival_log = survival_log
        self.survival_path = self.base / "survival-mount.jsonl"
        os.environ["SURVIVAL_LOG_PATH"] = str(self.survival_path)
        self.addCleanup(os.environ.pop, "SURVIVAL_LOG_PATH", None)
        survival_log._LOGS.pop(str(self.survival_path), None)
        self.addCleanup(survival_log._LOGS.pop, str(self.survival_path), None)
        self.mount_state: list[bool | None] = [True]
        self._rebuild_ctrl()

    def _rebuild_ctrl(self, probe=None) -> None:
        if probe is None:
            probe = lambda rec: self.mount_state[0]  # noqa: E731
        self.ctrl = ml.ModelscopeLeaseController(
            self.cfg,
            self.table,
            api_factory=lambda account, site: self.api,
            store=self.store,
            budget=self.budget,
            claimer=self.claimer,
            channel=self.channel,
            builder=self.builder,
            pusher=self.pusher,
            token_loader=lambda path: TOKEN_SENTINEL,
            mount_probe=probe,
            now=lambda: self.clock[0],
        )

    def _rows(self, lease_id=None):
        if not self.survival_path.exists():
            return []
        rows = [json.loads(x) for x in self.survival_path.read_text().splitlines() if x]
        return [r for r in rows if lease_id is None or r.get("lease_id") == lease_id]

    def _activate(self):
        rec = self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()
        stored = self.store.get(rec["id"])
        self.assertEqual(stored["status"], ml.LEASE_ACTIVE)
        return stored

    def test_mounted_never_recovers(self):
        rec = self._activate()
        self.mount_state[0] = True
        self.advance(self.cfg.mount_grace_s + self.cfg.mount_unmounted_timeout_s + 600)
        self.ctrl.reconcile()
        self.ctrl.reconcile()
        stored = self.store.get(rec["id"])
        self.assertEqual(stored["status"], ml.LEASE_ACTIVE)
        self.assertEqual(stored["mount_last_state"], "mounted")
        self.assertEqual(stored["mount_unmounted_since"], 0)
        self.assertEqual(self.api.count("stop"), 0)
        self.assertEqual([r for r in self._rows() if r["event"] == "mount_recovered"], [])

    def test_unmounted_past_threshold_recovers_once_and_successor_starts(self):
        rec = self._activate()
        t0 = int(self.clock[0])
        self.mount_state[0] = False
        self.advance(self.cfg.mount_grace_s)
        self.ctrl.reconcile()  # 宽限刚过：episode 起点，不回收
        stored = self.store.get(rec["id"])
        self.assertEqual(stored["mount_unmounted_since"], t0 + self.cfg.mount_grace_s)
        self.assertEqual(stored["status"], ml.LEASE_ACTIVE)
        self.advance(self.cfg.mount_unmounted_timeout_s - 1)
        self.ctrl.reconcile()  # 差 1 秒：仍不回收
        self.assertEqual(self.store.get(rec["id"])["status"], ml.LEASE_ACTIVE)
        self.assertEqual(self.api.count("stop"), 0)
        self.advance(1)
        self.ctrl.reconcile()  # 达阈值：回收一次并接班冷启
        first = self.store.get(rec["id"])
        self.assertEqual(first["status"], ml.LEASE_STOPPED)
        self.assertEqual(first["lost_reason"], ml.MOUNT_UNMOUNTED_CAUSE)
        self.assertEqual(first["mount_recoveries"], 1)
        # _retire 时 successor_needed=True；同 tick _start_successors 已起 g2 后
        # 按既有语义清零并回填 successor_id（modelscope_lease.py L2342-2344）。
        self.assertFalse(first["successor_needed"])
        self.assertEqual(first.get("successor_id"), "stickland/bridge-ms-stickland#g2")
        self.assertEqual(self.api.count("stop"), 1)
        gens = {r["generation"]: r for r in self.store.all()}
        self.assertEqual(set(gens), {1, 2})
        self.assertEqual(gens[2]["predecessor"], rec["id"])
        self.assertEqual(gens[2]["mount_recoveries"], 1)  # 接班链继承计数
        # 生存日志：mount_recovered 事件 + 独立 death_cause，且 fold 非自然 lost。
        rows = self._rows(rec["id"])
        rec_events = [r for r in rows if r["event"] == "mount_recovered"]
        self.assertEqual(len(rec_events), 1)
        self.assertEqual(rec_events[0]["data"]["action"], "retire_successor")
        self.assertEqual(rec_events[0]["data"]["cause"], "mount_unmounted")
        deaths = [r for r in rows if r["event"] == "death"]
        self.assertEqual(len(deaths), 1)
        self.assertEqual(deaths[0]["data"]["cause"], "mount_unmounted")
        self.assertFalse(deaths[0]["data"]["lost"])
        folded = self.survival_log.SurvivalEventLog(self.survival_path).fold(
            rec["id"], now=self.clock[0]
        )
        self.assertEqual(folded["death_cause"], "mount_unmounted")
        self.assertEqual(folded["regime"], "planned")  # 不污染自然死亡样本口径

    def test_cold_start_grace_window_does_not_kill(self):
        self.mount_state[0] = False  # 冷启未 REGISTER 完时探针即报未挂载
        rec = self.start_first()
        self.api.status_value = "running"
        self.ctrl.reconcile()  # t0 晋升 active，宽限内
        for step in (60, 60, 59):  # 共 179s：含实测 ~60s REGISTER 恢复点
            self.advance(step)
            self.ctrl.reconcile()
            stored = self.store.get(rec["id"])
            self.assertEqual(stored["status"], ml.LEASE_ACTIVE)
            self.assertEqual(stored["mount_unmounted_since"], 0)  # 宽限内不起计时
        self.assertEqual(self.api.count("stop"), 0)
        self.advance(1)  # 恰满宽限 180s：episode 起点，仍不回收
        self.ctrl.reconcile()
        stored = self.store.get(rec["id"])
        self.assertEqual(stored["status"], ml.LEASE_ACTIVE)
        self.assertEqual(stored["mount_unmounted_since"], int(self.clock[0]))
        self.mount_state[0] = True  # REGISTER 到达：episode 清零
        self.advance(10)
        self.ctrl.reconcile()
        stored = self.store.get(rec["id"])
        self.assertEqual(stored["mount_unmounted_since"], 0)
        self.assertEqual(self.api.count("stop"), 0)

    def test_unknown_never_triggers_and_breaks_continuity(self):
        rec = self._activate()
        self.mount_state[0] = None
        self.advance(self.cfg.mount_grace_s + self.cfg.mount_unmounted_timeout_s + 600)
        self.ctrl.reconcile()
        stored = self.store.get(rec["id"])
        self.assertEqual(stored["status"], ml.LEASE_ACTIVE)
        self.assertEqual(stored["mount_last_state"], "unknown")
        self.assertEqual(stored["mount_unmounted_since"], 0)
        # False episode 中插入未知间隙：连续性被打断，须重新攒满阈值。
        self.mount_state[0] = False
        self.ctrl.reconcile()  # episode 起点
        self.advance(self.cfg.mount_unmounted_timeout_s - 1)
        self.mount_state[0] = None
        self.ctrl.reconcile()  # 未知到达：清零在途计时
        self.assertEqual(self.store.get(rec["id"])["mount_unmounted_since"], 0)
        self.mount_state[0] = False
        self.ctrl.reconcile()  # 重新起点
        self.advance(self.cfg.mount_unmounted_timeout_s - 1)
        self.ctrl.reconcile()  # 差 1 秒：不回收
        self.assertEqual(self.store.get(rec["id"])["status"], ml.LEASE_ACTIVE)
        self.assertEqual(self.api.count("stop"), 0)

    def test_recovery_bounded_per_lineage_then_gives_up(self):
        self.cfg.max_mount_recoveries = 2
        g1 = self._activate()
        self.mount_state[0] = False

        def drive_current_to_recover():
            self.advance(self.cfg.mount_grace_s)
            self.ctrl.reconcile()  # episode 起点
            self.advance(self.cfg.mount_unmounted_timeout_s)
            self.ctrl.reconcile()  # 超阈回收

        drive_current_to_recover()
        self.assertEqual(self.api.count("stop"), 1)
        g2 = self.store.get("stickland/bridge-ms-stickland#g2")
        self.assertEqual(g2["mount_recoveries"], 1)
        self.api.status_value = "running"
        self.ctrl.reconcile()  # g2 晋升 active
        drive_current_to_recover()
        self.assertEqual(self.api.count("stop"), 2)
        g3 = self.store.get("stickland/bridge-ms-stickland#g3")
        self.assertEqual(g3["mount_recoveries"], 2)
        self.api.status_value = "running"
        self.ctrl.reconcile()  # g3 晋升 active
        drive_current_to_recover()  # 已达界：停手，不再 retire
        stored = self.store.get(g3["id"])
        self.assertEqual(stored["status"], ml.LEASE_ACTIVE)
        self.assertTrue(stored["degraded"])
        self.assertEqual(stored["last_error"], "mount_unmounted_recovery_exhausted")
        self.assertTrue(stored["mount_recovery_exhausted"])
        self.assertEqual(self.api.count("stop"), 2)  # 有界：总回收次数封顶 2
        self.assertEqual(sorted(r["generation"] for r in self.store.all()), [1, 2, 3])
        give_ups = [
            r for r in self._rows(g3["id"])
            if r["event"] == "mount_recovered" and r["data"].get("action") == "give_up_exhausted"
        ]
        self.assertEqual(len(give_ups), 1)
        self.advance(self.cfg.mount_unmounted_timeout_s * 2)
        self.ctrl.reconcile()  # 持续未挂载也不重复回收、不刷日志事件
        self.assertEqual(self.api.count("stop"), 2)
        give_ups = [
            r for r in self._rows(g3["id"])
            if r["event"] == "mount_recovered" and r["data"].get("action") == "give_up_exhausted"
        ]
        self.assertEqual(len(give_ups), 1)
        _ = g1  # g1 身份已由 g2 predecessor 断言覆盖

    def test_probe_exception_is_unknown_not_fatal(self):
        def boom(rec):
            raise RuntimeError("relay probe boom")

        self._rebuild_ctrl(probe=boom)
        rec = self._activate()
        self.advance(self.cfg.mount_grace_s + self.cfg.mount_unmounted_timeout_s + 600)
        self.ctrl.reconcile()
        stored = self.store.get(rec["id"])
        self.assertEqual(stored["status"], ml.LEASE_ACTIVE)
        self.assertEqual(stored["mount_last_state"], "unknown")
        self.assertEqual(self.api.count("stop"), 0)


class RelayMountProbeDefaultTest(ControllerTestBase):
    """默认探针读 fake relay-status 文件（纯本地文件，不触网）。"""

    def _write_status(self, *, updated_offset=0, agents=None, states=None):
        path = self.base / "relay-status.json"
        now = int(self.clock[0])
        doc = {
            "updated": now + updated_offset,
            "groups": [{
                "backend_states": states if states is not None else [
                    {"name": "modelscope-cn-stickland", "addr": "127.0.0.1:19019",
                     "listen": True, "error": ""},
                ],
                "agents": agents if agents is not None else [
                    {"backend": "modelscope-cn-stickland"}
                ],
            }],
        }
        path.write_text(json.dumps(doc))
        return str(path)

    def _probe(self, path):
        cfg = ml.MsLeaseConfig(mount_relay_status_path=path)
        return ml.relay_mount_probe(
            {"backend": "modelscope-cn-stickland"}, cfg, now=self.clock[0]
        )

    def test_connected_true(self):
        self.assertIs(self._probe(self._write_status()), True)

    def test_other_backend_agent_only_is_explicit_false(self):
        path = self._write_status(agents=[{"backend": "colab-a"}])
        self.assertIs(self._probe(path), False)

    def test_not_listening_is_explicit_false(self):
        path = self._write_status(
            agents=[],
            states=[{"name": "modelscope-cn-stickland", "addr": "127.0.0.1:19019",
                     "listen": False, "error": "address already in use"}],
        )
        self.assertIs(self._probe(path), False)

    def test_stale_status_without_port_config_is_unknown(self):
        path = self._write_status(updated_offset=-10000)
        self.assertIsNone(self._probe(path))


if __name__ == "__main__":
    unittest.main()
