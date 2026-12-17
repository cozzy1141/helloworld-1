# CRED-REFRESH-RESIGN-20261217 (P0)

Marker: `COLAB-CRED-REFRESH-RESIGN-CHECKPOINT-1` (checkpoint; final marker at completion)

## 会话迁移与磁盘现状（2026-12-17）

- 上一轮因网关错误发生会话迁移；旧租约在迁移时不可达。迁移前的隔离目录
  `/tmp/lane-resign-20261217-7c1a` 在当前节点不存在（旧主机名
  `6fc7f56d1285`，当前主机名 `31a65de11ae2`），故旧轮次未提交的探针文件与
  临时克隆已丢失；旧轮次尚未改动 repo、未 push，无分支成果可恢复。
- 当前节点按 Gate0 重新核对并通过：hostname=`31a65de11ae2`（≠
  `hcss-ecs-47d5`）、`/work` 存在、磁盘可用 105G（≥20G）。
- 会话专属目录：`/tmp/lane-resign-20261217-31a6/`；克隆通过 broker rewrite
  `https://github.com/stickland1101/colab-lab.git` 完成；基线
  `main=aefb18c92075615792c9fb42404866169f743711`（`git ls-remote` 核对）。
- 保留原有 HOME credential.helper（`!cred-git-helper`）与 insteadOf；
  未读取/回显任何真实 token。

## 验收先行：现网形态夹具复现（已捕获原文）

夹具：过期七值（`BRIDGE_CRED_EXPIRES=2026-12-17T00:00:00Z`、
`MAX_EXPIRES=2026-12-17T06:00:00Z`、fake token `cbt_expired-fixture-0001`）+
正确 gitconfig（helper + insteadOf 到 broker 公开前缀），运行 bridge 4c29f40
`cred doctor -capability-only -no-broker`：

```
rc=1
bridge 4c29f40 credential plane mode=full (ready=false)
  features: dispatch-env,git-helper,lease
  [FAIL] env        7/7 keys expiry=expired (required)
  [ok  ] helpers    helper+lease present (required)
  [ok  ] gitconfig  credential.helper = capability helper (required)
  [ok  ] broker-remote url.<broker>/v1/git/git/github/insteadOf -> https://github.com/ present (required)
  [ok  ] staged-pat no staged PAT on disk
  [ok  ] static-token-env no static token variables
  [ok  ] version    4c29f40
  [ok  ] broker     skipped
```

同一夹具仅把 EXPIRES/MAX_EXPIRES 换成未来时间，doctor rc=0
（`ready=true`、`[ok  ] env        7/7 keys (required)`），证明失败点精确在
capability expiry 而非 helper/gitconfig/rewrite。测试文件中已嵌入该原文
（`tests/test_cred_refresh_resign_20261217.py::EXPIRED_DOCTOR_EXCERPT`）。

## 当前状态

- [x] Gate0、clone、分支、ls-remote 基线
- [x] 现网形态 doctor rc=1 `expiry=expired` 原文捕获
- [x] 验收先行测试（修复前失败）
- [ ] 根因调用方表 / 续期为何没跑
- [ ] 修复：refresh/bootstrap 前过期/临期检查 + 复用 `bridge cred lease renew`/`bootstrap`
- [ ] 测试：重签成功/未过期不重签/临期续期/失败明确报错/token 不入日志
- [ ] 相关 pytest 回归
- [ ] 结算（bridge 缺口、部署顺序、新问题）
