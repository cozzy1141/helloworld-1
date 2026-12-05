# PLUG-PROVIDER 复验 FAIL 修复（feat/plug-provider-20261206）

完成标记：**PLUG-PROVIDER-FIX-DONE**（终裁见文末，骨架阶段 TBD）

- 被修分支：`feat/plug-provider-20261206`，Gate0 头 `c3aebfbb5f34d58954a53535dc80f85acbc622ed`
- 复验报告：`verify/plug-provider-20261206` @ `3723c4602ced47fafa292cdd74fc658b0ade3b7a`
  的 `reports/plug-provider-reverify-20261206.md`（裁决 FAIL，唯一阻塞 §6.2）
- 远端（显式 URL，未从租约文件推断）：`https://github.com/stickland1101/colab-lab.git`
- 模式：分支-only 实施修复，不合 main；后端 pi-remote（本会话即是），网关主位 Tinsel（未切模型）

## Gate0（通过）

| 项 | 结果 | 证据 |
| --- | --- | --- |
| 凭据落位 | PASS | `mkdir -p ~/.config/git`；`/work/credstage/.git-credentials` 拷入 `~/.config/git/credentials` 并 `chmod 600`（`~/.git-credentials` 同源亦可达） |
| `git ls-remote` 显式 URL | PASS rc=0 | `feat/plug-provider-20261206`=`c3aebfbb5f34d58954a53535dc80f85acbc622ed`；`verify/plug-provider-20261206`=`3723c4602ced47fafa292cdd74fc658b0ade3b7a`；`main`=`90c0ddedbeb58ba03532560105dba5389413df1b`（与复验收尾一致，暂无再漂移；rebase 前再 fetch 复核） |
| 本地工作树 | PASS | `/work/colab-lab-plug-provider-20261206` 干净，HEAD=`c3aebfb`，origin=显式 URL |

## 修复计划（按复验报告）

1. §6.2 FAIL：`publish_dash_state` 补齐冻结契约三键 `updated_at`/`backends`/`events`，保持旧键向后兼容（`updated` 等保留），附最小复现转绿证据。
2. §5 附注：`provider_bootstrap.py:60` `DEFAULT_PI_PACKAGE` 默认改 `1.8.0`；同步受影响测试的默认版本断言。
3. 重跑 `test_executor_lease`、状态机/四门/幂等/落盘恢复/offboard 顺序相关测试、dash schema 键集断言；与基线失败集对称差 0。
4. 先 rebase 到当前 `main` 再修；`merge-tree` 复核 0 冲突。

## 结果（TBD，修复中）

- 最小复现（修复前）：TBD
- 最小复现（修复后）：TBD
- 定向测试：TBD
- 对称差：TBD
- rebase / merge-tree：TBD
- 远端回读头：TBD

PLUG-PROVIDER-FIX-DONE
