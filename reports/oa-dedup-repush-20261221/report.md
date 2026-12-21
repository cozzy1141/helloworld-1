# one-agent 重复簇快速重盘点（OA-DEDUP-REPUSH，2026-12-21）

- marker：`OA-DEDUP-REPUSH-DONE`
- 本分支：`fix/oa-dedup-repush-20261221`（从 `beta` @ `44c3966` 切出，只新增本文件）
- 会话目录：`/tmp/lane-oa-dedup-1518/`
- 隔离 clone：`/work/oa-dedup-repush-1518`
- 前序：7469 oa-dedup 已结算 @ `f2c6632`；7485 merge-oa-F 核 `report/oa-dedup-20261221` 远端不存在、未合并
- 本 lane 不合并 beta/main、不部署、不重推原报告支；纯报告，无运行时模块改动。

## 0. Gate0

Gate0 **PASS**：

- `hostname` = `3bc6c6226772`，不是控制面 `hcss-ecs-47d5`。12 位 hex 本身不证明沙箱，因此正面核 `/work`。
- `/work` 真实存在（`bridge`、`colab-lab`、`one-agent` 等工作区）；`df -h /work` 可用 106G。
- `git config --global --get-regexp 'url\..*insteadof'` 已有 GitHub→broker rewrite：
  `url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/`
- 隔离 clone 成功（rc=0），`origin/beta` = `44c396672b52284ef895e53010c65dbc54bfbcc2`。全程未直连 github.com，未读取/记录任何凭据值。

## 1. 两行可达性检查（决定「重推」还是「重盘点」）

```console
$ git ls-remote origin 'refs/heads/report/oa-dedup-*' 'refs/heads/merge-oa-F*'
（无输出）
lsremote_rc=0
$ git cat-file -t f2c6632
fatal: Not a valid object name f2c6632
catfile_rc=128
```

- 第一行：远端不存在 `report/oa-dedup-20261221`，也不存在 `merge-oa-F*` 分支。
- 第二行：隔离 clone 已含全部远端 ref，`f2c6632` 仍不是有效对象 → 从任何远端 ref 都不可达。
- 结论：**不可达，无法重推原报告支** → 按任务走「基于现 beta 快速重盘点」并推本分支。

## 2. 盘点方法与范围

范围限定四类：会话（`src/session`、`src/app/sessionStore.ts`、`session-history*.ts`）、模型（`src/providers`）、UI 辅助（`src/ui`、`src/app/error-plain.ts`、`dev-mode.ts`、`ui-prefs.ts`）、存储（`src/execution/idb-adapter.ts`、`snapshot-storage-async.ts`、`src/vfs`）。

真跑命令（节选，均在隔离 clone 根目录、rc=0）：

```console
$ rg -o --no-filename 'function\s+([A-Za-z_$][A-Za-z0-9_$]*)' -r '$1' <四类目录> | sort | uniq -c | sort -rn
# 去除只出现 1 次的项后，人工核对同名项；并用 6/8 行归一化窗口检测跨文件相同代码块
$ python3 - <<'PY'
# 对每类文件：去空白归一化，滑窗 W=6/8，收集跨文件完全相同的窗口，过滤空行/括号行
PY
```

判定口径：**exact**=除改名外逐字相同；**near**=语义相同/实现不同；**intentional**=同名但职责不同，不作为去重目标。

## 3. 重复簇清单

