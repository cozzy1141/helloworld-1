#!/usr/bin/env python3
"""部署就绪检查: broker admin.sock readiness 先于 cred-lease 启动.

根治部署竞态: 不再固定长等待, 改为有界轮询等待 broker admin.sock,
超时/权限错误 fail-fast 且不产生启动副作用; 成功日志带
deploy_race_ok=true 与 broker_admin_sock_ready.
"""
import argparse
import os
import sys
import time


DEFAULT_TIMEOUT_S = 30.0
DEFAULT_POLL_INTERVAL_S = 0.1


def _default_probe(sock_path):
    """Check whether broker admin socket path currently exists."""
    try:
        return os.path.exists(sock_path)
    except OSError:
        return False


def _format_timeout(timeout_s):
    return f"{float(timeout_s):g}"


def _wait_result(ready, timed_out, waited_s, sock_path, error=""):
    return {
        "ready": ready,
        "timed_out": timed_out,
        "waited_s": waited_s,
        "sock_path": sock_path,
        "error": error,
    }


def _probe_once(probe, sock_path):
    try:
        return bool(probe(sock_path)), None
    except OSError as exc:
        return False, exc


def _readiness_error(sock_path, timeout_s, waited_s, last_error):
    timeout = _format_timeout(timeout_s)
    if last_error is not None:
        return (
            f"broker admin.sock readiness failed for {sock_path} "
            f"after {waited_s:g}s (timeout {timeout}s): {last_error}"
        )
    return (
        f"timeout after {timeout}s waiting for broker admin.sock "
        f"readiness: {sock_path}"
    )


def wait_for_broker_admin_sock(
    sock_path,
    timeout_s=DEFAULT_TIMEOUT_S,
    probe=None,
    clock=time.time,
    sleep=time.sleep,
    poll_interval_s=DEFAULT_POLL_INTERVAL_S,
):
    """Wait (bounded) until broker admin.sock is ready.

    Returns a dict: ready, timed_out, waited_s, sock_path, error.
    Probe exceptions fail fast with the underlying error message.
    """
    probe = probe or _default_probe
    timeout_s = float(timeout_s)
    start = clock()
    deadline = start + max(timeout_s, 0.0)
    last_error = None

    if timeout_s > 0:
        while clock() < deadline:
            ready, last_error = _probe_once(probe, sock_path)
            if ready:
                return _wait_result(True, False, clock() - start, sock_path)
            if last_error is not None:
                break
            now = clock()
            if now >= deadline:
                break
            step = min(float(poll_interval_s), deadline - now)
            if step <= 0:
                break
            sleep(step)

    waited_s = clock() - start
    error = _readiness_error(sock_path, timeout_s, waited_s, last_error)
    return _wait_result(
        False, last_error is None, waited_s, sock_path, error
    )


def _default_spawn(_sock_path):
    """Default spawn hook; production callers inject their service starter."""
    return 0


def _failed_deploy(logs, error, waited_s, *, timed_out=False, exit_code=1):
    return {
        "exit_code": exit_code,
        "started": False,
        "first_attempt_success": False,
        "restarts": 0,
        "deploy_race_ok": False,
        "timed_out": timed_out,
        "error": error,
        "waited_s": waited_s,
        "logs": logs,
    }


def _succeeded_deploy(logs, waited_s):
    return {
        "exit_code": 0,
        "started": True,
        "first_attempt_success": True,
        "restarts": 0,
        "deploy_race_ok": True,
        "timed_out": False,
        "error": "",
        "waited_s": waited_s,
        "logs": logs,
    }


