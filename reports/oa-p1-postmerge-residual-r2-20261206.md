# P1 残项收口 r2 · 检查点（seg0）

- 显式远端：`https://github.com/stickland1101/one-agent.git`（不从租约文件推断）
- 分支：`fix/oa-p1-postmerge-residual-20261206`（分支-only；禁写 main）
- 基线：`main @ aaca19f533a9b66f51617298277e2970a3a87a30`（vault 合入后）
- 被续报告：旧头 `cb365e4` 的 `reports/oa-p1-postmerge-residual-20261206.md`（PARTIAL 逐项表）

## Gate0

| 项 | 结果 |
|---|---|
| 凭据 | `/work/credstage/.config/git/credentials` → `~/.config/git/credentials`；mode 600 / size 397；值未输出 |
| helper | `git config --global credential.helper store` |
| `timeout 60 git ls-remote <显式远端> HEAD refs/heads/main refs/heads/fix/...` | rc=0；HEAD/main=`aaca19f`，本分支旧头=`cb365e4` |

## Rebase

- `git rebase origin/main`（aaca19f）：3 提交全部重演成功，**冲突 0 文件**。
- 旧头 `cb365e4` → 新头 `2618509`（`4d2b8ff` / `7182167` / `2618509`）。
- 等价性：`git diff 274d9e0..cb365e4` 与 `git diff aaca19f..HEAD` 的 sha256 同为 `a1987433…b4911cae` → 内容零漂移。
- vault 合入面（12 文件：`src/execution/{host-credentials,secret-vault,vault-session,vault-snapshot-bridge}.ts`、`src/ui/VaultUnlockPanel.tsx`、`tests/oa_vault_init.test.tsx`、`tests/run_oa_vault_init.sh`、`reports/oa-vault-*`）与本分支 10 文件**交集 ∅**，逐文件无冲突。

## 已完段（续跑携带，不重做）

- D2 双 seam 代码（seg1 `7182167`）：wave3 入口接线 + legacy `rec.usage` 补丁脚本/产物。
- 旧基线 41cbe33 实测：补丁产物 `index-9ef2b59f40.js` sha256 `9ef2b59f…7cfb` 可复现；定向 D2 24/24、P1-1 定向 27/27；构建入口 main `Bh66WOqk`（`bcbf357c…`）、branch `CR5nr98B`（`5b7cd284…`）、线上 `CMlvGNwm`（`5d5ae579…`）。
- 本轮 aaca19f 待复跑：定向 24/24、双 tsc、双侧全量对称差、D1 锚对现头、browser 真任务。

## 下一回合

- D1 bundle 身份锚对 `aaca19f` 现头重算；D2 定向复跑；双侧全量；双 tsc；agent-browser 生成一轮 + `rec.usage` 读回。

本文件为 seg0 检查点，终判 marker 见后续 seg。
