# public/assets 陈旧 wave3 bundle 清理审计（2026-12-19）

- Lane / 分支：`fix/oa-assets-stale-audit-20261219`
- Marker：`OA-ASSETS-STALE-AUDIT-DONE`
- 基线：`main=3a8c244`；`beta=a34a896`（`merge-F`，含 6350 报告）；本支从 `origin/beta` 建 worktree，只推本支报告
- 隔离 worktree：`/work/one-agent-0718`（唯一后缀 `0718`）
- 会话临时目录：`/tmp/lane-0718-assets-audit/`
- 结论口径：**只审计、不删除**。本文的“可删”均为清理建议，未改动任何 asset。

## 1. 结论

**无条件可安全删除：0 个文件，0 字节。**

`beta=a34a896` 的 `public/assets` 有 **63 个 `wave3-app-*`**，正好是 **3 套构建代际**，每套 25 个 wave3 文件（19 个本代独有 + 6 个三代共享）：

| 代际 | 根入口 | 状态 | wave3 文件 |
|---|---|---|---:|
| 现行 live | `wave3-app-DqWKKpuX.js`（`public/index.html:42`） | **禁删** | 25 |
| 上一 live（天然回滚） | `wave3-app-CHuEiZOY.js` | **保留一套回滚时禁删** | 25 |
| 更早一代 | `wave3-app-CQfSJAWS.js` | 仅在“只保留一套回滚”策略下可退役 | 25 |

- live 闭包另有 1 个运行时文件 `assets/providers/compat/meta.json`，共 26 个文件。
- 从当前源码 fresh 构建得到的入口与 live 入口同名 `wave3-app-DqWKKpuX.js`，25 个 wave3 文件逐一同名且 sha256 全部一致；**live 闭包是当前源码产物，不是陈旧文件**。
- 若产品策略是“现行 + 一套回滚”，则更早的 `CQfSJAWS` 代际可退役：**19 个文件，7,530,821 B**（清单见 §4.2）。该动作会明确放弃 `CQfSJAWS` 回滚点，需要策略批准，不属于无条件清理。
- `index-*.js`（42 个）和 `index-7282b95bd7.css`（1 个）不是 wave3 代际，仍被 CI/回测 fixture 直接 pin；**不在本审计清理范围，禁删**。

## 2. Gate0 与隔离

| 检查 | 实测 | 判定 |
|---|---|---|
| hostname | `774737d865bb`（12 位 hex，非 `hcss-ecs-47d5`） | 辅助信息 |
| `/work` 存在 | 是 | PASS |
| 目标仓正向核验 | `/work/one-agent` 中 `git rev-parse --is-inside-work-tree` → `true` | PASS |
| remote | `origin` 为 broker 重写后的 `code.stickland.top/.../stickland1101/one-agent.git` | PASS |
| insteadOf | `https://github.com/`、`git@github.com:` → broker 前缀；`credential.helper=!cred-git-helper` | PASS |
| 磁盘 | `df -h /work` → overlay 108G，可用 107G（≥20G） | PASS |

12 位 hex hostname 不能单独证明沙箱，因此以上面的 git 仓、broker remote、磁盘三项正向检查为准。凭据由 capability broker 提供，本文不回显任何 token。

隔离方式（在已 provision 的 `/work/one-agent` 上建 worktree，未另建空 clone）：

```console
$ git fetch origin beta:refs/remotes/origin/beta
$ git worktree add -b fix/oa-assets-stale-audit-20261219 \
    /work/one-agent-0718 origin/beta
$ git -C /work/one-agent-0718 rev-parse HEAD
a34a896afb93adc26a8d6bbc3769be28b32088f2
```

## 3. 方法与闭包定义

只读递归闭包：从真实入口开始，扫描 `public/` 下所有文本文件，把“出现某个现存 asset 的 basename”视为一条边，直到不再新增。口径保守：任何文本命中都算引用，只会多保留、不会少保留。全程只读仓内文件；构建输出写到 `/tmp/lane-0718-assets-audit/`。

关键点：**不能以“每个 wave3 文件各求一次闭包再取并集”来证明没有陈旧文件**，因为每个文件至少包含自己，并集必然覆盖全部 wave3。本文以真实入口为根：

- live 根：`public/index.html:42` 的 module 入口；
- 回滚根：上一 live `wave3-app-CHuEiZOY.js`；更早一代 `wave3-app-CQfSJAWS.js` 单独列出。

