# OA-VAULT-ACTIONS-20261214 — 金库区双按钮与调试前缀（仅 UX）

- 分支：`fix/one-agent-vault-actions-20261214`
- 基线：`origin/beta` = `origin/main` = `666b198`（clone 后 `git fetch --prune` 复核，未移动；本分支即基于该头）
- 隔离目录：`/work/one-agent-vault-actions-20261214-r3`（未使用共享 `/work/one-agent`）
- 临时文件：`/tmp/lane-oa-vault-actions/`
- 范围：只动金库面板的状态文案与动作显示；**未改**金库加密/解锁/初始化逻辑，未改其他面板，未索要或填写任何真实 key。

## Gate0（前置门，全过）

| 项 | 实测 |
| --- | --- |
| `/work` 存在且可写 | `dir_ok` / `writable` |
| staged 凭据 | `-rw------- root root 128 Dec 14 09:42 /work/gitcred-stage/.git-credentials` |
| 磁盘可用 | `overlay 108G 已用 3.3G 可用 105G (4%)` → >10G |
| 克隆方式 | `git -c credential.helper='store --file=/work/gitcred-stage/.git-credentials' clone https://github.com/stickland1101/one-agent.git …`（无匿名克隆） |

## 线上问题（复现基线描述）

`agent.stickland.top`（部署中 main=beta=`666b198`）金库展开区渲染 `{title}: {statusLine}`，而 `wave3-app.tsx` 未传 `title`，组件默认值是 `vault` → 状态行显示 `vault:已锁定`；同时 未设置态下「解锁」与「首次设置」两按钮并显（`initProbe === "empty"` 只是给「首次设置」加了一行兄弟按钮，没隐藏「解锁」）。

## 改动（2 文件，纯 UI）

`src/ui/VaultUnlockPanel.tsx`

1. 状态行去掉前缀：不再渲染 `${title}: `，只输出人话状态。
2. 状态语义补一格：`locked` 且探测结果为空库时显示「未设置」，否则「已锁定」（`已解锁 · 空闲 N 分钟自动锁定` 保持不变）。
3. 按状态只显一个适用动作：

   | 状态 | 显示 |
   | --- | --- |
   | 未设置（probe = empty） | 仅「首次设置」（展开后变「收起」） |
   | 已设置未解锁（locked / timed-out） | 仅「解锁」（展开后变「收起」） |
   | 已解锁 | 仅「立即锁定」（既有入口，未新增） |
   | 未接入（unavailable） | 无动作按钮（与改动前一致） |

4. 配套收口：空库时不再显示「发送消息前需要先解锁。」这一行，也不再渲染解锁表单（空库没有可校验条目，唯一的有效动作是首次设置）。
5. `title` 默认值 `vault` → `本机密钥`，仅用于无障碍标签 `aria-label="本机密钥：解锁与设置"`（可见文案不再出现 `vault` 字样）。
6. 未新增任何解释性文字；未触碰 `vault-session.ts` / `host-credentials.ts` / `secret-vault.ts` / `wave3-app.tsx`。

`tests/oa_vault_init.test.tsx`（与 I4 契约同步）

- 空库：断言「首次设置」在、「解锁」不在、状态为「未设置」、状态行无 `vault:` 前缀。
- 挂载瞬间状态允许 `已锁定`（probe 未回）或 `未设置`（已回），但都不得带前缀。
- 已设置/已解锁路径的既有断言保持不变（仍 5/5 通过）。

## 回测

### 1. 编译与构建（package.json 为准）

```
$ npm ci --no-audit --no-fund          # 隔离目录内，rc=0（271 packages）
$ npm run typecheck:app                # tsc -p tsconfig.app.json → rc=0
$ npm run build:wave3                  # vite build --config vite.config.ts → rc=0，38.28s
```

构建产物（未入仓，CI 的 `scripts/build-wave3-release.sh` 自行构建并切换入口）：
`public/assets/wave3-app-CippEyGf.js` 6,772,216 B，sha256 前缀 `835a9f0db1d2a519`。

### 2. 定向单元套件（仓库自带 runner，rc 均为 0）

| 套件 | 结果 |
| --- | --- |
| `tests/run_oa_vault_init.sh` | 5/5 pass，0 fail |
| `tests/run_oa_secret_vault_14c2.sh`（`vault_unlock_ui`） | 10/10 pass，0 fail |
| `tests/run_oa_vault_flow_ux_20261214.sh` | 4/4 pass，0 fail |
| `tests/run_oa_ui_residual_20261214.sh` | 4/4 pass，0 fail |

未纳入：`tests/oa_s3_wiring.test.tsx` 没有任何 runner 脚本引用，且该文件对 `AsyncSnapshotStorage` 仍用旧的同步签名实现（`getItem` 返回 `string | null`），在本基线直接 `tsc` 编译即报 TS2416 —— 与本次改动无关（本刀未触碰该测试依赖的任何模块），故不计入。

