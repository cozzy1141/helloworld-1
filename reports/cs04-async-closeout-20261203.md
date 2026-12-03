# CS-04 SnapshotStorage async 化接线收尾（2026-12-03）

**分支（仅分支，禁写 main）** `oa-idb-wiring-20261130`
**独占克隆** `/work/oa-cs04-c9dfdd`（tree:0 + `--no-checkout` + sparse）
**结论** rebase 完成、失败可见/fail-closed 测试补齐、全量测试绿、merge-tree 干跑无冲突；**未合 main、未碰 A4 面**。

## 1. 克隆与 push 绑定首证

- `git clone --filter=tree:0 --no-checkout --sparse https://github.com/stickland1101/one-agent /work/oa-cs04-c9dfdd`
- cone 初始按任务：`src tests skills public`；为跑全量与落报告，本地追加 `scripts eslint-rules reports worker`（**仅工作树材料化，分支内容无此变化**，见 §7 diff）。
- 首次 push 自证绑定：先提交 skeleton 报告并 push
  `68385d7..1a5e7d8  oa-idb-wiring-20261130 -> oa-idb-wiring-20261130`，`ls-remote` 读到 `1a5e7d8…`。

## 2. 分支 vs main 漂移实测（ls-remote 实读）

```
861d1280cf66a2ec4c2b096b3b4d0481f31c11ee  refs/heads/main
68385d7f76259cd1b673c3b5ca8c3602599b5467  refs/heads/oa-idb-wiring-20261130
```

- `merge-base(HEAD, origin/main)` = `68385d7`，即分支 tip 已是 main 祖先：**ahead 0 / behind 175**。
- 结论：接线提交早已随 `eca1916 merge D5 #6` 进入 main；本路只差收尾测试，rebase 仅需重放本路新增 commit，无代码冲突。

## 3. rebase 到当前 main

- 目标 `origin/main = 861d128`（= clone 时 ls-remote 实测，期间未变）。
- 首次 `git rebase origin/main` 在 tree:0 惰性取树 + auto-gc 抖动下触发 120s 超时，已 `git rebase --abort` 干净回退；随后 `git -c gc.auto=0 -c maintenance.auto=false rebase origin/main` **成功（1/1）**。
- 结果：`5e3844e`（skeleton）→ `9cd9d88`（测试）叠在 `861d128` 上；`ahead=2 / behind=0`，merge-base 即 `861d128`。

```
9cd9d88 test(CS-04): cover visible write failures and fail-closed rollback
5e3844e docs(CS-04): closeout skeleton + push binding self-proof
861d128 docs(oa-s3-wiring-merge): G1-G6 evidence + real-browser 7 states, status DONE
```

## 4. 补齐“写失败必须可见 / fail-closed”测试

文件 `tests/oa_idb_wiring.test.ts`（+121/−13），fake IDB 增加**定向写故障** `faultPutKeys`（按存储 key 让 readwrite 事务失败），新增 4 例（原 12 例名同步改为 `/16`）：

| # | 场景 | 断言 |
| --- | --- | --- |
| 13 | 基础 async IDB 覆盖写失败 | `saveSnapshotAsync` 拒绝，`IdbAdapterError.code=IDB_WRITE_FAILED`；旧记录字节不变；`lastEviction()` 不前进（不假成功）；再读回旧快照 `capturedAt=1300`；错误消息不含明文 marker |
| 14 | 任意 `AsyncSnapshotStorage.setItem` 抛错 | 原错误（`disk full`）原样抛给调用方，不被吞；旧快照保留，读取仍为 `1450` |
| 15 | vault 覆盖写失败（entry put 失败） | `IDB_WRITE_FAILED` 可见；旧密文字节不变；读回旧快照 `1600` |
| 16 | vault 新 key 的 **index 写失败** | `SnapshotStorageError.code=SNAPSHOT_STORAGE_FAILURE` 可见；vault 回滚删除孤儿 entry；index 未前进；原快照 `1800` 可读 |

语义要点：写失败一律 reject（无内存假成功/无静默降级），失败后旧快照仍可读，索引不前进，错误只带代码不带明文。

