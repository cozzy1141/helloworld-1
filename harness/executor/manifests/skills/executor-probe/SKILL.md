---
name: executor-probe
description: 读取 /work/.executor/state.json 与 __EXECUTOR_UNITS__ / __EXECUTOR_CACHE__ 证据行，核对执行端二次装载结果、缓存命中与单元状态。Use when 需要排查租约上到底装了哪些 agent/mcp/skill 单元。
metadata:
  version: "1"
  source: agent-skills
  dependencies: ""
  enabled_when: explicit
  health_check: "file: SKILL.md"
  installer: skill
  bootstrap_fatal: false
---

# Executor probe

按 Agent Skills 规范提供的标准 `SKILL.md`，Phase 5 起由 loader 的 `skill`
installer 原样落盘（不改写 frontmatter，也不生成第二套格式）。

三级渐进披露：

1. 启动只读 `/work/.executor/skills/index.json`（每项 name + 约 100 token 描述）；
2. 需要时读本文件全文（本文件就是被按需加载的那份）；
3. 附件（如有）按 skill 目录相对路径读取。

使用方式：

1. 在租约上执行 `cat /work/.executor/state.json`；
2. 核对 `__EXECUTOR_UNITS__` 证据行里的 `profile` 与每个单元的 `status`；
3. 核对 `__EXECUTOR_CACHE__` 里的 `store_hit` / `local_hit` / `miss` 与 `hit_rate`；
4. `degraded` 表示单单元降级，`bootstrap_fatal` 为 true 的单元失败才会阻断租约。

本 skill 不包含任何凭据。
