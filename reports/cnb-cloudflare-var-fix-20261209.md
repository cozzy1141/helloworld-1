# CNB Cloudflare 变量透传修复（newapi）

Marker: CNB-CF-VAR-FIX-DONE

## 根因

`.pipeline_base` 与四个触发入口都已正确声明 imports，但 CI / deploy 各 stage 的 `env:`
又把同名变量声明成字面量：

```yaml
env:
  CLOUDFLARE_API_TOKEN: $CLOUDFLARE_API_TOKEN
  CLOUDFLARE_ACCOUNT_ID: $CLOUDFLARE_ACCOUNT_ID
```

依据 CNB 官方文档（https://docs.cnb.cool/zh/build/env.md）：

1. `env` 与 `imports` 的 key 冲突时 **优先使用 `env`**；
2. `env` 属性值只能引用**上层 `env`** 的变量，不能引用 imports 注入的变量。

所以 stage 的 `env` 把 imports 的真实值遮蔽成字面字符串 `$CLOUDFLARE_ACCOUNT_ID`；
CI 步骤不校验账号 ID 故全过，deploy-production 里 wrangler 校验失败
（构建 cnb-sp7-1k9d3su3d：`Invalid account ID "$CLOUDFLARE_ACCOUNT_ID"`）。
密钥仓库 `stickland.top/cnb-keys` 的 `envs.yaml` 可解析、allow_* 已配置，不是密钥缺失问题。
`script:` 中的 `$VAR` 由 shell 展开（含单引号 YAML 标量里的用法），不受 CNB 替换影响。

## 改了什么

仅修改 `.cnb.yml`：删除 ci(dry-run / 本地搭建 / 本地回测) 与
deploy-production(部署 / 首次种子 / 线上回测) 六个 stage 锚点中自引用 `$VAR` 的 `env:` 声明。
imports 锚点、脚本、步骤顺序、构建逻辑均未改动；未写入任何真实密钥值。
部署步骤现在直接读取 pipeline imports 注入的环境变量；原有守卫照常生效，未被绕过。

## 本地校验

- PyYAML 解析通过（138 行，YAML 锚点/合并键正常）。
- 与 main 对比：28 个 stage 的 name + script 完全一致（仅变量传递声明变化）。
- 全文件不再存在 `KEY: $KEY` 形式自引用 env；四个触发入口均保留 imports。
- 未触发 CNB 构建。
