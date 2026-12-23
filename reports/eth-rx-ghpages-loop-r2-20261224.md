# eth0 RX 出血根治续跑结算报告（ETH-RX-GHPAGES-R2-DONE）

- 任务 marker：`ETH-RX-GHPAGES-R2-DONE`
- 分支：`fix/eth-rx-github-pages-loop-r2-20261224`
- 基线：`origin/beta` `5931b059` + 前路支 `fix/eth-rx-github-pages-loop-20261224` `cc9de18b`（续跑保留其修复提交）
- 日期：2026-12-24
- 范围：仅本分支，未推 `beta`

## 1. 结论

前路支 `cc9de18b` 已实现 `internal/artifact` 的 HTTP 取回护栏：
同 URL/同 sha 的短窗重复全量拉取被共享退避拦住，退避到期改用
`If-None-Match`/`If-Modified-Since` 条件请求（304 零 body 不再全量重拉），
并发 ensure 用原子 mkdir lock 去重，失败按 transient/permanent 分级退避。
本轮续跑核验前路支头、补齐 r2 验收脚本、真实进程冒烟、根因归属证据、
登记面与全流程/生命周期，并推送本分支。

前路支头核验：`git ls-remote origin` 当时仅见
`fix/eth-rx-github-pages-loop-20261224 = cc9de18b2c460d80b44963959b4eeaa14df98385`，
`beta = 5931b059c79067a595474a9cf7bb20c22e70f0e5`；前路 worktree
`/tmp/wt-eth-rx-ghpages-20261224` 干净且 HEAD=cc9de18b，故直接从该支续跑
（不重做、不改写已推提交）。

## 2. 根因定位：假设表 + probe + 证据等级

> 说明：IP 猜测不报 PASS；以下按证据等级如实区分，未把 IP 归属当根因结论。

| 假设 | probe（确切命令/结果） | 证据等级 | 判定 |
|---|---|---|---|
| H1：`pi-acp-pkg` pin 与线上 raw 内容不一致，任何触发该工件 ensure 的调用都会重复拉 615756B 并 sha 失败 | `curl -fsSL https://raw.githubusercontent.com/stickland1101/bridge-artifacts/main/pi-acp-pkg.cjs \| sha256sum` -> `1477fc85…c3f549`（615756B）；`internal/artifact/agents.json` 期望 `3a806950…f239d`；本机 `/work/pi-acp-pkg.cjs` 也是 `1477fc85…`；`reports/acp-usage-update-20261222.md` 记录 bridge-artifacts 发布 403/未同步 | **强/直接**（字节级 sha 不一致 + 清单/调用点可核） | 确认是“同 URL 无条件全量重拉”的直接触发源之一；**但 06:04–06:19 具体流量是否全部来自该 URL 未抓包/未留 URL 日志，周期触发者归属仍为 UNKNOWN** |
| H2：`qoderclicn` 47MB 可选工件缓存缺失，若 ensure 覆盖该工件会反复全量拉 | `internal/artifact/agents.json` 声明 `qoderclicn.tar.gz`；`curl -sSI` -> `content-length: 47260515`；`/work/.cache/bridge/artifacts/sha256` 无 `1da0ccef…`；`/work/qoderclicn` 不存在 | **中**（清单+HEAD+缓存缺失；为避免额外 47MB RX 未下载全文核 sha，匹配性 UNKNOWN） | 可能放大 RX；同一护栏同样覆盖（成功即缓存，失败即退避） |
| H3：观测 IP `185.199.110.154:443` 属于 GitHub Pages/raw/release CDN 族 | `timeout 12 openssl s_client -connect 185.199.110.154:443 -servername github.io` -> 证书 subject `CN=*.github.io`，SAN 含 `*.github.com, *.github.io, *.githubusercontent.com`；当前 DNS `raw.githubusercontent.com/github.io/objects.githubusercontent.com` 解析为 `185.199.108-111.133/.153`，未含 `.154` | **弱**（只能证明 TLS 证书族，不能从 IP 定位具体 URL/进程；且 `.154` 与当前 DNS 答案不一致） | **不报 PASS**；仅作为 GitHub 系流量方向的旁证 |
| H4：本机存在 cron/systemd timer 周期性触发 ensure | `systemctl list-timers --all`、`cat /etc/crontab`、`ls /etc/cron.*`、`ps -eo pid,ppid,etimes,user,args`：无 bridge/artifact 周期 timer；采样窗口未见持续 curl | **排除本机 cron/systemd 定时器**；控制面/会话启动等外部触发仍 **UNKNOWN** | 未发现本机定时器；触发点代码位于 `cmd/acp-remote`（会话 spawn `-ensure`）、`cmd/bridge`（`agent create/load`、`artifacts ensure`） |
| H5：pre-fix 代码本身允许同 URL 短窗重复全量拉 | fail-first 红：`full_bodies=2 requests=2 bytes=262144`；503 `requests=8`；404 `requests=2`；修复后绿：同 URL 第二次 0 新请求/0 新字节 | **强/直接**（可重复测试 + 真进程冒烟） | 确认机制缺陷并已修 |

