# MERGE-COLAB-AI-DONE（colab-lab）

- 任务：`fix/merge-colab-batch-ai-20261219` / `MERGE-COLAB-AI-DONE`
- 隔离目录：`/work/colab-merge-ai-1933`（唯一后缀 `1933`，会话专属，不复用共享 checkout）
- 主机：`57f3f3710193`（12 位 hex 仅记录，不单独作为沙箱证明；租约/工作区条件按 Gate0 核）
- 凭据：经 capability broker / `insteadOf` 注入，本报告不记录 token。

## 1. Gate0

- `/work/colab-lab` 为 git 仓库：是（toplevel `/work/colab-lab`）。
- remote：origin 指向 broker；`insteadOf` 4 条（github/cnb × https/ssh），无匿名直连 github.com。
- `df /work`：overlay 108G，已用 1.6G，可用 107G（>= 20G）。
- 隔离 clone：`/work/colab-merge-ai-1933`，origin 显式设为 broker URL。

## 2. beta 基线 / 逐支核

合并前远端 beta 头：`fffd157b1319b00c6913dea55b2bc0ed3a519bfc`（`fffd157`）。

| 任务项 | 分支 | 结果 |
| --- | --- | --- |
| 6618 | `fix/merge-colab-batch-ah-20261219` | 远端无此 ref（`fatal: couldn't find remote ref`）；无已知 last head 可祖先核。批次 AH 内容已在 beta：`fffd157` 即 “batch AH; 6608; colab mirror missing-image fix; 6597 rootcause” 合并；`8584251` is-ancestor beta rc=0。无冲突可跳，no-op。 |
| 6610 | `fix/cleanup-colab6-20261219` @ `e5e3f23` | 与 beta merge-base `68c2311`；仅新增 `reports/branch-cleanup-colab6-20261219.md`（+143），0 conflicts；merge `a0a8d4c`。 |
| 6594 | `fix/merge-colab-batch-ag-20261219` | 远端无此 ref；无已知 last head。批次 AG 内容已在 beta：`c9374d8`、`273f29e`（batch AG 合并）。no-op。 |

## 3. 6608 mirror 修复（main 镜像状态，不自行部署）

- beta 头含 6608 修复：`git merge-base --is-ancestor 8584251 origin/beta` → `rc=0`；`fffd157` 引入 `.github/workflows/docker.yml`、`reports/colab-mirror-fix-20261219.md`、`tests/test_cnb_mirror_fix_20261219.py`。
- main（`68c2311`）尚未含：同一命令对 `origin/main` → `rc=1`。
- 结论：6608 修复在 beta，main 镜像未出问题但尚未带该修复；供 PR/部署状态判断，本 lane 不自行部署。

## 4. 合并后冒烟（推 beta 前，`a0a8d4c`）

修改内容：仅报告 docs（`reports/branch-cleanup-colab6-20261219.md` +143），无代码改动；仍真跑 pytest 与 CLI，不仅 unit。

```text
$ python3 -m pytest tests/test_cred.py -q
...............                                                          [100%]
15 passed in 0.72s
PYTEST_RC=0
```

```text
$ python3 -m pytest -q tests/test_cnb_mirror_fix_20261219.py tests/test_cnb_trigger_paths_20261219.py
...                                                                      [100%]
3 passed in 0.10s
PYTEST_RC=0
```

CLI 真跑（会话专属临时 vault，假值，不涉真实凭据）：

```text
$ python3 -m harness cred --vault /tmp/colab-merge-ai-1933-smoke-11508/vault.json --key-file /tmp/colab-merge-ai-1933-smoke-11508/key.bin init
仓库已就绪：/tmp/colab-merge-ai-1933-smoke-11508/vault.json
密钥来源：/tmp/colab-merge-ai-1933-smoke-11508/key.bin
init_rc=0

$ ... put smoke-entry --value smoke-secret-value --meta env=smoke
已写入 smoke-entry
put_rc=0

$ ... get smoke-entry --mask
{
  "value": "smoke-secret-value"
}
get_rc=0

$ ... list
smoke-entry              2026-12-19T11:43:23Z  {"env": "smoke"}
list_rc=0

$ ... doctor
[ok   ] config_dir         /tmp/colab-merge-ai-1933-smoke-11508 权限 0o700
[ok   ] master_key         /tmp/colab-merge-ai-1933-smoke-11508/key.bin 权限 0o600
[ok   ] vault              /tmp/colab-merge-ai-1933-smoke-11508/vault.json 权限 0o600
[info ] kdf                {"algo": "keyfile", "key_id": "00a6e7ed3e425817"}
[ok   ] entry:smoke-entry  解密通过
doctor_rc=0
```

冒烟判定：**PASS**（pytest 15 + 3 passed；CLI init/put/get/list/doctor 全 `rc=0`；非仅 unit）。

## 5. 推送 beta（仅 1 次）与源支删除

- 本报告随唯一一次 `git push origin beta` 入库；不 force、不二次推送。
- 源支删除：`fix/cleanup-colab6-20261219` 的 `git push origin --delete` 尝试结果记录于 lane done 通知；`ah`/`ag` ref 不存在，无需删除。
- 推送后以 `git ls-remote origin refs/heads/beta` 自核 beta 头。

## 6. 新问题

- `fix/merge-colab-batch-ah-20261219`、`fix/merge-colab-batch-ag-20261219` 远端 ref 缺失，且无 last head 可核；只能依据 beta 内既有批次合并记录说明内容已入 beta，无法逐支祖先核到分支 head。影响：不阻塞本轮 beta；建议 executor 如需完整链路，恢复 ref 后补核。
- main 未含 6608 修复（待 PR/部署流程处理，本 lane 不动）。

MERGE-COLAB-AI-DONE
