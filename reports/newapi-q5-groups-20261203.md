# newapi — Q5 匿名分组对齐上游（骨架）

- 分支：`migration/q5-groups-anon-20261203`
- 主头基线：`migration/colab-20261126` @ `0066b1071d61234cd634dc70aef58dce008ebfbd`
- Gate0：凭据 helper 指向 staging；`git ls-remote` rc=0，首行 `0066b107…`（通过）
- 取树：`git clone --depth 1 --filter=tree:0 --no-checkout --single-branch` + sparse cone `src tests reports`
- 裁决：Q5 = 推荐——对齐上游 `QuantumNous/new-api@185e1e5`：`GET /api/user/groups` 匿名仅公开分组可取、内部组过滤；已鉴权行为不变。

## 段1 · 上游对照（只读，`QuantumNous/new-api@185e1e5`）

上游源码经 raw.githubusercontent 只读单文件摘取（router/api-router.go、controller/group.go、
service/group.go、setting/user_usable_group.go、model/user.go），未做整树取用。

| # | 关注项 | 上游证据（文件:行号） | 本地证据（文件:行号） | 判定 |
| - | ------ | --------------------- | --------------------- | ---- |
| 1 | 路由挂载位置 | `router/api-router.go:91` `userRoute.GET("/groups", controller.GetUserGroups)`，位于 `userRoute` 组内、`selfRoute`（`middleware.UserAuth()`，api-router.go:94）之外 | `src/index.js` `handleUser()` 的 `sub === 'groups' && method === 'GET'` | **缺口**：上游匿名可达，本地挂在 `// All below require auth` 之后 → 匿名 401 |
| 2 | 匿名身份解析 | `controller/group.go:26-29`：无 UserAuth 时 `c.GetInt("id")`=0 → `model.GetUserGroup(0,false)`（model/user.go:1275）取不到行 → `userGroup=""` | 无对应逻辑（匿名请求在鉴权门就被拒） | **缺口** |
| 3 | 公开分组判定字段 | `service/group.go:14-18` `GetUserUsableGroups("")` → `setting.GetUserUsableGroupsCopy()`；`setting/user_usable_group.go:13` `userUsableGroups = {"default":"Default group","vip":"VIP group"}`，可由管理员经 `UpdateUserUsableGroupsByJSONString` 改写 | `src/groups.js:22` `USER_SELECTABLE_GROUPS = ['default','vip','svip']`；`src/option_registry.js:125/410/664` 已携带 `UserUsableGroups`（默认 `"{}"`）但 **全库无读取点** | **缺口**：本地无公开白名单语义 |
| 4 | 过滤位置 | `controller/group.go:31-39`：遍历 `ratio_setting.GetGroupRatioCopy()`，仅当 `userUsableGroups[groupName]` 命中才写入返回体 → 未列入白名单的内部组被丢弃 | `src/groups.js:197-209` `usableGroups()` 对 `groupNames(maps.groupRatio)` **全量**返回 | **缺口**：匿名面一旦放开即会泄露内部组 |
| 5 | 已鉴权分支 | 同一 handler：`userGroup` 非空时 `GetUserUsableGroups(userGroup)` 追加 `group_group_ratio` 特例组与自身组（service/group.go:18-40） | `usableGroups(user.group_name)`（groups.js:197） | 本地为“全量可选取”，与 Q5 裁决一致：**已鉴权行为不动** |
| 6 | 返回体形状 | `{success,message,data:{group:{ratio,desc}}}`（controller/group.go:41-49） | `ok(usableGroups(...))` 同形 | 一致 |
| 7 | 匿名 ratio 语义 | `service.GetUserGroupRatio("", group)` → `group_group_ratio[""][g]` 不存在时回落 `group_ratio[g]` | `resolveUserGroupRatio('', name, ...)`（groups.js:121） | 一致（不套用用户级覆盖） |
| 8 | 特殊可用组 `-:`/`+:`、`auto` 合成项、`UserUsableGroups` 描述文本 | service/group.go:19-33、controller/group.go:45-50 | 本地无 `auto` 合成组、无特例配置 | 记为**本刀范围外**（Q5 只做“匿名仅公开组 + 内部组过滤”，不扩面） |

### 本地缺口定位（匿名路径当前返回面）

- 匿名 `GET /api/user/groups` 当前在 `src/index.js` 的 `if (!user) return fail('unauthorized', 401)` 处终止，
  不返回任何分组 —— 返回面为空，但**与上游不一致**：上游该路由匿名可读（仅公开组）。
- 直接放开鉴权会把 `usableGroups()` 的全量目录（含 `internal` 等内部组）暴露给匿名调用方，
  因此必须同时补“公开组过滤”，这正是段2 的改动。

## 段2 · 实施（端点层过滤，最小改动）

改动面（2 文件，+71/−7）：

| 文件 | 改动 | 说明 |
| ---- | ---- | ---- |
| `src/groups.js` | 新增 `OPTION_USER_USABLE_GROUPS`、`parseUserUsableGroups()`、`publicGroupNames()`、`publicGroups()` | 纯新增导出；`usableGroups()` / `groupNames()` / 比率模型**零改动** |
| `src/index.js` | `handleUser()` 鉴权门前置分派 `GET /api/user/groups`；删除原“鉴权后”的重复分支 | 端点层唯一改动点；不留死代码 |

公开集合取值（对齐 `setting/user_usable_group.go`）：

1. `UserUsableGroups` 选项行存在且可解析为非空对象 → 取其键集（管理员显式声明，可含自定义公开组，也可收窄）；
2. 否则回落内置 `USER_SELECTABLE_GROUPS = default/vip/svip`（对应上游硬编码 `{default, vip}` + 本地内置 svip）；
3. 两种情况都与 `groupNames(groupRatio)` 求交 —— **只收窄、绝不放宽**，内部组（仅存在于 `group_ratio` 的名字）匿名不可见。

匿名 payload：`ratio = resolveUserGroupRatio('', name, ...)`（同上游 `GetUserGroupRatio("")`，无用户级覆盖）、
`desc` 与已鉴权面同源（`default` → `'default'`，其余 `'user group'`），保证登出/登录两态渲染一致。

已鉴权路径：`if (user) return ok(groups.usableGroups(user.group_name || 'default', maps));`
—— 与改动前逐字节同一表达式、同一 `ok()` 包装，未加/减任何字段。PAT（`Bearer pat-…`）身份同样走该分支，
`src/auth/access_token.js:78` 的 `GET /api/user/groups → profile:read` scope 仍在全局 `patAuthGate` 强制，未改动。

## 进度

- [x] 段0 建分支 + 骨架报告
- [x] 段1 上游对照 + 本地缺口
- [x] 段2 实施（端点层过滤，最小改动）
- [x] 段3 测试三面（12/12）+ 回测匿名断言 + 链 149→150（`8049f57`）
- [x] 段4 全量链双侧（149 vs 150，FAIL=0）+ 回滚等价（src 子树 == 段0）—— 详见 `reports/newapi-q5-groups-relay-20261203.md`
