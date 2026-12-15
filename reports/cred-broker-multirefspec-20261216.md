# credbroker multi-refspec / gzip fetch — 20261216 复验与部署缺口

Lane: `lane-multiref0148` · Branch: `fix/broker-multirefspec-20261216`
Marker: `BROKER-MULTIREFSPEC-0148-DONE`
Baseline: `beta` @ `70bc52a52db16cbc66a6aabc76d7096dc1ace39a`
（隔离目录 `/work/bridge-multiref0148-7e839197-beta2`；ls-remote 核对
`fix/broker-multirefspec-20261216` 在开工时远端不存在）

## 结论

**生产 multi-refspec fetch 仍报 HTTP 400，根因是 broker 仍运行旧镜像，
不是 beta 代码缺口。** 本分支不重复修改已入 beta 的 gzip 解码修复
（`b1a91f1`、`4ea47bc`），只补一条生产顺序的端到端回归：
先浅克隆单分支，再经「剥离 Content-Encoding 的 ingress」一次 fetch 全部
分支。该测试在 beta 上 PASS，在已部署版本 `37f345c` 上以生产同款
`expected 'acknowledgments'` FAIL。

## 证据

### 1. 生产探测（2026-12-15T19:47Z）

- `ls-remote` 生产 `beta=70bc52a52db16cbc66a6aabc76d7096dc1ace39a`。
- `git clone --depth 100 --single-branch --branch beta <broker-url>`：rc=0。
- 在浅克隆内执行生产失败命令：

  ```text
  git fetch --no-tags origin '+refs/heads/*:refs/remotes/origin/*'
  ```

  结果 rc=128：

  ```text
  error: RPC failed; HTTP 400 curl 22 The requested URL returned error: 400
  fatal: expected 'acknowledgments'
  ```

- `GIT_TRACE_CURL` 显示第二个 `git-upload-pack` POST 带
  `Content-Encoding: gzip`、`Content-Length: 2933`，上游返回
  `HTTP/2 400`、`content-length: 0`（Cloudflare 边缘）。
- 已部署 broker 是过渡镜像 `bridge-control-git:sha-37f345c-git`
  （`37f345c`，早于 beta 的 gzip 解码修复 `b1a91f1`/`4ea47bc`），
  见 `docs/cred-broker-capability-update-20261215.md`。旧 relay 把压缩
  body 原样转发却丢弃 `Content-Encoding`，上游把 gzip 当 pkt-line 解析，
  于是返回 400。

### 2. 失败优先（old fail / beta pass）

在 `37f345c` 的临时 worktree 上运行新增测试（复制同一测试文件）：

```text
=== RUN   TestE2EMultiRefspecFetchAllAfterShallowClone
fatal: protocol error: bad line length character: ??
fatal: expected 'acknowledgments'
--- FAIL: TestE2EMultiRefspecFetchAllAfterShallowClone (7.29s)
```

在 beta `70bc52a` + 本分支上（目标测试合跑）：

```text
=== RUN   TestE2EMultiRefspecFetchAllAfterShallowClone
--- PASS: TestE2EMultiRefspecFetchAllAfterShallowClone (6.63s)
PASS
ok github.com/stickland1101/bridge/internal/credbroker 25.750s
```

## 本分支变更

1. 新增 `internal/credbroker/gitrelay_multirefspec_depth_test.go`
   - `TestE2EMultiRefspecFetchAllAfterShallowClone`：bare upstream 造 10 个
     main 提交 + 80 个长名 `fix/multirefspec-depth-*-long-name` 分支；
     通过删除 gzip `Content-Encoding` 的反向代理做 `--depth=5
     --single-branch --branch main` 浅克隆，再执行一次
     `+refs/heads/*:refs/remotes/origin/*` fetch-all，断言全部远端分支
     与 tip 一致。
   - 代理计数断言至少有一个 gzip POST 经过 ingress，防止测试退化成
     小 body 空通过。
   - 覆盖两条生产形态：gzip body 带/不带 `Content-Encoding`；beta 现有
     `TestE2EMultiRefspecFetchOneShot` 保留 100 分支一次性 fetch 覆盖。
2. 本报告。**无生产代码改动**（解码修复已在 beta，旧版复现已钉死）。

## 测试结果

```text
go test ./internal/credbroker -run 'TestUploadPackLsRefsGzipForwardedPlain|TestE2EMultiRefspecFetchOneShot|TestFetchUploadPackGzipForwardedPlain|TestE2EPromisorTreeZeroCheckoutBatch|TestUploadPackDeepenFetchGzipForwardedPlain|TestE2EDeepenFetchAfterDepth1Clone|TestE2EMultiRefspecFetchAllAfterShallowClone' -count=1 -v
  PASS (all 7 tests; ok 25.750s)

go test ./internal/credbroker -count=1
  ok github.com/stickland1101/bridge/internal/credbroker 62.924s
```

（以上完整日志见会话 `/tmp/lane-multiref0148-7e839197/`。）

## 部署后回测口径（keeper 合入并部署修复镜像后）

1. 对生产 broker 重新执行：

   ```text
   git clone --depth 100 --single-branch --branch beta <broker-url>
   cd <clone> && git fetch --no-tags origin '+refs/heads/*:refs/remotes/origin/*'
   ```

   期望 rc=0；`git branch -r` 含全部 `origin/*`，抽查 tip 与上游
   `ls-remote` 一致。
2. 再测单 refspec 与 deepen fetch（`git fetch --depth=20 origin main`），
   期望不再出现 HTTP 400 / `expected 'acknowledgments'`。
3. 确认生产镜像 commit 已包含 `b1a91f1`、`4ea47bc`（以及本轮 beta 的
   `3d777c6` ancestry 复验修复）；若仍为 `37f345c`，上述失败会持续。

## 新问题

- **部署滞后仍是唯一生产阻塞**：`b1a91f1`/`4ea47bc`/`3d777c6` 均已在
  beta，但运行中的 broker 仍是 `bridge-control-git:sha-37f345c-git`；
  生产 multi-refspec fetch 和 promisor/批量 fetch 在重新部署前都会继续
  HTTP 400。需要走既定 beta→镜像提升/部署流程，代码分支无法单独修复。
- **与 `fix/broker-deepen-fetch-20261216`（`85a185a`，已入 beta）范围相邻**：
  该分支已补 deepen fetch 的 gzip 回归并得出相同部署滞后结论；本分支不
  重复 deepen 覆盖，只补 multi-refspec fetch-all + header-stripping
  ingress 的端到端场景，避免两条分支互相覆盖。
- 生产入口（Cloudflare）对请求体的压缩/头处理需在部署后用真实
  `GIT_TRACE_CURL` 复核；本测试已同时覆盖带 `Content-Encoding: gzip`
  与 header 被剥离两种形态，若部署后仍有异常，应保留 trace 定位是否出现
  新的编码组合（如 `br`/`zstd`，当前 relay 明确拒绝并本地 400）。
