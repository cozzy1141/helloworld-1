# MERGE-COLAB-BATCH-W-20261219：fix/merge-colab-batch-v-20261219@64371ff 合入 beta

MERGE-COLAB-BATCH-W-DONE

- 仓库：`colab-lab`（`stickland1101/colab-lab`）
- 性质：merge 类（目标 `beta`）。合入 1 支：`fix/merge-colab-batch-v-20261219@64371ff`（6499 结算报告）。`beta` 只 push 一次；未直推 `main`，未 force。
- 本次合入后新建结算报告支：`fix/merge-colab-batch-w-20261219`（含本 marker）。

## Gate0

- 主机名 `2b0a50d903aa`（12 位 hex 不单独证明沙箱）；`/work` 存在，目标仓 `/work/colab-lab` 已是 checkout。
- 隔离目录：`/tmp/lane-merge-colab-batch-w-20261219-27099/`（带 pid 唯一后缀），隔离 clone 于其下 `colab-lab/`。
- `df -h /work`：可用约 **106G**（>= 20G，未拒绝）。
- 现网 gitconfig 已含 `url.<broker>.insteadOf=https://github.com/` 与 `credential.helper=!cred-git-helper`；隔离 clone 走现网 rewrite 与 helper，未匿名克隆私仓。

## 1. 合并前核验

```text
$ git ls-remote --heads origin refs/heads/beta refs/heads/fix/merge-colab-batch-v-20261219
31f675a713ef9cb5d75f8a6504faef09565d8bd4  refs/heads/beta
64371ffd5a24728f0238168c22a632f7cd5ccffc  refs/heads/fix/merge-colab-batch-v-20261219
```

| 项 | 结果 |
|---|---|
| 源支头 | `64371ff`（与任务给定一致） |
| beta 头 | `31f675a`（与任务给定一致） |
| 源支是 beta 祖先 | `rc=1`（否，非 no-op） |
| beta 是源支祖先 | `rc=0`（是） |
| merge-base | `31f675a713ef9cb5d75f8a6504faef09565d8bd4` |
| 源支独有提交 | `1`（`64371ff docs(reports): MERGE-COLAB-BATCH-V-DONE ...`） |
| 差异 | `reports/merge-colab-batch-v-20261219.md | 178 +`（纯报告，无代码/测试/配置） |
| 冲突预判 | 该文件在 beta 不存在，仅新增，无冲突 |
| 报告冒烟节查收 | 有：pytest 15 passed + CLI 真跑（init/put/get/list/doctor 全 rc=0） |

## 2. 合并与推送（beta 仅一次）

```text
$ git merge --no-ff --no-edit \
    -m "merge: fix/merge-colab-batch-v-20261219@64371ff into beta (batch W)" 64371ff
Merge made by the 'ort' strategy.
 reports/merge-colab-batch-v-20261219.md | 178 ++++++++++++++++++++++++++++++++
 1 file changed, 178 insertions(+)
 create mode 100644 reports/merge-colab-batch-v-20261219.md
MERGE_RC=0
# 合并提交 f337e541bb6556cf9da2910190cdf02bb1ddcc8a

$ git fetch origin beta   # 最新 beta 仍为 31f675a，NO_RACE
$ git push origin beta:beta
   31f675a..f337e54  beta -> beta
PUSH_BETA_RC=0
```

推后 `ls-remote`：

```text
f337e541bb6556cf9da2910190cdf02bb1ddcc8a  refs/heads/beta
33305706178acea72886f67eda303481e00bd067  refs/heads/main
```

## 3. 冒烟（合并后，目标头 f337e54）

修改模块：**无**（纯报告合并）。按要求仍复跑 pytest cred 与真 CLI，不仅 unit。

```text
$ python3 -m pytest -q tests/test_cred.py
...............                                                          [100%]
15 passed in 0.80s
PYTEST_RC=0
```

真 CLI（`COLAB_LAB_CONFIG=/tmp/lane-merge-colab-batch-w-20261219-27099/credtest`，不触碰真实凭证库）：

```text
$ python3 harness/cred.py init
仓库已就绪：/tmp/lane-merge-colab-batch-w-20261219-27099/credtest/vault.json
密钥来源：/tmp/lane-merge-colab-batch-w-20261219-27099/credtest/master.key
RC=0

$ python3 harness/cred.py put demo/smoke --from-file /tmp/lane-merge-colab-batch-w-20261219-27099/secret.txt
已写入 demo/smoke
RC=0

$ python3 harness/cred.py get demo/smoke
{
  "text": "smoke-value-42"
}
RC=0

$ python3 harness/cred.py list
demo/smoke               2026-12-19T05:59:22Z  {}
RC=0

$ python3 harness/cred.py doctor
[ok   ] config_dir        /tmp/lane-merge-colab-batch-w-20261219-27099/credtest 权限 0o700
[ok   ] master_key        /tmp/lane-merge-colab-batch-w-20261219-27099/credtest/master.key 权限 0o600
[ok   ] vault             /tmp/lane-merge-colab-batch-w-20261219-27099/credtest/vault.json 权限 0o600
[info ] kdf               {"algo": "keyfile", "key_id": "<redacted>"}
[ok   ] entry:demo/smoke  解密通过
RC=0
```

冒烟判定：**PASS**（pytest 与真 CLI 全 rc=0；非仅 unit）。

## 4. 源支删除尝试与结果

```text
$ git push origin --delete fix/merge-colab-batch-v-20261219
To https://code.stickland.top/v1/cred/v1/git/git/github/stickland1101/colab-lab.git
 - [deleted]         fix/merge-colab-batch-v-20261219
DELETE_RC=0
# 删除后 ls-remote：0 行
```

结果：**删除成功**，未出现 403。

## 5. 头状态汇总

- `beta`：`31f675a` → **`f337e54`**（本次唯一一次 beta push）。
- `main`：`3330570`（未推未动）。
- `fix/merge-colab-batch-v-20261219`：已删除（`DELETE_RC=0`）。
- `fix/merge-colab-batch-w-20261219`：本报告支（含 `MERGE-COLAB-BATCH-W-DONE`）。

## 6. 判定（三态）

- 6499 合并：**PASS**（无冲突，仅 +1 纯报告文件）。
- pytest cred：**PASS**（15 passed）。
- CLI 真跑冒烟：**PASS**（init/put/get/list/doctor 全 rc=0）。
- 源支删除：**PASS**（rc=0）。
- 部署：**未执行**（按要求只合 beta）。

## 7. 新问题

- 无新增问题。
- 备注：隔离 clone 内预先设置了本地 `user.name`/`user.email`（未改全局配置），合并未因 identity 失败。
