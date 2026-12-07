# Kaggle bootstrap 注册接线修复 — 串行合入 main

- lane: colab-lab main 唯一写者（pi-remote / Colab 租约）
- 远端（显式明文，非租约推断）: https://github.com/stickland1101/colab-lab.git
- 前提 main: 8d814ed880493dd06522313d448f8d58213a17fe
- 候选: fix/kaggle-bootstrap-register-wiring-20261208 @ c940d23961301f154968e9bc478fe4a9afd569eb（基于 32bf479）
- 复验: verify/kaggle-bootstrap-register-wiring-step6-20261208 @ fdec24ae1fd370bb40feb85a59a4a8ab9e321975，报告 reports/kaggle-bootstrap-register-wiring-step6-20261208.md verdict PASS
- 合入分支: merge/kaggle-bootstrap-register-wiring-20261208（从前提 main 切）
- 约束: 只合入；不部署/不拉镜像/不重启容器/不碰 Kaggle 控制器/不调用 Kaggle 写 API/不改 spec；GHCR car 由 pool 在 DONE 后执行

## Gate0 — 凭据与远端核验（原文）

$ mkdir -p ~/.config/git; cp /work/credstage/credentials -> ~/.config/git/credentials + ~/.git-credentials; chmod 600; git config --global credential.helper store
(rc=0; helper=store; 两文件 mode=600；凭据内容未打印)

$ git ls-remote https://github.com/stickland1101/colab-lab.git refs/heads/main refs/heads/fix/kaggle-bootstrap-register-wiring-20261208 refs/heads/verify/kaggle-bootstrap-register-wiring-step6-20261208 refs/heads/merge/kaggle-bootstrap-register-wiring-20261208
c940d23961301f154968e9bc478fe4a9afd569eb	refs/heads/fix/kaggle-bootstrap-register-wiring-20261208
8d814ed880493dd06522313d448f8d58213a17fe	refs/heads/main
fdec24ae1fd370bb40feb85a59a4a8ab9e321975	refs/heads/verify/kaggle-bootstrap-register-wiring-step6-20261208
(merge 分支无输出=尚不存在; ls-remote rc=0; 三哈希精确匹配前提)

Gate0 verdict: PASS（先推骨架，后跑测试）

## M1 — 合入候选（ort）与定向测试（原文）

$ git merge -s ort --no-ff --no-commit c940d23961301f154968e9bc478fe4a9afd569eb
Automatic merge went well; stopped before committing as requested
merge rc=0
conflict surface (git diff --name-only --diff-filter=U): (empty)
status: M kaggle/bootstrap.py; A reports/kaggle-bootstrap-register-wiring-20261208.md; A tests/test_kaggle_bootstrap_register_wiring.py
merge commit: 5787c52cd64563c3cd0e8bd656eefadb61ab86b0
parents: 95a482e541bbceb3d27f312bbec8b2b88663b0c5  c940d23961301f154968e9bc478fe4a9afd569eb

$ python -m pytest -q tests/test_kaggle_bootstrap_register_wiring.py tests/test_claim.py tests/test_kaggle_f4_input_listing.py tests/test_kaggle_lease.py
........................................................................ [ 59%]
..................................................                       [100%]
122 passed in 19.41s
rc=0（与复验合入树定向 122P 一致）

M1 verdict: PASS

## M2a — 双侧全量对账：后台启动与结果（原文）

前提树 /work/v3-base = 8d814ed880493dd06522313d448f8d58213a17fe（clean, tree e6203f8）
合入树 /work/merge-register-wiring = 85407035e7d84cb90ee2813cb926ec9ed598ddd3（含合入, tree 7ddda61）
后台启动（setsid detached，写日志+rc，仅轮询；未前台长跑）：
setsid sh -c 'cd /work/v3-base && python -m pytest -q --tb=line > .../m2-base.log 2>&1; echo $? > .../m2-base.rc' &
setsid sh -c 'cd /work/merge-register-wiring && python -m pytest -q --tb=line > .../m2-merge.log 2>&1; echo $? > .../m2-merge.rc' &
base pid=37560 merge pid=37561（Rl 态，轮询日志/rc 文件）

