# OA-STRIP-EXPLAINERS-20261214 — 移除界面说明性文字

分支 `fix/one-agent-strip-explainers-20261214`，基线 `origin/beta` = `666b198`
（`666b198c2d2197ab50b5240587656652a3708f05`）。
按用户 2026-12-14 令：只留简洁、开箱即用的界面；面板 / 设置 / 空状态 / 横幅里的
解释段落删掉或收敛为一句短标签，必须的填空提示用 placeholder。不删功能入口。

## 0. Gate0 / 环境

- hostname `a377c08ac09f` ≠ 控制面 `hcss-ecs-47d5`。
- `/work` 存在；克隆前可用 88G（>20G）。
- 隔离 clone：`/work/one-agent-strip-explainers-20261214`；临时目录
  `/tmp/lane-oa-strip-explainers/`。
- 克隆用 staged 凭据
  `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials'`，
  未匿名克隆。
- 基线优先 `origin/beta`（存在）；只推本分支，未合入 beta/main，未删分支。

## 1. 改动清单（只删/收敛文字，不动功能与逻辑）

| 位置 | 之前 | 之后 |
|---|---|---|
| `src/app/wave3-app.tsx` 设置 · 开发者模式 | 段落「会话 ID、会话树与调试面板只在这里露出。」 | 删除（标题 + 开关 + 已开启/已关闭 承担结构） |
| `src/app/wave3-app.tsx` 网关 / API key 字段 | 两条长 tooltip（价格、vault 口令说明） | 删除；提示只留 input placeholder |
| `src/app/wave3-app.tsx` 用户行 | tooltip「仅本机展示，无通知服务」 | 删除，保留「本机」 |
| `src/app/wave3-app.tsx` 内联审批 | 「未作决定前工具不会执行。」 | 删除（标题 + 批准/拒绝已清楚） |
| `src/ui/GlobalSearch.tsx` | 段落「输入关键词后搜索本机会话的标题与消息内容。」 | 删除；placeholder 承担提示 |
| `src/ui/GlobalSearch.tsx` 无结果 | 「无匹配：本机会话里没有包含“x”的标题或消息。」 | 「无匹配：“x”」 |
| `src/ui/CronPanel.tsx` | 「关闭标签页即停止；重新打开后每个计划最多补跑一次。」+ 段落「60 秒轮询仅在本页存活时生效。」 | 一行标签「关闭标签页即停止 · 最多补跑一次。」，轮询段落删除 |
| `src/ui/TaskPanel.tsx` 只读横幅 | 横幅 + `<details>详情</details>` 第二段解释 | 只留一行「只读：另一标签页占用写锁。」 |
| `src/ui/McpServerConfig.tsx` | 6 行长说明（stdio / Worker 代理 / 鉴权存储） | 「仅 Streamable HTTP」；标签「鉴权头名称（可选）」「鉴权头值」 |
| `src/ui/McpToolsPanel.tsx` 空状态 | 「暂无 MCP 工具，写操作默认拒绝。」 | 「暂无 MCP 工具。」 |
| `src/ui/SnapshotStoragePanel.tsx` | 密钥策略、加密/锁定/后端标签均为整句解释 | 收敛为短标签（`OA_SECRET_SOURCE · 密钥明文不读入面板`、`未加密（明文 KV）`、`AES-GCM 信封`、`未声明`、`锁定：不读取密文信封` 等）；unavailable/locked/error 说明句去掉后半段解释 |
| `src/ui/Approval.tsx` | 「auto（按路径模式自动放行）」 | 「auto（按路径放行）」 |
| `src/ui/SessionTree.tsx` | 两个长 tooltip（分支语义解释） | 「跳转到此条目」/「在此 fork 新分支」 |

保留并核对过（属于状态/错误人话短句，不是说明书）：
空状态一句提示 + 示例（`描述你要做的事，one-agent 会自己规划并执行。` + 示例按钮）、
「还没有会话。」、「未配置网关地址和 API key」、「已保存/已就绪」、
只读横幅一行、错误 toast 与 `credential-guide` 的单句文案。

## 2. 金库范围（让路，未碰）

- `fix/one-agent-remove-vault-20261214` 在 `origin` 上不存在
  （`git ls-remote` 无该 ref），因此本分支不等待、不改金库逻辑，也不改
  `src/ui/VaultUnlockPanel.tsx` 与侧栏金库文案。
- 因此**金库相关解释文字仍保留**，交该分支处理：
  - 侧栏 `本机密钥（…）` 面板里的「发送消息前需要先解锁。」、
    「口令只在本页内存中，刷新或关闭即丢失，丢失不可恢复。」；
  - 发送区原因行「先解锁金库后再发送」。
  本分支对 `VaultUnlockPanel`、`execution/vault-*`、`host-credentials` 等零改动；
  若与该分支冲突，以金库分支为准。

## 3. 回测

### 3.1 类型与构建

