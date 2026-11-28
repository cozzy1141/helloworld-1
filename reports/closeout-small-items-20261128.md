# C 组收尾报告：closeout-small-items-20261128

协调员：C 组。基线：bridge 远端 main `de2fc63`，colab-lab 远端 main `32358d8`（2026-11-28 19:29 总协调员实测，C 组动手前已复核）。

## C5 — skills 实测清单 + mcpregistry 决策函数 + semver 预发布

- 分支：`closeout-c5-20261128`（自 `de2fc63`）；提交：`6438306`、`c049b56`。
- 实施：C 组协调员直接实施（派发阻塞见 C1+C2 报告“派发阻塞记录”；20:00 前后 Colab load 10.30 > 10.00 准入上限，派发仍全败）。

### 5.1 实测清单（19 Pi / 7 Claude）

- 控制面实测（2026-11-28 19:33 `ls` + SKILL.md 前 8 行 name 字段核对）：Pi 19 项、Claude 7 项；设计文档旧数 18/7 已过时，文档 3 处已修正为 19/7（`~/workspace/a2a-bridge-cross-runtime-design-20261128.md` 第 78/132/216 行，控制面 `/tmp` 副本已同步）。
- 清单文件：`internal/skills/testdata/live-inventory.json`（含生成时间、来源、备注）。
- 测试：`internal/skills/live_inventory_test.go` — `TestLiveGlobalSkillsInventory`：在控制面扫描真实全局目录并逐源比对目录名集合与数量；无全局目录的环境（CI/离线）skip。2026-11-28 晚间在控制面跑通（PASS，含符号链接修复后）。
- 别名钉死：`test-driven-development-copy` 的卡 id 即目录名，Name 是 frontmatter 的 `test-driven-development`（Scan 用 DirName 做 id，frontmatter name 只用于展示）。

### 5.2 符号链接 skill 被漏扫——根因与修复（实测发现）

- 控制面跑 live inventory 测试初版时失败：Pi 只扫出 15、Claude 只扫出 3；缺的 4 项在两源完全相同：`incremental-implementation`、`tdd`、`test-driven-development-copy`、`web-design-guidelines`。
- 根因：这 4 项是符号链接 → `/home/collin/.codeg/skills/<name>`（codeg 的 skill 存放处，软链进 Pi/Claude 全局目录）。`DirEntry.IsDir()` 不跟随链接，Scan 直接跳过；且 `filepath.Walk` 不跟随根目录链接，hash 会是空内容 hash。
- 修复（提交 `c049b56`）：Scan 改用 `os.Stat` 跟随链接判断目录；`scanSkill` 在 hash 前用 `filepath.EvalSymlinks` 解析到真实目录（`Skill.Dir` 仍保留链接路径——安装落点是链接位置；hash 与文件列表来自真实内容）。坏链接（指向不存在）静默跳过，不报错。
- 影响面：此前这 4 个 skill 在注册表、`PendingConfigSync`、重装 manifest 里全部隐身——重装后新运行时会丢 `tdd` 等核心 skill。修后 19/7 全量可见。
- 测试：`TestScanFollowsSymlinkedSkillDirs`（真实目录 + 链接 skill + 坏链接；断言文件数、Dir 保留链接路径、链接 hash 与同内容真实目录一致）。控制面 PASS。
- 未动：链接文件（skill 目录内的符号链接文件）仍跳过；嵌套符号链接子目录仍不 descend——超出本次范围，见遗留。

### 5.3 Registry.Decide 单一决策函数

- 新增 `Registry.Decide(pol *Policy, endpoint, backend, runtime, serverID, toolName string) (bool, error)`（`internal/mcpregistry/registry.go`）：判定顺序 记录存在 → 记录 backend 范围 → 记录 runtime 范围 → `Policy.Allow`（端点存在 → 宿主专属 → 端点 backend/runtime 范围 → 工具白名单）；两边任一更严即拒绝。
- 拒绝返回 `*DeniedError` 带精确原因；新增 `ReasonUnknownTool`（工具不在注册表）。允许返回 `(true, nil)`。pol/r 为 nil 时返回 plain error。
- `Allow`/`Filter` 语义与既有测试不变；Decide 是新增的唯一入口，尚未接入调用方（mcpregistry 本身是纯库，接入待调用方排期——见遗留）。
- 测试：`internal/mcpregistry/decide_test.go` — `TestDecide` 12 个子用例（覆盖每个拒绝分支与 Policy/记录冲突“更严者胜”）、`TestDecideNilInputs`。

### 5.4 CompareVersions 支持 semver 预发布

- `internal/mcpregistry/registry.go`：两个版本号都合法 semver（可选 `v` 前缀、核心恰好三段数字、预发布/build 为点分 `[0-9A-Za-z-]+` 标识符）时按 semver 2.0 比较：核心数值比；正式版 > 任一预发布；预发布标识符数字按数值、字母按 ASCII、数字 < 字母、前缀相等时标识符少的更小；`+build` 忽略。任一非法则退回旧规则（数字点分比较，保留 `"1" < "1.0"` 怪癖，否则字典序）。
- Sync 语义随之：`1.0.0` 替换 `1.0.0-alpha`（Replaced），反向为 Stale。
- 测试：`TestCompareVersionsPrerelease`（semver 官方排序链 alpha < alpha.1 < alpha.beta < beta < beta.2 < beta.11 < rc.1 < 1.0.0、`+build` 忽略、v 前缀、非法 semver 回退）+ `TestSyncPrereleaseReplacement`；既有 11 个用例全部保留且通过。

### 5.5 重装清单确认为扫描生成

- `PendingConfigSync`（`configsync.go:70`）与 `BuildReinstallManifest`（`manifest.go:69`）均由 `reg.FilterBackend(opt.Backend)` 扫描结果生成；非测试代码里无 18/19 写死数量（grep 核实）。

### 测试（离线 + 控制面 live）

- 本地 Go 1.27.4：`go vet ./internal/skills/... ./internal/mcpregistry/...` 全净；`gofmt` 全净；`go test -count=1` 两包全绿。
- 控制面（`/tmp/closeout-c5-20261128` @ `c049b56`）：`TestLiveGlobalSkillsInventory` PASS、`TestScanFollowsSymlinkedSkillDirs` PASS。
- 测试本身踩过的坑（已修正，生产代码未动）：CompareVersions 非法 semver 用例我一开始把 `"1.0.0-x-y-z.-"` 当非法，实测它是合法预发布（标识符 `["x-y-z", "-"]`），应得 -1；非法用例改用 `"1.0.0-alpha..1"`（空标识符）。Decide 用例两次期望错在 `Policy.Allow` 的判定顺序上（宿主专属先于工具白名单、记录 backend 先于端点 runtime），已按实际顺序修正。

### 遗留

- Decide 尚未接入任何调用方（mcpregistry 是纯库）；调用方（a2a-server/预同步等）接入时以 Decide 为唯一入口，不再分开调 Filter+Allow。
- skill 目录内的符号链接文件、嵌套符号链接子目录仍不跟随；如有需要另立项。
- Live 侧：重装 manifest 在 Colab 新租约上的端到端（4 个链接 skill 是否正确落盘）待部署后、租约轮转时验证。