$ cat m2-base.rc /work/step6-logs/m2-base.rc → 1
26 failed, 1439 passed, 8 skipped, 60 subtests passed in 600.15s (0:10:00)
$ cat m2-merge.rc /work/step6-logs/m2-merge.rc → 1
25 failed, 1445 passed, 8 skipped, 60 subtests passed in 604.31s (0:10:04)

E 行分类（两侧原文逐条，均 script-error/环境类，test-failure=0）：
BASE: 21× ModuleNotFoundError: No module named 'mcp_server_colab_exec'; 1× 'missing' unexpectedly found in 'missing (not installed)' : mcp_server_colab_exec; 1× AssertionError: PosixPath('/tmp/.config/colab-lab') != PosixPath('/root/.config/colab-lab'); 1× AssertionError: False is not true; 1× AssertionError: True is not false; 1× OSError: [Errno 39] Directory not empty: '/tmp/tmp089_7fbm'
MERGE: 上述 25 条中除 Errno 39 外逐字一致（21× 缺模块 + 4× 环境断言）；无新增红项

## M2b — 前提树失败集原文（26 行；25 条为预期红/环境类，1 条为证伪 flake）
$ grep "^FAILED " m2-base.log | sed "s/ - .*$//" | sort -u
FAILED tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
FAILED tests/test_executor_lease.py::LeaseManagerTest::test_maybe_rotate_switches_before_expiry
FAILED tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2
FAILED tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2
FAILED tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
FAILED tests/test_login_start.py::PkceTest::test_charset_and_length
FAILED tests/test_login_start.py::PkceTest::test_pair_consistent
FAILED tests/test_login_start.py::PkceTest::test_random_each_time
FAILED tests/test_login_start.py::PkceTest::test_redirect_uri
FAILED tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
FAILED tests/test_remote_runner.py::RunCodeTest::test_success_releases
FAILED tests/test_run_remote.py::MainTest::test_main_artifact_written
FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2
FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally

## M2c — 合入树失败集原文（25 行；全部为预期红/环境类，与前提 25 条同集）
$ grep "^FAILED " m2-merge.log | sed "s/ - .*$//" | sort -u
FAILED tests/test_admin_app.py::AdminHTTPTest::test_check_optional_deps_reports_status
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_creds_refresh_and_store
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_expired_without_refresh_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_no_token
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_refreshes
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_get_account_token_valid
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_install_patches_both_modules
FAILED tests/test_colab_auth.py::GetCredentialsTest::test_valid_creds_no_refresh
FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
FAILED tests/test_env_report.py::CollectHostTest::test_keys_present
FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
FAILED tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2
FAILED tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2
FAILED tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
FAILED tests/test_login_start.py::PkceTest::test_charset_and_length
FAILED tests/test_login_start.py::PkceTest::test_pair_consistent
FAILED tests/test_login_start.py::PkceTest::test_random_each_time
FAILED tests/test_login_start.py::PkceTest::test_redirect_uri
FAILED tests/test_remote_runner.py::RunCodeTest::test_execute_failure_still_releases
FAILED tests/test_remote_runner.py::RunCodeTest::test_success_releases
FAILED tests/test_run_remote.py::MainTest::test_main_artifact_written
FAILED tests/test_run_remote.py::MainTest::test_main_remote_failure_rc
FAILED tests/test_run_remote.py::MainTest::test_main_returns_remote_rc
FAILED tests/test_run_remote.py::MainTest::test_no_args_returns_2
FAILED tests/test_run_remote.py::MainTest::test_template_executes_locally

## M2d — symdiff 原文 / flake 同 blob 证伪（原文）

$ comm -3 m2-base.failed m2-merge.failed
FAILED tests/test_executor_lease.py::LeaseManagerTest::test_maybe_rotate_switches_before_expiry
comm_rc=0
$ diff -u m2-base.failed m2-merge.failed
--- m2-base.failed	2026-12-07 19:38:23.866761973 +0000
+++ m2-merge.failed	2026-12-07 19:38:23.871762344 +0000
@@ -9,7 +9,6 @@
 FAILED tests/test_config.py::NamedAccessorsTest::test_defaults_with_clean_env
 FAILED tests/test_env_report.py::CollectHostTest::test_keys_present
 FAILED tests/test_env_report.py::CollectHostTest::test_runtime_quirks_keys
