# 报告：清理 dbverify 报告中的完整 SHA-256 哈希（credential scan guard 转绿）

- 日期：2026-12-11
- 分支：`fix/credential-scan-report-cleanup-20261211`
- 基线：newapi `main` @ `f94db32`
- marker：`CRED-SCAN-REPORT-CLEANUP-DONE`

## 1. Gate0

- 落在租约执行主机（有 `/work`），非控制面主机 `hcss-ecs-47d5`。
- 凭据已 stage：`/work/gitcred-stage/.git-credentials`，git credential helper 已配置。
- 隔离目录 clone：`tree:0` 过滤 + 显式 refspec `+refs/heads/main:refs/remotes/origin/main`，未做懒取回全量比对。
- Gate0 通过后再写入，零越权。

## 2. 问题

`test_credential_scan_guard` 在 main 上为红：

```
FAIL  清理后真实树真凭据形态零命中（实得 20 / 扫描 971 文件）
credential-scan-guard: 48 项断言 — 存在失败
rc=1
```

20 条命中全部来自 `reports/dbverify-gap034-20261130.md`（dbverify lane 经 `8bd2214` 带入）。命中内容是 probe 令牌的 OBS 观测行中出现的完整 64 位 SHA-256 哈希：

- KV 键 `g050:token:<hash>`
- JSON 信封中的 `key_hash` 字段

这些哈希是单向摘要（`key_hash`），不能用于认证，无需轮换任何凭据；但完整 64 位 hex 会触发扫描守卫，且报告不需要完整值。

## 3. 修改

只改一个文件：`reports/dbverify-gap034-20261130.md`。

将文件中所有完整 64 位 hex（`[0-9a-f]{64}`）截断为前 8 位 + `...`，共：

- 23 处完整哈希
- 分布在 15 行
- 7 个唯一值

| 截断后（前 8 位 + `...`） | 出现次数 |
| --- | --- |
| `317dae00...` | 2 |
| `728595e9...` | 2 |
| `7cdb65bb...` | 3 |
| `e03a66ea...` | 13 |
| `f30a70c2...` | 1 |
| `fd85463b...` | 1 |
| `ff22ccf9...` | 1 |

示例（不含完整值）：

- 修改前：`key_hash` 为完整 64 位 hex
- 修改后：`key_hash":"e03a66ea..."`

未改动源码、测试、扫描工具，未加白名单，未改动报告的其他内容。

## 4. 验证

- 报告中剩余完整 64 位 hex：0。
- `node tests/test_credential_scan_guard.mjs` 结果：

```
credential-scan-guard: 53 项断言全部通过
rc=0
```

- 变动范围：`git diff --stat` 仅 1 个文件，15 行增 / 15 行删；逐行校验确认每条改动都只是「64 位 hex → 前 8 位 + `...`」的截断，无其他差异。

## 5. 结论

`test_credential_scan_guard` 已转绿；报告中的完整 SHA-256 哈希已全部截断为可读前缀。未轮换或改动任何凭据/密钥。

`CRED-SCAN-REPORT-CLEANUP-DONE`
