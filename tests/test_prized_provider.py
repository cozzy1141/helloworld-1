#!/usr/bin/env python3
"""Prized + SSH provider 全 mock 单测。

Prized：create/pause/resume/delete/balance/4h 舰队门/capacity 503 退避/
auto-pause off/key 文件 0600/exec write_file 秘密不进命令串——transport
全部注入假实现，lane 内不调用真实 Prized API。
SSH：provision 直通、health 经 ssh、bootstrap 秘密不进 argv。
"""

from __future__ import annotations

import base64
import stat
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import prized_provider as pp  # noqa: E402
import providers as prov  # noqa: E402
import ssh_provider as sshp  # noqa: E402

FAKE_KEY = "fake-prized-key-sentinel"
TOKEN = "relay-token-sentinel-DO-NOT-LEAK"


class FakeClock:
    def __init__(self, t: float = 1000.0) -> None:
        self.t = t
        self.sleeps: list[float] = []

    def now(self) -> float:
        return self.t

    def sleep(self, s: float) -> None:
        self.sleeps.append(float(s))
        self.t += float(s)


class FakeTransport:
    """按 (method, path 后缀) 返回预置队列；记录全部调用。"""

    def __init__(self) -> None:
        self.calls: list[dict] = []
        self.queues: dict[tuple[str, str], list[tuple[int, dict]]] = {}

    def queue(self, method: str, suffix: str, *responses: tuple[int, dict]) -> None:
        self.queues[(method, suffix)] = list(responses)

    def __call__(self, method, url, headers, body, timeout):
        self.calls.append({"method": method, "url": url, "headers": dict(headers), "body": body})
        path = url.removeprefix(pp.API_BASE)
        for (m, suffix), q in self.queues.items():
            if m == method and path.endswith(suffix) and q:
                return q.pop(0)
        return 404, {"error": f"no fake queued for {method} {path}"}

    def find(self, method: str, suffix: str) -> list[dict]:
        return [c for c in self.calls if c["method"] == method and c["url"].removeprefix(pp.API_BASE).endswith(suffix)]


def make_client(transport: FakeTransport, clock: FakeClock, **kw) -> pp.PrizedClient:
    kw.setdefault("api_key", FAKE_KEY)
    return pp.PrizedClient(transport=transport, sleep=clock.sleep, now=clock.now, **kw)


def make_provider(transport: FakeTransport, clock: FakeClock, **kw) -> pp.PrizedProvider:
    return pp.PrizedProvider(client=make_client(transport, clock), poll_interval_s=5.0, **kw)


# —— create / poll ——


def test_create_box_and_poll_running():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("POST", "/boxes", (200, {"id": "box-1", "status": "creating"}))
    transport.queue(
        "GET", "/boxes/box-1",
        (200, {"id": "box-1", "status": "creating"}),
        (200, {"id": "box-1", "status": "running", "region": "eu-west", "size": "m"}),
    )
    provider = make_provider(transport, clock)
    inst = provider.provision(prov.ProvisionSpec(provider="prized", name="p1", size="m", region="eu-west"))
    assert inst.id == "box-1"
    assert inst.exec_endpoint == "prized:box-1"
    assert inst.region == "eu-west"
    create_call = transport.find("POST", "/boxes")[0]
    assert create_call["body"]["auto_pause"] is True
    assert create_call["body"]["size"] == "m"
    assert create_call["headers"]["Authorization"] == f"Bearer {FAKE_KEY}"
    assert FAKE_KEY not in create_call["url"]


def test_poll_timeout_and_failure_state():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("POST", "/boxes", (200, {"id": "box-2", "status": "creating"}))
    transport.queue("GET", "/boxes/box-2", (200, {"id": "box-2", "status": "failed"}))
    provider = make_provider(transport, clock)
    with pytest.raises(prov.ProviderError, match="failure state"):
        provider.provision(prov.ProvisionSpec(provider="prized", name="p2"))


# —— pause/resume/delete ——