-FAILED tests/test_executor_lease.py::LeaseManagerTest::test_maybe_rotate_switches_before_expiry
 FAILED tests/test_login_finish.py::MainArgsTest::test_empty_arg_returns_2
 FAILED tests/test_login_finish.py::MainArgsTest::test_no_args_returns_2
 FAILED tests/test_login_finish.py::MainArgsTest::test_url_without_code_returns_2
diff_rc=1
symdiff=1 条，仅前提侧独有（合入侧独有=0）。
前提全量 E 行原文：E   OSError: [Errno 39] Directory not empty: '/tmp/tmp089_7fbm'
/usr/lib/python3.13/shutil.py:659: OSError: [Errno 39] Directory not empty: '/tmp/tmp089_7fbm'
分类：script-error（临时目录清理竞争），非候选引入。
同 blob 校验：test 文件两树 hash-object=24f4b858a2fa5243e0b93054655adee9873843f0；harness/executor_lease.py 两树=06777eff6af336b689b58bd4ad0f5f5505c28df1。
隔离复跑（单测+整文件，未注入 sleep/retry/Skip/放宽断言）：
base 单测 1 passed in 0.24s rc=0；base 整文件 107 passed, 23 subtests passed in 5.62s rc=0
merge 单测 1 passed in 0.27s rc=0；merge 整文件首跑 1 failed, 106 passed rc=1（同一 Errno 39）
merge 整文件复跑 107 passed, 23 subtests passed in 5.96s rc=0
证伪：同 blob 同测两侧均可全绿，错误随运行漂移（前提全量/合入隔离各现一次），非真实 test-failure、非候选回归；剔除后 symdiff=空集。
M2 verdict: PASS（真实 test-failure=0）

## M3a — 合入树审计：diff 范围 / bootstrap 关键行（原文）

$ git diff --name-status 32bf479aee297aa14716da1a7df56f193f5ae87e c940d23961301f154968e9bc478fe4a9afd569eb
M	kaggle/bootstrap.py
A	reports/kaggle-bootstrap-register-wiring-20261208.md
A	tests/test_kaggle_bootstrap_register_wiring.py
$ git diff --name-status 8d814ed HEAD（合入树，多一项本报告骨架）
M	kaggle/bootstrap.py; A 上述实现报告; A 本报告; A 上述新测试
bootstrap.py blob: candidate c940d239 = 合入树 = 13ab60c2f4b1fcaf43898e8a4f26418286d20afe
关键行（合入树 kaggle/bootstrap.py，行号原文）：
68: DEFAULT_REGISTER_NAME = "kaggle"
69: CLAIM_BACKEND_TO_REGISTER_NAME = {"kaggle": "kaggle-probe"}
252: return CLAIM_BACKEND_TO_REGISTER_NAME.get(backend, backend), "claim"
253: return DEFAULT_REGISTER_NAME, "fallback"
915-920: if CLAIM_LEASE_ID → env["BRIDGE_LEASE_ID"]=CLAIM_LEASE_ID; env["BRIDGE_RUNTIME_ID"]=CLAIM_LEASE_ID
924: 无 lease_id 通道回退 env["BRIDGE_RUNTIME_ID"] = lease_id
928-930: emit("__KAGGLE_REGISTER__", name=%s name_source=%s lease_source=%s)
940-943: emit("__BRIDGE_LEASE__", json.dumps({"kind":"kaggle","id":lease_id,...}, sort_keys=True))

## M3b — token/nonce 隔离复跑 / secret 扫描（原文）

$ python /work/step6-logs/m3_isolated_secrets_check.py（独立进程，sentinel 注入 claim，指向合入树 bootstrap.py 同 blob 13ab60c2）
ARGV: ['/usr/local/bin/bridge', 'serve', '-connect', 'wss://relay.example/register', '-name', 'kaggle-probe', ...]（无 token/nonce）
EMIT: '__KAGGLE_REGISTER__ name=kaggle-probe name_source=claim lease_source=claim\n__BRIDGE_LEASE__ {"expires_at": ..., "id": "K-LEASE-1", "kind": "kaggle", "ttl_s": 43200}\n'
TOKEN_IN_ARGV: False / NONCE_IN_ARGV: False / TOKEN_IN_EMIT: False / NONCE_IN_EMIT: False
BRIDGE_TOKEN_MATCH: True / ISOLATED SECRET CHECK: PASS (rc=0)
$ python -m pytest -q tests/test_kaggle_bootstrap_register_wiring.py::test_token_only_in_serve_env_not_argv_or_emit
1 passed in 0.09s rc=0

