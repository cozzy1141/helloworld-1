#!/usr/bin/env python3
"""执行端装载器 Phase 5 单测：agent / mcp / skills 单元 + 分层缓存 + warm-up。

全部离线：不联网、不装 npm 包、不碰真实 /work/.executor。真机复验项见
``BACKTEST-phase5.md``。
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "harness"))

import executor_loader as ex  # noqa: E402

CONFIG_PATH = ROOT / "executor.yaml"
MANIFEST_ROOT = ROOT / "harness" / "executor" / "manifests"


def _loader(config: str | dict | None = None, *, config_dir: Path | None = None) -> ex.ExecutorLoader:
    text = CONFIG_PATH.read_text(encoding="utf-8") if config is None else config
    manifests = (
        ex.collect_manifest_files(text, config_dir=config_dir or ROOT, manifest_root=MANIFEST_ROOT)
        if isinstance(text, str)
        else {"files": {}, "dirs": {}}
    )
    return ex.ExecutorLoader(text, config_dir=config_dir or ROOT, manifests=manifests)


def _bootstrap_ns(state_dir: Path) -> dict:
    """把 bootstrap 内嵌的 loader + installer 拿到当前进程跑（离线、不启 bridge）。"""
    import executor_lease as el

    code = el.build_bootstrap(el.LeaseConfig(), "offline-probe-no-token")
    script = code.split("\nassert_cpu()\n", 1)[0]
    ns: dict = {"__name__": "executor_phase5_probe"}
    exec(compile(script, "<executor-phase5-probe>", "exec"), ns)  # noqa: S102
    ns["EXECUTOR_STATE_DIR"] = str(state_dir)
    return ns


# ── 1. 默认 profile 回归：只装 pi ─────────────────────────────────────────────


def test_default_profile_still_only_installs_pi(tmp_path: Path):
    cfg = _loader(config_dir=tmp_path)
    names = [u["name"] for u in cfg.resolve(cfg.select())]
    assert names == ["pi", "pi-acp-pkg"]

    calls: list[str] = []

    def npm(unit, facts):
        calls.append(unit["name"])
        return "cached:1.8.0"

    def artifact(unit, _facts):
        calls.append(unit["name"])
        return "cached"

    seen: list[str] = []
    result = cfg.install(
        "default",
        installers={
            "npm": npm,
            "npm-prefix": lambda *_: calls.append("npm-prefix") or "installed:1",
            "artifact": artifact,
            "mcp": lambda *_: calls.append("mcp") or "installed:1",
            "skill": lambda *_: calls.append("skill") or "installed-skills",
        },
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=seen.append,
    )
    assert calls == ["pi", "pi-acp-pkg"]
    assert {r["name"] for r in result["units"]} == {"pi", "pi-acp-pkg"}
    assert result["fatal"] == []
    assert not any(name in calls for name in ("claude", "qoder", "codex"))


# ── 2. agent 单元：只在显式 profile 里装 ────────────────────────────────────


def test_agent_units_install_only_when_profile_explicitly_selects_them(tmp_path: Path):
    cfg = _loader(config_dir=tmp_path)
    agents = cfg.resolve(cfg.select("agents"))
    optional = {u["name"]: u for u in agents if u["name"] in ("claude", "qoder", "codex")}
    assert set(optional) == {"claude", "qoder", "codex"}
    assert all(u["explicit_optin"] for u in optional.values())
    assert all(u["enabled_when"] == "explicit" for u in optional.values())
    assert all(not u["bootstrap_fatal"] for u in optional.values())
    assert optional["codex"]["installer"] == "npm-prefix"
    assert optional["claude"]["installer"] == "artifact"
    assert optional["qoder"]["installer"] == "artifact"

    calls: list[str] = []
    result = cfg.install(
        "agents",
        installers={
            "npm": lambda u, _f: calls.append(u["name"]) or "cached:1.8.0",
            "npm-prefix": lambda u, _f: calls.append(u["name"]) or "cache-hit:2.12.0",
            "artifact": lambda u, _f: calls.append(u["name"]) or "cache-hit",
        },
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=lambda _: None,
    )
    assert calls == ["pi", "claude", "qoder", "codex", "pi-acp-pkg"]
    statuses = {r["name"]: r["status"] for r in result["units"]}
    assert statuses["codex"] == "ok" and statuses["claude"] == "ok"
    assert result["fatal"] == []


def test_agent_manifests_are_complete():
    for name in ("claude", "qoder", "codex"):
        doc = json.loads((MANIFEST_ROOT / "agents" / f"{name}.json").read_text(encoding="utf-8"))
        for field in ("name", "version", "source", "installer", "dependencies",
                      "enabled_when", "health_check", "bootstrap_fatal"):
            assert field in doc, (name, field)
        assert doc["kind"] == "agent"
        assert doc["installer"] in ("artifact", "npm", "npm-prefix")
        assert doc["bootstrap_fatal"] is False
        assert doc["enabled"] is False
        if doc["installer"] == "artifact":
            sha = str((doc.get("artifact") or {}).get("sha256") or "")
            assert len(sha) == 64 and all(c in "0123456789abcdef" for c in sha)


def test_agent_failure_only_degrades_that_unit(tmp_path: Path):
    cfg = _loader(config_dir=tmp_path)
    result = cfg.install(
        "agents",
        installers={
            "npm": lambda _u, _f: "cached:1.8.0",
            "npm-prefix": lambda _u, _f: "npm-failed",
            "artifact": lambda _u, _f: "cache-hit",
        },
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=lambda _: None,
    )
    rows = {r["name"]: r for r in result["units"]}
    assert rows["codex"]["status"] == "failed"
    assert rows["pi"]["status"] == "cached"
    assert result["fatal"] == []  # codex 不是 bootstrap_fatal


# ── 3. MCP 单元：server.json 形态 + 禁凭据 ──────────────────────────────────


def test_mcp_server_json_follows_registry_shape():
    doc = json.loads(
        (MANIFEST_ROOT / "mcp" / "server-filesystem" / "server.json").read_text(encoding="utf-8")
    )
    checked = ex.load_mcp_server_manifest(doc, source="mcp/server-filesystem/server.json")
    assert checked["name"] == "io.github.modelcontextprotocol/server-filesystem"
    assert checked["version"] == "2.4.3"
    assert checked["installer"] == "mcp"
    assert checked["packages"][0]["registryType"] == "npm"
    assert checked["packages"][0]["identifier"] == "@modelcontextprotocol/server-filesystem"

    cfg = _loader()
    units = {u["name"]: u for u in cfg.resolve(cfg.select("mcp"))}
    unit = units["io.github.modelcontextprotocol/server-filesystem"]
    assert unit["kind"] == "mcp" and unit["explicit_optin"] is True
    assert unit["installer"] == "mcp"


def test_mcp_manifest_validation_rejects_bad_shape_and_credentials():
    with pytest.raises(ex.ConfigError):  # 不是反向域名
        ex.load_mcp_server_manifest({"name": "filesystem", "version": "1", "packages": []},
                                    source="x")
    with pytest.raises(ex.ConfigError):  # 缺版本
        ex.load_mcp_server_manifest(
            {"name": "io.github.a/b", "packages": [{"registryType": "npm", "identifier": "x"}]},
            source="x",
        )
    with pytest.raises(ex.ConfigError):  # 既没 packages 也没 remotes
        ex.load_mcp_server_manifest({"name": "io.github.a/b", "version": "1"}, source="x")
    with pytest.raises(ex.ConfigError):  # 环境变量带值 = 凭据进配置
        ex.load_mcp_server_manifest({
            "name": "io.github.a/b", "version": "1",
            "packages": [{"registryType": "npm", "identifier": "x",
                          "environmentVariables": [{"name": "API_KEY", "value": "secret"}]}],
        }, source="x")
    with pytest.raises(ex.ConfigError):  # 明文 http 远端
        ex.load_mcp_server_manifest({
            "name": "io.github.a/b", "version": "1",
            "remotes": [{"type": "sse", "url": "http://example.invalid/sse"}],
        }, source="x")
    # isSecret 是能力开关（bool），不是凭据值，必须放行。
    ok = ex.load_mcp_server_manifest({
        "name": "io.github.a/b", "version": "1",
        "packages": [{"registryType": "npm", "identifier": "x",
                      "environmentVariables": [{"name": "TOKEN", "isSecret": True}]}],
    }, source="x")
    assert ok["name"] == "io.github.a/b"


def test_mcp_installer_writes_credential_free_registration(tmp_path: Path):
    ns = _bootstrap_ns(tmp_path / ".executor")
    sh_calls: list[str] = []

    class _R:
        returncode = 0
        stdout = ""
        stderr = ""

    def fake_sh(cmd, timeout=600):
        sh_calls.append(cmd)
        return _R()

    ns["sh"] = fake_sh
    ns["npm_store_has"] = lambda _pkg, _cache="": True
    unit = {
        "name": "io.github.modelcontextprotocol/server-filesystem",
        "version": "2.4.3",
        "packages": [{"registryType": "npm",
                      "identifier": "@modelcontextprotocol/server-filesystem",
                      "version": "2.4.3",
                      "environmentVariables": [{"name": "MCP_ROOT", "isRequired": True}]}],
        "remotes": [],
    }
    status = ns["install_mcp_unit"](unit, {})
    assert status == "cache-hit:2.4.3"
    reg = json.loads((tmp_path / ".executor" / "mcp" /
                      "io.github.modelcontextprotocol_server-filesystem.json").read_text())
    assert reg["name"] == unit["name"]
    assert reg["env_names"] == ["MCP_ROOT"]
    assert reg["credentials"] == "staged+piauth"
    assert "value" not in json.dumps(reg)  # 注册文件里不出现任何取值
    assert any("npm_config_cache=" in c for c in sh_calls)

    remotes_only = {"name": "io.github.a/remote", "version": "0.2.0", "packages": [],
                    "remotes": [{"type": "streamable-http", "url": "https://mcp.example.invalid/mcp"}]}
    assert ns["install_mcp_unit"](remotes_only, {}) == "configured:0.2.0"


# ── 4. skills 单元：原样采用 + 三级渐进披露 ─────────────────────────────────


def test_skill_installs_verbatim_and_indexes_about_100_tokens(tmp_path: Path):
    state_dir = tmp_path / ".executor"
    ns = _bootstrap_ns(state_dir)
    cfg = ns["ExecutorLoader"](
        CONFIG_PATH.read_text(encoding="utf-8"),
        config_dir=str(ROOT),
        manifests=ns["collect_manifest_files"](
            CONFIG_PATH.read_text(encoding="utf-8"),
            config_dir=str(ROOT),
            manifest_root=str(MANIFEST_ROOT),
        ),
    )
    lines: list[str] = []
    result = cfg.install(
        "skills",
        installers=ns["executor_installers"](),
        facts={"node_version": "22.23.4"},
        state_path=state_dir / "state.json",
        emit=lines.append,
    )
    rows = {r["name"]: r for r in result["units"]}
    assert rows["executor-probe"]["status"] in ("ok", "cached")

    installed = state_dir / "skills" / "executor-probe" / "SKILL.md"
    original = MANIFEST_ROOT / "skills" / "executor-probe" / "SKILL.md"
    assert installed.read_text(encoding="utf-8") == original.read_text(encoding="utf-8")

    index = ex.read_skill_index(state_dir)
    assert index["path"].endswith("skills/index.json")
    entry = index["skills"][0]
    assert entry["name"] == "executor-probe"
    assert 0 < entry["estimated_tokens"] <= ex.SKILL_TOKEN_BUDGET
    assert entry["body_tokens"] > entry["estimated_tokens"]  # 全文明显大于启动索引
    assert entry["path"] == str(installed)

    body = ex.load_skill_body(state_dir, "executor-probe")
    assert body == original.read_text(encoding="utf-8")
    with pytest.raises(ex.ConfigError):
        ex.load_skill_body(state_dir, "nope")


def test_skill_description_is_truncated_to_budget():
    unit = {"name": "s", "description": "word " * 400, "skill_body": "x" * 4000}
    entry = ex.skill_index_entry(unit, budget=50)
    assert entry["estimated_tokens"] <= 50
    assert entry["body_tokens"] > entry["estimated_tokens"]


# ── 5. 分层缓存：配置哈希键 + 命中统计 ──────────────────────────────────────


def test_cache_key_tracks_manifest_changes_but_store_is_shared(tmp_path: Path):
    cfg = _loader(config_dir=tmp_path)
    base_key = cfg.cache_key("default")
    assert len(base_key) == 64

    drifted = json.loads(json.dumps(cfg.config))
    drifted["profiles"]["default"]["agents"][0]["enabled"] = True
    assert ex.unit_cache_key(cfg.select("default"), cfg.resolve(cfg.select("default"))) == base_key

    units = cfg.resolve(cfg.select("default"))
    units[0] = {**units[0], "version": "9.9.9"}
    assert ex.unit_cache_key(cfg.select("default"), units) != base_key

    a = ex.cache_paths(tmp_path, base_key)
    b = ex.cache_paths(tmp_path, "deadbeef")
    assert a["npm"] == b["npm"]  # 共享 store：换键仍可能命中旧包
    assert a["key_dir"] != b["key_dir"]
    assert a["stats"].endswith(ex.CACHE_STATS_FILE)


def test_cache_hit_and_miss_are_observable_in_state(tmp_path: Path):
    cfg = _loader(config_dir=tmp_path)
    detail = {"npm": "cache-hit:1.8.0", "artifact": "downloaded"}

    def npm(_unit, _facts):
        return detail["npm"]

    def artifact(_unit, _facts):
        return detail["artifact"]

    state_path = tmp_path / "state.json"
    first = cfg.install(
        "default", installers={"npm": npm, "artifact": artifact},
        facts={"node_version": "22.23.4"}, state_path=state_path, emit=lambda _: None,
    )
    assert first["cache"]["store_hit"] == 1 and first["cache"]["miss"] == 1
    assert first["cache"]["hit_rate"] == 0.5
    doc = json.loads(state_path.read_text())
    assert doc["cache"]["key"] == first["cache"]["key"]
    assert doc["cache"]["npm_cache"].endswith("/cache/npm")
    assert doc["cache"]["runs"] == 1
    assert {u["name"]: u["cache"] for u in doc["units"]} == {
        "pi": "store_hit", "pi-acp-pkg": "miss"
    }

    # 第二轮全命中：stats 累加，hit_rate 按累计算。
    detail.update({"npm": "cached:1.8.0", "artifact": "cache-hit"})
    second = cfg.install(
        "default", installers={"npm": npm, "artifact": artifact},
        facts={"node_version": "22.23.4"}, state_path=state_path, emit=lambda _: None,
    )
    assert second["cache"]["local_hit"] == 1 and second["cache"]["store_hit"] == 1
    assert second["cache"]["hit_rate"] == 1.0
    stats = json.loads(Path(second["cache"]["stats_path"]).read_text())
    bucket = stats["keys"][second["cache"]["key"]]
    assert bucket["runs"] == 2
    assert bucket["store_hit"] == 2 and bucket["miss"] == 1
    assert bucket["hit_rate"] == round(3 / 4, 4)


def test_cache_evidence_line_is_emitted(tmp_path: Path):
    cfg = _loader(config_dir=tmp_path)
    lines: list[str] = []
    cfg.install(
        "default",
        installers={"npm": lambda *_: "cached:1.8.0", "artifact": lambda *_: "cached"},
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=lines.append,
    )
    cache_lines = [ln for ln in lines if ln.startswith(ex.CACHE_EVIDENCE_MARKER)]
    assert len(cache_lines) == 1
    payload = json.loads(cache_lines[0][len(ex.CACHE_EVIDENCE_MARKER) + 1:])
    assert payload["key"] == cfg.cache_key("default")
    assert payload["hit_rate"] == 1.0


def test_classify_cache_prefixes():
    assert ex.classify_cache("cache-hit:1.8.0") == "store_hit"
    assert ex.classify_cache("cached") == "local_hit"
    assert ex.classify_cache("configured:1") == "local_hit"
    assert ex.classify_cache("installed:1.8.0") == "miss"
    assert ex.classify_cache("downloaded") == "miss"
    assert ex.classify_cache("skipped") == "na"


# ── 6. warm-up ─────────────────────────────────────────────────────────────


def test_warmup_installs_default_profile_only(tmp_path: Path):
    cfg = _loader(config_dir=tmp_path)
    calls: list[str] = []
    lines: list[str] = []
    result = cfg.warmup(
        installers={
            "npm": lambda u, _f: calls.append(u["name"]) or "cache-hit:1.8.0",
            "npm-prefix": lambda u, _f: calls.append(u["name"]) or "installed:1",
            "artifact": lambda u, _f: calls.append(u["name"]) or "cache-hit",
            "mcp": lambda u, _f: calls.append(u["name"]) or "installed:1",
            "skill": lambda u, _f: calls.append(u["name"]) or "installed-skills",
        },
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=lines.append,
    )
    assert result["warmup"] is True
    assert result["profile"] == "default"
    assert calls == ["pi", "pi-acp-pkg"]
    doc = json.loads((tmp_path / "state.json").read_text())
    assert doc["warmup"] is True
    warm = [ln for ln in lines if ln.startswith(ex.WARMUP_EVIDENCE_MARKER)]
    assert len(warm) == 1
    payload = json.loads(warm[0][len(ex.WARMUP_EVIDENCE_MARKER) + 1:])
    assert payload["profile"] == "default" and payload["units"] == 2


def test_warmup_profile_can_be_overridden_and_config_validated(tmp_path: Path):
    cfg = _loader(config_dir=tmp_path)
    result = cfg.warmup(
        profile="skills",
        installers={"npm": lambda *_: "cached:1.8.0", "artifact": lambda *_: "cached",
                    "skill": lambda *_: "installed-skills"},
        facts={"node_version": "22.23.4"},
        state_path=tmp_path / "state.json",
        emit=lambda _: None,
    )
    assert result["profile"] == "skills"
    assert result["warmup"] is True

    bad = json.loads(json.dumps(cfg.config))
    bad["warmup"] = {"profiles": ["nope"]}
    with pytest.raises(ex.ConfigError):
        ex.load_config(json.dumps(bad))


# ── 7. bootstrap 接线（静态渲染级） ─────────────────────────────────────────


def test_bootstrap_wires_installers_cache_and_warmup():
    import executor_lease as el

    code = el.build_bootstrap(el.LeaseConfig(), "relay-token-sentinel")
    compile(code, "<phase5-bootstrap>", "exec")
    assert "def npm_prefix_installer" in code
    assert "def install_mcp_unit" in code
    assert "def install_skill_unit" in code
    assert "def executor_installers" in code
    assert "npm_config_cache=" in code
    assert "npm_config_prefer_offline=true" in code
    assert "def npm_store_has" in code
    assert "EXECUTOR_WARMUP" in code
    assert "loader.warmup(" in code
    # 默认 profile 仍然只装 pi：bootstrap 里不存在 codex/claude/qoder 的专用安装函数。
    assert "def install_codex_acp" not in code
    assert "__EXECUTOR_UNITS__" in code
    assert "CODEX_GPTLOAD_API_KEY" not in code  # 网关 key 绝不进 cell


def test_npm_store_probe_and_env_are_path_only(tmp_path: Path):
    ns = _bootstrap_ns(tmp_path / ".executor")
    cache = tmp_path / "npm"
    index = cache / "_cacache" / "index-v5" / "ab"
    index.mkdir(parents=True)
    (index / "deadbeef").write_text(
        "make-fetch-happen:request-cache:https://registry.npmjs.org/"
        "@earendil-works/pi-coding-agent/-/pi-coding-agent-1.8.0.tgz"
    )
    assert ns["npm_store_has"]("@earendil-works/pi-coding-agent@1.8.0", str(cache)) is True
    assert ns["npm_store_has"]("@earendil-works/pi-coding-agent@1.9.1", str(cache)) is False
    env = ns["npm_env"](str(cache))
    assert f"npm_config_cache={cache}" in env
    assert "env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/tmp" in env
    assert "TOKEN" not in env and "BRIDGE_" not in env


def test_executor_installers_registry_is_complete():
    ns = _bootstrap_ns(Path("/tmp/lane-units-cache-p5/ns-probe"))
    assert set(ns["executor_installers"]()) >= {
        "npm", "npm-prefix", "artifact", "mcp", "skill", "unavailable",
    }