**归属结论**：可确证的是 `internal/artifact` 旧 fetch 对同一 URL 无缓存验证/
无失败退避/无并发去重，叠加 `pi-acp-pkg` 清单 pin `3a806950` 与线上
`1477fc85` 不一致时，每次 ensure 都会全量重拉 615756B 并失败；`qoderclicn`
47MB 为次级风险。06:04–06:19 的 185.199.110.154 单连接流量归因到具体调用者
缺少抓包/URL 日志，按 **UNKNOWN** 记录，不拿 IP 猜测报 PASS。

## 3. Fail-first 红绿证据

红（把 `artifact.go` 临时还原为 `5931b059` 版本，保留新测试）：

```
go test ./internal/artifact -run 'TestEnsureHTTP' -count=1 -v   # rc=1
--- FAIL: TestEnsureHTTPConditionalFetchRefusesRepeatFullPull (0.22s)
    artifact_test.go:415: 同 URL 短窗口重复全量拉取：full_bodies=2 requests=2 bytes=262144（期望第二次退避，不再拉全量）
--- FAIL: TestEnsureHTTPTransientBackoff (14.13s)
    artifact_test.go:475: 503 后未退避：requests=8（期望 1）
--- FAIL: TestEnsureHTTPPermanentBackoff (0.18s)
    artifact_test.go:499: 404 后未退避：requests=2（期望 1）
FAIL	github.com/stickland1101/bridge/internal/artifact	14.552s
```

绿（恢复修复版 `cc9de18b`）：

```
go test ./internal/artifact -run 'TestEnsureHTTP' -count=1 -v   # rc=0
--- PASS: TestEnsureHTTPConditionalFetchRefusesRepeatFullPull (0.36s)
--- PASS: TestEnsureHTTPTransientBackoff (0.10s)
--- PASS: TestEnsureHTTPPermanentBackoff (0.09s)
PASS
ok  	github.com/stickland1101/bridge/internal/artifact	0.553s
```

## 4. 修改模块冒烟（真启动/关键路径/接口真调用）

- 模块：`internal/artifact`
- 关键路径：`artifact.EnsureScript` 生成 POSIX sh -> 真 `/bin/sh -c` 启动 ->
  真 `curl` 访问本地 `net/http` 服务 -> 真文件系统缓存/元数据/lock。
- 确切命令：`go run ./scripts/acceptance/eth-rx-ghpages-loop-r2-20261224/probe_artifact_http`
- rc：`0`
- 结果原文：

```
{"concurrent_bytes_sent":65536,"concurrent_full_bodies":1,"concurrent_requests":1,"ok":true,"repeat_bytes_sent":[131072,131072,131072,262144],"repeat_conditional":[0,0,1],"repeat_full_bodies":[1,1,1,2],"repeat_not_modified":[0,0,1],"repeat_requests":[1,1,2,3]}
```

覆盖：同 URL 短窗第二次 ensure 零新请求/零新字节（permanent 退避）；退避
到期后条件请求 `If-None-Match` 收到 304 且拒绝全量重拉；ETag 变化允许且
只允许一次新全量；两个并发 ensure 共享一次下载（lock + cache 复查）。

完整验收脚本：

```
./scripts/acceptance/eth-rx-ghpages-loop-r2-20261224/run.sh   # rc=0
```

