# 控制台移除魔搭（ModelScope）展示层 —— 实现报告（fix/console-remove-modelscope-ui-20261214）

状态：完成。完成标记：CONSOLE-NO-MODELSCOPE-DONE（见文末）。

基线 `beta`（ls-remote：`259b5110568aa817f4b0261dec88ea927597b499`）。只推本分支，
未合 `beta`/`main`，未部署生产。密钥/token 明文未进入代码、报告、提交信息。

## 需求

用户 2026-12-14 20:59 令：控制台租约池现显示 colab / kaggle / modelscope 三个 provider
分区，modelscope 一直是「状态过期 · 0 条 · 暂无在场后端」，不要了。页面只留 colab + kaggle。

## 改动（只动展示层）

| 文件 | 改动 |
| --- | --- |
| `harness/admin_ui.html` | 新增 `visiblePools()` / `visibleImportProviders()`：按 `agg.ui.hidden_providers` 过滤，`renderPools()`、导入账号下拉、`poolAction()` 取卡片都走它；删掉 pool 列标题里的「状态过期」徽标 |
| `harness/admin_app.py` | `App.CONSOLE_HIDDEN_POOL_PROVIDERS = ("modelscope",)`；`pools_aggregate()` 给 `/api/pools` 响应**追加**一个 `ui.hidden_providers` 呈现提示 |
| `tests/test_console_no_modelscope_ui.py` | 新增 5 条定向单测（HTTP 契约 + 真跑页面 JS 渲染） |

**没删**：`harness/modelscope_lease.py`、`harness/admin_pools.py` 的 modelscope 池代码、
`harness/modelscope-accounts.json`、状态/预算文件、`/api/pools/modelscope`（GET）与
`/api/pools/{provider}/...` 控制端点、`aggregate_pool_snapshots()` 的后端契约。
本轮没有任何数据/历史文件删除动作。

### 为什么不用「前端写死 provider 名单」

`tests/test_plug_admin_ui.py::UiGrepGateTest::test_admin_ui_no_provider_literals` 是既有门禁：
`admin_ui.html` 内不得出现 `kaggle|modelscope|survival|...` 字面量（页面是 discovery 驱动的）。
把隐藏名单写进 HTML 会直接打红这条既有单测。因此隐藏策略放在后端（`admin_app.py` 允许有
provider 字面量），页面只按通用字段 `ui.hidden_providers` 过滤 —— 前端依旧零 provider 字面量。

### 契约影响（唯一一处后端改动，属追加）

`GET /api/pools` 响应新增一个键：

```json
{ "providers": [ ... 含 modelscope 原样数据 ... ],
  "importable_providers": ["kaggle", "modelscope"],
  "ui": { "hidden_providers": ["modelscope"] } }
```

- 既有键（`providers` / `importable_providers` / `legacy` / `events` / `generated_at`）
  一律不变；`providers` 里 modelscope 数据照旧返回，故其他消费方零影响。
- 页面侧对 `ui` 缺失做了兼容：老后端无该键时行为与改前完全一致（有用例锁定）。
- 若下游要「恢复显示」，删掉 `CONSOLE_HIDDEN_POOL_PROVIDERS` 一项即可，无需改前端。

## 验收

### 1. 页面实测（本地起真控制台，mock 数据：colab 1 条 / kaggle 1 条 / modelscope 过期 0 条）

真起 `admin_app.make_server()` + 登录 + `GET /`、`GET /api/pools`，再用页面真 JS
（抽取 `visiblePools/renderPools/...` 跑 node）渲染同一份线上响应：

```
page_tokens_present: {'modelscope': False, 'ModelScope': False, '魔搭': False, '状态过期': False}
providers_from_api: ['colab', 'kaggle', 'modelscope']   ← 契约不变
stale: {'colab': False, 'kaggle': False, 'modelscope': True}
ui: {'hidden_providers': ['modelscope']}  importable: ['kaggle', 'modelscope']
rendered_pool_columns: 2
rendered_has_colab: True | has_kaggle: True | has_hidden: False | has_stale_badge: False
rendered_summary: 更新于 … · 2 个 provider 在场
rendered_import_options: <option value="kaggle">kaggle</option>
```

