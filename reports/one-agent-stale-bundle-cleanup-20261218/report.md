# one-agent 陈旧 bundle 清理（2026-12-18）

- 分支：`fix/one-agent-stale-bundle-cleanup-20261218`
- marker：`ONE-AGENT-STALE-BUNDLE-CLEANUP-DONE`
- 基线：`beta=08e862d`（`08e862dd0c361937356adfd7ca19e6d3ca8740ff`）
- 隔离 clone：`/tmp/lane-one-agent-stale-bundle-20261218/repo`
- Gate0：hostname=`fa2a629923d6`（非 `hcss-ecs-47d5`）；`/work/one-agent` 仅有 `.pi`、无 `.git`，按现网预期处理；`df` 可用 107G（≥20G）；`git config --global --get-regexp insteadOf` 已有 GitHub broker rewrite；隔离 clone 成功且 `git ls-remote origin beta` 有头。PASS。
- lane_notify：start 已发（Gate0 通过后）。

## 结论（checkpoint）

以当前入口 `wave3-app-CHuEiZOY.js` 为根的闭包 25 个文件；以上一次 live 入口 `wave3-app-CQfSJAWS.js` 为根的回滚闭包 25 个文件；两者并集 44 个，正好等于 `public/assets/wave3-app-*` 总数。没有落在“当前引用 ∪ 一套回滚”之外的 wave3 陈旧文件，因此本支删除 0 个。

`index-*.js` 是 CI/回测固定引用的历史 fixture，不是可删的陈旧运行时 bundle；`index-7282b95bd7.css`、`pi-logger-*`、`pi-log-viewer.js`、`pi-tiktoken.js`、`catalog-data-v3.js`、`long-task-evidence.json`、`providers/` 均仍有运行时或测试引用。

（完整删/留清单、引用证据、测试与冒烟结果待补。）
