# Executor 文档租约可见性：交付报告（EXECUTOR-DOCS-VIS-0548-DONE）

- 分支：`fix/executor-docs-visibility-20261216`
- 基线：`bridge beta=5743d03`（本次 clone 的 `HEAD`；实施期间远端 beta 已前进到 `8963576`，见“后续 keeper 配合项”）
- lane_id：`lane-execdocs0548`
- 租约：`45b9f86ddc6c`（`/work` overlay，可用 106G）
- 隔离目录：`/work/execdocs0548-68VUxhO5`
- 会话目录：`/tmp/lane-execdocs0548`
- marker：`EXECUTOR-DOCS-VIS-0548-DONE`

## 1. 结论

`executor-*.md` 在租约不可见的根因是**投送边界**：这些 PLAN 执行路径文档只在
Muse workspace，租约上的 lane 只能读 clone 出来的仓库或 bootstrap 显式 staging
的文件。仓库原本没有 `docs/executor-guides/`，也没有 doc-sync / staging-doc
机制；`colab-lab` 的 `harness/staging_bundle.py` 只下发 `okx_hygiene.py`。

本分支交付最小可落地通道：

1. 在 bridge 仓建立 `docs/executor-guides/`，随仓库 clone 即可见；
2. 新增 `internal/docbundle` + `bridge docs bundle`，把该目录打成带
   `manifest.json` 的确定性 staging payload（只收常规 Markdown，逻辑路径为仓库
   相对路径，逐文件 sha256），供 keeper 接入租约 bootstrap；
3. 提供模板、示例和说明，明确**不搬运 Muse 私有内容**，只建通道与模板。

## 2. 选型理由

审计过的候选与取舍：

| 候选 | 结论 |
| --- | --- |
| bridge `docs/executor-guides/` + 示例/模板 | **采用**。lane 能 clone 就能直接 `cat`，零额外运行时依赖；最直接消除可见性缺口。 |
| `bridge docs bundle` + `manifest.json` | **采用**。给新租约/bootstrap 一个可校验的 staging 形状，避免 manifest 与内容漂移；无需改控制面或 `colab-lab` 即可交付。 |
| `colab-lab` `staging_bundle.py` 直接改 | 本次不做。它在另一个仓库，现有测试硬断言只收集 `okx_hygiene.py`；需要 keeper 侧另开分支并同步更新 `colab_templates._STAGING_BUNDLE_TEMPLATE` 自检。 |
| `internal/archive` workspace manifest / `acp-remote` presync | 不选。解决的是整个 workspace 同步/冲突，不是文档投送；会把任务扩大成会话同步改造。 |
| `internal/artifact` / `internal/skills` manifest | 不选。工件/skill 安装模型面向可执行产物与配置重建，文档没有安装生命周期，复用会引入不必要的状态。 |
| Muse 文档自动抓取 | 不做。违反“只建通道和模板，不搬运 Muse 私有内容”的边界，也没有可用的私有读取接口。 |

## 3. 改动

- `docs/executor-guides/README.md`：通道边界、目录约定、写作规则、租约读取方式、
  bundle 形状、keeper 接入建议。
- `docs/executor-guides/execution-path-template.md`：可复制的执行路径模板，包含
  Gate0 正面核验、隔离目录、步骤、验收、失败上报与交接。
- `docs/executor-guides/executor-docs-on-lease.md`：示例指南，演示在租约上直接
  读仓库文档与生成/校验 staging bundle。
- `internal/docbundle/docbundle.go`：`Build` / `WriteDir` / `Manifest.Validate`。
  只收常规 `.md`；跳过隐藏文件、符号链接、非 Markdown；限制单文件 1 MiB、最多
  128 个文件、总大小 8 MiB；排序固定；hash 覆盖排序后的 logicalPath/sha256/size。
  `WriteDir` 复制时逐文件复验 sha256，源文件在扫描后变化会硬失败。
- `internal/docbundle/docbundle_test.go`：覆盖过滤、排序、确定性 hash、内容变化、
  `WriteDir` 可读性/无绝对路径、源漂移失败、非法前缀/空目录，以及仓内
  `docs/executor-guides` 回归锚点。
- `cmd/bridge/docs.go` + `cmd/bridge/docs_test.go`：新增子命令
  `bridge docs bundle [-dir DIR] [-out DIR] [-prefix PATH] [-json]`。
- `cmd/bridge/main.go`：分发 `docs` 子命令并更新 usage。
- `README.md`：目录表补充 `internal/docbundle` 与 `docs/executor-guides`。

## 4. 验证

### 4.1 Gate0（正面核验落点）

```text
hostname=45b9f86ddc6c
/work exists; overlay 108G, avail 106G
/work/.executor/state.json: evidence_ok=True, profile=default, units=pi:ok,pi-acp-pkg:ok
bridge cred doctor -capability-only: credential plane ready=true
git remote beta (clone time)=5743d0325a6fce5bff6d6edd5fddf7b0538687bb
```