实算结果：

```text
wave3_total=63
live  wave3=25 (+ providers/compat/meta.json)  总闭包=26
CHu   wave3=25
CQ    wave3=25
三代共享=6  三代两两交集均为这 6 个  三代交集也是这 6 个
19*3 + 6 = 63
```

6 个共享文件（三代入口都引用，**任何代际退役都不能删**）：
`wave3-app-openai-prompt-cache-BmLgioFH.js`、`wave3-app-openrouter-cost-Dn0t07DV.js`、`wave3-app-openrouter-finish-reason-B-VQjVdQ.js`、`wave3-app-portable-BmMaWIJD.js`、`wave3-app-quickjs-DxHHhBGO.wasm`、`wave3-app-sanitize-unicode-cmozpu7l.js`。

## 4. 安全清理清单

### 4.1 无条件可删（已核 live 与两套历史闭包）

**无。0 个文件，0 字节。** 63 个 wave3 文件全部属于上述三代之一，没有孤儿文件。

### 4.2 策略批准后可删：仅退役 `CQfSJAWS` 代际

前提：产品明确只保留“现行 live + 一套回滚（`CHuEiZOY`）”，并接受 `CQfSJAWS` 回滚点失效。以下 19 个文件不在 live 闭包、也不在 `CHuEiZOY` 闭包内：

| 文件 | 字节 | sha256[:16] |
|---|---:|---|
| `wave3-app-CQfSJAWS.js` | 6,725,196 | `4907f949cd158472` |
| `wave3-app-adapters-CwfDy8CA.js` | 9,588 | `37a5d0a5553ed7db` |
| `wave3-app-anthropic-messages-BJMb0E30.js` | 218,286 | `ed6bdc5917fb525a` |
| `wave3-app-classifier-shared-eXiMW6nt.js` | 774 | `5756701b4195df93` |
| `wave3-app-github-copilot-headers-CZvSFKVg.js` | 11,884 | `1f2b802402236f8d` |
| `wave3-app-google-generative-ai-BZD0mdn7.js` | 478,009 | `b1e9688821e53ad7` |
| `wave3-app-json-request-DVM2NUBh.js` | 1,297 | `075bf433de2d9599` |
| `wave3-app-node.browser-CJvDI533.js` | 2,136 | `42dbdd53afba60a1` |
| `wave3-app-node.browser-COS9Nruu.js` | 574 | `b8c7bd8fdea92270` |
| `wave3-app-openai-completions-DUHU2N7m.js` | 25,053 | `a93fd03bedf1f4fc` |
| `wave3-app-openai-decisions-_j0CeHeT.js` | 3,340 | `ed7e25d27a87eb39` |
| `wave3-app-openai-responses-BbqfWgsV.js` | 20,833 | `b187824a9f68435f` |
| `wave3-app-openrouter-chat-images-BDdVZNSb.js` | 2,223 | `9f60a4feba48df6f` |
| `wave3-app-openrouter-images-BC3XRC47.js` | 1,907 | `a1957c19ce557f1d` |
| `wave3-app-openrouter-images-shared-BMVhN2hG.js` | 1,446 | `cbac4d5a5732d2c1` |
| `wave3-app-opfs-BVtpfDQp.js` | 10,545 | `5cab4ac3d6ae50ef` |
| `wave3-app-provider-retry-Bl17_TPo.js` | 3,739 | `99567ff83fa99ede` |
| `wave3-app-transform-messages-Caf2tmod.js` | 10,307 | `d60ac69e27e49a56` |
| `wave3-app-typesafe-system-one-DdKUN0SQ.js` | 3,684 | `073b615f868fff58` |
| **合计** | **7,530,821** | |

已做**删除前 dry-run**（在 `/tmp` 副本删除这 19 个，仓库未动）：live 25/25 HTTP 200、`CHuEiZOY` 回滚 25/25 HTTP 200、`CQfSJAWS` 入口按预期 404、`index.html` 200。

### 4.3 禁删清单

