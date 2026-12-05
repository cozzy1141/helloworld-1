# SNT-2 哨兵危害估计器合入报告

- 远端：`https://github.com/stickland1101/colab-lab.git`（显式指定）
- 源分支：`feat/snt2-hazard-estimator-20261204` @ `0846443ba52bcaa1843648c2ec4247e39513832e`
- 合入分支：`merge/snt2-hazard-20261205`
- 实际落点后端：`local`；优先调用 `pi-remote` 时运行时返回 `No such file or directory`，因此由当前 local 后端继续完成。
- Gate0：PASS。凭据从 `/work/credstage/.git-credentials` 复制到 `~/.config/git/credentials`，权限 600；未打印凭据。显式远端 `ls-remote` 自证：main=`32bac1cd6ee18b95ce8935ab5ee4d1882beed3fb`，feat=`0846443ba52bcaa1843648c2ec4247e39513832e`。
- 稀疏仓：使用 `--filter=tree:0 --no-checkout`，稀疏规则包含代码/测试/报告/部署路径并排除 `data/*`；检出树中 `data` 不存在，未触碰 `data/*`。

## Rebase 与冲突记录

从 main `32bac1cd6ee18b95ce8935ab5ee4d1882beed3fb` 建立候选树，将源分支 24 个提交 rebase 到 main。rebase 全部成功，冲突数 0，人工解冲条目 0；因此不存在需要选择性丢弃的冲突。候选相对 main 只新增以下 SNT-2 文件，保留 main 已有的 SNT-1/SNT-3 `survival_log`/`sentinel` 接线：

| 文件 | 变更 |
|---|---:|
| `harness/snt2_hazard_estimator.py` | +526 |
| `harness/snt2_hazard_synth.py` | +105 |
| `reports/snt2-hazard-estimator-20261204.md` | +95 |
| `tests/test_snt2_hazard_estimator.py` | +134 |

rebase 候选检查点：`3a5e5b0987f0419f9f09b6d97c9223796325877c`，已推送并回读合入分支。

## merge-tree 复演

`git merge-tree --write-tree main snt2-rebased` 返回 rc=0，生成树 `00d01ca1766ed7d42e57cf933a9cdbc4de958049`，无未解决冲突。

## 双侧全量测试对账

两侧使用相同命令、独立 `HOME/TMPDIR`、禁用 pytest cache：

`timeout 600 python3 -m pytest -q -p no:cacheprovider --junitxml=...`

| 侧别 | 提交 | 收集 | 通过 | 失败 | 错误 |
|---|---|---:|---:|---:|---:|
| 当前 main | `32bac1cd6ee18b95ce8935ab5ee4d1882beed3fb` | 1268 | 1243 | 25 | 0 |
| SNT-2 候选 | `3a5e5b0987f0419f9f09b6d97c9223796325877c` | 1277 | 1252 | 25 | 0 |

JUnit 失败节点按 `classname::test_name` 排序后，失败集对称差为 **0**。25 项均为两侧同名同序的环境预存失败，主要是 `mcp_server_colab_exec` 缺失及 host/config 默认断言；候选没有单侧新增失败。计数差为 +9，全部归类为新增 SNT-2 定向测试，消失用例数为 0。

独立复验报告记录的先前口径为 25 个同名环境失败；本轮在当前 main 上实际收集数随近期测试树变化为 1268/1277，失败集结论保持一致。

## 定向复跑

命令：`python3 -m pytest tests/test_snt2_hazard_estimator.py -q`

结果：**9 passed**，耗时约 135.57 秒。覆盖逐段危害回收与 CI、beta 方向、frailty 收缩、H1 参数表格式、相对误差、零死亡上界、版本 diff、空输入和全删失边界。

## 启用门核对

- `floor.include_leased_pools`：代码侧无新增读取点；候选新增文件命中 0，既有门保持关闭。
- `evaluate_supply(enabled=False)`：候选未修改；既有语义仍为只写 shadow、不扣预算、不进全局计数、不建租约。
- 储备不计 floor：候选未修改 supply/rotation/recalibrate 消费面，既有隔离语义保持。
- 对候选相对 main 的新增代码行 grep：`budget.`、`consume(`、`start_lease(`、`create_lease(`、`metrics.`、`COUNTER` 均为 0；没有新增真实租约、预算扣减、全局计数或指标写入。
- 本 lane 未激活哨兵、未启动 kernel、未写真实租约；估计器仅读取记录并写版本化危害表及 diff。

V2 provider 键契约的消费适配归 **SNT-4** 面；本合入只发版本化危害表、不动消费路径。V4 的 `L=R` 转换为 `R=L+1e-9` 的记录限制维持。

## 合入与发布证据

- 合入前 main 回滚点：`32bac1cd6ee18b95ce8935ab5ee4d1882beed3fb`。
- 占位分支初始检查点已推送：`ddf0443d5d17823c2717dedbb072dea6d90e0b57`；随后以 rebase 候选检查点更新为 `3a5e5b0987f0419f9f09b6d97c9223796325877c`。
- 合入已完成：`git merge --no-ff` 生成 `9ff9824170c5957a36da27f15d7cc832ab60d6bc`，父提交为回滚点 `32bac1cd6ee18b95ce8935ab5ee4d1882beed3fb` 与候选报告提交 `a0a74394d2f0466d05418ac747cf073f1566bc42`。
- 远端 main 回读：`9ff9824170c5957a36da27f15d7cc832ab60d6bc refs/heads/main`。
- GitHub Actions：Docker image run `47490825067`，head=`9ff9824170c5957a36da27f15d7cc832ab60d6bc`，status=`completed`，conclusion=`success`（2026-12-05T06:49:30Z）。
- GHCR 拉取/镜像 rev：未能取得。GitHub Packages API 对当前凭据返回 HTTP 403；GHCR token 认证后的 `latest` manifest 请求返回 HTTP 404，无法核实 `latest` 的 OCI digest 或其内置 rev。
- 容器健康：本机 `docker`、`podman`、`nerdctl`、`buildah`、`ctr` 均不存在，未执行本地 build/打包，也无法重建容器并给出 healthy 证据；因此不能声称容器健康。清理旧镜像与 build cache 同样无可执行容器运行时。
- 由于 GHCR rev 与容器健康证据缺失，本报告结论为 PARTIAL；已完成的远端 main 合入与 Actions 成功证据均保留。

SNT2-MERGE-PARTIAL