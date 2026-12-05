# OA vault provider-key 写路径修复（实施）2026-12-06

分支：`fix/oa-vault-providerkey-20261206`（基线 `main@17d62c0`）
远端（显式）：`https://github.com/stickland1101/one-agent.git`
禁令遵守：不写 main、不部署、不写任何生产密钥（代码与测试仅哨兵串）。

## Gate0（seg0）

- 落点：hostname `02bdabdae80c`，后端为迁移后新 executor 容器（/work 独立克隆
  `/work/one-agent-vault-keyfix`，映射控制面 `/home/collin/one-agent-vault-keyfix`）。
  注记：上一 turn 因网关/会话迁移中断，原容器克隆丢失且未推送（远端无 fix 分支、
  无任何已推提交），凭据 stage 于续接后补齐；Gate0 在本后端重做，不沿用旧盘自证。
- 凭据：`cp /work/credstage/.git-credentials` 至 `~/.config/git/credentials`，
  `chmod 600`，`credential.helper store`，`gc.auto 0`；只核 `397` 字节 /
  `600` 权限，值永不打印。
- 远端回读：`main=17d62c0b5038733ca23ccd5762e3887ba01f2042`（与任务预期一致，无漂移）；
  `verify/oa-obs1-gen-prep-20261206=b4698a07a2c408e01c3c0c2c0523e6df4ee450a5`。
- 取仓：`git clone --filter=tree:0 --sparse --no-checkout` 独占克隆（未用 blob:none），
  后 `sparse-checkout disable` 全展开并建 fix 分支于 origin/main。

## 背景（3558 实证缺口）

vault 模式下 `saveSettings()` 只把 API key 写内存 `SecretSink`，而生成路径
`resolveProviderCredential` 在 vault 模式只读 `OA_PROVIDER_API_KEY` 条目；
产品侧唯一 `resolver.put()` 是金库初始化写 verifier。结果：初始化后填入 key
仍报 `credential resolution failed: UNKNOWN_KEY`，mock 代理零请求，vault index
只有 verifier。根因是写路径缺失，不是读路径。

## 修复计划（逐段）

- seg1：写路径实现——settings 层新增 vault 落盘面，经同一 `resolver.put(OA_PROVIDER_API_KEY)`
  写金库（与初始化 verifier 同一 resolver 面）；env 模式跳过 vault 写、保持兜底不变；
  同步 `saveSettings()` 签名与公共字段落盘语义不回归；vault 写失败可见（不吞错）。
- seg2：定向测试（哨兵串）——vault 写→锁定→解锁读回一致、index 含 provider key 条目；
  env 兜底不回归；空 key 清除后不可解析。
- seg3：fail-closed 抽查——错口令 / 损坏 vault / 空 vault 仍拒绝（NO_VERIFIER 面，3469 复验面）。
- seg4：门禁——定向测试全过 + 双 tsc rc=0 + 双侧全量失败集对称差 0（候选 vs main 同配方）；
  已删入口仍不存在核查；密钥面扫描（仅哨兵串）。
- seg5：终报定稿（实际落点 hostname 与后端、逐段推送回读）。

状态：seg4 已推，seg5 定稿。

## seg1 写路径实现

- `src/providers/settings.ts`：新增 `VAULT_KEY_WRITE_FAILED` 结果码、
  `VAULT_KEY_WRITE_FAILED_MESSAGE`（不含密钥材料）与异步面
  `persistSettingsKeyToVault(settings, resolver, credentialKey?)`：vault 模式经
  `resolver.put(OA_PROVIDER_API_KEY, apiKey)` 落金库（与初始化 verifier 同一
  `put` 面）；无 resolver / `source!==vault`（env 回滚）为 no-op 成功，env 兜底
  语义不变；锁定 / 无 `put` 缝 / 写失败为 fail-visible，不降级 env；空 key 写入
  空明文覆盖旧条目（解析为 UNKNOWN_KEY，不复活旧 key）。同步 `saveSettings()`
  签名与 sink/公共投影落盘语义不变。
- `src/app/wave3-app.tsx`：`applySettings` 保存后在 vault 模式补写金库
  （按值去重，失败经既有 `settingsSaveError` 告警面可见）；生成路径在解析前
  补完成未落库的写入（仅写不读，返回值仍只来自金库条目/env 回滚，锁定/损坏
  仍 fail-closed）。去重引用只存「已落库值」标量，不新增密钥副本面。
- 本段自检：双 tsc（root + app）rc=0。定向测试在 seg2。

## seg2 定向测试（哨兵串）

新增 `tests/oa_vault_providerkey_write.test.ts`（+ 既有惯例 runner
`tests/run_oa_vault_providerkey_write.sh`，tsc emit → `node --test`）：

- K1（3558 复现转绿）：初始化仅 verifier 时同步 `saveSettings` 只进 sink、
  vault 解析仍 UNKNOWN_KEY（复现缺口）；`persistSettingsKeyToVault` 后 vault
  index 含 `OA_PROVIDER_API_KEY`+verifier，session 锁定→解锁读回哨兵一致，
  新 resolver（模拟刷新）再解锁亦一致。