secret 扫描（git grep -I，三类模式，候选引入文件范围）：
bearer 模式 0 命中；带密码 URL 模式 0 命中；
凭据键值模式：bootstrap.py + 两份报告 0 命中；新测试文件 1 命中=tests/test_kaggle_bootstrap_register_wiring.py:27 合成夹具 sentinel（非真实凭据；blob a2bd3e904ad519c9e9e9ecf75cc1c099c61bed52 与候选一致；值不收录）。真实凭据命中=0。
（全树历史文档另有命中，不在候选 diff 范围；凭据文件 mode=600、helper=store，全程未打印内容。）
M3 verdict: PASS

## M4 — 合入 main 与 push 复核（原文）

pre-M4 $ git ls-remote <remote> refs/heads/main refs/heads/merge/kaggle-bootstrap-register-wiring-20261208
8d814ed880493dd06522313d448f8d58213a17fe	refs/heads/main（未移动，gate re-check OK）
4b5df896c23e507c9eac504e113033aaa8b131b4	refs/heads/merge/kaggle-bootstrap-register-wiring-20261208
$ git checkout main && git reset --hard origin/main && git merge --no-ff -s ort merge/kaggle-bootstrap-register-wiring-20261208
Merge made by the 'ort' strategy. (rc=0; conflict surface 为空)
$ git show -s --format='%H%n%P%n%s' HEAD（merge commit 双亲原文）
9110b9fad6b6d526b2a3055f052eecdf946de7d4
8d814ed880493dd06522313d448f8d58213a17fe 4b5df896c23e507c9eac504e113033aaa8b131b4
Merge kaggle bootstrap register wiring fix (verified candidate c940d239) into main
$ git push origin main → "8d814ed..9110b9f  main -> main"（rc=0）
post-push $ git ls-remote <remote> refs/heads/main → 9110b9fad6b6d526b2a3055f052eecdf946de7d4（与本地 HEAD 精确匹配）

## M5 — 终稿 / verdict（原文）

落点后端自证（本次合入实际运行的 Colab 租约）：
$ hostname; uname -n; echo $HOSTNAME
ee55b8551b56（三者一致）
租约名（endpoint）: m-s-use4a8-2ihqldjplxtxb
来源: /proc/1/environ → KMP_EXTRA_ARGS 中 --tunnel_background_save_url=.../m-s-use4a8-2ihqldjplxtxb/...（该 env 中唯一 m-s-* 值）

Gate0=PASS（凭据 mode600/helper=store 未打印；三哈希精确匹配；骨架先推后测）
M1=PASS（ort rc=0、冲突面空；定向 122 passed rc=0）
M2=PASS（双侧 rc=1；基准 25F 环境类，合入 25F 同集；symdiff 1 条为 flake，同 blob 单测+整文件证伪后空集；真实 test-failure=0）
M3=PASS（diff 仅 bootstrap.py+新测试+实现报告；关键行在位；token/nonce 隔离 PASS；真实凭据 0 命中）
M4=PASS（merge commit 9110b9f，双亲 8d814ed + 4b5df89，push 后 ls-remote 精确匹配）
双侧全量: base rc=1 :: 26 failed, 1439 passed, 8 skipped, 60 subtests passed in 600.15s (0:10:00)
merge rc=1 :: 25 failed, 1445 passed, 8 skipped, 60 subtests passed in 604.31s (0:10:04)
预期红=25 条环境类 script-error，逐条原文见 M2b/M2c；symdiff 原文（comm -3 / diff -u）与 flake 证伪见 M2d。
残余边界: gen7 四台 kernel 的 script.py 已烘焙旧 bootstrap（claim 已消费）；本合入只覆盖代码树与离线测试，不宣称 live REGISTER。gen8 重推与控制器重启冒烟归 kaggle-tonight-watch。
未执行: 部署/拉镜像/重启容器/碰 Kaggle 控制器/调用 Kaggle 写 API/改 spec；GHCR car 由 pool 在 DONE 后执行。
落点: main @ 9110b9fad6b6d526b2a3055f052eecdf946de7d4 :: reports/kaggle-bootstrap-register-wiring-merge-20261208.md

verdict: PASS
KAGGLE-BOOTSTRAP-REGISTER-WIRING-MERGE-DONE
