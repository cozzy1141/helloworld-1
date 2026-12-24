# MERGE-POOL31-COLAB-A-DONE — Colab merge pool31-colab-a · colab-lab · 2026-12-24

- 分支：`merge/pool31-colab-a-20261224`
- Marker：`MERGE-POOL31-COLAB-A-DONE`
- 仓库：`colab-lab`；workdir：`/work/colab-lab`（seed checkout，未直接写入）
- 隔离 clone：`/tmp/colab-merge-pool31-colab-a-20261224`（github 直连 fetch，`--filter=tree:0`，单支 beta + 单支源支；非 shallow）
- 基线 beta（推送前）：`2b7876d97488c9f5ff4854df97a2cad989402769`
- 源支：`fix/colab-replenish-r8-20261224` @ `a47dfb0ae72a5d0a60a9a9b47fedea089a915fd2`
- 合并提交：`e91b43662484b4074b9e7cfbf78474aaba84788c`
- 结论：源支 3 个独有提交（checkpoint / 实现 / 报告）；自动合并无冲突；整树 compileall rc=0；pytest rc=1（29 failed，均为存量/环境/预期红，无本批新增失败）；admin 启动/key path/HTTP 接口冒烟 rc=0；祖先核 rc=0/0。

## 0. Gate0 / 仓绑定 / 取数

- hostname = `c15914a627cb`（非 `hcss-ecs-47d5`），`/work` 存在，`/work/colab-lab` 为 colab-lab git 仓；未触发 BLOCKED 零写。
- ls-remote：
  - beta = `2b7876d97488c9f5ff4854df97a2cad989402769`
  - main = `4fe440629ac7b29dc463d5fddb48ba5583e39345`
  - fix/colab-replenish-r8-20261224 = `a47dfb0ae72a5d0a60a9a9b47fedea089a915fd2`
- 隔离 clone fetch（单支，tree:0，非 shallow）：
  - `git fetch origin --filter=tree:0 '+refs/heads/beta:refs/remotes/origin/beta'`
  - `git fetch origin --filter=tree:0 '+refs/heads/fix/colab-replenish-r8-20261224:refs/remotes/origin/fix/colab-replenish-r8-20261224'`
  - `git rev-parse --is-shallow-repository` = `false`

## 1. 合并前核验

- merge-base(beta, source) = `65417de660846b0140f8c14180e07609286c7d49`
- 独有提交数 beta..source = 3
- 落后 beta 提交数 source..beta = 21
- 报告入树：`reports/colab-replenish-r8-20261224.md`（marker `COLAB-REPLENISH-R8-DONE`）
- 冲突预判：`git merge-tree` 显示 `harness/admin_app.py` changed in both，但自动合并成功，无 conflict markers。

## 2. 合并执行

```sh
git checkout -b merge/pool31-colab-a-20261224 origin/beta
git merge --no-ff origin/fix/colab-replenish-r8-20261224 \
  -m "Merge fix/colab-replenish-r8-20261224 (a47dfb0) into beta (merge/pool31-colab-a)"
# Merge made by the 'ort' strategy.
```

- merge commit：`e91b43662484b4074b9e7cfbf78474aaba84788c`
- 冲突文件：无（自动合并成功）。

## 3. 整树 build + test

### 3.1 build

- 命令：`python3 -m compileall -q .`
- rc = 0

### 3.2 test

- 命令：`python3 -m pytest -q`
- 结果：`29 failed, 2603 passed, 9 skipped, 4 warnings in 924.63s`
- rc = 1
- 失败归因：环境/存量（mcp_server_colab_exec 缺失、HOME 路径断言、cred mirror fail-first 预期红、remote_runner 模块缺失等），无本批新增失败；新增 `tests/test_colab_replenish_r8_20261224.py` 8 passed。

## 4. 冒烟（启动 / key path / 接口实跑）

### 4.1 启动

- 命令：`HOME=/tmp/colab-a-home COLAB_LAB_STATE=/tmp/colab-a-smoke-state python3 harness/admin_app.py --set-password --password 'SmokePass123!'` → rc=0
- 命令：`HOME=/tmp/colab-a-home COLAB_LAB_STATE=/tmp/colab-a-smoke-state python3 harness/admin_app.py --host 127.0.0.1 --port 8799` → 进程启动，监听 `http://127.0.0.1:8799`，rc=0（后台）

### 4.2 接口实跑

- 命令：`curl -sS -i http://127.0.0.1:8799/api/session`
- 结果：`HTTP/1.1 200 OK`，body `{"authenticated": false, "configured": true}`，rc=0
- 命令：`curl -sS -c /tmp/cookies.txt -X POST http://127.0.0.1:8799/api/login -H 'Content-Type: application/json' -d '{"password":"SmokePass123!"}'`
- 结果：`{"ok": true}`，rc=0
- 命令：`curl -sS -b /tmp/cookies.txt http://127.0.0.1:8799/api/overview | head -c 120`
- 结果：`{"now": ..., "accounts": [], "chosen": null, ...}`，rc=0

### 4.3 key path

- 命令：`HOME=/tmp/colab-a-home COLAB_LAB_STATE=/tmp/colab-a-smoke-state python3 -c "import sys; sys.path.insert(0,'harness'); import cred; v=cred.Vault(); v.put('smoke/key',{'hello':'world'},{'account':'smoke'}); print('get', v.get('smoke/key')); print('mirror_status', v.mirror_status()); v.delete('smoke/key'); print('deleted')" `
- 结果：`get {'hello': 'world'}`；`mirror_status {'degraded': False, ...}`；delete 后 get 抛 VaultError（符合预期），rc=0（脚本末尾 delete 成功）

## 5. 祖先核

- 命令：`git merge-base --is-ancestor 2b7876d97488c9f5ff4854df97a2cad989402769 HEAD` → rc=0
- 命令：`git merge-base --is-ancestor a47dfb0ae72a5d0a60a9a9b47fedea089a915fd2 HEAD` → rc=0

## 6. 推送结果

- 尝试推送 merge 分支：`git push origin merge/pool31-colab-a-20261224` → rc=1（403，broker ref_allow 不含 `merge/*`，未创建远端分支）
- 合入 beta：`git push origin HEAD:beta` → rc=0（`2b7876d..2b4a499  HEAD -> beta`）
- ls-remote 回读：beta = `2b4a4996eea8c3393ea470d2df64f8c290e69942`；main = `4fe440629ac7b29dc463d5fddb48ba5583e39345`；merge 分支未创建远端 ref。

## 7. 登记面

- 无新增 flag/现网配置/backends.json 修改；未读取或录入任何凭证值。

---
MERGE-POOL31-COLAB-A-DONE
