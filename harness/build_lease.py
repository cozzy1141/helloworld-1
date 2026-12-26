#!/usr/bin/env python3
"""Independent build lease script. Stdlib only.

User correction (2026-12-25): the build lease is a special, standalone
script, separated from session leases. It is NOT a job type inside the
session serve loop.

Separation contract, enforced in code:
- bootstrap installs toolchain only: no pi, no bridge serve, no relay
  dial, no session REGISTER, no workspace sync.
- a build lease claims builds only; a session lease cannot claim builds
  (kind check), and build leases never count toward session desired.
- lifecycle: queue non-empty -> rotation creates lease -> bootstrap ->
  claim -> fetch sha -> build -> crane push -> callback digest ->
  queue empty + grace -> exit (lease released).
- shared with session leases: rotation create budget/backoff pool only,
  owned by harness.build_rotation.create_budget (single definition, C1);
  this lease-side script holds no desired ledger and no create budget.
- resource exclusive: one build at a time per lease, no session co-tenancy.
"""
import enum, threading, time

class ScriptError(Exception):
    def __init__(self, msg, status=400): super().__init__(msg); self.status = status

class LeaseKind(enum.Enum):
    SESSION = 'session'
    BUILD = 'build'

# Bootstrap: toolchain only. Anything session-shaped is forbidden by name.
BOOTSTRAP_STEPS = ('assert_cpu', 'ensure_toolchain', 'ensure_git_credentials',
                   'disk_preflight', 'claim_loop')
FORBIDDEN_STEPS = ('install_pi', 'start_bridge', 'dial_relay', 'register_session',
                   'workspace_sync', 'serve_session')

def bootstrap_plan():
    plan = BOOTSTRAP_STEPS
    bad = [s for s in plan if s in FORBIDDEN_STEPS]
    if bad: raise ScriptError(f'bootstrap contains session steps: {bad}')
    return plan

def command_plan(build):
    """Lease-side execution plan. Git carries code, registry carries image,
    callback carries digest. Registry auth is a broker-scoped short token
    injected at push time; no PAT ever lands on the lease."""
    return [
        ['git', 'fetch', '--depth', '1', 'origin', build['sha']],
        ['git', 'checkout', build['sha']],
        ['sh', '-c', build['build_cmd']],
        ['crane', 'append', '-b', build['base_image']]
        + sum((['-f', p] for p in build['layer_paths']), [])
        + ['-t', f"{build['push']['image']}:{build['push']['tag']}"],
        ['crane', 'digest', f"{build['push']['image']}:{build['push']['tag']}"],
        ['callback', build['callback'], 'digest'],
    ]

class BuildLeaseScript:
    """One lease, one script, builds only. queue client interface:
    claim(lease_id, kind) / start / heartbeat / complete / fail / depth,
    matching colab-build-queue-20261225 claim+fencing semantics."""
    def __init__(self, lease_id, queue, kind=LeaseKind.BUILD, grace_seconds=300,
                 clock=time.time, remaining_seconds=None):
        self.lease_id, self.q, self.kind = lease_id, queue, kind
        self.grace, self.clock = grace_seconds, clock
        self.remaining = remaining_seconds
        self.idle_since = None
        self._busy = threading.Lock()
        bootstrap_plan()  # fail fast if plan ever grows session steps

    def run_once(self, executor, est_build_seconds=1800):
        """Claim one build and run it exclusively. executor(build)->digest."""
        if self.kind is not LeaseKind.BUILD:
            raise ScriptError('session lease cannot claim builds', 403)
        if self.remaining is not None and self.remaining < est_build_seconds + 600:
            raise ScriptError('remaining lease life too short for build', 409)
        if not self._busy.acquire(blocking=False):
            raise ScriptError('build lease is exclusive: one build at a time', 409)
        try:
            build = self.q.claim(self.lease_id, self.kind)
            if build is None:
                return {'state': 'idle'}
            self.idle_since = None
            self.q.start(build['id'], self.lease_id, build['epoch'])
            self.q.heartbeat(build['id'], self.lease_id, build['epoch'])
            try:
                digest = executor(build)
            except Exception as e:  # build failure is data, not script death
                self.q.fail(build['id'], self.lease_id, build['epoch'], str(e))
                return {'state': 'failed', 'id': build['id'], 'error': str(e)}
            if not digest:
                self.q.fail(build['id'], self.lease_id, build['epoch'], 'no digest')
                return {'state': 'failed', 'id': build['id'], 'error': 'no digest'}
            self.q.complete(build['id'], self.lease_id, build['epoch'], digest)
            return {'state': 'succeeded', 'id': build['id'], 'digest': digest}
        finally:
            self._busy.release()

    def tick_idle(self):
        """Queue empty -> grace countdown -> exit. New work cancels grace."""
        if self.q.depth() > 0:
            self.idle_since = None
            return 'work'
        now = self.clock()
        if self.idle_since is None:
            self.idle_since = now
            return 'wait'
        return 'exit' if now - self.idle_since >= self.grace else 'wait'


if __name__ == '__main__':
    print('bootstrap:', ' -> '.join(bootstrap_plan()))
    print('forbidden:', ', '.join(FORBIDDEN_STEPS))
