# OA-UI-RESIDUAL-20261214 — 线上四个 UI 残留

分支 `fix/one-agent-ui-residual-20261214`，基线 `origin/beta` = `705c692`。
只改本品类 UI/文案/前端状态；金库加密、KDF、存储、resolver、fail-closed
语义零改动；未合入 beta/main，未删任何分支。

## 0. Gate0 / 环境

- hostname `068670cc0f6b` ≠ `hcss-ecs-47d5`，`/work` 存在，可用 97G。
- 隔离 clone：`/work/one-agent-ui-residual-20261214-r2`（未使用共享
  `/work/one-agent`）；临时目录 `/tmp/lane-oa-ui-residual/`。
- 用 staged creds `store --file=/work/gitcred-stage/.git-credentials` 克隆，
  未匿名克隆。

## 1. 线上仍是旧产物（验证为何走本地构建）

`https://agent.stickland.top/index.html` 当前入口
`/assets/wave3-app-DnlQ1-1E.js`（Cloudflare 缓存命中），该 bundle 内仍能
直接 grep 到四个残留：

```
本机密钥（可选）: 1
Enter 发送: 2          # 含 disabled composer 的默认 placeholder
已新建任务: 1
VAULT_LOCKED: 2
VAULT_UNAVAILABLE: 0   # 连 fail-closed 面板都还没有
```

因此真实浏览器验证跑在本分支的 `build:wave3` 产物上：把 `public/` 复制到
`/tmp/lane-oa-ui-residual/site/`，用 `scripts/wave3_entry.py switch` 指向新
bundle `wave3-app-BHqrfCgz.js`，`python3 -m http.server 8899` 本地服务，
Playwright（Chromium headless 1259）在 1280×900 与 540×900 两个视口实测。
线上 URL 只作为「旧产物」证据，不用它证明修复。

## 2. 四个改动

### 2.1 禁用输入框不再承诺 Enter 发送；「去配置」落到 key 输入

`src/app/wave3-app.tsx`

- 新增 `composerBlockReason`：不可发送时 placeholder 与下方原因行都只说真实
  阻塞（金库锁定时 `先解锁金库后再发送`，否则 `未配置网关地址 / API key`）；
  可发送时才出现 `输入任务，Enter 发送，Shift+Enter 换行`。
- 「去配置」「填上网关与 API key」「去填写」及错误 toast 的 settings 动作统一
  走 `focusApiKey()`：打开右面板 → 滚动并聚焦 `api-key` → 加
  `oa-field-attention` 高亮 1.8s（CSS 一次性，不常驻）。
- 原因行保留可见文字（`composerBlockReason ?? composerReason`），不再只剩按钮。

### 2.2 删除会话不再自动新建 + 不再弹「已新建任务」

`src/app/wave3-app.tsx`

- `startNewSession` 拆为 `resetSessionWorkspace({ persist, notify })`；
  ＋新建任务仍是 `persist:true, notify:true`。
- 删除当前会话：若还有其他会话，`openRecentSession(next.id)` 直接落到已有
  会话；一个都不剩时 `resetSessionWorkspace({ persist:false, notify:false })`
  ——真空白：侧栏 0 行、`recent-empty`、`empty-state`，无新行、无 toast。
- 真空态仍写 active id（避免下一次保存复活被删 id），但不写 sidebar/history。
- 删除路径不再触碰 sidebar 列表（保留删除后的真实快照），避免把 durable-only
  的剩余会话从列表里抹掉。

### 2.3 header 不再暴露 session ID

- header 的 `active-session-id` 节点删除。
- 开发者模式仍可查：ID 移入侧栏 `sidebar-advanced` 的
  `data-testid="active-session-id"`（`会话 xxxxxxxx`），默认不渲染。

### 2.4 金库文案如实、错误可关、机器码只进详情

`src/ui/VaultUnlockPanel.tsx`（仅展示层）

- 侧栏标题保持按真实状态：`已解锁 / 发送前需解锁 / 未接入 / 环境变量`，
  不再出现「（可选）」。
- 状态行与失败句全部中文化，去掉可见的 `VAULT-UNAVAILABLE` /
  `VAULT_UNAVAILABLE：...`；可见文案为 `本部署未接入金库（fail-closed）` 等。
- 机器码只出现在：面板 `data-code`、`<details>详情</details>`、错误节点的
  `data-code`。unavailable 面板新增 `vault-unavailable-details`。
- 解锁/初始化错误改为一行中文 + `✕` 关闭按钮
  （`vault-unlock-error-close` / `vault-init-error-close`）+ 可选「详情」；
  输入变化或关闭即清除错误。
- 未触碰：`secret-vault.ts`、`vault-session.ts`、`host-credentials.ts`、
  `host-vault-wiring.ts`、AES-GCM/KDF/存储层、`OA_SECRET_SOURCE` 读写。

## 3. 测试与验证

### 3.1 类型 + 构建

```
npx tsc -p tsconfig.app.json   → rc=0（无输出）
npm run build:wave3            → rc=0（vite built，wave3-app-BHqrfCgz.js）
```

### 3.2 新增回归（真 DOM，jsdom）

