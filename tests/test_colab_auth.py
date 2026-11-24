#!/usr/bin/env python3
"""colab_auth：vault 多账号 + 凭据刷新。Vault 与 Google Credentials 均 mock。"""

from __future__ import annotations

import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "harness"))

import colab_auth as ca  # noqa: E402
from cred import VaultError  # noqa: E402


class FakeVault:
    store: dict = {}

    def __init__(self, *args, **kwargs):
        pass

    def get(self, name):
        try:
            return self.store[name]
        except KeyError:
            raise VaultError(f"no entry {name}") from None

    def put(self, name, info, meta=None):
        self.store[name] = info

    def delete(self, name):
        return bool(self.store.pop(name, None) is not None)

    def names(self):
        return list(self.store)

    def meta(self, name):
        return {}


class FakeCreds:
    def __init__(self, *, expired=False, valid=True, refresh_token="rt",
                 token="access-1"):
        self.expired = expired
        self.valid = valid
        self.refresh_token = refresh_token
        self.token = token
        self.refreshed = False

    def refresh(self, request):
        self.refreshed = True
        self.expired = False
        self.valid = True
        self.token = "access-2"

    def to_json(self):
        return '{"token": "access-2", "refresh_token": "rt"}'


class ColabAuthTest(unittest.TestCase):
    def setUp(self):
        FakeVault.store = {}
        self._patcher = mock.patch.object(ca, "Vault", FakeVault)
        self._patcher.start()

    def tearDown(self):
        self._patcher.stop()

    def test_account_entry(self):
        self.assertEqual(ca.account_entry("foo"), "colab/account/foo")

    def test_account_crud(self):
        self.assertFalse(ca.has_account_token("a"))
        ca.store_account_token("a", {"token": "x"})
        self.assertTrue(ca.has_account_token("a"))
        self.assertEqual(ca.list_account_slugs(), ["a"])
        self.assertTrue(ca.drop_account_token("a"))
        self.assertFalse(ca.drop_account_token("a"))
        self.assertEqual(ca.list_account_slugs(), [])

    def test_list_slugs_ignores_other_entries(self):
        FakeVault.store = {"colab/account/a": {}, "colab/oauth": {},
                           "cloudflare/api-token": {}}
        self.assertEqual(ca.list_account_slugs(), ["a"])

    def test_load_authorized_user_missing_raises_system_exit(self):
        with self.assertRaises(SystemExit):
            ca.load_authorized_user()

    def test_load_authorized_user_ok(self):
        FakeVault.store = {ca.ENTRY: {"client_id": "x"}}
        self.assertEqual(ca.load_authorized_user(), {"client_id": "x"})

    def test_now_format(self):
        self.assertRegex(ca._now(), r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")


class GetCredentialsTest(unittest.TestCase):
    def setUp(self):
        FakeVault.store = {ca.ENTRY: {"client_id": "x", "refresh_token": "rt"}}
        self._vault = mock.patch.object(ca, "Vault", FakeVault)
        self._vault.start()

    def tearDown(self):
        self._vault.stop()

    def _creds_mock(self, fake):
        cls = mock.patch("google.oauth2.credentials.Credentials")
        m = cls.start()
        self.addCleanup(cls.stop)
        m.from_authorized_user_info.return_value = fake
        return m

    def test_valid_creds_no_refresh(self):
        fake = FakeCreds(expired=False, valid=True)
        self._creds_mock(fake)
        with mock.patch.object(ca, "store_authorized_user") as store:
            out = ca.get_credentials()
        self.assertIs(out, fake)
        self.assertFalse(fake.refreshed)
        store.assert_not_called()

    def test_expired_creds_refresh_and_store(self):
        fake = FakeCreds(expired=True, valid=False)
        self._creds_mock(fake)
        with mock.patch.object(ca, "store_authorized_user") as store:
            out = ca.get_credentials()
        self.assertIs(out, fake)
        self.assertTrue(fake.refreshed)
        store.assert_called_once()
        self.assertEqual(store.call_args[0][0], {"token": "access-2", "refresh_token": "rt"})

    def test_expired_without_refresh_token(self):
        fake = FakeCreds(expired=True, valid=False, refresh_token=None)
        self._creds_mock(fake)
        with self.assertRaises(VaultError):
            ca.get_credentials()

    def test_get_account_token_valid(self):
        FakeVault.store = {ca.account_entry("a"): {"token": "t1"}}
        fake = FakeCreds(expired=False, valid=True, token="t1")
        self._creds_mock(fake)
        self.assertEqual(ca.get_account_token("a"), "t1")

    def test_get_account_token_refreshes(self):
        FakeVault.store = {ca.account_entry("a"): {"refresh_token": "rt"}}
        fake = FakeCreds(expired=True, valid=False, token=None)
        self._creds_mock(fake)
        self.assertEqual(ca.get_account_token("a"), "access-2")
        self.assertTrue(fake.refreshed)
        self.assertEqual(FakeVault.store[ca.account_entry("a")]["token"], "access-2")

    def test_get_account_token_no_token(self):
        FakeVault.store = {ca.account_entry("a"): {"refresh_token": "rt"}}
        fake = FakeCreds(expired=False, valid=True, token=None)
        self._creds_mock(fake)
        with self.assertRaises(VaultError):
            ca.get_account_token("a")

    def test_install_patches_both_modules(self):
        from mcp_server_colab_exec import colab_runtime as cr

        orig_cr = cr.get_credentials
        try:
            from mcp_server_colab_exec import server as srv

            orig_srv = srv.get_credentials
        except Exception:  # noqa: BLE001
            srv = None
            orig_srv = None
        try:
            ca.install()
            self.assertIs(cr.get_credentials, ca.get_credentials)
            if srv is not None:
                self.assertIs(srv.get_credentials, ca.get_credentials)
        finally:
            cr.get_credentials = orig_cr
            if srv is not None:
                srv.get_credentials = orig_srv


if __name__ == "__main__":
    unittest.main(verbosity=2)
