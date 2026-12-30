#!/usr/bin/env python3
"""End-to-end retry/failover proof against a real Worker with RETRY_TIMES=2.

Self-contained: starts a mock upstream (first call per key -> retryable 500)
and a dedicated wrangler dev worker on isolated ports, seeds D1, then verifies
a single /v1/chat/completions request transparently fails over across channels
and succeeds. Cleans up all processes/channels on exit.

Run: python3 tests/backtest_retry_e2e.py      (directly; no `timeout` wrapper)

Every child starts in its own session (start_new_session=True → its own process
group) and the finally block kills each group as a whole (SIGTERM → wait 5 s →
SIGKILL → wait), so a SIGTERM to this script (turned into KeyboardInterrupt,
whose SystemExit still runs finally) cannot leave a workerd/esbuild tree behind.
The pids recorded by Popen are the ONLY handle on those trees: the dev server
here uses the repo default wrangler.toml and .wrangler/state, so there is no
unique marker an external scanner (or `pkill -f wrangler`, which would hit the
shared :8787 server) could use — if this python process is SIGKILLed, the
leftovers can only be found by inspecting ports/state by hand.
"""
import json, os, signal, socket, subprocess, sys, time, urllib.request, urllib.error

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ADMIN_PASSWORD = 'AdminPass123!'
UA = 'newapi-retry-e2e/1.0'
PASS, FAIL = [], []

def check(name, cond, detail=''):
    (PASS if cond else FAIL).append(name)
    print(('  PASS ' if cond else '  FAIL ') + name + ((' :: ' + detail) if detail else ''))

def free_port():
    s = socket.socket(); s.bind(('127.0.0.1', 0)); p = s.getsockname()[1]; s.close(); return p

def req(method, url, data=None, headers=None):
    headers = dict(headers or {}); headers.setdefault('user-agent', UA)
    body = None
    if data is not None:
        body = json.dumps(data).encode(); headers.setdefault('content-type', 'application/json')
    r = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=40) as resp:
            return resp.status, json.loads(resp.read().decode() or '{}'), dict(resp.headers)
    except urllib.error.HTTPError as e:
        return e.code, json.loads(e.read().decode() or '{}'), dict(e.headers)
    except (TimeoutError, OSError) as e:
        return 0, {'_error': str(e)}, {}

def wait_ready(url, timeout=60):
    end = time.time() + timeout
    while time.time() < end:
        st, _, _ = req('GET', url)
        if st == 200:
            return True
        time.sleep(1)
    return False

