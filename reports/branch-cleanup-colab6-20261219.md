# Branch cleanup colab 6（2026-12-19）

CLEANUP-COLAB6-DONE

lane: `fix/cleanup-colab6-20261219` · repo: `colab-lab` · 隔离 clone: `/work/colab-cleanup6-1905` · 会话临时目录: `/tmp/colab-cleanup6-1905-20261219`

## 1. Gate0

| 条件 | 实测 | 判定 |
|---|---|---|
| 落租约宿主 | `hostname` = `325ef9a6cfd7`；沙箱证据为 `/work` 租约目录 + 隔离 clone，不以 12 位 hex 主机名单独证明 | PASS |
| `/work/colab-lab` 是 git 仓 | `git -C /work/colab-lab rev-parse --is-inside-work-tree` → `true` | PASS |
| remote 经 insteadOf 指向 broker | `origin` = `code.stickland.top` capability broker（cred 路径省略）；`git config --get-regexp insteadOf` 见下 | PASS |
| 磁盘 | `df -h /work` → `overlay 108G 2.2G 106G 2% /`（可用 106G ≥ 20G） | PASS |

insteadOf 注入（4 条，原文）：

```text
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof https://github.com/
url.https://code.stickland.top/v1/cred/v1/git/git/github/.insteadof git@github.com:
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof https://cnb.cool/
url.https://code.stickland.top/v1/cred/v1/git/git/cnb/.insteadof git@cnb.cool:
```

clone 配方说明：先查 `/work/colab-lab` remote 与 insteadOf，再经 broker clone。首次从本地 checkout clone 后发现 `shallow=true`，祖先判定不可靠，遂丢弃并以 broker URL 重新完整 clone：

```text
git clone https://code.stickland.top/<cred>/github/stickland1101/colab-lab.git /work/colab-cleanup6-1905
clone_full_rc=0
git rev-parse --is-shallow-repository → false
```

未使用 `--unshallow`、`--no-filter`、`--find-object`。

## 2. 远端快照

- 时间：`2026-12-19T11:13:56Z`
- `git ls-remote --heads origin`：`rc=0`，**28** 个 head
- `main` = `68c2311991d4a78b4e60a92421d28ec08063b21e`
- `beta` = `5c4464f44e2d14bf13ef4c302a554931cada38f4`
- 运行期间在飞快照变化：首快照 27 支，随后新增 `fix/colab-mirror-fix-20261219`（6608），已按在飞保护，未触碰。

## 3. 逐支祖先核验

判定式（对快照内每一支）：

```text
git merge-base --is-ancestor <tip> origin/main   # rc=0 即 main 祖先
git merge-base --is-ancestor <tip> origin/beta   # rc=0 即 beta 祖先
可删 = (main 祖先 OR beta 祖先) AND 非保护 AND 仍在 ls-remote
```

| 项 | 分支 |
|---|---|
| main 的祖先 | `main`、`colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219` |
| beta 的祖先 | `beta`、`colab-lab-backup-20261207`、`fix/colab-beta-promote-integrate2-20261219` |
| 祖先已合且非保护（删除候选） | **0** |

## 4. 保护（13 支，永不删）

| 类别 | 分支 |
|---|---|
| 基线 | `main`、`beta` |
| 备份 | `colab-lab-backup-20261207`、`colab-lab-backup-20261207-local` |
| investigate | `investigate/colab-beta-ready-d29ca34-20261215`、`investigate/colab-beta-ready-dab7ddf-20261215`、`investigate/colab-deploy-backtest-a336453-20261215`、`investigate/executor-units-verify-20261215` |
| 供 PR / 在飞 / merge 系 | `fix/colab-beta-promote-integrate2-20261219`（供 PR 6529）、`fix/colab-beta-main-align2-20261219`（在飞/供 PR 6544）、`fix/colab-mirror-fix-20261219`（6608）、`fix/merge-colab-batch-af-20261219`、`fix/merge-colab-batch-n-20261219`（merge 系，6594 映射未证实，保守保护） |

`live/*`：远端不存在。

`6597` 根因支：无法从本地 refs/提交信息唯一映射到具体分支；所有未合支一律保留，等价默认保护。

## 5. 未证未删清单（15 支，全部保留，不盲删）

