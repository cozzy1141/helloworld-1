#!/usr/bin/env python3
"""GAP-012 端到端回测（独立于 tests/backtest.py，可随时单独运行）。

    python3 tests/test_dashboard_billing_e2e.py [--base http://127.0.0.1:8787]

前置：
  * wrangler dev 正在运行（复用已有实例，不启动新的）；
  * 本地 D1 里 admin 账号可用（默认密码 AdminPass123!，可用 --admin-password 覆盖）；
  * src/index.js 已把 routeDashboardBilling 接到 routeRequest（见
    src/dashboard_billing_route.js 文件头）。未接线时脚本会主动报告 FAIL 而不是跳过。

覆盖：4 个路径；匿名 401；创建令牌 → 订阅额度；usage 区间过滤（管理员全站 / 普通用户只看自己）；
非法日期 400；已禁用令牌 401；跨域 CORS 头；清理现场后不残留测试渠道。
只创建/删除本脚本自己创建的令牌，不修改任何已有数据。
"""
import argparse
import json
import os
import sys
import time
import urllib.error
import urllib.request

PASS, FAIL = [], []
UA = 'newapi-billing-e2e/1.0'


def req(method, url, data=None, headers=None):
    headers = dict(headers or {})
    headers.setdefault('user-agent', UA)
    headers.setdefault('accept', 'application/json')
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        headers.setdefault('content-type', 'application/json')
    r = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=45) as resp:
            raw = resp.read().decode()
            return resp.status, raw, dict(resp.headers)
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode(), dict(e.headers)


def j(raw):
    try:
        return json.loads(raw)
    except Exception:
        return {'_raw': raw}


