---
name: executor-probe
description: 读取 /work/.executor/state.json 并用 __EXECUTOR_UNITS__ 证据行核对执行端二次装载结果。
metadata:
  version: "1"
  source: agent-skills
  dependencies: ""
  enabled_when: explicit
  health_check: "file: SKILL.md"
  installer: unavailable
  bootstrap_fatal: false
---

# Executor probe

按 Agent Skills 规范提供的标准 `SKILL.md`，Phase 1 只验证解析与清单位置。

使用方式：

1. 在租约上执行 `cat /work/.executor/state.json`；
2. 核对 `__EXECUTOR_UNITS__` 证据行里的 `profile` 与每个单元的 `status`；
3. `degraded` 表示单单元降级，`bootstrap_fatal` 为 true 的单元失败才会阻断租约。

本 skill 不包含任何凭据；Phase 1 不安装 skill 到 agent 目录。