即：页面只剩 colab + kaggle 两列、卡片照常渲染（`colab-a` / `kaggle-b` 在线卡片在），
无「魔搭 / modelscope / ModelScope」字样、无 modelscope 分区、无「状态过期」徽标，
导入账号下拉里也没有 modelscope 入口。

### 2. 单测

- 新增 `tests/test_console_no_modelscope_ui.py`：5 passed。
- `test_plug_admin_ui.py`（含 provider 字面量门禁）+ `test_admin_leased_pools.py` + `test_admin_drive.py`：74 passed。
- 全量 `python3 -m pytest tests -q -p no:randomly`：**25 failed, 2023 passed, 8 skipped**
  （2056 项 + 68 subtests）。
- beta 基线同一套全量失败集：把这 25 条所在 8 个文件在 beta worktree 上复跑，
  **同样 25 failed, 90 passed**，逐条 id 完全一致 → **新增失败 0**。
  这 25 条全是容器环境既有缺失（`ModuleNotFoundError`：googleapiclient/其它可选依赖、
  `colab_auth`、`login_*`、`run_remote`、`remote_runner`、`env_report`、`config` 清洁环境断言）。

### 3. 分支

只推 `fix/console-remove-modelscope-ui-20261214`（基线 beta `259b511`）。

## 与在飞 lane 的集成点 / 冲突面

两条在飞 lane 都改控制台页面 `harness/admin_ui.html`，与本 lane 冲突面集中在同文件：

| lane | 分支 | 它改的地方 | 与本 lane 的交集 |
| --- | --- | --- | --- |
| console lease-list 当前优先 | `fix/console-lease-list-current-first-20261214` | CSS `.pool-hist-label`（≈行 276）、`#leaseSummary` 行（≈行 317）、`state` 声明（≈行 653，脚本头部）、租约表渲染 | **无行级冲突**：它不碰 `renderPools`；本 lane 不碰脚本头部 `state` 行、不碰 CSS、不碰租约表。唯一共享文件，按 Git 三方合并即可自动合。 |
| console kaggle 租约 + key 添加 | `fix/console-kaggle-leases-key-20261214` | 控制台页面（kaggle 租约/key 相关 UI） | 若它新增**池卡片/导入区**元素（`renderPools` 内、`#poolImportProvider` 附近），则与本 lane 同段：**集成方式** —— 保留本 lane 的 `visiblePools()/visibleImportProviders()` 过滤出口，新元素挂在过滤后的 `providers` / `importable` 上（不要直接读 `agg.providers`），provider 名字照样由后端 discovery 提供、前端零字面量。 |

本 lane 的冲突最小化设计：

- 只在 `renderPools`/`poolAction` 内部改动 + 在 `refreshPools` 之前插入两个纯函数，
  不新增全局 `state` 字段、不新增 CSS、不动 HTML 结构、不动 `api()`/`poolImport()`。
- 「状态过期」徽标是纯展示 diff（一行），两条 lane 都不涉及该徽标。
- 后端只有 `admin_app.pools_aggregate()` 追加 `ui` 键，`admin_pools.py` 零改动，
  不会与任何改 `admin_pools`/provider_status 的 lane 相撞。

合并顺序建议：lease-list lane（改动最轻）优先，其后 kaggle-key lane，最后本 lane
（本 lane 只改 `renderPools` 内部，落点稳定）；三条都改同一文件，谁先合谁跑一次
`test_plug_admin_ui.py` + `test_console_no_modelscope_ui.py` 即可确认门禁未破。

CONSOLE-NO-MODELSCOPE-DONE