| ID | 类别 | 重复点 | 证据（file:line） | 判定 | 风险 | 建议 |
|---|---|---|---|---|---|---|
| C1 | 存储（跨 会话/模型/UI） | `browserStorage()` localStorage 探测 | `src/app/sessionStore.ts:66`、`src/app/dev-mode.ts:23`、`src/app/error-plain.ts:67`、`src/providers/settings.ts:110` | exact（4 份；sessionStore 另加 probe 校验） | 中：私有模式/SSR 行为靠各自 try/catch，契约易漂移 | 抽 `src/platform/browserStorage.ts`（可注入、统一 probe 契约），四处复用 |
| C2 | 会话 | JSONL 首行 typeless header 解析循环 | `src/session/manager.ts:122`（`firstTypelessHeaderLine`）、`src/app/session-history-wiring.ts:121`（`jsonlHeader`） | near（同逻辑，已语义漂移：前者拒数组，后者不拒） | 中：两处解析规则不一致，header 判定可能分叉 | 在 session 模块导出单一 `firstJsonlHeaderLine`，两处接线 |
| C3 | 会话 | `newId(prefix)` | `src/session/manager.ts:64`、`src/compaction/entries.ts:134` | exact（逐字相同） | 低：id 生成策略两处维护 | 抽公共 id helper，复用 |
| C4 | 会话/UI | `textOfContent(content)` | `src/session/manager.ts:70`、`src/ui/SessionTree.tsx:66` | near（语义相同、实现不同：循环 vs filter/map） | 低-中：文本提取规则两套 | 抽 `contentText()` 单实现；注意与 §4 的同名函数区分 |
| C5 | 存储（执行契约） | 能力契约常量/类型：`HOST_BRIDGE_CONTRACT_VERSION`、`HOST_CAPABILITIES`、`HostCapability`、reason code 联合 | `src/execution/capability-snapshot.ts:17,22,37` 与 `src/execution/host-bridge.ts:17,21,35` | exact（注释已自认「copied verbatim」，因分支未合并） | 高：单真相源违规，新增能力需改两处，漏改即契约漂移 | capability-snapshot 直接 import host-bridge（两者均为纯模块，无运行时依赖） |
| C6 | UI 辅助 | 面板样式对象：`root`、`muted`（`header` 近似） | `root` 相同：`src/ui/McpToolsPanel.tsx:272`、`src/ui/DiffPreview.tsx:370`、`src/ui/Approval.tsx:404`、`src/ui/SessionTree.tsx:251`；`muted` 相同：`McpToolsPanel.tsx:275`、`Approval.tsx:407`、`Terminal.tsx:262`、`SessionTree.tsx:254`；warning 状态条：`CronPanel.tsx:64`、`TaskPanel.tsx:86` | exact（样式字面量） | 低：主题变量一改要改多处 | 抽 `src/ui/panelStyles.ts`（root/header/muted/statusBanner） |
| C7 | 存储（VFS） | `Uint8Array` 拼接 | `src/vfs/adapters.ts:248`（`concat`）、`src/vfs/opfs.ts:792`（`concatBytes`） | exact（仅函数名不同） | 低：工具函数两份 | 抽 vfs 公共字节工具 |
| C8 | UI 辅助/工具 | `errorMessage(error)` | `src/execution/idb-adapter.ts:107`、`src/tools/mcpResources.ts:107` | exact（2 份） | 低 | 并入公共 unknown→string 工具 |
| C9 | 存储 | IndexedDB `open` + `onupgradeneeded/onsuccess` 样板 | `src/ui/Composer.tsx:61`（独立 DB `one-agent-composer`）与 `src/execution/idb-adapter.ts:146` | near（不同 DB/不同错误模型） | 低：两套 IDB 打开路径 | 观察项：若 idb-adapter 稳定，可让 Composer 复用其 KV 接口；本 lane 不强制 |

## 4. 假阳性 / 不重复（避免误伤）

- `contentToText`（`src/compaction/shouldCompact.ts`、`src/tools/mcpTools.ts`、`src/tools/mcpResources.ts`）：同名但参数类型与职责不同（token 估算 / MCP 结果 / 资源内容），**intentional，不合并**。
- `isRecord`（`src/execution/capability-snapshot.ts:122` vs `src/app/session-history.ts:192`）：后者是 `HistoryRecord` 领域校验器，不是通用 record 判断，**不合并**。
- 模型（`src/providers`）：6 行窗口检测 **0** 个跨文件相同块；未发现需要立刻处理的重复簇（模型键解析分散在 `catalog.ts`/`composerModels.ts`/`metering.ts`，属职责分工，非复制）。
- `sort((a,b)=>a.path.localeCompare(b.path))` 一类单行模式不计入重复簇。

## 5. 冒烟说明

**纯报告：未改任何运行时模块，因此无模块冒烟。** 本报告的证据全部来自真跑的静态盘点命令（§2，rc=0）与两行远端检查（§1，rc 原文如上）。未做运行时验证的地方标 **UNKNOWN**，不当作 PASS。

## 6. PLAN（欠账）

按优先级入账，后续 lane 可逐条领取：

1. **P1 · C5**：`capability-snapshot` 改 import `host-bridge` 的契约常量/类型，消除双份能力表；验收：两文件符号只剩一处定义 + typecheck。
2. **P2 · C2**：统一 JSONL header 解析；验收：header 缺失/数组首行/typed 首行/损坏行四类用例。
3. **P2 · C1**：统一 browser storage probe；验收：localStorage 缺失、抛异常、正常三种注入。
4. **P3 · C4 / C3**：`textOfContent` 与 `newId` 抽公共实现。
5. **P3 · C6**：UI 面板样式 token 收敛。
6. **P3 · C7 / C8**：VFS 字节工具与 `errorMessage` 收敛。
7. **观察 · C9**：Composer 的 IDB 路径是否复用 idb-adapter（不阻塞）。

## 7. 全流程节

- **碰的资源**：`/work/oa-dedup-repush-1518`（隔离 clone，重建）、`/tmp/lane-oa-dedup-1518/`（会话目录，新建；含盘点中间产物）、远端 broker 上的本报告分支。未碰 beta/main、未碰生产、未碰任何凭据。
- **不存在怎么办**：
  - checkout 最初缺失 → 先查 insteadOf（已存在）→ 隔离 clone 验证通过；
  - 会话目录缺失 → `mkdir -p /tmp/lane-oa-dedup-1518`；
  - 网关错误恢复后 workspace 只剩空的 `.bridge-preserve/6a2c3777`（`work.patch`/`untracked.txt` 均 0 字节）→ 先备份到会话目录，再重 clone；磁盘现状为准，未回放空 patch。
- **欠账入 PLAN**：见 §6（C5→C2→C1→其余）。
- **错误分类**：远端分支缺失=NOT_FOUND；`f2c6632` 不可达=UNREACHABLE（非 UNKNOWN，因为完整 clone 含全部 ref）；未做运行时验证=UNKNOWN。
