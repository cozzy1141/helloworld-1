#!/usr/bin/env python3
"""阶段 2：用粘贴回来的回跳 URL 换 token，写入 colab-exec 的缓存位置。

用法：
    python3 login_finish.py 'http://localhost:8765/?state=...&code=4/0AX...&scope=...'

成功后 token 落在 ~/.config/colab-exec/token.json，
mcp-server-colab-exec 会直接复用（它读的就是这个文件）。
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

# loopback 回跳是 http://，oauthlib 默认拒绝非 https；这是本地回环，不是明文外传
os.environ.setdefault("OAUTHLIB_INSECURE_TRANSPORT", "1")

from google.auth.transport.requests import Request as GoogleRequest
from google.oauth2.credentials import Credentials
from google_auth_oauthlib.flow import InstalledAppFlow
from mcp_server_colab_exec.colab_runtime import CLIENT_CONFIG, SCOPES

STATE = Path(__file__).with_name("oauth_state.json")


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__)
        return 2
    pasted = sys.argv[1].strip()
    if "code=" not in pasted:
        print(f"粘回来的 URL 里没有 code= 参数：{pasted[:120]}")
        return 2

    state = json.loads(STATE.read_text())
    flow = InstalledAppFlow.from_client_config(CLIENT_CONFIG, SCOPES or state["scopes"])
    flow.redirect_uri = state["redirect_uri"]

    # 浏览器可能把 code 里的 '/' 转义成 %2F；requests-oauthlib 会解码，不用手动处理
    flow.fetch_token(
        authorization_response=pasted,
        code_verifier=state["code_verifier"],
    )
    creds = flow.credentials
    assert isinstance(creds, Credentials)

    if not creds.refresh_token:
        print(
            "警告：没有拿到 refresh_token —— 令牌 1 小时后就会失效。"
            "（通常是该账号此前已授权过同 scope；可去 "
            "https://myaccount.google.com/permissions 撤销后重来）"
        )

    creds.refresh(GoogleRequest())

    # 默认写进凭证库（加密），不再落明文 token.json
    import colab_auth

    colab_auth.store_authorized_user(json.loads(creds.to_json()), {"account": "oauth-login"})
    cache = Path(state["token_cache"])
    if "--keep-plaintext" in sys.argv:
        cache.parent.mkdir(parents=True, exist_ok=True)
        cache.write_text(creds.to_json())
        cache.chmod(0o600)

    # 用 tokeninfo 确认是哪个账号、拿到什么 scope —— 避免"授权了另一个号"
    import requests

    info = requests.get(
        "https://oauth2.googleapis.com/tokeninfo",
        params={"access_token": creds.token},
        timeout=20,
    ).json()
    print("已写入 vault: colab/oauth")
    print("account:", info.get("email"), "| scopes:", info.get("scope"))
    print("expires_in:", info.get("expires_in"), "s | refresh_token:", bool(creds.refresh_token))
    STATE.unlink(missing_ok=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