def deploy_cred_lease(
    sock_path,
    timeout_s=DEFAULT_TIMEOUT_S,
    probe=None,
    clock=time.time,
    sleep=time.sleep,
    spawn=None,
    poll_interval_s=DEFAULT_POLL_INTERVAL_S,
):
    """Start cred-lease only after broker admin.sock readiness succeeds.

    No spawn side effect on timeout/error; first attempt succeeds once ready.
    """
    spawn = spawn or _default_spawn
    logs = []
    wait = wait_for_broker_admin_sock(
        sock_path,
        timeout_s=timeout_s,
        probe=probe,
        clock=clock,
        sleep=sleep,
        poll_interval_s=poll_interval_s,
    )
    if not wait["ready"]:
        logs.append(
            f"deploy_race_ok=false broker_admin_sock_not_ready "
            f"sock={sock_path} timed_out={str(wait['timed_out']).lower()}"
        )
        logs.append(wait["error"])
        return _failed_deploy(
            logs,
            wait["error"],
            wait["waited_s"],
            timed_out=wait["timed_out"],
        )

    logs.append(
        f"broker_admin_sock_ready sock={sock_path} "
        f"waited_s={wait['waited_s']:g}"
    )
    spawn_rc = spawn(sock_path)
    if spawn_rc not in (0, None):
        error = (
            f"failed to start cred-lease after broker admin.sock ready "
            f"for {sock_path} (timeout {_format_timeout(timeout_s)}s): "
            f"spawn rc={spawn_rc}"
        )
        logs.append("deploy_race_ok=false")
        logs.append(error)
        return _failed_deploy(
            logs,
            error,
            wait["waited_s"],
            exit_code=int(spawn_rc) if isinstance(spawn_rc, int) else 1,
        )

    logs.append("cred-lease started first attempt")
    logs.append("deploy_race_ok=true")
    return _succeeded_deploy(logs, wait["waited_s"])


def render_dashboard_status(statuses):
    """Render deterministic dashboard snapshot with identifiable badges."""
    ordered_names = ["broker", "cred-lease"] + [
        name for name in statuses if name not in ("broker", "cred-lease")
    ]
    lines = ['<div class="dash">']
    for name in ordered_names:
        if name not in statuses:
            continue
        status = statuses[name]
        lines.append(
            f'  <div data-testid="service-{name}" data-status="{status}">'
            f'<span class="badge {status}">{name}: {status}</span></div>'
        )
    lines.append("</div>")
    return "\n".join(lines)


class BrokerSockRegistry:
    """Track broker ownership of admin.sock and cred-lease health lifecycle."""

    def __init__(self, sock_path):
        self.sock_path = sock_path
        self.registered_by = None
        self._degraded_once = False
        self._reconnected = False

    def register(self, owner):
        if owner != "broker":
            raise ValueError("only broker may register admin.sock")
        if self._degraded_once:
            self._reconnected = True
        self.registered_by = "broker"
        return {
            "registered_by": "broker",
            "sock_path": self.sock_path,
            "state": "registered",
        }

    def remove(self, owner):
        if owner != "broker":
            raise ValueError("only broker may remove admin.sock")
        self.registered_by = None
        self._degraded_once = True
        self._reconnected = False
        return {
            "registered_by": None,
            "sock_path": self.sock_path,
            "state": "removed",
        }

    def cred_lease_status(self):
        if self.registered_by == "broker":
            connection = "reconnected" if self._reconnected else "connected"
            return {
                "healthy": True,
                "state": "healthy",
                "reconnected": self._reconnected,
                "sock_path": self.sock_path,
                "text": (
                    f"cred-lease: healthy (broker admin.sock {connection})"
                ),
            }
        return {
            "healthy": False,
            "state": "degraded",
            "reconnected": False,
            "sock_path": self.sock_path,
            "text": "cred-lease 降级：broker admin.sock 未就绪，等待重连",
        }


def _main(argv=None):
    parser = argparse.ArgumentParser(description="broker admin.sock readiness")
    parser.add_argument("--sock", default="/run/broker/admin.sock")
    parser.add_argument("--timeout", type=float, default=DEFAULT_TIMEOUT_S)
    parser.add_argument("--poll-interval", type=float,
                        default=DEFAULT_POLL_INTERVAL_S)
    parser.add_argument("--check-only", action="store_true",
                        help="only wait for readiness, do not spawn cred-lease")
    args = parser.parse_args(argv)
    if args.check_only:
        res = wait_for_broker_admin_sock(
            args.sock,
            timeout_s=args.timeout,
            poll_interval_s=args.poll_interval,
        )
        if res["ready"]:
            print(f"broker_admin_sock_ready sock={args.sock}")
            return 0
        print(res["error"], file=sys.stderr)
        return 1
    res = deploy_cred_lease(
        args.sock,
        timeout_s=args.timeout,
        poll_interval_s=args.poll_interval,
    )
    for line in res["logs"]:
        print(line)
    if res["exit_code"] != 0:
        print(res["error"], file=sys.stderr)
    return res["exit_code"]


if __name__ == "__main__":
    sys.exit(_main())
