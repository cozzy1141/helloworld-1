#!/usr/bin/env bash
# R4 恢复合入主头（合并类）—— 复现脚本
# 用法: bash repro.sh <lane_dir> [repo_url]
# 前置: 独占克隆（tree:0 partial + sparse，见 §1）；node >= 22；python3
set -uo pipefail
LANE=${1:-/work/newapi/lane-r4merge-20261202-1850}
URL=${2:-https://github.com/stickland1101/newapi.git}
R=$LANE/repo
export GIT_TERMINAL_PROMPT=0

# 1) 当刻头自证（主头必须仍是 ede9ab9c，否则预测树须重算）
git -c gc.auto=0 ls-remote "$URL" \
  refs/heads/migration/colab-20261126 \
  refs/heads/migration/r4-restore-20261202 \
  refs/heads/migration/r4-merge-20261202

# 2) 独占 sparse clone（tree:0）
rm -rf "$R"
git -c gc.auto=0 clone --depth 1 --filter=tree:0 --no-checkout --sparse --quiet \
  --single-branch --branch migration/colab-20261126 "$URL" "$R"
cd "$R" || exit 1
git config gc.auto 0; git config gc.autoDetach false; git config maintenance.auto false
git -c gc.auto=0 sparse-checkout set --no-cone \
  '/src/' '/scripts/' '/tests/' '/reports/' '/tools/' '/public/' '/tmp/' '/.gitignore' \
  '/package.json' '/schema.sql' '/wrangler.toml'
git -c gc.auto=0 fetch --quiet --deepen=400 origin
for b in migration/r4-restore-20261202 migration/r4-mergeprep-20261202 migration/r4-restore-verify-20261202; do
  git -c gc.auto=0 fetch --quiet --depth=400 origin "refs/heads/$b:refs/remotes/origin/$b"
done
MAIN=ede9ab9c63359649b631120ca284a2013bb3f466     # 当刻主头（漂移则重算预测树）
git -c gc.auto=0 switch -c migration/r4-merge-20261202 "$MAIN"
git -c gc.auto=0 read-tree -mu HEAD                 # --no-checkout 克隆必须显式物化索引
mkdir -p tmp                                        # 段 142 需要 tmp/（2075 坑）

# 3) G1 预测树：rebase --onto 主头（第二路 merge-tree 独立校验）
git -c gc.auto=0 worktree add --detach "$LANE/wt-pred" "$MAIN"
( cd "$LANE/wt-pred" && mkdir -p tmp \
  && git -c gc.auto=0 switch -c r4-pred "$MAIN" \
  && git -c gc.auto=0 -c user.name=oa-merge -c user.email=merge@local rebase --onto "$MAIN" d71953e8 07c441f \
  && git -c gc.auto=0 rev-parse HEAD^{tree} )        # 期望 ca0d24480aa91194da58884ca34224f5f7720c98
git -c gc.auto=0 merge-tree --write-tree --no-messages "$MAIN" 07c441f | head -1

# 4) 真合并（--no-ff，parent1 = 主头）
git -c gc.auto=0 -c user.name=oa-merge -c user.email=merge@local \
  merge --no-ff --no-edit -m "merge(r4-merge): R4 恢复合入主头（145→148 段）" \
  origin/migration/r4-restore-20261202
git -c gc.auto=0 rev-parse HEAD HEAD^{tree}          # 树必须 == 预测树

# 5) G2 整链（双侧；无活服务口径）
[ -e node_modules ] || ln -s /work/newapi/node_modules node_modules
git -c gc.auto=0 worktree add --detach "$LANE/wt-base" "$MAIN"
( cd "$LANE/wt-base" && mkdir -p tmp && [ -e node_modules ] || ln -s /work/newapi/node_modules node_modules )
node "$LANE/scripts/chain-scan.mjs" "$LANE/repo"    "$LANE/chain/merged" merged
node "$LANE/scripts/chain-scan.mjs" "$LANE/wt-base" "$LANE/chain/base"   base
node "$LANE/scripts/verify-gate.mjs"  "$LANE/repo" "$LANE/chain/merged.json" 148   # GREEN
node "$LANE/scripts/chain-compare.mjs" "$LANE/chain/merged.json" "$LANE/chain/base.json"  # GREEN

# 6) G3 回测（1004 线；两侧各一独立端口 + 独立 .wrangler 状态）
bash "$LANE/scripts/live_up.sh" "$LANE/repo"    8791 8841
bash "$LANE/scripts/live_up.sh" "$LANE/wt-base" 8792 8842
( cd "$LANE/repo"    && python3 tests/backtest.py --mode local --base http://127.0.0.1:8791 )
( cd "$LANE/wt-base" && python3 tests/backtest.py --mode local --base http://127.0.0.1:8792 )

# 7) G4 消融：回退 package.json :12 → 必红；还原 → 必绿
git -c gc.auto=0 worktree add --detach "$LANE/wt-abl" "$(git -C "$LANE/repo" rev-parse HEAD)"
( cd "$LANE/wt-abl" && mkdir -p tmp && [ -e node_modules ] || ln -s /work/newapi/node_modules node_modules
  git -c gc.auto=0 checkout "$MAIN" -- package.json )
node "$LANE/scripts/chain-scan.mjs" "$LANE/wt-abl" "$LANE/chain/abl" abl
node "$LANE/scripts/verify-gate.mjs" "$LANE/wt-abl" "$LANE/chain/abl.json" 148      # RED (rc=1)
( cd "$LANE/wt-abl" && git -c gc.auto=0 checkout HEAD -- package.json )
node "$LANE/scripts/verify-gate.mjs" "$LANE/wt-abl" "$LANE/chain/merged.json" 148   # GREEN

# 8) G5 父树法回滚演练：revert -m 1 树必须 == 合入前主头树
git -c gc.auto=0 worktree add --detach "$LANE/wt-roll" "$(git -C "$LANE/repo" rev-parse HEAD)"
( cd "$LANE/wt-roll" && git -c gc.auto=0 -c user.name=oa-merge -c user.email=merge@local \
    revert -m 1 --no-edit "$(git -C "$LANE/repo" rev-parse HEAD)" \
  && git -c gc.auto=0 rev-parse HEAD^{tree} )        # 期望 $MAIN 的树

# 9) 推送（普通 push，无 force）：先分支，后主头（快进），推前后 ls-remote 自证
git -c gc.auto=0 push origin migration/r4-merge-20261202
git -c gc.auto=0 push origin migration/r4-merge-20261202:refs/heads/migration/colab-20261126
git -c gc.auto=0 ls-remote origin refs/heads/migration/r4-merge-20261202 refs/heads/migration/colab-20261126