def _group_alive(pgid):
    """ESRCH means every member is gone. EPERM means something still holds the
    group (an unreaped zombie of another uid still counts as 'alive' here)."""
    try:
        os.killpg(pgid, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True

def _wait_exit(proc, seconds):
    """Reap `proc` for real (Popen.wait, not poll): only a reaped leader stops
    being an addressable zombie at -pgid. True when it exited in time."""
    try:
        proc.wait(timeout=seconds)
        return True
    except subprocess.TimeoutExpired:
        return False

def kill_tree(proc, name, term_wait=5, kill_wait=5):
    """Kill the whole process group of `proc` (Popen(start_new_session=True)).

    `proc.pid` is the pgid for the whole life of the child (start_new_session →
    its own session), so it stays the right handle even after the leader exits
    and is reaped. Sequence: SIGTERM the group → reap the leader (≤ term_wait)
    and wait for group ESRCH (≤ term_wait) → if not clean: SIGKILL the group →
    reap again and wait again (≤ kill_wait). Returns True only when the leader
    was reaped AND the group is gone; never raises. The pids recorded by Popen
    are the only handle on these trees — never fall back to `pkill -f wrangler`
    (it would hit the shared :8787 server)."""
    if proc is None:
        return True
    pgid = proc.pid
    def sig(s):
        try:
            os.killpg(pgid, s)
        except (ProcessLookupError, PermissionError):
            pass
    if not _group_alive(pgid):
        _wait_exit(proc, 0.1)  # leader already gone: just reap it
        print(f'  ok   {name}: process group already gone')
        return True
    t0 = time.time()
    sig(signal.SIGTERM)
    # blocking wait: reaps the leader, so it stops holding -pgid as a zombie
    leader_ok = _wait_exit(proc, term_wait)
    while _group_alive(pgid) and time.time() - t0 < term_wait:
        time.sleep(0.1)
    if leader_ok and not _group_alive(pgid):
        print(f'  ok   {name}: process group stopped after SIGTERM ({time.time() - t0:.1f}s)')
        return True
    sig(signal.SIGKILL)
    leader_ok = _wait_exit(proc, kill_wait)  # second reap: SIGKILL alone is not enough
    tk = time.time()
    while _group_alive(pgid) and time.time() - tk < kill_wait:
        time.sleep(0.1)
    clean = leader_ok and not _group_alive(pgid)
    print(f'  {"ok" if clean else "WARN"}   {name}: SIGKILL needed after {time.time() - t0:.1f}s, group {"dead" if clean else "STILL ALIVE"}')
    return clean

def main():
    mock_port = free_port()
    worker_port = free_port()
    mock_base = f'http://127.0.0.1:{mock_port}'
    base = f'http://127.0.0.1:{worker_port}'
    wrangler = os.path.join(ROOT, 'node_modules', '.bin', 'wrangler')
    mock_proc = subprocess.Popen([sys.executable, os.path.join(ROOT, 'tests', 'retry_mock_upstream.py'), str(mock_port)],
                                 start_new_session=True)
    env = dict(os.environ)
    env['GITHUB_OAUTH_MOCK'] = '1'
    worker_proc = None
    cookie = {}
    created = []
    try:
        worker_proc = subprocess.Popen(
            [wrangler, 'dev', '--local', '--port', str(worker_port),
             '--var', 'GITHUB_OAUTH_MOCK:1', '--var', 'EMAIL_VERIFY_ENABLED:true',
             '--var', 'EMAIL_MOCK:1', '--var', 'RETRY_TIMES:2'],
            cwd=ROOT, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        check('e2e: mock upstream ready', wait_ready(mock_base + '/state', 20))
        check('e2e: worker ready (RETRY_TIMES=2)', wait_ready(base + '/api/status', 90))
        subprocess.run([sys.executable, 'scripts/seed.py', '--local', '--reset',
                        '--admin-password', ADMIN_PASSWORD], cwd=ROOT, check=True,
                       stdout=subprocess.DEVNULL)
        time.sleep(2)

        st, login, hdrs = req('POST', base + '/api/user/login',
                              {'username': 'admin', 'password': ADMIN_PASSWORD})
        check('e2e: admin login', st == 200 and login.get('success'), str(login)[:120])
        sc = hdrs.get('set-cookie') or hdrs.get('Set-Cookie') or ''
        if 'newapi_session=' in sc:
            cookie = {'cookie': 'newapi_session=' + sc.split('newapi_session=', 1)[1].split(';', 1)[0]}
        check('e2e: admin cookie', bool(cookie))

        # Two channels: high priority fails first call, lower priority also
        # fails first call; with RETRY_TIMES=2 a 3rd attempt to the high channel
        # (its 2nd call) succeeds.
        for name, key, prio in [('e2e-high', 'sk-e2e-BADKEY', 50), ('e2e-low', 'sk-e2e-LOWKEY', 40)]:
            st, c, _ = req('POST', base + '/api/channel/', {
                'name': name, 'type': 1, 'key': key, 'base_url': mock_base,
                'models': ['gpt-4o-mini'], 'group': 'default', 'weight': 100,
                'priority': prio, 'status': 1,
            }, headers=cookie)
            cid = (c.get('data') or {}).get('id')
            if cid:
                created.append(cid)
            check(f'e2e: created {name}', bool(cid), str(c)[:120])

        st, tk, _ = req('POST', base + '/api/token/',
                        {'name': 'e2e-retry-token', 'unlimited_quota': True}, headers=cookie)
        tkey = (tk.get('data') or {}).get('key', '')
        auth = {'authorization': 'Bearer ' + tkey}
        check('e2e: created token', bool(tkey))

        req('GET', mock_base + '/reset')
        st, body, hdrs = req('POST', base + '/v1/chat/completions', {
            'model': 'gpt-4o-mini', 'messages': [{'role': 'user', 'content': 'retry me'}],
        }, headers=auth)
        hl = {str(k).lower(): v for k, v in hdrs.items()}
        content = None
        try:
            content = body.get('choices', [{}])[0].get('message', {}).get('content')
        except Exception:
            pass
        check('retry: final response 200', st == 200, f'status={st} body={str(body)[:160]}')
        check('retry: succeeded after failover', content == 'ok-after-retry', f'content={content}')
        attempts = int(hl.get('x-newapi-attempts', '1'))
        check('retry: >=2 attempts recorded', attempts >= 2, str(hl.get('x-newapi-attempts')))

        _, mstate, _ = req('GET', mock_base + '/state')
        total = sum(v for v in mstate.values() if isinstance(v, int))
        check('retry: multiple upstream calls at mock', total >= 2, str(mstate))
    finally:
        _CLEANING[0] = True  # a second SIGTERM must not restart kill_tree mid-teardown
        for cid in created:
            try:
                req('DELETE', base + f'/api/channel/{cid}', headers=cookie)
            except Exception:
                pass
        kill_tree(worker_proc, 'wrangler dev (workerd/esbuild)')
        kill_tree(mock_proc, 'mock upstream')

    print(f'\n==> E2E {len(PASS)} passed, {len(FAIL)} failed')
    return 1 if FAIL else 0

_CLEANING = [False]

def _on_sigterm(signum, frame):
    # KeyboardInterrupt → SystemExit from the top-level handler → finally runs.
    # During cleanup a second signal is only reported: raising here would abort
    # kill_tree between SIGTERM and SIGKILL and leak the very group it kills.
    if _CLEANING[0]:
        print(f'  WARN signal {signum} during cleanup ignored (kill_tree owns the teardown)')
        return
    raise KeyboardInterrupt(f'terminated by signal {signum}')

if __name__ == '__main__':
    signal.signal(signal.SIGTERM, _on_sigterm)
    sys.exit(main())
