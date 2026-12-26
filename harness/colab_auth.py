#!/usr/bin/env python3
"""把 `mcp-server-colab-exec` 的取 token 路径接到本仓库的凭证库上。

原本它每次 `get_credentials()` 都去读 `~/.config/colab-exec/token.json` 这个
**明文 refresh_token**。这里把那个函数换掉：从 vault 解出 authorized_user JSON，
过期就刷新，并把刷新后的结果写回 vault —— 明文文件彻底不需要存在。

用法（在任何调用 mcp-server-colab-exec 的脚本开头）::

    import colab_auth
    colab_auth.install()
    from mcp_server_colab_exec.server import _run_on_colab   # 之后走的就是 vault
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from cred import Vault, VaultError  # noqa: E402
import oauth_scopes  # noqa: E402

ENTRY = "colab/oauth"


def load_authorized_user() -> dict:
    """从 vault 取 authorized_user JSON（含 refresh_token）。"""
    try:
        return Vault().get(ENTRY)
    except VaultError as exc:
        raise SystemExit(
            f"{exc}\n先导入一次：\n"
            f"  python3 harness/cred.py init\n"
            f"  python3 harness/cred.py put {ENTRY} --from-file <(原 token.json)"
        ) from exc


def store_authorized_user(info: dict, meta: dict[str, str] | None = None) -> None:
    Vault().put(ENTRY, info, meta or {})


def get_credentials():
    """替代 colab_runtime.get_credentials：vault → Credentials（必要时刷新并回写）。"""
    from google.auth.transport.requests import Request as GoogleRequest
    from google.oauth2.credentials import Credentials
    from mcp_server_colab_exec import colab_runtime as cr

    info = load_authorized_user()
    creds = Credentials.from_authorized_user_info(
        info, oauth_scopes.refresh_scopes(cr.SCOPES))
    if creds.expired or not creds.valid:
        if not creds.refresh_token:
            raise VaultError("vault 里的凭据已过期且没有 refresh_token，请重新授权导入")
        try:
            creds.refresh(GoogleRequest())
        except Exception as exc:  # noqa: BLE001
            code = oauth_scopes.classify_oauth_error(str(exc))
            if code:
                raise VaultError(f"{code}: colaboratory 未 granted，须重授权（refresh 不扩权）") from exc
            raise
        fresh = json.loads(creds.to_json())
        store_authorized_user(fresh, {"refreshed_at": _now(), "source": "vault-bridge", **oauth_scopes.degraded_meta(fresh.get("scopes"))})
    return creds


def _now() -> str:
    import time

    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def install() -> None:
    """打补丁。两个模块都要换：server 若用 from-import 会绑定独立引用。"""
    from mcp_server_colab_exec import colab_runtime as cr

    cr.get_credentials = get_credentials
    try:
        from mcp_server_colab_exec import server as srv

        srv.get_credentials = get_credentials
    except Exception:  # noqa: BLE001 — 没有 server 模块也不影响直接调 runtime
        pass


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "check":
        creds = get_credentials()
        print(
            f"vault 取到 token，过期时间 {creds.expiry}，有 refresh_token={bool(creds.refresh_token)}"
        )
    else:
        print(__doc__)


# ── 多账号（管理员页面用）─────────────────────────────────────────────────
# 每个账号一个仓库条目：colab/account/<slug>。明文 token 一律不落盘。

ACCOUNT_PREFIX = "colab/account/"


def account_entry(slug: str) -> str:
    return f"{ACCOUNT_PREFIX}{slug}"


def list_account_slugs() -> list[str]:
    """仓库里已存凭据的账号 slug。"""
    try:
        names = Vault().names()
    except VaultError:
        return []
    return [n[len(ACCOUNT_PREFIX) :] for n in names if n.startswith(ACCOUNT_PREFIX)]


def has_account_token(slug: str) -> bool:
    return account_entry(slug) in Vault().names()


def store_account_token(slug: str, info: dict, meta: dict[str, str] | None = None) -> None:
    Vault().put(account_entry(slug), info, meta or {})


def drop_account_token(slug: str) -> bool:
    return Vault().delete(account_entry(slug))


def get_account_token(slug: str) -> str:
    """解出该账号的 access token，过期就刷新并把新值写回仓库。"""
    from google.auth.transport.requests import Request as GoogleRequest
    from google.oauth2.credentials import Credentials
    from mcp_server_colab_exec import colab_runtime as cr

    vault = Vault()
    info = vault.get(account_entry(slug))
    creds = Credentials.from_authorized_user_info(
        info, oauth_scopes.refresh_scopes(cr.SCOPES))
    if creds.expired or not creds.valid:
        if not creds.refresh_token:
            raise VaultError(f"账号 {slug} 的凭据已过期且没有 refresh_token，请重新授权")
        try:
            creds.refresh(GoogleRequest())
        except Exception as exc:  # noqa: BLE001
            code = oauth_scopes.classify_oauth_error(str(exc))
            if code:
                raise VaultError(
                    f"{code}: 账号 {slug} colaboratory 未 granted，须重授权（refresh 不扩权）"
                ) from exc
            raise
        vault.put(
            account_entry(slug),
            json.loads(creds.to_json()),
            {"refreshed_at": _now(), "source": "admin-app", **oauth_scopes.degraded_meta(json.loads(creds.to_json()).get("scopes"))},
        )
    if not creds.token:
        raise VaultError(f"账号 {slug} 没有可用 token（也没有 refresh_token？）")
    return creds.token
