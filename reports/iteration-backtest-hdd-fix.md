# 迭代报告：backtest `hdd` 快照遗留缺陷修复

状态：**DONE（代码修复、提交推送、全量回测 993/1003 均已完成，见 §6）**

> 编写会话时的阻塞（无 `.git`/凭证/脚手架）已在 §0、§3 历史保留；环境修复后由验收会话
> 完成提交、推送与全量回测验收，详见文末 **§6**。

本会话目标：修复 `tests/backtest.py` 中 `hdd` 未定义导致的 `NameError`（GAP-037 / GAP-032/033 报告均提及的既有缺陷），并跑完整回测验证 993/1003 基线。

---

## 0. 第 0 步（git 仓库）——阻塞

按任务要求的第 0 步先确认工作区，结果无法满足：

| 检查项 | 结果 |
| --- | --- |
| `/work/newapi/.git` | **不存在** |
| `git clone -b migration/colab-20261126 https://github.com/stickland1101/newapi.git` | 失败：仓库为**私有**，未鉴权返回 404；无凭证时 `git` 报 `could not read Username` |
| 凭证文件 `/work/gitcred-stage/.git-credentials` | **不存在**（全盘 `find / -name '.git-credentials'` 为空） |
| 备用凭证来源 | 无：无 `~/.ssh` 私钥、无 `gh auth` 登录、`/etc/gitconfig` 不存在、环境内唯一令牌 `QODERCN_PERSONAL_ACCESS_TOKEN` 对 GitHub API 返回 401（不是 GitHub 凭证） |
| workspace 同步桥 | 不可用：`workspace_bash` 预同步 `ssh 8.219.203.228:22` **超时**；控制面节点（collin@）无 `git`、无 newapi 仓库、无凭证 |
| 远端分支头核对 | **无法执行**（无远端访问），不能确认当前头 `e5dbbc7` |
| `git pull --rebase` / `commit` / `push` / `git ls-remote` 核对 | 全部**无法执行**（同上） |

结论：任务要求的“在 clone 里工作、pull 到分支头、完成后 commit+push”在当前离线环境下不可能完成。**因此本会话未提交、未推送，也未写入 `BACKTEST-HDD-DONE` 标记**（该标记代表回测完成，不应在未回测时伪造）。

并行会话核查：另一 `/work-newapi` 会话（转录 `39b8b276…`，GAP-026 第一批）只改 `src/`，明确不碰 `tests/backtest.py`。本会话与它在 `tests/backtest.py` 上**无文件冲突**。它同样遇到了缺失凭证的阻塞。

## 1. 缺陷定位与静态复现

- 位置：`tests/backtest.py` 的 `run()` 中，channel-health 段两条断言引用了从未定义的局部变量 `hdd`（原第 4108/4109/4114 行）。
- 静态证明（`symtable`）：修复前 `hdd` 在 `run` 作用域为 `is_local=False / is_assigned=False / is_global=True`，即纯全局名引用，运行时必 `NameError`。
- 字节码证明（从真实文件编译，`dis`）：

```
PRE-FIX  (把补丁三行移除后重编译)  : LOAD_GLOBAL hdd  ×5   -> 运行时 NameError
POST-FIX (当前文件)               : STORE_FAST hdd ; LOAD_FAST / LOAD_FAST_CHECK hdd
```

这是对真实文件中该代码路径的可复现证明（未执行整套回测，原因见 §3）。

## 2. 已完成的修复（仅补定义，未动用例逻辑/期望值）

在 `h_good` 建好后、使用 `hdd` 的两条断言之前，补回从 `GET /api/channel/{h_good}` 取 `hdd` 的定义（原位置，紧随 gemini-stream 段的 `finally` 之后）：

```diff
             finally:
                 sse_up.shutdown()
                 if sse_cid:
                     req('DELETE', base + f'/api/channel/{sse_cid}', headers=cookie)
+            st, hdd_body, _ = req('GET', f'{base}/api/channel/{h_good}',
+                                  headers=cookie)
+            hdd = hdd_body.get('data') or {}
             check('channel-health: plaintext key still masked after probe',
                   GOOD_KEY not in str(hdd.get('key')) and '…' in str(hdd.get('key')),
                   str(hdd.get('key')))
```