`tests/oa_ui_residual_20261214.test.tsx` + `tests/run_oa_ui_residual_20261214.sh`

```
# tests 4
# pass 4
# fail 0
```

覆盖：placeholder/原因行与 key 聚焦高亮；删当前会话落到已有会话、删最后一个
得到真空白且两处都无 toast；header 无 ID 而 dev 侧栏有；金库标题无「可选」、
unavailable 状态行无裸码、详情可达、init 错误可关闭。

### 3.3 既有回归（同一 tsc emit 后 node --test）

`ui_beautify` / `vault_unlock_ui` / `oa_vault_init` /
`oa_vault_flow_ux_20261214` / `oa_hide_debug_devmode_20261214` /
`oa_history_live_paths_20261203` / `oa_gap_q6_session_actions_ui`：

```
# tests 43
# pass 42
# fail 1   ← V8 旧断言要求可见 VAULT_UNAVAILABLE
```

按新契约更新 V8 与 `oa_vault_init` 的两条旧断言（可见句不再含裸码，码改在
`<details>`/`data-code`），复跑：

```
tests/vault_unlock_ui.test.js + oa_ui_residual + oa_wave3_app_backtest
# tests 31 / pass 31 / fail 0
```

`oa_error_toast_v2` 亦复跑通过（3 tests，2 pass / 1 skip）。

### 3.4 真实浏览器（桌面 1280×900 + 540×900）

`evidence/browser-verify.json`：**40/40 通过**，0 pageerror；截图 14 张。

| 点 | 桌面 | 540px |
| --- | --- | --- |
| 1 禁用文案/去配置 | placeholder=`先解锁金库后再发送`，无 `Enter 发送`；点击后 activeElement=`api-key`，class 含 `oa-field-attention`，字段在视口内 | 同左（先收起全屏设置面板再点） |
| 2 删除会话 | 删当前 → 剩 1 行且 `data-active=true`，toast=0；删最后 → 0 行 + `recent-empty` + `empty-state`，toast=0，300ms 后仍 0 行 | 同左（抽屉开合后复核） |
| 3 header ID | header 无 `active-session-id`，header 文本无 `会话 [0-9a-f]{8}` | 同左 |
| 4 金库文案 | 标题 `本机密钥（发送前需解锁）`，无「可选」；状态 `vault: 已锁定`；正文无 `VAULT_*`；错口令提交后可见句=`无法校验口令：金库里没有可校验条目（未解锁）`，码 `NO_VERIFIER` 仅在「详情」，`✕` 可关闭 | 同左 |

手机端 540px 的删除路径在抽屉里完成；删除/恢复会自动收起抽屉，脚本按真实
交互重新打开后截图。

截图（`evidence/`）：

- `desktop-1-disabled-composer.png` / `mobile-1-disabled-composer.png`
- `desktop-2-key-focus.png` / `mobile-2-key-focus.png`
- `desktop-3-header.png` / `mobile-3-header.png`
- `desktop-4-vault.png` / `mobile-4-vault.png`
- `desktop-7-vault-error.png` / `mobile-7-vault-error.png`
- `desktop-5-delete-open.png` / `desktop-6-delete-last.png`
- `mobile-5-delete-open.png` / `mobile-6-delete-last.png`

### 3.5 已知阻塞（未绕过）

用户尚未设置金库口令，因此线上无法完成一次真实解锁/发送；本分支不触碰该
阻塞，也不改金库逻辑。浏览器里的错误路径用错口令触发的是本地校验/校验器
拒绝（`NO_VERIFIER`），0 次网络、0 次写入。

## 4. 提交与分支

- 功能提交 = 包含代码、测试与本报告正文的**本节提交**，其 sha 由下节
  `git ls-remote` 实测给出；本次 push 之后不再改动代码/测试。
- `beta` / `main` 未触碰，未合入、未强推、未删其他分支。

## 5. head 记录（推送后实测）

功能提交（代码 + 测试 + 本报告正文）：
`59d4e83236303d0870968e4d70129c97e7b932c4`

推送后 `git ls-remote` 原文：

```bash
$ git ls-remote --heads https://github.com/stickland1101/one-agent.git \
    fix/one-agent-ui-residual-20261214 refs/heads/beta refs/heads/main
705c69224977e118e8b242ee3c69995fe64dc71a	refs/heads/beta
59d4e83236303d0870968e4d70129c97e7b932c4	refs/heads/fix/one-agent-ui-residual-20261214
f87044bbccb9bde56f3504462d207fbc78b6c3e2	refs/heads/main
```

本节是该功能提交之后唯一的一次追加（仅本文档，不改代码/测试）；追加后分支
head 前移为这次 docs-only 提交，提交信息首行 `docs(report): 记录 OA-UI-RESIDUAL
head 实测`。因此：

- 代码/测试/证据 对应 `59d4e83…`（上表实测可核）；
- 分支 head 以对 `fix/one-agent-ui-residual-20261214` 的 `git ls-remote` 为准，
  其父提交即 `59d4e83…`。
- `beta` / `main` 仍为基线 `705c692…` / `f87044b…`，未合入、未强推、未删分支。

---

OA-UI-RESIDUAL-20261214-DONE