## 5. 测试结果

- 定向套件 `bash tests/run_oa_idb_wiring.sh`：`# tests 16 / pass 16 / fail 0`。
- 全量套件 `bash tests/run_oa_wave3_full_suite.sh`：
  - 首跑（sparse 未材料化 `worker/`）：`tests 378 / pass 365 / fail 12 / skip 1`，12 个失败**全部**为 `ERR_MODULE_NOT_FOUND …/worker/src/*.js`（稀疏缺 worker，非本变更）。
  - 只读材料化 `worker/` 后复跑：**`tests 500 / pass 499 / fail 0 / cancelled 0 / skipped 1 / todo 0`，exit 0**。
  - 唯一 skip 为既有设计内残留：`A4 R-c: an evicted value must not reach the mirror as plaintext [BLOCKED-CODEKNIFE]`（需 `OA_A4_EXPECT_RESIDUAL_RED=1` 复现红证据；本路未触）。

## 6. merge-tree 干跑（为后续合入备料，本路不合 main）

```
$ git merge-tree --write-tree --name-only origin/main HEAD
571cb3113990a52c190edea997d9c4eaa4ebcef4
$ echo $?
0
```

无冲突段、无冲突文件输出；合并树 `571cb311…` 可写入。差异仅 `tests/oa_idb_wiring.test.ts` 与 `reports/cs04-async-closeout-20261203.md`。

## 7. A4 面未触证明（字节级）

- `git diff --name-only origin/main..HEAD -- worker src` → **空**。
- tree 哈希两侧相同：
  - `worker/src`：`06908b99e1cb22b2bfe4fe17a76eb17eee85b343`（main == HEAD）
  - `src/execution`：`7c026d4651282873e87b6e3cb982d8f4f6346f5f`（main == HEAD）
- `src/execution/secret-redaction.ts`：
  - 整文件 sha256 `bb2e8c3f9c158d5b15d680d45b251e398e594365df5387f05ec33ed21169d12a`（两侧相同）
  - `MAX_FRAGMENT_SECRET_LENGTH = 128` 行 sha256 `fa8b137c535661941b017b4180760c4cd6648ad8a912faa03f8f12ac6441d905`（两侧相同）
  - `CREDENTIAL_SHAPES` 声明块（206–211）sha256 `f97585926765150181e53a52b127cd7af10fde5ecdd4a95d8c24329807ca0a9b`（两侧相同）
- 结论：128 上限与凭据形态表**字节级未动**，worker/src 整树未动。

## 8. 卫生

- 零新增依赖；`node_modules` 仅软链自同 package-lock 克隆并写入 `.git/info/exclude`，未入库。
- 未改 `package.json` / `src/**` / `worker/**` / `public/**` / bundle；未写 main、未部署。

## 9. 收尾推送与 ls-remote 自证

- 骨架首推：`68385d7..1a5e7d8`（§1）。
- 最终推送后 `ls-remote` 见下节推送收据（远端 `oa-idb-wiring-20261130` 指向含本报告的 commit；`main` 保持 `861d128…` 不变）。

- 骨架首推：`68385d7..1a5e7d8`（§1）。
- 报告主体 force-with-lease 推送（基线 `1a5e7d8`）：

```
$ git push --force-with-lease=refs/heads/oa-idb-wiring-20261130:1a5e7d8cabac96459677e25694853087655e1fd6 origin oa-idb-wiring-20261130
 + 1a5e7d8...44325fc oa-idb-wiring-20261130 -> oa-idb-wiring-20261130 (forced update)
```

- 推送后 `ls-remote` 实测：

```
861d1280cf66a2ec4c2b096b3b4d0481f31c11ee  refs/heads/main
44325fca9086e1b5362f462bd93edb17f4d7dbf4  refs/heads/oa-idb-wiring-20261130
```

`main` 保持 `861d128…` 未动；lane 分支指向含本报告主体的 `44325fc`。本条推送收据本身作为后续 fast-forward commit 再推一次，远端最终 head 即含收据与 marker 的 commit。

OA-CS04-DONE