def test_pause_resume_delete():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("POST", "/boxes/box-9/pause", (200, {"status": "paused"}))
    transport.queue("POST", "/boxes/box-9/resume", (200, {"status": "running"}))
    transport.queue("DELETE", "/boxes/box-9", (200, {"deleted": True}))
    provider = make_provider(transport, clock)
    inst = prov.Instance(id="box-9", provider="prized", name="p9")
    assert provider.pause(inst)["status"] == "paused"
    assert provider.resume(inst)["status"] == "running"
    assert provider.destroy(inst)["deleted"] is True


def test_auto_pause_off_switch():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("POST", "/boxes/box-9/auto-pause", (200, {"auto_pause": False}))
    provider = make_provider(transport, clock)
    provider.client.disable_auto_pause_after_topup("box-9")
    call = transport.find("POST", "/boxes/box-9/auto-pause")[0]
    assert call["body"] == {"auto_pause": False}


# —— capacity 503 退避 ——


def test_capacity_503_retry_then_success():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("POST", "/boxes", (503, {"error": "capacity"}), (503, {}), (200, {"id": "b", "status": "creating"}))
    client = make_client(transport, clock, backoff_base_s=2.0)
    box = client.create_box(name="x")
    assert box["id"] == "b"
    assert clock.sleeps == [2.0, 4.0]  # 指数退避


def test_capacity_503_exhausts_retries():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("POST", "/boxes", *[(503, {})] * 10)
    client = make_client(transport, clock, backoff_base_s=1.0, max_retries=2)
    with pytest.raises(pp.PrizedApiError) as excinfo:
        client.create_box(name="x")
    assert excinfo.value.status == 503
    assert clock.sleeps == [1.0, 2.0]


# —— balance / 舰队门 ——


def test_balance_and_runway():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("GET", "/balance", (200, {"amount": 42.5}), (200, {"amount": 42.5}))
    provider = make_provider(transport, clock, burn_rate_per_h=8.5)
    bal = provider.balance()
    assert bal == {"amount": 42.5, "runway_h": 5.0}
    assert int(provider.ensure_fleet_balance()["runway_h"]) == 5


def test_fleet_balance_gate_below_4h_blocks():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("GET", "/balance", (200, {"amount": 17.0}))
    provider = make_provider(transport, clock, burn_rate_per_h=8.5)
    with pytest.raises(pp.InsufficientBalance):
        provider.ensure_fleet_balance()  # runway = 2h < 4h


def test_fleet_balance_gate_unknown_burn_blocks():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("GET", "/balance", (200, {"amount": 100.0}), (200, {"amount": 100.0}))
    provider = make_provider(transport, clock, burn_rate_per_h=None)
    assert provider.balance()["runway_h"] is None
    with pytest.raises(pp.InsufficientBalance):
        provider.ensure_fleet_balance()


# —— key 文件 0600 ——


def test_key_file_permission_enforced(tmp_path):
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("GET", "/balance", (200, {"amount": 1.0}))
    key_file = tmp_path / "prized.key"
    key_file.write_text(FAKE_KEY)
    key_file.chmod(0o644)
    client = pp.PrizedClient(key_file=str(key_file), transport=transport, sleep=clock.sleep, now=clock.now)
    with pytest.raises(prov.ProviderError, match="0600"):
        client.get_balance()
    key_file.chmod(0o600)
    assert client.get_balance() == 1.0
    # key 只在 Authorization 头，不进 URL
    for call in transport.calls:
        assert FAKE_KEY not in call["url"]


def test_key_file_missing_clear_error(tmp_path):
    client = pp.PrizedClient(key_file=str(tmp_path / "nope"), transport=FakeTransport())
    with pytest.raises(prov.ProviderError):
        client.get_balance()


# —— exec 通道 ——


