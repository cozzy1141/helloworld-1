# NewAPI Q5 合入执行报告

- 显式远端：`https://github.com/stickland1101/newapi.git`
- 主头基线：`migration/colab-20261126` @ `9c698a3a6954b34a8215d75676b5a7658b60518a`
- Q5 检查点：`migration/q5-merge-20261204` @ `d48a7b4aa2a59452ce1189bab3aa30a9beb4714c`
- 当前工作树：`/work/newapi-q5-c2932-c-20261204`，使用 `tree:0`、sparse/no-checkout 独占恢复。

## Gate0

- credentials：`/work/credstage/.git-credentials`，仅核验元数据 `0600/397B`；已静默复制到 `~/.config/git/credentials` 并保持 `0600`，未读取或打印内容。
- global credential helper：`store`。
- 显式 URL `timeout 60 git ls-remote ... HEAD`：成功（rc=0）；主头 `9c698a3a`，Q5 检查点 `d48a7b4`。
- 仓内 local identity：`newapi-q5-c2932-c <newapi-q5-c2932-c@localhost>`。

## 已完成门禁

- 段 A：package.json union 151 段，`tmp/.gitkeep` 已跟踪；检查点已推送并自证。
- Q5 聚焦安全测试：12/12；D2 断言已与 151 段 union 对齐。
- 双侧 unit：共同 150 段 fail-set 对称差为 0；双方唯一既存失败为 `test_responses_claude_equiv.mjs` 缺少 NQ-02 fixture；候选新增第 151 段 Q5 测试返回 0。

## Segment B 双侧门禁

- 基线 `9c698a3a`：`880/1004 passed`，`121 failed`，`3 skipped`。
- 候选 `d48a7b4a`：`880/1004 passed`，`121 failed`，`3 skipped`。
- 双侧 FAIL 名单：对称差 `0`；候选新增失败 `0`，基线独有失败 `0`。
- 双侧 SKIP 名单：对称差 `0`。
- PASS 名单仅有一项方向性改善：候选通过 `user/groups anonymous -> 200 with public group subset only`，基线对应 `user/groups requires auth (401)`；无新增失败。
- 回测完整 JSON/Markdown 产物已清理。两侧共用的 121 条失败名称见同目录的 `newapi-q5-backtest-failures-20261204.txt`。
- Q5 聚焦安全测试：`12/12`；双侧 unit 增量：共同失败集合对称差 `0`，候选新增第 151 段通过。

## Segment C 终态

- 推前主头复核：`9c698a3a6954b34a8215d75676b5a7658b60518a`，无漂移。
- 候选报告检查点：`af1de230b278d782a699851d9152642908ed4371`。
- 祖先关系校验：主头为候选祖先；普通 push 服务端 fast-forward 成功。
- 主头先快进到 `af1de230b278d782a699851d9152642908ed4371`，随后快进到终报提交 `156da0dce82249fd8188e1cab0fdf61319f35e12`。两次均已用显式 URL `ls-remote` 核验。
- 本次终报勘误修正末行标记，并补存双侧回测失败名单。被测代码与测试文件沿用已通过门禁的版本。

NEWAPI-Q5-MERGE-DONE