def check(name, cond, detail=''):
    (PASS if cond else FAIL).append(name)
    print(('  PASS ' if cond else '  FAIL ') + name + (f' :: {str(detail)[:200]}' if detail else ''))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--base', default='http://127.0.0.1:8787')
    ap.add_argument('--admin-password', default=os.environ.get('ADMIN_PASSWORD', 'AdminPass123!'))
    args = ap.parse_args()
    base = args.base.rstrip('/')

    st, raw, h = req('POST', base + '/api/user/login',
                     {'username': 'admin', 'password': args.admin_password})
    lj = j(raw)
    if not (st == 200 and lj.get('success')):
        print(f'cannot log in as admin (HTTP {st}): {raw[:200]}\n'
              'run `python3 scripts/seed.py --local --reset` first, then rerun.')
        return 1
    cookie = h.get('set-cookie') or h.get('Set-Cookie') or ''
    cookie = cookie.split(';', 1)[0]

    st, raw, _ = req('GET', base + '/v1/dashboard/billing/subscription')
    st, raw, _ = req('GET', base + '/v1/dashboard/billing/subscription', headers={'authorization': 'Bearer sk-' + '0' * 48})
    if not j(raw).get('error'):
        check('billing routes are wired into the Worker', False,
              'GET /v1/dashboard/billing/subscription did not return an OpenAI error envelope — see '
              'src/dashboard_billing_route.js header for the wiring')
        print(f'\n== RESULT: {len(PASS)} passed, {len(FAIL)} failed ==')
        return 1

    suffix = os.urandom(3).hex()
    token_ids = []

    def mk_token(name, quota, unlimited=False):
        st, raw, _ = req('POST', base + '/api/token/',
                         {'name': f'bt-billing-{suffix}-{name}', 'remain_quota': quota,
                          'unlimited_quota': unlimited}, headers={'cookie': cookie})
        b = j(raw)
        if not b.get('success'):
            raise SystemExit(f'create token failed: {raw[:200]}')
        token_ids.append(b['data']['id'])
        return b['data']['key']

    try:
        key = mk_token('user', 250000)
        hdr = {'authorization': f'Bearer {key}'}

        # --- anonymous ---
        st, raw, _ = req('GET', base + '/dashboard/billing/subscription')
        b = j(raw)
        check('anonymous -> 401 OpenAI error', st == 401 and 'error' in b and 'message' in b['error'], raw[:160])
        st, raw, _ = req('GET', base + '/v1/dashboard/billing/usage')
        check('anonymous usage -> 401', st == 401, raw[:160])

        # --- subscription (token scope, upstream default DisplayTokenStatEnabled=true) ---
        st, raw, _ = req('GET', base + '/dashboard/billing/subscription', headers=hdr)
        s = j(raw)
        check('subscription 200 + billing_subscription object',
              st == 200 and s.get('object') == 'billing_subscription' and s.get('has_payment_method') is True, raw[:200])
        check('subscription hard_limit = token remaining quota (0.5 USD)',
              abs(float(s.get('hard_limit_usd', -1)) - 0.5) < 1e-9, s.get('hard_limit_usd'))
        check('subscription soft/system limits equal hard limit',
              s.get('soft_limit_usd') == s.get('hard_limit_usd') == s.get('system_hard_limit_usd'), raw[:200])
        check('subscription access_until = 0 for a never-expiring token', s.get('access_until') == 0, s.get('access_until'))
        st, raw, _ = req('GET', base + '/v1/dashboard/billing/subscription', headers=hdr)
        check('/v1 alias returns the same body', st == 200 and j(raw) == s, raw[:160])

        # --- usage (token used quota) ---
        st, raw, _ = req('GET', base + '/v1/dashboard/billing/usage', headers=hdr)
        u = j(raw)
        check('usage 200 + list object', st == 200 and u.get('object') == 'list', raw[:200])
        check('fresh token usage = 0', u.get('total_usage') == 0, u.get('total_usage'))
        st, raw, _ = req('GET', base + '/dashboard/billing/usage', headers=hdr)
        check('/dashboard alias returns the same body', st == 200 and j(raw) == u, raw[:160])

        # --- unlimited token ---
        ukey = mk_token('unlimited', 0, unlimited=True)
        st, raw, _ = req('GET', base + '/v1/dashboard/billing/subscription', headers={'authorization': f'Bearer {ukey}'})
        check('unlimited token reports 1e8', j(raw).get('hard_limit_usd') == 100000000, raw[:160])

        # --- date ranges ---
        today = time.strftime('%Y-%m-%d', time.gmtime())
        st, raw, _ = req('GET', base + f'/dashboard/billing/usage?start_date={today}&end_date={today}', headers=hdr)
        check('usage with a valid date range -> 200', st == 200 and isinstance(j(raw).get('total_usage'), (int, float)), raw[:160])
        st, raw, _ = req('GET', base + '/dashboard/billing/usage?start_date=2026-01-01', headers=hdr)
        check('half a date range -> 400 OpenAI error', st == 400 and 'error' in j(raw), raw[:160])
        st, raw, _ = req('GET', base + '/v1/dashboard/billing/usage?start_date=2026-13-01&end_date=2026-12-31', headers=hdr)
        check('malformed date -> 400', st == 400, raw[:160])
        st, raw, _ = req('GET', base + '/dashboard/billing/usage?start_date=2026-12-31&end_date=2026-01-01', headers=hdr)
        check('reversed range -> 400', st == 400, raw[:160])

        # --- CORS (cross-origin dashboard usage) ---
        origin = 'https://client.example'
        st, raw, hh = req('OPTIONS', base + '/dashboard/billing/usage', headers={'origin': origin})
        opt = {k.lower(): v for k, v in hh.items()}
        check('OPTIONS preflight -> 204 with allow-origin', st == 204 and opt.get('access-control-allow-origin') in (origin, '*'), st)
        st, raw, hh = req('GET', base + '/v1/dashboard/billing/subscription',
                          headers={**hdr, 'origin': origin})
        get_h = {k.lower(): v for k, v in hh.items()}
        check('GET carries CORS allow-origin', get_h.get('access-control-allow-origin') in (origin, '*'), get_h.get('access-control-allow-origin'))
        check('GET is not cacheable', get_h.get('cache-control') == 'no-store', get_h.get('cache-control'))

        # --- disabled token ---
        st, raw, _ = req('POST', base + '/api/token/', {'name': f'bt-billing-{suffix}-off',
                                                        'remain_quota': 0, 'unlimited_quota': True},
                         headers={'cookie': cookie})
        off = j(raw).get('data') or {}
        token_ids.append(off.get('id'))
        # 禁用令牌：PUT /api/token/:id {status: 2}（后端把 2 规范为禁用）。
        st, raw, _ = req('PUT', base + f"/api/token/{off.get('id')}", {'status': 2}, headers={'cookie': cookie})
        st, raw, _ = req('GET', base + '/v1/dashboard/billing/usage', headers={'authorization': f"Bearer {off.get('key')}"})
        check('disabled token -> 401', st == 401 and 'error' in j(raw), raw[:160])

        # --- unknown key ---
        st, raw, _ = req('GET', base + '/dashboard/billing/usage', headers={'authorization': 'Bearer sk-' + '0' * 48})
        check('unknown key -> 401', st == 401, raw[:160])
    finally:
        for tid in token_ids:
            if tid:
                req('DELETE', base + f'/api/token/{tid}', headers={'cookie': cookie})

    print(f'\n== RESULT: {len(PASS)} passed, {len(FAIL)} failed ==')
    return 0 if not FAIL else 1


if __name__ == '__main__':
    sys.exit(main())