| 分支 | tip |
|---|---|
| `fix/branch-audit-colab-20261219` | `041767715af9c00ee4d611b8c78cc5a00076fa5f` |
| `fix/branch-cleanup-colab-3-20261219` | `b5f89e71c904feb32778379edef1e56399b1e128` |
| `fix/cleanup-colab5-20261219` | `e07569952d83e42066d1d40375197650a831dc6b` |
| `fix/cleanup-colab5-20261219-fresh` | `30476b045d581025c712482a9d260929c1df7bdb` |
| `fix/cleanup-colab5-20261219-v2` | `7e9cf692bff6cfeac28ee643866e8efdfe123d90` |
| `fix/colab-beta-main-align-20261218` | `4bd50ccc4faa8dc1a5daac0cb2c320cda90e0c79` |
| `fix/colab-beta-main-audit-20261218` | `c458650bb058b8749a2f081e286258f6ab4d84e9` |
| `fix/colab-integration-20261215` | `fe0f1034f42a93c4017e761e962409a204967636` |
| `fix/colab-integration2-20261215` | `174af7ac688a7d010145455dbe65601096d66625` |
| `fix/colab-integration2-20261215-probe-b55e33c9` | `48ab97f736cd1c3fd3c93f8618573e833087e2c0` |
| `fix/cred-beta-push-retest-20261216` | `98bc14208c8137dc4aaee47fd8369b48191882fa` |
| `fix/cred-lane-bridge-version-20261215` | `c80f2ce07cb28958a1622345f62bb05b492a7d7d` |
| `fix/executor-install-backtest-20261216` | `5d03e13f121b77bab1db1fda802308d85df8dba2` |
| `fix/executor-units-backtest-20261215` | `17a592ef0b96cc7beb725db1330529bed7b685a3` |
| `fix/provision-auth403-20261218` | `35aed7770be7be7a513b8b4746b4ec8ed83e57be` |

计数核对：保护 13 + 未证保留 15 = **28**。

## 6. 删除执行与复核

| 项 | 结果 |
|---|---|
| 删除候选 | **0** |
| 本轮已删 | **0** |
| 真实分支删除真跑 rc | **N/A**（无候选，未对任何真实分支执行） |
| 删除通路探测 | 不存在 ref：HTTP 403，`rc=1`；自有分支 dry-run：`rc=0`（见第 7 节，403 不重试） |
| 删后 `ls-remote` 复核 | 仍 **28** 支，与快照逐名一致；报告支推送后复核 **29** 支 = 28 + 本支 |

推送删除计数：已删 0 / 剩余 28（另加本 lane 报告支，共 29）。

## 7. 冒烟

无代码改动，无 unit/build 冒烟。删除通路用不存在的探测 ref 真调用一次（无分支受影响）：

```text
$ git push origin --delete refs/heads/fix/cleanup6-nonexistent-probe-20261219
error: RPC failed; HTTP 403 curl 22 The requested URL returned error: 403
send-pack: unexpected disconnect while reading sideband packet
fatal: the remote end hung up unexpectedly
Everything up-to-date
rc=1
```

按“403 如实记清单不重试”，未重试。

对已存在的自有分支再做删除 dry-run（不发送更新，无删除效果）：

```text
$ git push --dry-run origin --delete fix/cleanup-colab6-20261219
To https://code.stickland.top/<cred>/github/stickland1101/colab-lab.git
 - [deleted]         fix/cleanup-colab6-20261219
rc=0
```

dry-run 后 `ls-remote` 复核该支仍在：`b7726cc1bfd2878b0badaf36ae80d65f32bdfa3c`。未对任何真实分支执行删除。

## 8. 新问题

1. **删除通路 403（仅不存在 ref）**：对不存在 ref 的删除请求返回 HTTP 403（`rc=1`）；对已存在自有分支的删除 dry-run 为 `rc=0`。影响：403 可能来自 ref 不存在而非权限，真实删除仍未验证（本轮无候选）。建议：有候选时先 dry-run 再真删，403 不重试。
2. **main/beta 分叉**：`rev-list --left-right --count main...beta` = `1 16`（main 有 1 个合并提交不在 beta，beta 领先 16）。观察项，非阻断；提升方向仍为 beta → main。
3. **源 checkout 为 shallow**：`/work/colab-lab` 的 clone 是 shallow，基于它做祖先证明不可靠。本次改用 broker 完整 clone（未 `--unshallow`）。建议 clone 配方注明此坑。
4. **6594/6597/6608 映射未全证实**：无法从本地 refs/报告唯一对应；所有未合支默认保留，无盲删。

## 9. 结算

- 分支 `fix/cleanup-colab6-20261219` 已推（marker 提交），`ls-remote` 自核头与本地一致。
- **已结算待合**（settled pending merge）：报告与清理结论待合并入 main/beta。
- 本轮删除 0 支，剩余 28 支，全部有保护或未证保留理由。