- **live 闭包**：`wave3-app-DqWKKpuX.js` + 其余 24 个 wave3 + `providers/compat/meta.json`。删除任意一个都会破坏现行页面。
- **保留的回滚闭包**：`wave3-app-CHuEiZOY.js` + 18 个 unique chunk；若继续保留 `CQfSJAWS` 回滚，则 §4.2 的 19 个也禁删。
- **6 个三代共享 chunk**（见 §3），任何代际退役都不能删。
- **`index-*.js` 42 个 + `index-7282b95bd7.css`**：`public/index.html` 引用该 CSS；`.github/workflows/deploy.yml` 直接 pin 多个旧 `index-*.js`（v18–v48 回测），`tests/fixtures/legacy-index/` 还有软链接夹具。按“wave3”名义删除会破坏 CI/回测。
- `providers/`、`pi-*`、`catalog-data-v3.js`、`long-task-evidence.json` 等运行时资产。

## 5. 验收标准

清理单独开分支，逐条满足后才可删：

1. 目标 commit 固定并记录：`git rev-parse HEAD`；重新计算 live 与“明确保留的回滚根”闭包。
2. 候选集合与 `live ∪ 保留回滚` 交集为空；6 个共享 chunk 不在候选中。
3. 外部引用检查：`git grep -l --fixed-strings <basename> -- . :!public/assets` 只允许命中 `reports/` 历史文本，不允许命中 `public/index.html`、CI、tests、scripts。
4. CI pin 检查：候选 basename 不出现在 `.github/workflows/deploy.yml`、`.cnb.yml`。
5. `/tmp` 副本 dry-run + 静态 HTTP：live 闭包全 200，保留回滚闭包全 200，被退役入口 404（预期）。
6. 源码 fresh 构建入口与 live 入口同名同 sha；`npm run check:bundle-fresh` RC=0。
7. 真删后重跑 HTTP 冒烟；任何 live/保留回滚非 200 即回滚本次清理。
8. **禁止把清理分支整体强合进 beta**：必须先按当时 beta 重算闭包（6093 `bundle-stale-audit` 的教训是强合会用旧树删除 live 闭包）。本支只推报告，不合入。

## 6. 冒烟（模块 + 确切命令 + 结果）

模块：前端 wave3 bundle 构建与静态 HTTP 服务。

| 项目 | 命令 | 结果 |
|---|---|---|
| 依赖 | `npm ci --cache /tmp/lane-0718-assets-audit/npm-cache` | rc=0，271 packages |
| 真构建 | `npm run build:wave3 -- --outDir /tmp/lane-0718-assets-audit/build` | **RC=0**，`✓ built in 50.64s`，入口 `wave3-app-DqWKKpuX.js`（6,719.67 kB） |
| 构建 vs live | Python 逐文件 sha256 对比 | 25 个 wave3 全部同名同 sha；`missing_in_public=[]`、`sha_diff=[]`、`extra_build=[]` |
| HTTP 关键页 | `python3 -m http.server 8918 --bind 127.0.0.1 --directory public` + urllib 真取 | 见下 |

HTTP 原文（脱敏后无凭据）：

```text
index_status=200 entry=/assets/wave3-app-DqWKKpuX.js
bundle_status=200 bytes=6726971 sha256=4adcfbcc1796e9e4c2d0161a3ad30514a1df3020cf660c92159eb1df06af8f56
live_files=25 all_200=True bad=[]
rollback_CHu_files=25 all_200=True bad=[]
rollback_CQ_files=25 all_200=True bad=[]
/logs.html status=200 bytes=4550
/assets/index-7282b95bd7.css status=200 bytes=55584
/assets/pi-logger-c5fd8d090d.js status=200 bytes=7778
/assets/pi-log-viewer.js status=200 bytes=4900
/favicon.1e6bda1f.ico status=200 bytes=139538
```

Dry-run（仅 `/tmp` 副本删 §4.2 的 19 个后，端口 8919）：

```text
live_files=25 all_200=True bad=[]
rollback_CHu_files=25 all_200=True bad=[]
CQ_entry_status 404
index_status 200
```

## 7. 新问题

无阻断性问题。

- **方法观察**：此前“对每个 wave3 文件求闭包再取并集 = 63，所以没有可删项”的并集是自证的，不能区分 live、回滚与更早代际。建议后续审计固定报告“live 根 + 明确回滚根”，并单列更早代际。本报告已按此口径重算。
- **运行观察（既有）**：每次发布只新增一代闭包、不自动 prune，63 个 wave3 已占 23,703,687 B（约 22.6 MB）。建议在发布流程后按“现行 + 一套回滚”做定期审计与清理，但必须先有策略决定，且每次清理都重新算闭包。
- **风险提示**：`CQfSJAWS` 代际是否可退役取决于回滚保留策略；在其仍被视为回滚点时，§4.2 的清单**不可删**。
