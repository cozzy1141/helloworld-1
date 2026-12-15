#!/usr/bin/env python3
"""执行端二次装载器（Phase 1，框架层）。

职责边界（刻意收窄）：

* 本模块**不知道任何 agent / mcp / skill 的名字**；它只读清单、按 ``installer``
  id 调用调用方注册的 installer、把每个单元的结果写进状态文件并打印证据行。
* agent / mcp / skill / artifact 都是“二次安装单元”。每个单元自带 manifest：
  名字、版本、来源、依赖、启用条件、健康检查、是否可 fail bootstrap。
* 配置是单一 YAML（Goose 式 profile + 默认 profile），MCP 用 Registry 式
  ``server.json``，skill 目录按 Agent Skills 规范读 ``SKILL.md`` frontmatter。
* 配置里禁放凭据；本模块只接受路径/版本/sha/installer id，不接受 token。

本文件同时被控制面 import（用于收集并嵌入 manifest）和被 Colab 侧 bootstrap
``exec``（loader 本体随 bootstrap 下发），因此只用标准库、不 import harness 包。
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import Any

DEFAULT_CONFIG_NAME = "executor.yaml"
#: 运行时配置在配置根系下的**专用子目录**（共用契约，勿写在配置根下）：
#: 宿主 ``~/.config/colab-lab/executor/``，bridge-dash 挂载到
#: ``/home/bridge/.config/colab-lab-executor``（env ``BRIDGE_EXECUTOR_CONFIG_DIR``）。
#: 目录内布局：``executor.yaml`` + ``manifests/``（overlay 根）。
DEFAULT_RUNTIME_SUBDIR = "executor"
#: 运行时 manifest overlay 目录名（相对运行时配置子目录，即
#: ``~/.config/colab-lab/executor/manifests/``）：同相对路径覆盖镜像内清单，
#: 新文件即新增单元。读取时 overlay 优先，不复制、不写回镜像路径。
DEFAULT_OVERLAY_DIR_NAME = "manifests"
DEFAULT_STATE_DIR = "/work/.executor"
STATE_FILE_NAME = "state.json"
#: 证据落盘文件：与 state.json **同目录**（最小改动），内容是 ``EVIDENCE_MARKER``
#: 那行 stdout 的 payload（profile + units）加装载现场元数据（配置实际读取路径/
#: 来源、profile、时间戳、manifest 读取方式）。落盘只为复验：loader 从不读回它。
EVIDENCE_FILE_NAME = "evidence.json"
#: 原始证据行（``__EXECUTOR_UNITS__=...``）的旁路落盘文件，与 evidence.json 同目录，
#: 供租约侧事后直接核对 bootstrap stdout 行本身（不依赖 cell 输出历史）。
EVIDENCE_LINE_FILE_NAME = "evidence.line"
EVIDENCE_VERSION = 1
#: 配置**快照**文件名。刻意不叫 ``executor.yaml``：state 目录里的同名副本会被
#: 事后审计误当成配置读取源（4883 核查踩过：副本无 foresight profile 却在读）。
#: 真正的读取源见证据里的 ``config_path`` / ``config_source``。
CONFIG_SNAPSHOT_NAME = "executor.snapshot.json"
EVIDENCE_MARKER = "__EXECUTOR_UNITS__"
#: 证据落盘结果的旁路证据行（成功给路径，失败给原因；失败不阻断 bootstrap）。
EVIDENCE_PERSIST_MARKER = "__EXECUTOR_EVIDENCE__"
CACHE_EVIDENCE_MARKER = "__EXECUTOR_CACHE__"
WARMUP_EVIDENCE_MARKER = "__EXECUTOR_WARMUP__"

# —— 分层缓存（Phase 5）——
# 缓存按**配置哈希**分键：profile + 单元清单（名字/版本/source/installer/sha）
# 变一位就换键；底层 npm 内容寻址缓存跨键共享，所以换键后仍可能命中旧包。
CACHE_DIR_NAME = "cache"
NPM_CACHE_DIR_NAME = "npm"
CACHE_STATS_FILE = "cache-stats.json"
#: skill 索引里每项只带约 100 token 的描述（三级渐进披露的第一级）。
SKILL_TOKEN_BUDGET = 100
CHARS_PER_TOKEN = 4
SKILLS_DIR_NAME = "skills"
SKILL_INDEX_FILE = "index.json"
MCP_DIR_NAME = "mcp"

_SECRET_KEY_RE = re.compile(
    r"(token|password|passwd|secret|api[_-]?key|credential|authorization|private[_-]?key)",
    re.IGNORECASE,
)
_URL_SECRET_RE = re.compile(r"https?://[^/\s:@]+:[^@\s]+@")
# MCP Registry 名字是反向域名命名空间 + 斜杠 + 名字，如 io.github.user/server。
_MCP_NAME_RE = re.compile(r"^[a-z0-9][a-z0-9.-]*\.[a-z0-9-]+/[a-z0-9][a-z0-9._-]*$")
_MCP_TRANSPORTS = ("stdio", "sse", "streamable-http", "streamable_http", "http")
_MCP_ENV_FIELDS = ("name", "description", "isRequired", "is_secret", "isSecret", "format")
_SECTIONS = ("agents", "mcp", "skills", "artifacts")
_OK_PREFIXES = (
    "cached", "installed", "downloaded", "cache-hit", "ok", "installed-skills", "configured",
)
_FAIL_PREFIXES = (
    "error", "failed", "npm-failed", "fatal", "required", "no-node", "no-npm",
    "bad-node", "node-too-old", "pi-missing", "pi-exec-failed", "unavailable",
    "missing", "invalid",
)
#: installer 返回这些前缀时说明“没有真的搬字节”：本地已装 / 缓存复用。
_CACHE_HIT_PREFIXES = ("cache-hit",)
_CACHE_LOCAL_PREFIXES = ("cached", "configured")


class ConfigError(ValueError):
    """配置/manifest 非法（含凭据泄漏）——启动期显式失败，不静默降级。"""


# —— 最小 YAML 子集解析器（不为 Phase 1 引入 PyYAML 依赖） ——
# 支持：缩进 map / list-of-map / 内联 [] {} / 注释 / 单双引号 / bool/null/数字。
# 配置文件本身就是这份解析器支持的子集；JSON（YAML 1.2 flow style）也直接接受。


def _strip_comment(line: str) -> str:
    quote = ""
    for i, ch in enumerate(line):
        if quote:
            if ch == quote and (i == 0 or line[i - 1] != "\\"):
                quote = ""
            continue
        if ch in ("'", '"'):
            quote = ch
        elif ch == "#" and (i == 0 or line[i - 1].isspace()):
            return line[:i]
    return line


def _scalar(text: str) -> Any:
    token = text.strip()
    if not token:
        return None
    if token.startswith(("{", "[")):
        try:
            return json.loads(token)
        except ValueError:
            # YAML flow style 允许单引号；退回到简单替换后再试。
            try:
                return json.loads(token.replace("'", '"'))
            except ValueError:
                return token
    if len(token) >= 2 and token[0] == token[-1] == '"':
        try:
            return json.loads(token)
        except ValueError:
            return token[1:-1]
    if len(token) >= 2 and token[0] == token[-1] == "'":
        return token[1:-1].replace("''", "'")
    low = token.lower()
    if low in ("true", "yes", "on"):
        return True
    if low in ("false", "no", "off"):
        return False
    if low in ("null", "~", "none"):
        return None
    try:
        return int(token)
    except ValueError:
        pass
    try:
        return float(token)
    except ValueError:
        pass
    return token


def parse_yaml(text: str) -> Any:
    """解析本项目 executor.yaml 使用的 YAML 子集；JSON 输入原样接受。"""
    stripped = (text or "").strip()
    if not stripped:
        return {}
    if stripped.startswith(("{", "[")):
        try:
            return json.loads(stripped)
        except ValueError as exc:
            raise ConfigError(f"YAML/JSON 解析失败: {exc}") from exc

    lines: list[tuple[int, str]] = []
    for raw in stripped.splitlines():
        content = _strip_comment(raw).rstrip()
        if not content.strip():
            continue
        indent = len(content) - len(content.lstrip(" "))
        lines.append((indent, content.strip()))
    if not lines:
        return {}

    pos = 0

    def parse_map(indent: int) -> dict[str, Any]:
        nonlocal pos
        out: dict[str, Any] = {}
        while pos < len(lines):
            cur_indent, content = lines[pos]
            if cur_indent < indent or content.startswith("- "):
                break
            if cur_indent > indent:
                raise ConfigError(f"YAML 缩进异常: {content!r}")
            if ":" not in content:
                raise ConfigError(f"YAML 映射缺少 ':': {content!r}")
            key, rest = content.split(":", 1)
            key = key.strip().strip("'\"")
            if not key:
                raise ConfigError("YAML 映射 key 为空")
            rest = rest.strip()
            pos += 1
            if rest:
                out[key] = _scalar(rest)
                continue
            if pos < len(lines) and lines[pos][0] > indent:
                out[key] = parse_block(lines[pos][0])
            else:
                out[key] = None
        return out

    def parse_list(indent: int) -> list[Any]:
        nonlocal pos
        out: list[Any] = []
        while pos < len(lines):
            cur_indent, content = lines[pos]
            if cur_indent != indent or not (content == "-" or content.startswith("- ")):
                break
            rest = content[1:].strip()
            pos += 1
            if not rest:
                if pos < len(lines) and lines[pos][0] > indent:
                    out.append(parse_block(lines[pos][0]))
                else:
                    out.append(None)
                continue
            if ":" in rest and not rest.startswith(("{", "[")):
                # 把 "- key: value" 改写成同缩进的 map 首行，后续行自然并入。
                lines.insert(pos, (indent + 2, rest))
                out.append(parse_map(indent + 2))
                continue
            out.append(_scalar(rest))
        return out

    def parse_block(indent: int) -> Any:
        if lines[pos][1] == "-" or lines[pos][1].startswith("- "):
            return parse_list(indent)
        return parse_map(indent)

    value = parse_block(lines[0][0])
    if pos != len(lines):
        raise ConfigError(f"YAML 未能完整解析，停在 {lines[pos][1]!r}")
    return value


def assert_no_credentials(value: Any, path: str = "config") -> None:
    """递归拒绝配置/manifest 中的凭据字段或 URL 内联密码。"""
    if isinstance(value, dict):
        for key, item in value.items():
            key_text = str(key)
            # bool 是能力开关（如 MCP 注册表的 isSecret），本身装不下凭据。
            if isinstance(item, bool):
                continue
            if _SECRET_KEY_RE.search(key_text) and item not in (None, "", [], {}):
                raise ConfigError(f"{path}.{key_text} 不允许出现凭据字段")
            assert_no_credentials(item, f"{path}.{key_text}")
    elif isinstance(value, list):
        for i, item in enumerate(value):
            assert_no_credentials(item, f"{path}[{i}]")
    elif isinstance(value, str) and _URL_SECRET_RE.search(value):
        raise ConfigError(f"{path} 不允许 URL 内联凭据")


def load_config(text: str) -> dict[str, Any]:
    doc = parse_yaml(text)
    if not isinstance(doc, dict):
        raise ConfigError("executor 配置顶层必须是映射")
    assert_no_credentials(doc)
    if int(doc.get("version") or 0) != 1:
        raise ConfigError("executor 配置 version 只支持 1")
    profiles = doc.get("profiles")
    if not isinstance(profiles, dict) or not profiles:
        raise ConfigError("executor 配置缺少 profiles")
    default = str(doc.get("default_profile") or "")
    if default not in profiles:
        raise ConfigError(f"default_profile {default!r} 不在 profiles 中")
    for name, profile in profiles.items():
        if not isinstance(profile, dict):
            raise ConfigError(f"profile {name!r} 必须是映射")
        for section in _SECTIONS:
            rows = profile.get(section) or []
            if not isinstance(rows, list):
                raise ConfigError(f"profile {name!r}.{section} 必须是列表")
    warmup = doc.get("warmup")
    if warmup is not None:
        if not isinstance(warmup, dict):
            raise ConfigError("warmup 必须是映射")
        targets = warmup.get("profiles") or []
        if not isinstance(targets, list):
            raise ConfigError("warmup.profiles 必须是列表")
        for target in targets:
            if str(target) not in profiles:
                raise ConfigError(f"warmup.profiles 引用了不存在的 profile: {target!r}")
    return doc


def load_skill_manifest(skill_text: str, *, dir_key: str = "") -> dict[str, Any]:
    """按 Agent Skills 规范读 SKILL.md frontmatter，不发明新格式。"""
    lines = (skill_text or "").splitlines()
    if not lines or lines[0].strip() != "---":
        raise ConfigError(f"SKILL.md 缺少 frontmatter: {dir_key}")
    end = next((i for i in range(1, len(lines)) if lines[i].strip() == "---"), -1)
    if end < 0:
        raise ConfigError(f"SKILL.md frontmatter 未闭合: {dir_key}")
    front = parse_yaml("\n".join(lines[1:end]))
    if not isinstance(front, dict) or not front.get("name") or not front.get("description"):
        raise ConfigError(f"SKILL.md 必须包含 name/description: {dir_key}")
    meta = front.get("metadata") if isinstance(front.get("metadata"), dict) else {}
    health = meta.get("health_check") or {"file": "SKILL.md"}
    if not isinstance(health, dict):
        # Agent Skills 的 metadata 允许自由字符串（如 "file: SKILL.md"），
        # 归一成映射，避免下游 health_check 既可能是 str 又可能是 dict。
        health = {"ref": str(health)}
    return {
        "name": str(front["name"]),
        "version": str(meta.get("version") or "1"),
        "kind": "skill",
        "source": {"type": "agent-skills", "dir": dir_key, "file": "SKILL.md"},
        "description": str(front["description"]),
        "dependencies": meta.get("dependencies") or {},
        "enabled": meta.get("enabled", True),
        "enabled_when": meta.get("enabled_when") or "always",
        "health_check": health,
        "installer": meta.get("installer") or "unavailable",
        "bootstrap_fatal": bool(meta.get("bootstrap_fatal", False)),
    }


def load_mcp_server_manifest(doc: dict[str, Any], *, source: str = "") -> dict[str, Any]:
    """按官方 MCP Registry server.json 形态校验一个 MCP server 清单。

    只做结构/安全校验，不联网：名字必须是反向域名命名空间，版本必填，
    packages/remotes 至少一项。环境变量只允许名字与元数据，**任何取值字段
    （value/default）都拒绝**——凭据仍走 staged 凭据 + piauth 同步。
    """
    if not isinstance(doc, dict):
        raise ConfigError(f"MCP server 清单必须是映射: {source}")
    name = str(doc.get("name") or "").strip()
    if not _MCP_NAME_RE.match(name):
        raise ConfigError(
            f"MCP server 名字必须是反向域名命名空间（如 io.github.user/server）: {name!r}"
        )
    version = str(doc.get("version") or "").strip()
    if not version:
        raise ConfigError(f"MCP server 清单缺少 version: {source}")
    packages = doc.get("packages") or []
    remotes = doc.get("remotes") or []
    if not isinstance(packages, list) or not isinstance(remotes, list):
        raise ConfigError(f"MCP server packages/remotes 必须是列表: {source}")
    if not packages and not remotes:
        raise ConfigError(f"MCP server 至少要一个 packages 或 remotes 条目: {source}")
    for i, entry in enumerate(packages):
        if not isinstance(entry, dict):
            raise ConfigError(f"{source}.packages[{i}] 必须是映射")
        registry = str(entry.get("registryType") or entry.get("registry_type") or "").strip()
        identifier = str(entry.get("identifier") or "").strip()
        if not registry or not identifier:
            raise ConfigError(f"{source}.packages[{i}] 缺少 registryType/identifier")
        transport = entry.get("transport")
        if isinstance(transport, dict) and transport.get("type"):
            if str(transport["type"]) not in _MCP_TRANSPORTS:
                raise ConfigError(f"{source}.packages[{i}].transport.type 不支持")
        for j, env in enumerate(entry.get("environmentVariables") or []):
            if not isinstance(env, dict) or not env.get("name"):
                raise ConfigError(f"{source}.packages[{i}].environmentVariables[{j}] 缺少 name")
            extra = sorted(set(env) - set(_MCP_ENV_FIELDS))
            if extra:
                raise ConfigError(
                    f"{source}.packages[{i}].environmentVariables[{j}] 只允许名字/描述等元数据，"
                    f"禁止 {'/'.join(extra)}（凭据不进配置）"
                )
    for i, entry in enumerate(remotes):
        if not isinstance(entry, dict):
            raise ConfigError(f"{source}.remotes[{i}] 必须是映射")
        kind = str(entry.get("type") or "").strip()
        url = str(entry.get("url") or "").strip()
        if kind not in _MCP_TRANSPORTS:
            raise ConfigError(f"{source}.remotes[{i}].type 不支持: {kind!r}")
        if not url.startswith(("https://", "http://localhost", "http://127.0.0.1")):
            raise ConfigError(f"{source}.remotes[{i}].url 必须是 https（本地开发除外）")
    assert_no_credentials(doc, source or "mcp")
    return {
        "name": name,
        "version": version,
        "kind": "mcp",
        "description": str(doc.get("description") or ""),
        "source": {"type": "mcp-registry", "manifest": source, "schema": doc.get("$schema", "")},
        "packages": packages,
        "remotes": remotes,
        "installer": str(doc.get("installer") or "unavailable"),
        "dependencies": doc.get("dependencies") or {},
        "enabled": doc.get("enabled", False),
        "enabled_when": doc.get("enabled_when") or "explicit",
        "health_check": doc.get("health_check") or {"type": "tools/list"},
        "bootstrap_fatal": bool(doc.get("bootstrap_fatal", False)),
        # 认证与本地代理是可选元数据：远程 OAuth 单元靠它们把「凭据在
        # broker、租约只持 capability」写进注册文件；stdio 单元一般没有。
        "auth": doc.get("auth") if isinstance(doc.get("auth"), dict) else {},
        "proxy": doc.get("proxy") if isinstance(doc.get("proxy"), dict) else {},
    }


def skill_index_entry(unit: dict[str, Any], *, budget: int = SKILL_TOKEN_BUDGET) -> dict[str, Any]:
    """第一级渐进披露：只给名字 + 约 budget token 的描述 + 路径，不带全文。"""
    body = str(unit.get("skill_body") or "")
    desc = " ".join(str(unit.get("description") or "").split())
    limit = max(1, budget) * CHARS_PER_TOKEN
    if len(desc) > limit:
        desc = desc[: max(0, limit - 1)].rstrip() + "\u2026"
    return {
        "name": str(unit.get("name") or ""),
        "version": str(unit.get("version") or ""),
        "description": desc,
        "estimated_tokens": max(1, len(desc) // CHARS_PER_TOKEN),
        "body_tokens": max(0, len(body) // CHARS_PER_TOKEN),
        "path": str((unit.get("skill_files") or {}).get("_path") or ""),
        "token_budget": int(budget),
    }


def read_skill_index(state_dir: str | Path) -> dict[str, Any]:
    """读启动侧索引（启动只读这份，不读 SKILL.md 全文）。"""
    path = Path(state_dir) / SKILLS_DIR_NAME / SKILL_INDEX_FILE
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {"version": 1, "skills": [], "path": str(path)}
    if not isinstance(doc, dict):
        return {"version": 1, "skills": [], "path": str(path)}
    doc.setdefault("skills", [])
    doc["path"] = str(path)
    return doc


def load_skill_body(state_dir: str | Path, name: str) -> str:
    """第三级按需加载：只有真要执行时才读 SKILL.md 全文（原样返回）。"""
    root = Path(state_dir) / SKILLS_DIR_NAME
    for entry in read_skill_index(state_dir).get("skills") or []:
        if str(entry.get("name")) != str(name):
            continue
        rel = str(entry.get("path") or "")
        path = Path(rel) if rel else root / str(name) / "SKILL.md"
        if not path.is_absolute():
            path = root / path
        return path.read_text(encoding="utf-8")
    raise ConfigError(f"skill 不在索引里: {name!r}")


def _resolve_manifest_path(rel: str, base: Path, overlay: Path | None = None) -> tuple[Path, bool]:
    """按 overlay 优先解析一个清单/技能目录相对路径。

    返回 ``(路径, 是否来自 overlay)``。绝对路径原样使用（不看 overlay）。
    """
    path = Path(rel)
    if path.is_absolute():
        return path, False
    if overlay is not None:
        candidate = overlay / path
        if candidate.exists():
            return candidate, True
    return base / path, False


def _validate_manifest_text(text: str, rel: str) -> None:
    """收集期就做与租约侧同口径的 manifest 结构/凭据校验。

    为什么要提前：运行时 overlay 里的清单坏了（含凭据/不是映射）若留到租约侧
    ``resolve`` 才爆，会把整条新租约打挂；收集期报错才能让控制面回退镜像配置。
    """
    doc = parse_yaml(text)
    if not isinstance(doc, dict):
        raise ConfigError(f"manifest 必须是映射: {rel}")
    assert_no_credentials(doc, rel)


def collect_manifest_files(
    config_text: str,
    *,
    config_dir: str | Path = "",
    manifest_root: str | Path = "",
    overlay_root: str | Path = "",
) -> dict[str, Any]:
    """控制面侧：把配置引用的所有 manifest 收集成可嵌入的字典。

    返回 ``{"files": {相对路径: 文本}, "dirs": {相对路径: {"SKILL.md": 文本}},
    "overlay": {"root": ..., "files": [...], "dirs": [...]}}``。
    租约上没有仓库 checkout，所有 manifest 必须随 bootstrap 一起下发。

    ``overlay_root`` 是运行时 overlay 目录：同一相对路径优先读 overlay（覆盖），
    overlay 里新增的相对路径直接作为新单元下发（新增）。overlay 只被**读取**，
    绝不复制进镜像 manifest 路径。``overlay`` 子字典只用于观测/测试，不参与
    租约侧解析（租约侧拿到的是扁平的 files/dirs）。
    """
    doc = load_config(config_text)
    base = Path(manifest_root) if manifest_root else Path(config_dir)
    overlay = Path(overlay_root) if overlay_root else None
    files: dict[str, str] = {}
    dirs: dict[str, dict[str, str]] = {}
    overlay_files: list[str] = []
    overlay_dirs: list[str] = []
    for profile in doc["profiles"].values():
        for section in _SECTIONS:
            for entry in profile.get(section) or []:
                if not isinstance(entry, dict):
                    continue
                rel = str(entry.get("manifest") or "")
                if rel:
                    if rel not in files:
                        path, from_overlay = _resolve_manifest_path(rel, base, overlay)
                        text = Path(path).read_text(encoding="utf-8")
                        _validate_manifest_text(text, rel)
                        files[rel] = text
                        if from_overlay and rel not in overlay_files:
                            overlay_files.append(rel)
                    continue
                skill_dir = str(entry.get("dir") or "")
                if skill_dir and section == "skills" and skill_dir not in dirs:
                    path, from_overlay = _resolve_manifest_path(skill_dir, base, overlay)
                    collected = _collect_skill_dir(path)
                    # 同口径校验 SKILL.md frontmatter（含禁凭据），早于租约侧。
                    load_skill_manifest(collected["SKILL.md"], dir_key=skill_dir)
                    dirs[skill_dir] = collected
                    if from_overlay and skill_dir not in overlay_dirs:
                        overlay_dirs.append(skill_dir)
    return {
        "files": files,
        "dirs": dirs,
        "overlay": {
            "root": str(overlay) if overlay is not None else "",
            "files": sorted(overlay_files),
            "dirs": sorted(overlay_dirs),
        },
    }


def _collect_skill_dir(path: Path, *, max_bytes: int = 1 << 20) -> dict[str, str]:
    """把一个 skill 目录原样打包成 {相对路径: 文本}（SKILL.md 必填）。

    Agent Skills 规范允许 skill 自带 scripts/references/assets；租约侧没有仓库
    checkout，所以这些附件必须随 bootstrap 下发。只收普通文本文件，跳过软链/
    二进制与超预算内容，超总预算就不带（SKILL.md 仍单独保留）。
    """
    out: dict[str, str] = {}
    skill_file = path / "SKILL.md"
    out["SKILL.md"] = skill_file.read_text(encoding="utf-8")
    total = len(out["SKILL.md"].encode("utf-8"))
    for child in sorted(path.rglob("*")):
        if not child.is_file() or child.is_symlink() or child == skill_file:
            continue
        rel = child.relative_to(path).as_posix()
        if any(part.startswith(".") for part in rel.split("/")):
            continue
        try:
            size = child.stat().st_size
        except OSError:
            continue
        if size > max_bytes // 4 or total + size > max_bytes:
            continue
        try:
            text = child.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        out[rel] = text
        total += size
    return out


def _version_tuple(value: Any) -> tuple[int, ...] | None:
    parts = str(value).strip().lstrip("v").split(".")
    if len(parts) > 4 or not all(p.isdigit() for p in parts):
        return None
    return tuple(int(p) for p in parts) + (0,) * (4 - len(parts))


def evaluate_when(expr: Any, facts: dict[str, Any], unit: dict[str, Any] | None = None) -> bool:
    """通用启用条件求值；只认识事实键与比较运算符，不认识任何 agent 名字。"""
    text = str(expr or "always").strip()
    if text in ("", "always", "true", "yes", "on"):
        return True
    if text in ("never", "false", "no", "off"):
        return False
    if text == "explicit":
        return bool((unit or {}).get("explicit_optin"))
    match = re.match(r"^([A-Za-z_][\w.]*)\s*(>=|<=|==|!=|>|<)\s*(.+)$", text)
    if not match:
        raise ConfigError(f"不支持的 enabled_when: {text!r}")
    key, op, wanted = match.groups()
    have = facts.get(key)
    if key == "node" and have is None:
        have = facts.get("node_version")
    if have is None:
        return False
    hv, wv = _version_tuple(have), _version_tuple(wanted)
    if hv is not None and wv is not None:
        left: Any = hv
        right: Any = wv
    else:
        left, right = str(have), str(wanted).strip("'\"")
    return {
        ">=": left >= right, "<=": left <= right, "==": left == right,
        "!=": left != right, ">": left > right, "<": left < right,
    }[op]


def _normalize_result(raw: Any) -> tuple[str, str]:
    text = str(raw if raw is not None else "").strip()
    low = text.lower()
    if low in ("", "skipped"):
        return "skipped", text
    if low.startswith("disabled"):
        return "skipped", text
    if any(low.startswith(p) for p in _FAIL_PREFIXES):
        return "failed", text
    if any(low.startswith(p) for p in _OK_PREFIXES):
        return "ok", text
    # installer 返回一个裸版本号（历史 install_pi 行为）按成功处理。
    return "ok", text


def _unit_sha(unit: dict[str, Any]) -> str:
    """单元声明的内容 sha（顶层 sha256 优先，否则取 health_check.sha256）。

    health_check 在 skill 里可能被写成字符串（Agent Skills metadata 自由格式），
    因此这里只认映射形态，非映射一律当作没有 sha。
    """
    explicit = unit.get("sha256")
    if explicit:
        return str(explicit)
    health = unit.get("health_check")
    if isinstance(health, dict):
        return str(health.get("sha256") or "")
    return ""


def _unit_digest(unit: dict[str, Any]) -> str:
    payload = {
        "name": unit.get("name"),
        "kind": unit.get("kind"),
        "version": unit.get("version"),
        "source": unit.get("source"),
        "installer": unit.get("installer"),
        "sha256": _unit_sha(unit),
    }
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()


def classify_cache(detail: Any) -> str:
    """把 installer 的返回字符串归到缓存三态：store_hit / local_hit / miss。

    installer 只需要用已有前缀表达语义：``cache-hit:``＝复用共享缓存（不联网），
    ``cached``/``configured``＝本租约已到位，``installed``/``downloaded``＝真的搬了字节。
    """
    low = str(detail or "").strip().lower()
    if not low:
        return "na"
    if any(low.startswith(p) for p in _CACHE_HIT_PREFIXES):
        return "store_hit"
    if any(low.startswith(p) for p in _CACHE_LOCAL_PREFIXES):
        return "local_hit"
    if low.startswith(("installed", "downloaded")):
        return "miss"
    return "na"


def unit_cache_key(profile: dict[str, Any], units: list[dict[str, Any]]) -> str:
    """配置哈希：profile 名 + 每个单元的 (名字/版本/source/installer/sha) 变一位就换键。

    为什么用清单而不是 lease 参数：缓存里只有包本身，能否复用只取决于“装的是
    什么东西”；node 版本等运行期事实由 installer 自己判（不匹配就不装）。
    """
    payload = {
        "profile": str(profile.get("name") or ""),
        "units": sorted(
            (
                str(u.get("name") or ""),
                str(u.get("kind") or ""),
                str(u.get("version") or ""),
                json.dumps(u.get("source") or {}, sort_keys=True, ensure_ascii=False),
                str(u.get("installer") or ""),
                _unit_sha(u),
            )
            for u in units
        ),
    }
    return hashlib.sha256(
        json.dumps(payload, sort_keys=True, ensure_ascii=False).encode("utf-8")
    ).hexdigest()


def cache_paths(state_dir: str | Path, key: str, npm_cache: str = "") -> dict[str, str]:
    """分层缓存落点：<state>/cache/npm 为共享 npm store，<key> 为配置哈希基座。"""
    root = Path(state_dir) / CACHE_DIR_NAME
    npm = Path(npm_cache) if npm_cache else root / NPM_CACHE_DIR_NAME
    return {
        "root": str(root),
        "npm": str(npm),
        "key_dir": str(root / "keys" / key),
        "stats": str(root / CACHE_STATS_FILE),
    }


def _cache_summary(rows: list[dict[str, Any]], key: str, paths: dict[str, str]) -> dict[str, Any]:
    counts = {"store_hit": 0, "local_hit": 0, "miss": 0, "na": 0}
    for row in rows:
        counts[row.get("cache") or "na"] = counts.get(row.get("cache") or "na", 0) + 1
    attempted = counts["store_hit"] + counts["local_hit"] + counts["miss"]
    hits = counts["store_hit"] + counts["local_hit"]
    return {
        "key": key,
        "npm_cache": paths.get("npm", ""),
        "store_hit": counts["store_hit"],
        "local_hit": counts["local_hit"],
        "miss": counts["miss"],
        "na": counts["na"],
        "attempted": attempted,
        "hit_rate": round(hits / attempted, 4) if attempted else 0.0,
    }


def _merge_cache_stats(paths: dict[str, str], summary: dict[str, Any]) -> dict[str, Any]:
    """把本次命中/未命中累加到 cache-stats.json（按配置哈希分桶，可观测）。"""
    path = Path(paths["stats"])
    try:
        doc = json.loads(path.read_text(encoding="utf-8"))
        if not isinstance(doc, dict):
            doc = {}
    except (OSError, ValueError):
        doc = {}
    keys = doc.get("keys") if isinstance(doc.get("keys"), dict) else {}
    key = str(summary.get("key") or "")
    bucket = keys.get(key) if isinstance(keys.get(key), dict) else {}
    for field in ("store_hit", "local_hit", "miss"):
        bucket[field] = int(bucket.get(field) or 0) + int(summary.get(field) or 0)
    bucket["runs"] = int(bucket.get("runs") or 0) + 1
    bucket["updated"] = int(time.time())
    bucket["npm_cache"] = paths.get("npm", "")
    attempted = sum(int(bucket.get(f) or 0) for f in ("store_hit", "local_hit", "miss"))
    hits = int(bucket.get("store_hit") or 0) + int(bucket.get("local_hit") or 0)
    bucket["hit_rate"] = round(hits / attempted, 4) if attempted else 0.0
    keys[key] = bucket
    doc = {"version": 1, "updated": int(time.time()), "keys": keys}
    _atomic_write_text(path, json.dumps(doc, indent=2, sort_keys=True) + "\n")
    return bucket


def _atomic_write_text(path: Path, text: str, *, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.chmod(tmp, mode)
    try:
        os.replace(tmp, path)
    except OSError:
        # 提交失败时清掉半成品：state/证据目录不该留 ``*.tmp`` 垃圾（也不该
        # 让下一个读者把 .tmp 误当产物）。异常语义不变，仍然上抛。
        try:
            tmp.unlink()
        except OSError:
            pass
        raise


def _iso_utc(ts: float | int) -> str:
    """证据里的可读时间戳（UTC，秒级）；epoch 仍单独留一份给机器。"""
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(int(ts)))


def normalize_origin(origin: Any) -> dict[str, Any]:
    """归一配置来源元数据（``resolve_executor_config_path`` 的结果）。

    租约侧拿到的是**嵌入**的配置文本，本身不携带来源；来源由控制面随 bootstrap
    下发。老模板/裸调用可能给空串或已经渲染成 ``''``，一律归一成空映射，绝不让
    证据字段把装载打挂。
    """
    if isinstance(origin, dict):
        return {
            key: origin[key]
            for key in ("path", "source", "fallback", "overlay_root")
            if origin.get(key) not in (None, "", [])
        }
    text = str(origin or "").strip()
    return {"path": text} if text else {}


def units_evidence_payload(
    profile: str, units: list[dict[str, Any]], origin: Any
) -> dict[str, Any]:
    """构造 ``__EXECUTOR_UNITS__=`` 行与 evidence.json 同源的 payload。

    行内明确带配置来源（``source`` / ``source_kind`` / ``config_source``）与
    ``profile``；回退时带 ``fallback`` 对象并把 ``source_kind`` 标成 ``fallback``。
    只包含路径/状态/摘要等非秘密信息，不含任何凭据值。
    """
    norm = normalize_origin(origin)
    source = str(norm.get("source") or "")
    fallback = norm.get("fallback")
    if fallback:
        source_kind = "fallback"
    elif source == "image":
        source_kind = "image"
    elif source:
        source_kind = "runtime"
    else:
        source_kind = ""
    payload: dict[str, Any] = {
        "profile": str(profile),
        "source": source,
        "source_kind": source_kind,
        "config_source": source,
        "config_path": str(norm.get("path") or ""),
        "units": units,
        "unit_count": len(units),
        "unit_names": [str(u.get("name") or "") for u in units],
    }
    if norm.get("overlay_root"):
        payload["overlay_root"] = norm["overlay_root"]
    if fallback:
        payload["fallback"] = fallback
    return payload


def _persist_evidence_line(
    path: Path, line: str, *, emit: Callable[[str], None] = print
) -> tuple[bool, str]:
    """旁路落盘原始证据行；失败不阻断 bootstrap，但必须上 stdout 告警。

    与 ``_persist_evidence``（``evidence.json``）同一降级语义、同一告警
    通道（``__EXECUTOR_EVIDENCE__``）：写失败时发一条
    ``{"ok": false, "path": ..., "file": "evidence.line", "error": ...}``，
    让只看 stdout 的租约侧当场可见，而不是事后只在 ``state.json`` 里发现
    ``evidence_line_ok=false``（5249 实证）。成功不发告警行，避免既有
    ``__EXECUTOR_EVIDENCE__`` 成功行语义被冲淡。

    payload 边界：只带 ok/path/file/error（error 与 evidence.json 一样
    截断到 180 字），**绝不带原始证据行内容**——那行含单元清单/sha 等，
    告警通道只报“哪儿写坏了、为什么”，不回显、不重复落盘内容。
    """
    try:
        _atomic_write_text(path, line + "\n")
        return True, ""
    except Exception as exc:  # noqa: BLE001 —— 证据旁路失败绝不冒泡
        error = f"{type(exc).__name__}: {str(exc)[:180]}"
        if emit is not None:
            try:
                emit(EVIDENCE_PERSIST_MARKER + " " + json.dumps(
                    {"ok": False, "path": str(path),
                     "file": EVIDENCE_LINE_FILE_NAME, "error": error},
                    sort_keys=True,
                ))
            except Exception:  # noqa: BLE001 —— emit 本身也可能坏（管道断开）
                pass
        return False, error


def _persist_evidence(
    path: Path, doc: dict[str, Any], *, emit: Callable[[str], None] = print
) -> tuple[bool, str]:
    """原子落盘证据；**任何失败都不阻断 bootstrap**（只降级为证据行告警）。

    为什么必须不阻断：证据是复验用的旁路产物，装不上单元才是租约的真故障；
    一个只读/满盘的 state 目录不该把整条租约打挂。
    """
    try:
        _atomic_write_text(
            path, json.dumps(doc, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        )
    except Exception as exc:  # noqa: BLE001 —— 证据失败绝不冒泡
        error = f"{type(exc).__name__}: {str(exc)[:180]}"
        try:
            emit(EVIDENCE_PERSIST_MARKER + " " + json.dumps(
                {"ok": False, "path": str(path), "error": error}, sort_keys=True
            ))
        except Exception:  # noqa: BLE001 —— emit 本身也可能坏（管道断开）
            pass
        return False, error
    emit(EVIDENCE_PERSIST_MARKER + " " + json.dumps(
        {"ok": True, "path": str(path)}, sort_keys=True
    ))
    return True, ""


def drop_legacy_config_copy(config_dir: str | Path, *, read_source: str = "") -> bool:
    """删掉旧版 loader 落在 state 目录里的 ``executor.yaml`` 副本（历史误导源）。

    为什么删而不是标注：那份副本**从来没有读取方**（``_read`` 只解析 manifest 键；
    运行时配置在 ``~/.config/colab-lab/executor/executor.yaml``，是另一个路径），
    却会随控制面配置演进变成 stale 快照——4883 核查就把它当成了配置在读。改名为
    ``executor.snapshot.json`` 只能防将来，已存在的副本必须清掉才不会继续误导。

    三道防护（宁可留着也不误删）：

    1. ``legacy`` 就是本次配置读取源（同路径）时不动；
    2. 目录必须看得出是**装载器自己的 state 目录**（已有 state.json / units/ 或就是
       ``DEFAULT_STATE_DIR``）——旧副本只能是上一次 ``install`` 留下的，它必然同时
       写过 state.json；仓库根这类“配置目录”不满足；
    3. 内容必须是配置 dump 形态（JSON 映射且带 profiles），否则不动。

    任何失败只返回 False，绝不影响装载。
    """
    root = Path(config_dir)
    legacy = root / DEFAULT_CONFIG_NAME
    try:
        if not legacy.is_file():
            return False
        if read_source:
            try:
                if Path(read_source).expanduser().resolve() == legacy.resolve():
                    return False
            except OSError:
                return False
        loader_owned = (
            str(root) == str(DEFAULT_STATE_DIR)
            or (root / STATE_FILE_NAME).is_file()
            or (root / "units").is_dir()
        )
        if not loader_owned:
            return False
        try:
            doc = json.loads(legacy.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return False
        if not isinstance(doc, dict) or "profiles" not in doc:
            return False
        legacy.unlink()
        return True
    except OSError:
        return False


class ExecutorLoader:
    """框架层装载器：不认识任何单元名字，只执行清单。"""

    def __init__(
        self,
        config: str | dict[str, Any],
        *,
        config_dir: str | Path = DEFAULT_STATE_DIR,
        manifests: dict[str, Any] | None = None,
        overlay_dir: str | Path = "",
        origin: dict[str, Any] | str | None = None,
    ) -> None:
        raw = load_config(config) if isinstance(config, str) else config
        assert_no_credentials(raw)
        self.config = raw
        #: 配置原文（证据里的 sha256 就取这份；dict 形态没有原文字节，退回归一化 JSON）。
        self.config_text = (
            config if isinstance(config, str)
            else json.dumps(config, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
        )
        self.config_dir = Path(config_dir)
        self.manifests = manifests or {"files": {}, "dirs": {}}
        #: 本地（未嵌入）解析时的运行时 overlay：同相对路径优先于 config_dir。
        self.overlay_dir = Path(overlay_dir) if overlay_dir else None
        #: 配置**实际来源**（控制面 resolve 结果）：只进证据，不参与解析逻辑。
        self.origin = normalize_origin(origin)
        #: 本次装载真实读过的配置/manifest：``{key, via, path}``，只进证据。
        self.read_paths: list[dict[str, str]] = []

    @property
    def config_sha256(self) -> str:
        return hashlib.sha256(self.config_text.encode("utf-8")).hexdigest()

    def _record_read(self, key: str, via: str, path: str = "") -> None:
        self.read_paths.append({"key": str(key), "via": via, "path": str(path)})

    def select(self, profile: str = "") -> dict[str, Any]:
        name = str(profile or self.config.get("default_profile") or "")
        profiles = self.config["profiles"]
        if name not in profiles:
            raise ConfigError(f"executor profile 不存在: {name!r}")
        return {"name": name, **profiles[name]}

    def _local_path(self, rel: str) -> Path:
        """本地文件解析：overlay 优先，其次 config_dir（绝对路径不看 overlay）。"""
        path = Path(rel)
        if path.is_absolute():
            return path
        if self.overlay_dir is not None:
            candidate = self.overlay_dir / path
            if candidate.exists():
                return candidate
        return self.config_dir / path

    def _read(self, rel: str) -> str:
        key = str(rel)
        embedded = (self.manifests.get("files") or {}).get(key)
        if embedded is not None:
            self._record_read(key, "embedded")
            return embedded
        path = self._local_path(key)
        self._record_read(key, "file", str(path))
        return path.read_text(encoding="utf-8")

    def resolve(self, profile: dict[str, Any], skip_sections: Sequence[str] = ()) -> list[dict[str, Any]]:
        """展开 profile 里的 manifest。

        ``skip_sections`` 里的段直接不展开（整段载体关掉时，连清单都不在 cell 里，
        强行 read 会变成“找不到文件”）；只影响本段，不影响其他单元。
        """
        out: list[dict[str, Any]] = []
        skip = set(skip_sections or ())
        for section in _SECTIONS:
            if section in skip:
                continue
            for entry in profile.get(section) or []:
                if not isinstance(entry, dict):
                    raise ConfigError(f"profile {profile['name']}.{section} 条目必须是映射")
                merged = dict(entry)
                rel = str(entry.get("manifest") or "")
                if rel:
                    doc = parse_yaml(self._read(rel))
                    if not isinstance(doc, dict):
                        raise ConfigError(f"manifest 必须是映射: {rel}")
                    assert_no_credentials(doc, rel)
                    doc.update({k: v for k, v in entry.items() if k != "manifest"})
                    merged = doc
                elif section == "skills" and entry.get("dir"):
                    skill_dir = str(entry["dir"])
                    embedded_dir = (self.manifests.get("dirs") or {}).get(skill_dir) or {}
                    skill_text = embedded_dir.get("SKILL.md")
                    if skill_text is None:
                        skill_path = self._local_path(skill_dir) / "SKILL.md"
                        self._record_read(skill_dir, "file", str(skill_path))
                        skill_text = skill_path.read_text(encoding="utf-8")
                    else:
                        self._record_read(skill_dir, "embedded")
                    doc = load_skill_manifest(skill_text, dir_key=skill_dir)
                    doc.update({k: v for k, v in entry.items() if k != "dir"})
                    merged = doc
                if not merged.get("name"):
                    raise ConfigError("单元 manifest 缺少 name")
                merged.setdefault("kind", section)
                merged["section"] = section
                if section == "mcp":
                    # MCP 单元统一按官方 Registry server.json 形态校验（反向域名 + 版本）。
                    mcp_doc = {k: v for k, v in merged.items() if k != "section"}
                    checked = load_mcp_server_manifest(mcp_doc, source=rel or str(entry.get("dir") or ""))
                    checked.update({k: v for k, v in merged.items() if k not in checked})
                    checked["kind"] = "mcp"
                    checked["section"] = section
                    merged = checked
                if section == "skills":
                    # 全文随单元下发，供 installer 原样落盘；索引只取描述。
                    embedded_files = dict(
                        (self.manifests.get("dirs") or {}).get(str(entry.get("dir") or "")) or {}
                    )
                    merged["skill_body"] = embedded_files.get("SKILL.md") or ""
                    merged["skill_files"] = embedded_files
                if "enabled" in entry:
                    merged["explicit_optin"] = bool(entry["enabled"])
                out.append(merged)
        names = [str(u["name"]) for u in out]
        if len(names) != len(set(names)):
            raise ConfigError(f"profile {profile['name']} 存在重复单元名")
        return out

    def cache_key(self, profile: str = "", skip_sections: Sequence[str] = ()) -> str:
        """该 profile 的配置哈希（缓存键）：清单变一位就换键。"""
        selected = self.select(profile)
        return unit_cache_key(selected, self.resolve(selected, skip_sections))

    def install(
        self,
        profile: str = "",
        *,
        installers: dict[str, Callable[[dict[str, Any], dict[str, Any]], Any]] | None = None,
        facts: dict[str, Any] | None = None,
        state_path: str | Path | None = None,
        skip_sections: tuple[str, ...] = (),
        emit: Callable[[str], None] = print,
        warmup: bool = False,
    ) -> dict[str, Any]:
        """按 profile 顺序安装单元；单单元失败只降级，fatal 单元单独上报。"""
        # 证据只记本次装载的读取：先清账，再 resolve（读取都发生在 resolve 里）。
        self.read_paths.clear()
        selected = self.select(profile)
        units = self.resolve(selected, skip_sections)
        installers = installers or {}
        facts = dict(facts or {})
        # env 只参与条件求值，绝不写进 state / marker / 证据行。
        facts.setdefault("env", dict(os.environ))
        state_file = Path(state_path or self.config_dir / STATE_FILE_NAME)
        marker_dir = state_file.parent / "units"
        marker_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        # 分层缓存：键随配置变，npm store 跨键共享（换键也可能命中旧包）。
        cache_key = unit_cache_key(selected, units)
        paths = cache_paths(
            state_file.parent, cache_key, str(facts.get("npm_cache") or "")
        )
        facts.setdefault("cache_key", cache_key)
        facts.setdefault("npm_cache", paths["npm"])
        Path(paths["npm"]).mkdir(parents=True, exist_ok=True, mode=0o700)

        # 旧版把配置副本写成 <state>/executor.yaml，那份文件没有任何读取方，
        # stale 之后只误导审计（4883：副本无 foresight 却被当成在读）。现改为
        # 显式的 snapshot 名字 + 清掉历史副本；真正的读取源记进证据。
        legacy_copy_removed = drop_legacy_config_copy(
            self.config_dir, read_source=str(self.origin.get("path") or "")
        )
        config_snapshot = state_file.parent / CONFIG_SNAPSHOT_NAME
        _atomic_write_text(
            config_snapshot,
            json.dumps(self.config, indent=2, sort_keys=True, ensure_ascii=False) + "\n",
        )

        summaries: list[dict[str, Any]] = []
        installed_units: list[dict[str, Any]] = []
        by_section: dict[str, dict[str, str]] = {s: {} for s in _SECTIONS}
        fatal: list[str] = []
        done: dict[str, str] = {}
        started = int(time.time())

        for unit in units:
            name = str(unit["name"])
            digest = _unit_digest(unit)
            marker = marker_dir / (re.sub(r"[^A-Za-z0-9_.-]", "_", name)[:80] + ".sha256")
            previous = ""
            try:
                previous = marker.read_text(encoding="utf-8").strip()
            except OSError:
                pass
            deps = unit.get("dependencies") or {}
            dep_names = deps.get("units") or []
            unmet = [d for d in dep_names if done.get(str(d)) not in ("ok", "cached")]
            node_min = deps.get("node_min") or ""
            if node_min and not evaluate_when(f"node>={node_min}", facts, unit):
                unmet.append(f"node>={node_min}")

            if unit.get("enabled") is False:
                status, detail = "skipped", "disabled"
            elif not evaluate_when(unit.get("enabled_when"), facts, unit):
                status, detail = "skipped", "condition-not-met"
            elif unmet:
                status, detail = "degraded", "unsatisfied:" + ",".join(map(str, unmet))
            else:
                installer = installers.get(str(unit.get("installer") or ""))
                if installer is None:
                    status, detail = "degraded", "no-installer"
                else:
                    try:
                        status, detail = _normalize_result(installer(unit, facts))
                    except Exception as exc:  # 单单元失败不冒泡
                        status, detail = "failed", f"{type(exc).__name__}: {str(exc)[:120]}"
                    if status == "ok":
                        _atomic_write_text(marker, digest + "\n")

            if status == "ok" and detail.lower().startswith("cached"):
                status = "cached"
            done[name] = status if status in ("ok", "cached") else "failed"
            by_section.setdefault(str(unit.get("section")), {})[name] = status
            row = {
                "name": name,
                "kind": str(unit.get("kind") or ""),
                "section": str(unit.get("section") or ""),
                "installer": str(unit.get("installer") or ""),
                "version": str(unit.get("version") or ""),
                "status": status,
                "detail": detail[:160],
                "marker_hit": previous == digest,
                "sha256": digest,
                "required": bool(unit.get("bootstrap_fatal")),
                # 缓存三态：store_hit（复用共享缓存）/ local_hit（本租约已就位）/ miss
                "cache": classify_cache(detail) if status in ("ok", "cached") else "na",
            }
            summaries.append(row)
            if status in ("cached", "ok"):
                installed_units.append(unit)
            if status in ("failed", "degraded") and unit.get("bootstrap_fatal"):
                fatal.append(f"{name}:{status}:{detail[:80]}")
            marker_name = str(unit.get("marker") or "")
            if marker_name and status in ("ok", "cached"):
                emit(f"{marker_name} {unit.get('version') or detail}")

        summaries.sort(key=lambda r: r["name"])
        # 三级渐进披露的第一级：启动只读索引（名字 + 约 100 token 描述），不读全文。
        skills_root = state_file.parent / SKILLS_DIR_NAME
        installed_skills = [
            unit for unit in installed_units if unit["section"] == "skills"
        ]
        skill_entries: list[dict[str, Any]] = []
        if installed_skills:
            skills_root.mkdir(parents=True, exist_ok=True, mode=0o700)
            for unit in installed_skills:
                entry = skill_index_entry(unit)
                entry["path"] = str(
                    skills_root / str(unit["name"]).replace("/", "_") / "SKILL.md"
                )
                skill_entries.append(entry)
            _atomic_write_text(
                skills_root / SKILL_INDEX_FILE,
                json.dumps(
                    {"version": 1, "updated": int(time.time()), "token_budget": SKILL_TOKEN_BUDGET,
                     "skills": skill_entries},
                    indent=2, sort_keys=True, ensure_ascii=False,
                ) + "\n",
            )
        cache_summary = _cache_summary(summaries, cache_key, paths)
        cache_stats = _merge_cache_stats(paths, cache_summary)
        # —— 证据落盘（与 state.json 同目录）：stdout 那行的 payload + 装载现场 ——
        evidence_path = state_file.parent / EVIDENCE_FILE_NAME
        evidence_line_path = state_file.parent / EVIDENCE_LINE_FILE_NAME
        evidence_line_payload = units_evidence_payload(
            selected["name"], summaries, self.origin
        )
        evidence_line = EVIDENCE_MARKER + "=" + json.dumps(
            evidence_line_payload, sort_keys=True
        )
        evidence = self._evidence_doc(
            selected=selected,
            summaries=summaries,
            cache_key=cache_key,
            state_file=state_file,
            warmup=warmup,
            config_snapshot=config_snapshot,
            legacy_copy_removed=legacy_copy_removed,
            evidence_line=evidence_line,
        )
        evidence_ok, evidence_error = _persist_evidence(evidence_path, evidence, emit=emit)
        evidence_line_ok, evidence_line_error = _persist_evidence_line(
            evidence_line_path, evidence_line, emit=emit
        )
        state = {
            "version": 1,
            "profile": selected["name"],
            "default_model": str(selected.get("default_model") or ""),
            "updated": int(time.time()),
            "elapsed_s": int(time.time()) - started,
            "fatal": fatal,
            "warmup": bool(warmup),
            "cache": {**cache_summary, "key_dir": paths["key_dir"],
                      "stats_path": paths["stats"], "runs": cache_stats.get("runs", 1)},
            "skills_index": str(skills_root / SKILL_INDEX_FILE),
            "units": summaries,
            # 证据指针：state.json 自己也能说清 profile 是怎么来的。
            "config_path": str(self.origin.get("path") or ""),
            "config_source": str(self.origin.get("source") or ""),
            "evidence_path": str(evidence_path),
            "evidence_ok": bool(evidence_ok),
            "evidence_line_path": str(evidence_line_path),
            "evidence_line_ok": bool(evidence_line_ok),
        }
        if not evidence_ok:
            state["evidence_error"] = evidence_error
        if not evidence_line_ok:
            state["evidence_line_error"] = evidence_line_error
        _atomic_write_text(state_file, json.dumps(state, indent=2, sort_keys=True) + "\n")
        emit(evidence_line)
        emit(CACHE_EVIDENCE_MARKER + " " + json.dumps(cache_summary, sort_keys=True))
        if warmup:
            emit(WARMUP_EVIDENCE_MARKER + " " + json.dumps(
                {"profile": selected["name"], "units": len(summaries),
                 "cache": cache_summary, "npm_cache": paths["npm"]}, sort_keys=True
            ))
        emit("__EXECUTOR_PROFILE__ " + selected["name"])
        emit("__EXECUTOR_MODEL__ " + state["default_model"])
        return {
            "profile": selected["name"],
            "default_model": state["default_model"],
            "fatal": fatal,
            "units": summaries,
            "by_section": by_section,
            "state_path": str(state_file),
            "cache": {**cache_summary, "key_dir": paths["key_dir"], "stats_path": paths["stats"]},
            "skills_index": state["skills_index"],
            "warmup": bool(warmup),
            "config_path": state["config_path"],
            "config_source": state["config_source"],
            "evidence_path": str(evidence_path),
            "evidence_ok": bool(evidence_ok),
            "evidence_line_path": str(evidence_line_path),
            "evidence_line_ok": bool(evidence_line_ok),
            "evidence_line_error": evidence_line_error,
        }

    def _evidence_doc(
        self,
        *,
        selected: dict[str, Any],
        summaries: list[dict[str, Any]],
        cache_key: str,
        state_file: Path,
        warmup: bool,
        config_snapshot: Path,
        legacy_copy_removed: bool,
        evidence_line: str = "",
    ) -> dict[str, Any]:
        """证据文档：stdout ``__EXECUTOR_UNITS__`` 的 payload + 现场元数据。

        复验要求（4883 → 本 lane）：新租约事后必须能核到单元清单、**配置实际读取
        路径**、profile、时间戳，而不必回去翻 bootstrap stdout。因此这里同时写：

        * ``config_path`` / ``config_source``：控制面 resolve 到的真读取源（
          ``image`` / ``config-dir`` / ``env``，回退时是镜像配置）；
        * ``manifests``：每个清单的真实来源（``embedded`` 随 bootstrap 下发 /
          ``file`` 本地路径），说明租约并不读 state 目录里的任何配置副本；
        * ``config_sha256``：配置内容指纹——profile 语义可被独立复算。
        """
        seen: set[str] = set()
        manifests: list[dict[str, str]] = []
        for item in self.read_paths:
            key = str(item.get("key") or "")
            if not key or key in seen:
                continue
            seen.add(key)
            manifests.append({
                "key": key,
                "via": str(item.get("via") or ""),
                "path": str(item.get("path") or ""),
            })
        now = int(time.time())
        return {
            "version": EVIDENCE_VERSION,
            "marker": EVIDENCE_MARKER,
            "profile": selected["name"],
            "default_profile": str(self.config.get("default_profile") or ""),
            "default_model": str(selected.get("default_model") or ""),
            "config_path": str(self.origin.get("path") or ""),
            "config_source": str(self.origin.get("source") or ""),
            "config_sha256": self.config_sha256,
            "config_origin": dict(self.origin),
            "config_dir": str(self.config_dir),
            # 快照是旁路产物，**不是**读取源：审计别再从它推断配置。
            "config_snapshot": str(config_snapshot),
            "config_snapshot_is_read_source": False,
            "evidence_line": evidence_line,
            "evidence_line_path": str(state_file.parent / EVIDENCE_LINE_FILE_NAME),
            "legacy_config_copy_removed": bool(legacy_copy_removed),
            "state_path": str(state_file),
            "cache_key": cache_key,
            "manifests": manifests,
            "units": summaries,
            "unit_count": len(summaries),
            "warmup": bool(warmup),
            "ts": now,
            "ts_iso": _iso_utc(now),
        }

    def warmup(
        self,
        *,
        installers: dict[str, Callable[[dict[str, Any], dict[str, Any]], Any]] | None = None,
        facts: dict[str, Any] | None = None,
        state_path: str | Path | None = None,
        emit: Callable[[str], None] = print,
        profile: str = "",
        skip_sections: tuple[str, ...] = (),
    ) -> dict[str, Any]:
        """预热：预装 warm-up profile（默认即默认 profile）的单元，供调度侧以后调用。

        不启 bridge、不改调度器；只把包与 marker 先铺好，随后真实租约再跑一次
        就是 store_hit / local_hit。目标 profile 优先用参数，其次 ``warmup.profiles``
        第一项，最后退回 ``default_profile``。
        """
        warm = self.config.get("warmup") or {}
        targets = list(warm.get("profiles") or [])
        target = str(profile or (targets[0] if targets else self.config.get("default_profile") or ""))
        return self.install(
            target,
            installers=installers,
            facts=facts,
            state_path=state_path,
            skip_sections=skip_sections,
            emit=emit,
            warmup=True,
        )


def main(argv: list[str] | None = None) -> int:
    """控制面离线自检：打印默认/指定 profile 的单元清单，不执行任何安装。"""
    import argparse

    parser = argparse.ArgumentParser(description="executor loader 清单自检")
    parser.add_argument("--config", default="")
    parser.add_argument("--profile", default="")
    parser.add_argument("--manifest-root", default="")
    parser.add_argument(
        "--overlay-root",
        default="",
        help="运行时 overlay 目录（同相对路径覆盖 --manifest-root，新路径即新增单元）",
    )
    args = parser.parse_args(argv)
    here = Path(__file__).resolve().parent.parent
    config_path = Path(args.config or here / DEFAULT_CONFIG_NAME)
    text = config_path.read_text(encoding="utf-8")
    loader = ExecutorLoader(
        text,
        config_dir=config_path.parent,
        manifests=collect_manifest_files(
            text, config_dir=config_path.parent,
            manifest_root=args.manifest_root or here / "harness" / "executor" / "manifests",
            overlay_root=args.overlay_root,
        ),
        overlay_dir=args.overlay_root,
    )
    selected = loader.select(args.profile)
    rows = loader.resolve(selected)
    print(json.dumps({
        "profile": selected["name"],
        "default_model": selected.get("default_model", ""),
        "units": [{"name": u.get("name"), "kind": u.get("kind"), "installer": u.get("installer")}
                  for u in rows],
    }, indent=2, sort_keys=True, ensure_ascii=False))
    return 0


# 嵌入 bootstrap 时 __name__ 也是 "__main__"，用哨兵避免误跑离线自检 CLI。
if __name__ == "__main__" and not globals().get("EXECUTOR_EMBEDDED"):
    raise SystemExit(main())