PASS_TO_PASS 原文摘要：

```
PASS TestExactRepoFourRepoLeaseReadWriteE2E (1.47s)   [internal/credbroker]
ok internal/bridgedb 10.966s
ok internal/stateowner 1.113s
spawn acp-remote -h rc=0
{"done_kind":"done","done_marker":"TASK-TRACKING-S0-DONE","done_seq":2,...}
lane_notify inbox file present
ETH-RX-GHPAGES-R2-DONE
```

## 5. 登记面清单

- **registry/env**：无变更。`internal/artifact/agents.json` 未改（未改 pin/URL/dest）；
  未新增/修改环境变量，复用清单既有 `cache_dir`。
- **双写面**：无。未写 DB/stateowner/bridgedb/控制面注册表；仅写执行端本地缓存
  `$CACHE/sha256`、`$CACHE/http` 元数据及仓库内验收脚本/报告。
- **与在飞/已结算未合支重叠**：本分支直接承接前路支
  `fix/eth-rx-github-pages-loop-20261224`（`cc9de18b`，原 06:45 被中断）；
  `git ls-remote origin 'refs/heads/fix/eth-rx*'` 仅该支。无其它已核在飞支冲突。
- **schema/表登记**：无。无 SQL/schema/migration/表变更；缓存元数据是文件级
  `<sha>.<key>`，不涉及数据库登记。

## 6. 全流程与生命周期（资源清单）

| 资源 | 产生 | 生命周期/清理 |
|---|---|---|
| `$CACHE/sha256/<sha>` | 200 且 sha 校验通过后 `.tmp.$$` 原子 `mv`，0600 | 命中 `verify` 直接复用；GC 保留被引用 sha，未引用超 TTL 删除并同步清 HTTP 元数据 |
| `$CACHE/http/<sha>.{etag,lastmod,url,content_sha,fail,class,until,next}` | 200 记录验证器；失败 `record_failure` 写退避；URL 变化清验证器 | 成功清 fail/class/until/next/content_sha；URL 变更清旧状态；GC 删 cache 时同步删元数据；原子 tmp+mv 写 |
| `$CACHE/http/<sha>.lock`（目录） | `mkdir` 原子抢锁，同 sha 单进程打网络 | `release_lock` + trap 0/1/2/15 清理；等待上限 60s；目录 mtime >600s 视为陈旧自动移除；GC 清 >60m 空锁目录 |
| `$CACHE/http/<sha>.hdr.$$` | curl `-D` 响应头 | 请求结束即删；GC 清 >60m 残留 |
| `$CACHE/.tmp.$$` | curl `-o` 下载临时文件 | 成功 mv/失败 rm；GC 清 >60m 残留 |
| `$CACHE/.unpack.$$` | tar 解包临时目录 | 解包后 rm；GC 清 >60m 残留 |
| 退避状态 | transient 指数 30/60/120/300/600/900s；permanent `until=now+3600s` | 退避期内直接返回 3 不打网络；成功清空；过期后允许条件重验（新 ETag 才允许一次全量） |

无后台 daemon/线程/定时器；资源仅为缓存目录内文件/目录，随 ensure/GC 收尾，
进程退出由 trap 释放锁。

## 7. 新问题

- **pi-acp-pkg 发布未同步（已存在，本轮复核仍成立）**：清单 pin
  `3a8069500dafd01fe4cdb20291a92967adbe2052f116901b206ea5a0f75f239d` 与线上
  raw 内容 `1477fc85…c3f549`（615756B）不一致；修复后重复全量拉被 1h
  permanent 退避拦住，但 ensure 仍会因 sha 失败。需由 bridge-artifacts 发布/
  部署 owner 发布新 bundle 或同步 pin。已通过 `internal/laneinbox` 写
  milestone 通知（无独立 `lane_notify` CLI）：
  `/tmp/lane-inbox-eth-rx-r2/51f052aa/1-milestone-20261223T230148Z.json`
  （kind=milestone, marker=`ETH-RX-GHPAGES-R2-MILESTONE`）。
- **qoderclicn 47MB 匹配性未验**：未下载全文，sha 匹配 UNKNOWN；护栏已覆盖。
- 无新增代码回归问题。
