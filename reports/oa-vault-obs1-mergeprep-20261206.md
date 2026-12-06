# one-agent vault+OBS-1 收口合入准备（OA-VAULT-OBS1-MERGEPREP）
# 状态：SKELETON（分段写入中，终稿标记见文末）

- 任务分支：prep/oa-vault-obs1-mergeprep-20261206（分支-only，禁写 main、禁部署、禁本地打包）
- 显式远端：https://github.com/stickland1101/one-agent
- 基线（Gate0 ls-remote rc=0）：main=cbf8b43d4d89d7f351197ee6c44913e4a10483d5；prep/oa-vault-obs1-closeout-20261206=684f367cfc96e8810985e467a9073fb34302557b
- 背景引用：生产面复验 3709 OA-VAULT-OBS1-PROD-PASS；收口准备 3741 OA-VAULT-OBS1-CLOSEOUT-DONE（branch prep/oa-vault-obs1-closeout-20261206 @684f367c，main 全程 cbf8b43d）
- 实际后端/主机：hostname=76ba248c8f1c；PI_MODEL=stealth/tinsel-alpha；PI_PROVIDER=gptload；harness=pi
- Gate0：mkdir -p ~/.config/git 后从 /work/credstage/.git-credentials 复制至 ~/.config/git/credentials；git ls-remote 显式远端 rc=0；独占克隆 /work/oa-mergeprep-20261206，tree porcelain=0

## 待填章节
1. 现 main 回读与主头漂移 / 文件面交叉 / turn.ts 同行协调面
2. closeout 对现 main 逐文件 diff、合入文件面与禁区、生产面只读核对清单（NOT-TESTED 边界）
3. 合入任务书：合入序、双侧回测口径、合入后第6步清单、串行序（Q1/Q4/Q5/Q6 turn.ts 协调）
4. 本地 merge 演练（不推 main）定向校验与冲突登记
5. 终稿标记与缺口
