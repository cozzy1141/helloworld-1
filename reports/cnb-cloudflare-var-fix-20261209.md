# CNB Cloudflare 变量透传修复（one-agent）

Marker: CNB-CF-VAR-FIX-DONE

## 根因

部署阶段的 `env:` 把 imports 注入的密钥又自行声明了一遍，且值写成同名字面量：

```yaml
env:
  CLOUDFLARE_API_TOKEN: $CLOUDFLARE_API_TOKEN
  CLOUDFLARE_ACCOUNT_ID: $CLOUDFLARE_ACCOUNT_ID
```

依据 CNB 官方文档（https://docs.cnb.cool/zh/build/env.md）：

1. `env` 与 `imports` 的 key 冲突时 **优先使用 `env`**；
2. `env` 属性值只能引用**上层 `env`** 的变量，不能引用 imports 注入的变量。

因此该声明把 imports 注入的真实值遮蔽为字面字符串 `$CLOUDFLARE_ACCOUNT_ID`，
脚本再用它拼 API URL，Cloudflare 返回 7003 / HTTP 404（构建 cnb-9bh-1k9d3s8d5）。
密钥仓库 `stickland.top/cnb-keys` 的 `envs.yaml` 本身可解析、allow_* 已配置，不是密钥缺失问题。
脚本 `script:` 不在 CNB 变量替换属性列表内，由 shell 展开，本身没有问题。

## 改了什么

仅修改 `.cnb.yml`：删除 dry-run、MCP 白名单 KV seed、部署到 Cloudflare、线上冒烟验证
四个 stage 中自引用 `$VAR` 的 `env:` 声明。imports、脚本、步骤顺序、构建逻辑均未改动；
未写入任何真实密钥值。部署步骤现在直接读取 pipeline 级 imports 注入的环境变量。

## 本地校验

- PyYAML 解析通过（214 行）。
- 与 main 对比：46 个 stage 的 name + script 完全一致（仅变量传递声明变化）。
- 全文件不再存在 `KEY: $KEY` 形式自引用 env；含 CF 变量的 42-stage 主流水线仍声明 imports。
- 未触发 CNB 构建。
