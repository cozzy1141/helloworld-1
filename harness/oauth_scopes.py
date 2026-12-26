#!/usr/bin/env python3
"""OAuth scopes 单一真相与规范化（advance128b-03）。

背景：SCOPES 来自外部包 mcp_server_colab_exec.colab_runtime
（mcp-server-colab-exec==0.1.0），值为
  [https://www.googleapis.com/auth/colaboratory, profile, email]
请求侧不缺 profile/email；现场错误发生在 google-auth refresh 的
精确字符串差集检查：requested - granted 非空即抛 RefreshError
"Not all requested scopes were granted ..., missing scopes profile, email."

两种成因都产生同一原文，处置不同，本模块把两者分开判：
  A 别名形态不一致：服务端 granted 回 URL 形态
    (userinfo.profile/userinfo.email)，requested 是短名 profile/email，
    精确差集误报。处置：requested 规范化为 URL 形态再喂
    Credentials.from_authorized_user_info，无需重授权。
  B 真缺失：存量 grant 本就只有 colaboratory（旧窄授权/同意页未勾选），
    refresh 永不扩权。处置：交互重授权（include_granted_scopes=true
    增量授权 + prompt=consent），刷新重试无用、禁止空转。

只处理 scope 名，不接触任何 secret 值。
"""

from __future__ import annotations

COLABORATORY = "https://www.googleapis.com/auth/colaboratory"
PROFILE_URL = "https://www.googleapis.com/auth/userinfo.profile"
EMAIL_URL = "https://www.googleapis.com/auth/userinfo.email"

# 短名 <-> URL 形态别名（Google 对 profile/email 两形态等价）
_ALIASES = {
    "profile": PROFILE_URL,
    "email": EMAIL_URL,
    "openid": "openid",
}
_SHORT = {v: k for k, v in _ALIASES.items() if k != v}

REQUIRED_SCOPES = (COLABORATORY, PROFILE_URL, EMAIL_URL)


def canonical_scopes(scopes) -> list[str]:
    """把 requested scopes 规范化为服务端 granted 的 URL 形态，去重保序。"""
    out: list[str] = []
    for s in scopes or []:
        c = _ALIASES.get(str(s).strip(), str(s).strip())
        if c and c not in out:
            out.append(c)
    return out


def _norm_set(scopes) -> set[str]:
    return set(canonical_scopes(scopes))


def missing_scopes(requested, granted) -> list[str]:
    """规范化后仍缺失的 scope（短名优先展示，排序稳定）。空=齐全。"""
    missing = _norm_set(requested) - _norm_set(granted)
    return sorted(_SHORT.get(m, m.rsplit("/", 1)[-1]) for m in missing)


def payload_missing_scopes(info: dict) -> list[str]:
    """authorized_user payload 入库/使用前预检：其 scopes 字段 vs 必需集。

    注意：payload.scopes 是请求侧记录，不等于服务端 granted；
    预检通过只排除"payload 本身窄"，granted 真值以 refresh/tokeninfo 为准。
    """
    return missing_scopes(REQUIRED_SCOPES, (info or {}).get("scopes") or [])


def classify_oauth_error(text: str) -> str | None:
    """把 OAuth 错误原文归类为 error_code；非 OAuth 类返回 None。"""
    t = (text or "").lower()
    if "not all requested scopes were granted" in t or "missing scopes" in t:
        return "oauth_scope_missing"
    if "invalid_grant" in t:
        return "oauth_invalid_grant"
    if "invalid_client" in t:
        return "oauth_invalid_client"
    if "insufficient authentication scopes" in t or "scope_not_permitted" in t:
        return "oauth_scope_missing"
    return None


def reauth_url_params() -> dict[str, str]:
    """重授权 URL 参数：增量授权保留既有 grant 并补 profile/email。

    include_granted_scopes=true 是关键：false 时新 grant 覆盖旧 grant，
    若同意页漏勾 colaboratory 会把可用账号改坏；true 时只增不减。
    prompt=consent 保证拿到新 refresh_token。
    """
    return {
        "access_type": "offline",
        "prompt": "consent",
        "include_granted_scopes": "true",
    }


REFRESH_SCOPES = (COLABORATORY,)

def refresh_scopes(requested=None) -> list[str]:
    """存量 refresh 只请求 colaboratory 子集（OAuth 合规、最小权限）。

    profile/email 本地零 userinfo 消费，slug 已是身份键；请求全集会触发
    google-auth 客户端差集自检误杀。授权 URL 侧仍请求全集不变。
    """
    return [COLABORATORY]

def scopes_degraded(granted) -> bool:
    return bool(missing_scopes(REQUIRED_SCOPES, granted or []))

def degraded_meta(granted) -> dict[str, str]:
    """vault meta：只记 scope 名与降级标记，不假装齐全、不含 secret。"""
    names = canonical_scopes(granted or [])
    return {"scopes_degraded": "true" if scopes_degraded(names) else "false",
            "granted_scopes": ",".join(names)}