隔离目录 `/work/execdocs0548-68VUxhO5/repo` 通过 capability broker / `cred-git-helper`
clone，未匿名克隆私仓；会话目录 `/tmp/lane-execdocs0548`；可用磁盘 >20G。

### 4.2 测试

```text
go test -count=1 ./internal/docbundle
ok  github.com/stickland1101/bridge/internal/docbundle

go test -count=1 ./cmd/bridge -run TestCmdDocsBundle -v
--- PASS: TestCmdDocsBundleWritesManifestAndReadableDocs

go test -count=1 ./...
# 所有包 PASS（含 cmd/bridge、cmd/acp-remote、internal/docbundle 等），退出码 0

go vet ./internal/docbundle ./cmd/bridge
# 无输出，退出码 0
```

### 4.3 可复现的 bundle 清单与租约侧可读证据

构建当前仓库的二进制并生成 staging：

```bash
go build -o /tmp/lane-execdocs0548/bridge-docs ./cmd/bridge
/tmp/lane-execdocs0548/bridge-docs docs bundle \
  -dir docs/executor-guides \
  -out /tmp/lane-execdocs0548/executor-docs-stage \
  -json > /tmp/lane-execdocs0548/evidence/manifest.json
```

实测输出（manifest 与 stage 文件逐一复算 sha256/size 一致）：

```text
version 1
prefix docs/executor-guides
files 3
path docs/executor-guides/README.md
path docs/executor-guides/execution-path-template.md
path docs/executor-guides/executor-docs-on-lease.md
hash 096db4b77f1c8b948eff88fe26c872a8791d1a56bde764a0efba43cb80389ecf
readme_first_line # Executor 执行路径指南（租约可见文档）
manifest_readable True
```

租约侧可读（`cat` 成功，非空）：

```bash
head -5 /tmp/lane-execdocs0548/executor-docs-stage/docs/executor-guides/README.md
# # Executor 执行路径指南（租约可见文档）
# ...
```

`manifest.json` 只含 `logicalPath`、`sha256`、`size` 与整体 `hash`，不含宿主机
绝对路径或文件内容；源文件漂移由 `WriteDir` 复验拦截（单测
`TestWriteDirDetectsSourceDrift`）。

## 5. 后续 keeper 配合项

1. **把 docs bundle 接入租约 bootstrap**：在 `colab-lab` 的
   `harness/staging_bundle.py` / `colab_templates._STAGING_BUNDLE_TEMPLATE` 侧
   另开分支，调用 `bridge docs bundle -dir docs/executor-guides -out <stage>` 后
   把 `<stage>` 压入 staging（或复用现有 base64+sha256 自检把 3 个 `.md` 和
   `manifest.json` 下发到 `/work/.colab-lab/` 的固定目录）。同步更新
   `tests/test_lease_staging_bundle_20261215.py:169` 的“只收 okx_hygiene”断言。
2. **任务书收敛**：新任务书可改为指向 `docs/executor-guides/` 的路径和版本，
   不再内嵌完整 recap；Muse 私有任务书仍由 keeper 按需提供，不进本目录。
3. **基线同步**：本次 fix 分支基于任务指定的 `5743d03`；实施期间远端 beta 已到
   `8963576`。合入前由 keeper 按常规 rebase/merge 并重跑测试。
4. **新租约工具面回归**：见“新问题 1”，建议 keeper 在迁移/恢复路径复核 MCP
   tunnel wrapper 与 secret 是否真的落到新租约，避免 lane 在恢复会话里丢
   `lane_notify`。

## 6. 新问题

1. **迁移后本会话的 `lane_notify` MCP 工具不可用（已发现，未能通过工具上报）**：
   当前租约 `/tmp/.pi/mcp.json` 仍指向 `/usr/local/bin/codeg-mcp`，但该 wrapper
   不存在；`/tmp/.bridge-mcp.secret`、`/tmp/.bridge-mcp.url` 也不存在，因此
   `lane_notify` 工具未暴露给本次恢复会话。已尝试检查 MCP 通道，未找到可用的
   控制面写入路径；本报告 + 分支推送作为降级通知。请 keeper 重新执行 MCP
   tunnel prepare / 安装 wrapper 与 secret，并检查 `acp-remote` 迁移恢复分支的
   就绪门。**该问题与本分支文档通道独立，不影响 `bridge docs bundle`。**
2. **租约 `/tmp` 发现明文凭据临时文件（未读取内容、未复制）**：
   `/tmp/tmp.3kdlqP01OV`（0600，mtime 2026-12-15 21:59）含 GitHub PAT 形态内容。
   未改动该文件；建议 keeper 核查 `cred-git-helper`/相关临时文件的清理生命周期，
   并视情况轮换该凭据。

## 7. 回滚

本分支未合入、未部署；不合入即无影响。合入后如需回滚，回退对应 merge 提交即可，
`docs/executor-guides/` 与 `bridge docs` 子命令彼此独立。
