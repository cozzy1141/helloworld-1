# OA-OBS1 bundle 修复记录

## 段0：部署链路骨架（先证后改）

### 部署链路图

```text
main 源码
  -> CI 触发/checkout
  -> 前端依赖安装与 Vite 构建
  -> dist/assets 产物
  -> Wrangler/Workers 部署资产面
  -> CDN/浏览器缓存
  -> 生产 HTML 的 module script
  -> wave3-app bundle
```

### 已知起点

- 复验 conv 3228：PARTIAL @183aebc。
- 生产加载 `wave3-app-BZUnn3qe.js`，mcp-server-retry 计数为 0，retry 控件不存在，OBS-1 FAIL。
- main `e8ac70e` 源码计数为 1。
- 部署车 3202 未使前端 bundle 生效。
- OBS-2 成功面 PASS：`serverCount:2`、`origin:kv`。

### 待逐项证实的陈旧假设

1. CI 构建可能未使用包含修复的源码提交。
2. 构建产物可能未上传或部署仍引用旧产物目录。
3. Wrangler assets 面可能未随 Worker 发布，或绑定路径不一致。
4. HTML 入口可能被缓存，继续指向旧 hashed bundle。
5. bundle/HTML 的 Cache-Control 或 CDN purge 可能不足。
6. 部署脚本可能只发布 Worker/API，跳过前端资产。
7. 生产复测可能命中了旧 host、旧 deployment 或旧 route。

后续对每项假设记录命令、输出摘要、结论和最小修复依据。