- K2：锁定 vault 写失败 `VAULT_KEY_WRITE_FAILED`、零写入、不降级 env。
- K3：env 回滚未动——无 resolver/env resolver 均为 no-op 成功，legacy env
  解析逐字返回（含空串→""）。
- K4：清空 key 持久化空明文覆盖旧条目，解析 UNKNOWN_KEY 不复活。
- K5：无 `put` 缝的 vault resolver 失败可见。
- K6：公共 settings 存储载荷只有 provider/modelId/baseUrl，永不含哨兵。

结果：新增 6/6 通过；既有定向套件全绿：`run_oa_vault_init` 5/5、
`run_oa_secret_resolver_adopt` 10/10、`run_oa_secret_vault_14c2` 10/10、
`run_oa_secret_vault_wiring` 10/10、`run_oa_vault_write_contract` 15/15。

## seg3 fail-closed 抽查（3469 复验面）

在同一套件新增 K7–K9（哨兵口令/错口令，无真实密钥）：

- K7 错口令：unlock 拒绝 `UNLOCK_FAILED`，session 保持 `locked`，
  `resolveCredential` 拒绝，index 不变（provider+verifier 两条目仍在）。
- K8 空 vault：`probeInitialization()=="empty"`，unlock 拒绝 `NO_VERIFIER`，
  `lastFailure==NO_VERIFIER`，不假解锁。
- K9 损坏 vault：index 非 JSON → `NO_VERIFIER` 拒绝；全部信封密文篡改 →
  unlock 拒绝（any-canary 语义下无一可解密才拒绝，与 vault-session R1 一致）。

结果：套件 9/9 通过。

## seg4 门禁

同配方双侧全量（`tests/run_oa_wave3_full_suite.sh`，树专属 `OUT`）：

- 候选（fix 分支）：634 tests，633 pass，0 fail，1 skipped。
- main（`17d62c0` 参照树，同命令）：625 tests，624 pass，0 fail，1 skipped。
- 差额恰为新增 9 例（K1–K9）；两侧失败集均为空，**对称差 0**；
  skip 为同一 A4 BLOCKED-CODEKNIFE 已知残留（两侧同名同标记）。
- 双 tsc：候选与 main 两树 `tsconfig.json` / `tsconfig.app.json` 均 rc=0。

已删入口核查：仓内无 `PLAN.md`（删除清单在控制面，本执行器不可见，如实注记）；
可验证面为：候选相对 main 的 `git diff --name-status` 无任何删除条目，
新增仅本报告、本套件与 runner 三件新文件，无已删入口复活。

密钥面：对 `origin/main..HEAD` 的 diff 扫描 `sk-`/`ghp_`/PAT/AKIA/Bearer 等
真实密钥形态零命中；测试与报告中仅哨兵串（passphrase/key 均带 sentinel 标记）。

修复面 2 的 mock 代理请求面：本段以解析层证据收口（K1 证明填 key 落库后
锁定→解锁可解析，即生成路径的前置条件转绿）；带 mock 代理的整机生成请求与
生产真生成按任务分工由监督第 6 步复验，本报告不冒称已验。

## seg5 定稿（实施完成，待第 6 步复验）

逐段推送回读（`ls-remote` 逐段核对一致）：

- seg0 `482381d` Gate0 骨架 + 计划
- seg1 `0bef3fd` 写路径实现（settings 异步落库面 + wave3-app 保存/生成接线）
- seg2 `841db4f` 定向套件 K1–K6 + runner
- seg3 `f245e74` fail-closed 抽查 K7–K9
- seg4 `07beb53` 门禁（双侧全量对称差 0、双 tsc 双树 rc=0、密钥面扫描）
- seg5 本提交：定稿

实际落点：hostname `02bdabdae80c`，后端为会话迁移后的新 executor 容器
（/work 独立克隆 `/work/one-agent-vault-keyfix`；凭据经 `/work/credstage`
补_stage 后在本后端重做 Gate0：397 字节 / 600 权限、`main` 与预期一致无漂移。
上一 turn 原容器（`359b25a3661b`）克隆未推送即随迁移丢失，无已推成果需恢复，
此处如实注记而非沿用旧盘自证。）

改动面（相对 main 仅 5 文件，无删除）：

- `src/providers/settings.ts`：`persistSettingsKeyToVault` +
  `VAULT_KEY_WRITE_FAILED` 码与可见文案；env/无 resolver 时 no-op。
- `src/app/wave3-app.tsx`：保存后补写金库（值去重、失败可见）+ 生成前补完成
  未落库写入（仅写、保持 fail-closed 读语义）。
- `tests/oa_vault_providerkey_write.test.ts` +
  `tests/run_oa_vault_providerkey_write.sh`：K1–K9（哨兵串）。

残留（不冒称已验，交第 6 步）：

- 带 mock 代理的整机生成请求、生产真生成补验（按分工由监督第 6 步执行）；
- `loadSettings` 存量明文迁移仍只进 sink（同步路径），vault 模式下该存量 key
  需重新保存一次才落金库——不在本任务修复面，记为已知残留。

未合 main、未部署、未写任何生产密钥。分支
`fix/oa-vault-providerkey-20261206` 停留在本提交，待第 6 步复验。

OA-VAULT-KEYFIX-DONE