def test_exec_write_file_secret_not_in_command():
    transport, clock = FakeTransport(), FakeClock()
    transport.queue("POST", "/boxes/box-1/exec", (200, {"exit_code": 0, "stdout": "", "stderr": ""}))
    provider = make_provider(transport, clock)
    channel = provider.open_exec_channel(prov.Instance(id="box-1", provider="prized", name="p1"))
    channel.write_file("/etc/bridge-executor-p1.env", TOKEN.encode(), 0o600)
    call = transport.find("POST", "/boxes/box-1/exec")[0]
    assert TOKEN not in call["body"]["command"]
    decoded = base64.b64decode(call["body"]["stdin_b64"]).decode()
    assert TOKEN in decoded
    assert "install -m 0600" in call["body"]["command"]


def test_provider_capabilities_and_kind():
    provider = make_provider(FakeTransport(), FakeClock())
    caps = provider.capabilities()
    assert caps["kind"] == "resident" and caps["resident"] is True
    assert caps["systemd"] is True and caps["outbound"] is True


# —— SSH provider ——


class FakeRunner:
    def __init__(self, rc: int = 0, stdout: str = "", stderr: str = "") -> None:
        self.rc, self.stdout, self.stderr = rc, stdout, stderr
        self.calls: list[tuple[list[str], bytes | None]] = []

    def __call__(self, argv, input_bytes, timeout):
        self.calls.append((list(argv), input_bytes))
        return self.rc, self.stdout, self.stderr


def test_ssh_provision_passthrough():
    provider = sshp.SSHProvider(default_key_path="/home/x/.ssh/id_ed25519")
    inst = provider.provision(
        prov.ProvisionSpec(
            provider="ssh",
            name="home1",
            extra={"host": "user@203.0.113.7", "key_path": "/keys/id_ed25519", "region": "home"},
        )
    )
    assert inst.exec_endpoint == "ssh://user@203.0.113.7"
    assert inst.extra["host"] == "203.0.113.7"
    assert inst.extra["key_path"] == "/keys/id_ed25519"
    assert inst.kind == "resident"
    with pytest.raises(prov.ProviderError):
        provider.provision(prov.ProvisionSpec(provider="ssh", name="x", extra={}))


def test_ssh_health_and_no_secret_in_argv():
    runner = FakeRunner(stdout="active\nproc-alive\n")
    provider = sshp.SSHProvider(runner=runner)
    inst = provider.provision(
        prov.ProvisionSpec(provider="ssh", name="home1", extra={"host": "203.0.113.7", "user": "u", "key_path": "/keys/id"})
    )
    health = provider.health(inst)
    assert health.ok is True
    argv, input_bytes = runner.calls[-1]
    assert argv[0] == "ssh" and "/keys/id" in argv
    assert input_bytes is not None and b"systemctl is-active" in input_bytes
    assert TOKEN not in " ".join(argv)
    assert provider.balance() is None


def test_ssh_bootstrap_secret_only_via_channel():
    # 用注入的假通道走基类 bootstrap：token 只出现在 write_file 字节里
    writes: list[tuple[str, bytes, int]] = []
    runs: list[str] = []

    class Chan:
        def run(self, script, *, timeout_s=600):
            runs.append(script)
            return 0, "ok", ""

        def write_file(self, path, data, mode=0o600):
            writes.append((path, bytes(data), mode))

    provider = sshp.SSHProvider()
    inst = provider.provision(
        prov.ProvisionSpec(provider="ssh", name="home1", extra={"host": "203.0.113.7", "user": "u"})
    )
    summary = provider.bootstrap(inst, "vm-systemd", "file", token=TOKEN, channel=Chan())
    assert summary["profile"] == "vm-systemd"
    env_writes = [w for w in writes if w[0].endswith(".env")]
    assert env_writes and TOKEN.encode() in env_writes[0][1]
    for script in runs:
        assert TOKEN not in script
    assert stat.S_IMODE(env_writes[0][2]) == 0o600


def test_ssh_capabilities():
    caps = sshp.SSHProvider().capabilities()
    assert caps["resident"] is True and caps["systemd"] is True and caps["outbound"] is True