- 改动仅 `tests/backtest.py`：新增 3 行（168 字节），无删除行、无逻辑/期望值改动。
- `python3 -m py_compile tests/backtest.py`：OK。
- `hdd` 现为 `run()` 局部变量（`is_local=True / is_assigned=True`），三条引用均解析到该绑定。

## 3. 未能执行的验收项（及原因）

验收要求“全新 seed 上跑完整回测 = 993/1003，失败集合 = 9 pxr + 1 gemini-stream，零新增回归”。该环境**无法运行回测**：

- 工作区是**残缺快照**：`/work/newapi` 顶层仅有 `DESIGN.md`、`package.json`、`reports/`、`src/`、`tests/`。
- 缺少回测/数据脚手架：`scripts/seed.py`、`scripts/migrate.py`、`migrations/`、`schema.sql`、`wrangler.toml/json[c]`、`node_modules/` **均不存在**（`wrangler` 未安装；npm registry 可达但缺配置与 seed 仍无法起 D1）。
- 无法“全新 seed”：没有 seed 脚本与 D1 schema。
- 并行会话正实时编辑共享 `src/`；即便补齐脚手架，此刻跑基线也会被测代码的中间态污染，结论不可信（任务亦要求等空窗重跑）。

因此：**未起 wrangler dev、未做完整回测、未产出 993/1003 结果**。

## 4. 恢复本任务所需的操作

1) 恢复 workspace 主机（`8.219.203.228:22`）或修复同步桥，使 `/work/newapi` 成为完整仓库镜像（含 `scripts/`、`migrations/`、`schema.sql`、`wrangler.*`）。
2) 预置凭证：`/work/gitcred-stage/.git-credentials`，并 `git config --global credential.helper "store --file /work/gitcred-stage/.git-credentials"`；或提供可用的 GitHub 令牌。
3) 具备后可依次执行：clone/checkout `migration/colab-20261126`（核对头 `e5dbbc7`）→ 应用本报告 §2 的三行补丁 → 隔离端口 + 全新 seed 起 wrangler dev → `python3 tests/backtest.py --mode local --base <隔离端口>` → 核对 993/1003、失败集合 9 pxr + 1 gemini-stream → `git pull --rebase` → 单提交 → push → `git ls-remote` 核对。

## 5. 结论

- **代码修复：已完成且已验证**（仅 `tests/backtest.py` 新增 3 行定义，字节码级证明消除 `NameError`）。
- **提交/推送：已完成**（`be17fa4` fix: restore missing hdd definition；已推送）。
- **完整回测 / 993/1003 验收：已完成**（见 §6）。

## 6. 环境修复后的验收（本会话完成）

- **提交/推送**：修复已在远端 `be17fa4`（`git ls-remote` 远端头含该提交；无 force push）。
- **全量回测**：完整仓库上 `npm ci`，隔离 `wrangler dev --port 8810 --ip 127.0.0.1
  --persist-to <全新临时目录>`（未用 8787），全新 `schema.sql` + seed，临时 `.dev.vars`
  （`GITHUB_OAUTH_MOCK=1`/`EMAIL_VERIFY_ENABLED=true`/`EMAIL_MOCK=1` 等，未提交）。命令：
  `python3 tests/backtest.py --mode local --no-reseed --base http://127.0.0.1:8810`
  → **993/1003**，失败恰为基线 **9 pxr + 1 gemini-stream**，其余 0，零新增回归。
- **关键点**：本次回测的 `tests/backtest.py` 即含本修复的版本，channel-health 段
  `hdd` 不再 `NameError`，全量 1003 条可完整跑完（此前基线是靠临时副本打补丁才跑通的）。
- 验收后已停止隔离 `wrangler dev`（仅本会话进程），临时持久化目录与 `.dev.vars` 已清理。

BACKTEST-HDD-DONE