#!/usr/bin/env python3
"""阶段 1：生成 Google 授权链接（免浏览器环境用「粘贴回跳 URL」流程）。

为什么不用 package 自带的 run_local_server()：那要求授权后的 302 能打到
**本机** localhost:<port>。用户在自己电脑上点授权，回跳会落到用户自己的
localhost，我们的服务器收不到。所以这里拆成两步：
    1) 现在：只生成 URL，把 PKCE verifier 存盘
    2) 用户授权后把地址栏里那条 http://localhost:8765/?code=... 整条粘回来
    3) login_finish.py 用 code + verifier 换 token

用法： python3 login_start.py
"""

from __future__ import annotations

import base64
import hashlib
import json
import secrets
from pathlib import Path

from google_auth_oauthlib.flow import InstalledAppFlow

from mcp_server_colab_exec.colab_runtime import CLIENT_CONFIG, SCOPES, TOKEN_CACHE_PATH

STATE = Path(__file__).with_name("oauth_state.json")
REDIRECT_URI = "http://localhost:8765/"


def pkce_pair() -> tuple[str, str]:
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(48)).decode().rstrip("=")
    challenge = (
        base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip("=")
    )
    return verifier, challenge


def main() -> None:
    verifier, challenge = pkce_pair()
    flow = InstalledAppFlow.from_client_config(CLIENT_CONFIG, SCOPES)
    flow.redirect_uri = REDIRECT_URI

    url, _ = flow.authorization_url(
        access_type="offline",
        prompt="consent",
        include_granted_scopes="false",
        code_challenge=challenge,
        code_challenge_method="S256",
    )

    STATE.write_text(
        json.dumps(
            {
                "redirect_uri": REDIRECT_URI,
                "code_verifier": verifier,
                "scopes": SCOPES,
                "token_cache": TOKEN_CACHE_PATH,
            },
            indent=2,
        )
    )
    STATE.chmod(0o600)

    print("=== 打开这个链接并授权（用你的 Google 账号，Colab 免费号即可）===\n")
    print(url)
    print(
        "\n=== 授权后浏览器会跳到 http://localhost:8765/?code=...（页面打不开是正常的）===\n"
        "把地址栏里那一整条 URL 复制给我。注意它一次有效，别刷新、别重复授权。\n"
        f"state 已存: {STATE}"
    )


if __name__ == "__main__":
    main()