### 3. 真机浏览器验证（Chromium 160 headless，真实渲染 + 真实点击）

环境：Playwright `chromium-headless-shell 160.0.8195.19`；被测对象 = 上面 `npm run build:wave3` 产物，经本地静态服务器（`evidence/serve.mjs`，与 release 脚本同样的「把 index.html 入口指向新 bundle」方式）提供，路径 `/tmp/lane-oa-vault-actions/verify/`。
脚本 `evidence/verify.mjs`，原始输出 `evidence/results.json`，截图 `evidence/*.png`。

- 桌面 1440×900 与窄屏 540×812 各跑一遍完整状态链。
- 造出「已设置未解锁」用的是**一次性本地浏览器 profile 内的假口令**（`local-verify-passphrase-1`，仅存在于该临时 profile 的 IndexedDB），用完即弃；未接触任何真实 key、未改金库逻辑。

实测（`status` / 可见动作 / 几何）：

| 场景 | 状态行 | 解锁 | 首次设置 | 立即锁定 | 面板在视口内 | 横向溢出 | `vault:` 前缀 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 桌面 / 未设置 | `未设置` | — | ✅ | — | ✅ | 无（scrollW 1440=vw） | 无 |
| 桌面 / 已解锁 | `已解锁 · 空闲 15 分钟自动锁定` | — | — | ✅ | ✅ | 无 | 无 |
| 桌面 / 已设置未解锁 | `已锁定` | ✅ | — | — | ✅ | 无 | 无 |
| 桌面 / 点「解锁」后 | `已锁定` | ✅（收起） | — | — | ✅ | 无 | 无 |
| 窄屏 540 / 未设置 | `未设置` | — | ✅ | — | ✅ | 无（scrollW 540=vw） | 无 |
| 窄屏 540 / 已解锁 | `已解锁 · 空闲 15 分钟自动锁定` | — | — | ✅ | ✅ | 无 | 无 |
| 窄屏 540 / 已设置未解锁 | `已锁定` | ✅ | — | — | ✅ | 无 | 无 |

- 7/7 状态断言 0 违规（每个状态最多一个「操作入口」按钮），`pageerror` 计数 0。
- 折叠标题（未改）：`本机密钥（发送前需解锁）` / `本机密钥（已解锁）`。
- 面板可见文案（紧凑）：未设置 = `未设置 首次设置`；已解锁 = `已解锁 · 空闲 15 分钟自动锁定 立即锁定 口令只在本页内存中…`；已设置未解锁 = `已锁定 解锁 发送消息前需要先解锁。`

**限界（明说）**：本次验证跑的是**本地构建产物**，不是已部署域名——本刀只推分支、不合入 beta/main、不部署，所以 `agent.stickland.top` 在部署前仍是旧 bundle（实测线上入口 `/assets/wave3-app-Bqk1W1L_.js`，与本刀 `wave3-app-CippEyGf.js` 不同）。窄屏验证确已在真实 Chromium 里以 540×812 视口实跑并取了几何证据，未做假。仅 headless Chromium 一种引擎；Safari/Firefox 与真实移动设备未验（CANNOT-TELL）。

## 未做 / 明确不动的部分

- 金库加密、解锁、口令校验、初始化、fail-closed 凭据路径：0 改动。
- 解锁/初始化表单内部文案与「丢失不可恢复」声明：0 改动。
- 其他面板（header、composer、右栏、设置）：0 改动。
- 未在本刀设置金库口令、未索取或写入任何 key。

## Marker

结果：PASS（Gate0 通过；typecheck + build:wave3 通过；真机浏览器桌面与 540px 窄屏均为「单一适用动作 + 无 `vault:` 前缀」）。

OA-VAULT-ACTIONS-20261214-DONE

## head 记录（推送后实测）

实现提交（代码 + 测试 + 本报告 + 证据）：

```
7f9734ca04b2c65da22f36005373e7601425949f
```

推送后 `git ls-remote --heads` 原文：

```
$ git ls-remote --heads https://github.com/stickland1101/one-agent.git \
    fix/one-agent-vault-actions-20261214 refs/heads/beta refs/heads/main
666b198c2d2197ab50b5240587656652a3708f05	refs/heads/beta
7f9734ca04b2c65da22f36005373e7601425949f	refs/heads/fix/one-agent-vault-actions-20261214
666b198c2d2197ab50b5240587656652a3708f05	refs/heads/main
```

`git branch -vv` 复核：本地 `main` = `666b198 [origin/main]`（未被本刀推进），实做分支为 `fix/one-agent-vault-actions-20261214`。
注意：本报告落盘后还有一次 docs-only 提交（只补本节，不改任何实现/证据），那之后分支尖端会前移一格；`7f9734c` 是该 docs 提交的父提交，用 `git ls-remote` 对 `fix/one-agent-vault-actions-20261214` 取尖端、`git log -1 --skip=1` 即可核对到 `7f9734c`。beta/main 始终为 `666b198`，本刀不合入、不删除任何分支。
