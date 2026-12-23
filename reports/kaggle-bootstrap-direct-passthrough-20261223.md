# Kaggle bootstrap direct-fetch 残留小修（KAGGLE-BOOTSTRAP-PASSTHROUGH-DONE）

- 分支：`fix/kaggle-bootstrap-direct-passthrough-20261223`
- 基线：`beta` = `fc9ed84`（`main` = `897afbf`，两者 tree 相同；ls-remote 实核）
- 隔离 worktree：`/tmp/kaggle-passthrough-20261223T142331-74897/repo`（唯一后缀，会话专属）
- Gate0：hostname 为 12 位 hex 租约正常形态，`/work` 存在；绑仓 `colab-lab` 正确
  （origin fetch=github 直连，pushurl=broker）。

## 变更

1. `kaggle/bootstrap.py::start_bridge`
   - serve argv 增加 `-env-passthrough BRIDGE_CRED_DIRECT_FETCH`；
   - 子进程 env 增加 `BRIDGE_CRED_DIRECT_FETCH=1`。
   - 与 Colab `start_bridge` 同形态：serve 只透传显式列出的变量，cred install/doctor
     在 kernel 子进程里必须继承 direct 形态，否则 fetch 又被导流到 broker。
2. `harness/gitcred_capability.py`
   - 通用 helper 常量 `CAPABILITY_HELPER` 由 `!cred-git-helper` 对齐为
     `!cred-git-helper --direct`（与 `colab_templates`、`workspace_provision` 同值）。
3. 新增 `tests/test_kaggle_bootstrap_direct_passthrough_20261223.py`
   - 失败夹具：start_bridge 的 argv/env passthrough；通用 helper 常量。
   - 冒烟：capability 片段在临时 HOME 真跑 `git config`，再读回 pushInsteadOf
     双 URL（https/ssh）、host-scoped `--direct` helper、useHttpPath，并确认无 insteadOf。

## 先失败夹具（beta 现网形态，pre-fix）

```text
$ git stash push -- kaggle/bootstrap.py harness/gitcred_capability.py
$ PYTHONPATH=.../pydeps python3 -m pytest -q tests/test_kaggle_bootstrap_direct_passthrough_20261223.py
FAILED ...::test_start_bridge_sets_and_passes_direct_fetch
FAILED ...::test_gitcred_capability_generic_helper_is_direct
2 failed, 1 passed in 6.13s
rc=1
```

失败原文（helper）：

```text
E       AssertionError: assert '!cred-git-helper' == '!cred-git-helper --direct'
```

失败原文（passthrough）：

```text
E       ValueError: '-env-passthrough' is not in list
```

## PASS_TO_PASS（fix 后）

```text
$ PYTHONPATH=.../pydeps python3 -m pytest -q \
    tests/test_kaggle_bootstrap_direct_passthrough_20261223.py \
    tests/test_kaggle_gitcred_staging.py \
    tests/test_kaggle_bootstrap_register_wiring.py \
    tests/test_gitcred_capability.py \
    tests/test_bootstrap_cred_direct_fetch_20261223.py \
    tests/test_gitcred_renew_socket_provision_20261218.py \
    tests/test_workspace_provision_stage_repo_env_20261218.py \
    tests/test_kaggle_bootstrap_pi_acp_mjs.py \
    tests/test_kaggle_claim_doc_register_name.py \
    tests/test_colab_cred_helper_install_20261215.py
133 passed in 132.58s (0:02:12)
rc=0
```

## 修改模块冒烟（真关键路径，不真起 Kaggle 租约）

- 模块：`kaggle/bootstrap.py` + `harness/colab_templates.py::_GIT_CRED_CAPABILITY_TEMPLATE`
- 命令：上节 pytest 中的 `test_start_bridge_sets_and_passes_direct_fetch` 与
  `test_capability_template_generates_direct_fetch_config`
- rc/结果：`rc=0`，`3 passed`（新文件单独跑）。
  - `start_bridge` 真实调用，假 Popen 捕获真实 argv/env：
    `-env-passthrough BRIDGE_CRED_DIRECT_FETCH` 且 env 值为 `1`；token 不进 argv。
  - 真生成 `$HOME/.gitconfig` 后实读：
    `credential.https://github.com.helper = !cred-git-helper --direct`；
    `url.https://cred.example/v1/git/git/github/.pushInsteadOf` =
    `https://github.com/`、`git@github.com:`；`.insteadOf` 不存在；
    `credential.https://github.com.useHttpPath = true`。

## 登记面清单

- registry/env 登记：无新增 env 键。复用既有 `BRIDGE_CRED_DIRECT_FETCH`
  （`colab_templates` / `provider_bootstrap` / `bridge_executor` 已在用），
  未改任何 registry 文件。
- 双写面：无新增独立双写面。`start_bridge` 内 argv passthrough 与子进程 env
  是同一语义的成对写入（serve 只透传显式列出的变量）；helper 值仍由
  `colab_templates` 模板写配置，`gitcred_capability` 常量只做对齐，不另建写入面。
- 与在飞/已结算未合支文件重叠：已核 `feat/colab-cred-db-20261223`、
  `fix/cred-traffic-s2-mirror-gate-20261223`、`fix/kaggle-supply-check-20261223`，
  均未改 `kaggle/bootstrap.py`、`harness/gitcred_capability.py` 或本新增测试
  （它们改 `colab_templates`/`provider_bootstrap`/`workspace_provision` 及别家测试）。
  已结算未合支：`fix/bootstrap-cred-direct-fetch-20261223`（7db8e80）已合入
  beta `fc9ed84`，不是未合支。原任务支 ls-remote 不存在，无同题重复提交可续。
- schema/表登记：无。纯代码 + 测试，无数据库 schema 或表变更。

## 新问题

无。
