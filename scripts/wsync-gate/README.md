# wsync 四仓 provisioning 判定器（PLAN §0:23）

- 输入探针行：repo/dir_exists/git_exists/head_sha/expected_head/origin_url/push_url/expected_origin_url/expected_push_url；期望仓清单参数化（默认 bridge/colab-lab/okx/newapi 占位）。
- 逐仓 ready/missing_dir/broken_git/head_mismatch/url_mismatch；缺口清单带修复动作与 clone tier（merge 绑定 full、其余 partial，与 clonetier 接线口径一致）。
- rc PASS=0/FAIL=1/UNKNOWN=3（探针缺字段/空输入不填假值）。
- fail-first：red.log rc1 → green.log 8/8 rc0。
- 未做：bridge workspace_provision 接线（空仓租约四仓同步 checkout）+真租约探针+Gate0 复验，owner 主会话，截止 2026-12-26。术语 session。