- `npx tsc -p tsconfig.app.json` → 0 error（`TYPECHECK_OK`）。
- `npm run build:wave3` → `✓ built`，产物入口 `public/assets/wave3-app-t4wJAYsb.js`。
  `public/assets` 下构建产物未提交（仓库惯例：仅源码/测试/报告进提交）。

### 3.2 单元/静态契约（node:test，本仓库既有 runner）

| runner | 结果 |
|---|---|
| `tests/run_oa_panel_simplify_20261214.sh` | 14/14 pass（含新增 OA-STRIP-EXPLAINERS 静态守卫） |
| `tests/run_oa_wave2_p10_backtest.sh` | 20/20 pass（CronPanel 文案断言已同步为短标签） |
| `tests/global_search.test.ts` + `tests/oa_s3_vault_panel.test.tsx`（tsc 编译后 node --test） | 24/24 pass |

测试同步说明：
- `oa_panel_simplify_20261214.test.tsx` 原断言「解释文字以 tooltip 形式保留」已按
  本次用户令改为「解释文字彻底移除、提示只留 placeholder」，并新增对
  TaskPanel/CronPanel/GlobalSearch/MCP/Snapshot/Approval 源码的静态守卫；
- `oa_s3_vault_panel.test.tsx` 跟进收敛后的短标签（`未加密（明文 KV）`、
  `OA_SECRET_SOURCE`）；
- `global_search.test.ts` 改为断言 placeholder 存在、解释段落不存在；
- `oa_wave2_p10_backtest.test.ts` 的 closing-page 文案断言同步为
  `关闭标签页即停止 · 最多补跑一次`，并反向断言轮询段落已删。

### 3.3 真机浏览器（Chromium 1259 / Playwright，本地 build 产物）

服务方式：`public/` 静态服务 + `scripts` 同款入口改写指向
`wave3-app-t4wJAYsb.js`（`/tmp/lane-oa-strip-explainers/verify/serve.mjs`）。

两种视口：桌面 1440×900、窄屏 540×812。逐屏截图 + 逐屏可见文本 dump：

| 屏 | 桌面 | 窄屏 |
|---|---|---|
| 空状态（未配置） | `desktop-empty.png` | `narrow-empty.png` |
| 空状态（UI 内初始化金库并保存网关/key 后就绪） | `desktop-empty-ready.png` | `narrow-empty-ready.png` |
| 设置面板（右栏） | `desktop-settings.png` | `narrow-settings.png` |
| 设置 + 开发者模式（全部高级面板） | `desktop-settings-dev.png` | `narrow-settings-dev.png` |
| 全局搜索 | `desktop-search.png` | `narrow-search.png` |
| 会话（真实 transcript） | `desktop-session.png` / `desktop-session-ready.png` | `narrow-session.png` / `narrow-session-ready.png` |
| 侧栏抽屉 | — | `narrow-drawer.png` |

每张截图对应同名 `.txt` 可见文本 dump（evidence/ 目录），用于逐字核对无说明段落。

自动化核对（`check.mjs`，`check.json`）：**278/278 项通过**，0 失败。检查内容：

1. 20 条已删文案在黑名单中，桌面/窄屏 × 空状态/设置/开发者面板/搜索（含无结果）/
   会话：全部 `not present`；
2. 入口齐全：新建任务、右栏设置、全局搜索、主题切换、composer、模型选择、
   侧栏收起/移动端汉堡，两种视口均存在；
3. 开发者模式面板仍在（生成、任务账本、审批、改动预览、定时任务、MCP、
   快照与存储、终端），只删文字、未删入口；
4. 无结果态仍是短标签「无匹配：“x”」。

关键可见文本（桌面空状态就绪，`desktop-empty-ready.txt` 节选）：

```
p.oa-empty-hint | 描述你要做的事，one-agent 会自己规划并执行。
button.oa-empty-example | 读一下这个仓库的构建脚本，告诉我它是怎么打包的。
```

设置面板（`desktop-settings.txt` 节选）已无解释段落，只剩字段标签与状态：

```
label.oa-field | 网关地址
label.oa-field | API key
p.oa-panel-note | 未配置网关地址和 API key
```

### 基线漂移（记录，不追平）

- 克隆时 `origin/beta = 666b198`；本 lane 运行期间 beta 被其他 lane 前进到
  `47496a8`（合入 error-plain / vault-actions）。`666b198` 仍是当前 beta 的祖先，
  本分支未 rebase、未合并 beta（按令只推本分支）。合入时由集成方决定顺序。

## 4. 结论

- 界面说明性文字已按要求清扫；空状态 = 一句提示 + 示例；错误提示仍是人话短句；
  入口与层级（标题/分组/留白）未变。
- 金库相关文案按令让路，未在本分支处理（该远端分支不存在，已注明）。
- 分支只含本次 UI 文案与对应用例改动，未合入 beta/main。

**分支 head**：以 `git ls-remote origin refs/heads/fix/one-agent-strip-explainers-20261214`
为准（本报告与源码在同一分支提交；`ls-remote` 指向包含本报告的提交）。

OA-STRIP-EXPLAINERS-20261214-DONE
