# one-agent 一次重建上架（r3）

- 分支：`oa-rebuild-20261203-r3`
- 任务书：`oa-rebuild2-taskbook-20261203` @ `1d511cba66b01361f2da32d8b8730fe62a2c2b95`
- 项目：`https://github.com/stickland1101/one-agent.git`
- 工作树：`/tmp/oa-rebuild`
- 后端：`gptload`
- 模型：`gpt-6.1-sol`

## Gate0

- 凭据文件：`/work/credstage/.git-credentials` 存在；值未写入报告。
- credential helper：`store --file=/work/credstage/.git-credentials`。
- `ls-remote`：rc=0。
- main 实测头：`35b20c99af7d86287879320836a23402df4be53c`。
- vault hint：main 已包含 `58a5520` 合入提交及 `35b20c9` 最终元数据修订。
- 当前头：main，待执行完整套件、双构建、门禁、部署和真机验证。

## 构建计划

1. 全量套件与双 tsc 基线。
2. 两次 `build:wave3`，逐文件 sha256 对比，并登记与 main `public/` 树差异。
3. B0–B6、V0–V6、线上入口闭包和旧入口 404。
4. push 前复查 main 头；普通 push 上架，部署后 agent-browser 真任务验证。
5. 补全本报告并随提交推送。

OA-REBUILD3-WIP
