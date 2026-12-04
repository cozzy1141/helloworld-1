# one-agent Pi 1.6–1.8 缺口审计报告 (2026-12-04)

- 基线: **main @ fca91a7**（`fca91a717755eb48c870980c75a8048d8bc60c73`）
- 审计分支: `audit/oa-pi18-gap-20261204`（本报告唯一写入面）
- 状态: 进行中（段 0 检查点已推送；正文分块推送）
- 结论标记: **PENDING**

> 接力说明：本报告接力自 conv 3141 的未收口骨架（骨架误记基线 `b81e67f`，本版按任务口径更正为 `fca91a7`，并以 ls-remote 实测复核）。

---

## 0. 方法与基线校验（段 0 · 检查点）

### 0.1 凭据与远端（实测，非推断）

| 步骤 | 命令 | 结果 |
|---|---|---|
| 凭据就位 | `cp /work/credstage/.config/git/credentials ~/.config/git/credentials` + `chmod 600` | 文件存在（397 B，0600） |
| 助手 | `git config --global credential.helper store` | 生效 |
| 连通性门禁 | `git ls-remote https://github.com/stickland1101/one-agent.git` | **rc=0**（通过；返回 refs 列表） |
| 远端口径 | 显式 HTTPS URL，**不从租约文件推断** | `https://github.com/stickland1101/one-agent.git` |

ls-remote 实测关键 ref（2026-12-04）：

```
fca91a717755eb48c870980c75a8048d8bc60c73  HEAD (main)
559c56d40da83be12066621602e61626c007168c  refs/heads/audit/oa-pi18-gap-20261204
```

### 0.2 克隆与工作区

```bash
git clone --filter=tree:0 --depth 1 --branch audit/oa-pi18-gap-20261204 \
  https://github.com/stickland1101/one-agent.git repo          # rc=0，HEAD=559c56d
cd repo && git sparse-checkout init --cone \
  && git sparse-checkout set src worker scripts reports skills prompts public eval tests original .
```

### 0.3 基线等价性校验

审计分支头 `559c56d` 与基线 `main @ fca91a7` 的差异（`git fetch --depth 1 origin main:refs/remotes/origin/main` 后实测）：

- `git diff --stat origin/main HEAD -- src worker schema.sql package.json` → **仅 `src/config/prompts.ts`（+4/−3，提示词来源注释/BUNDLE 溯源字段）**；
- 其余差异全部落在构建产物（`public/assets/index-*.js`）与测试/脚本的样板行、`reports/oa-obs-a-fix-20261204.md`（分支未含）。
- **结论**：审计对象（agent 运行时、工具、MCP、provider、会话、压缩、执行后端）在两棵树上等价，故「one-agent 已实现面」的取证在本分支进行即等价于对 `main @ fca91a7` 取证。

### 0.4 分段与推送计划

| 段 | 内容 | marker 前置条件 |
|---|---|---|
| 0 | 本检查点（方法/基线/远端） | — |
| 1 | 上游 Pi 1.6/1.7/1.8 变更面（pi.dev changelog + npm 元数据，留 URL） | 段 0 已推 |
| 2 | one-agent 已实现面（证据：文件:行） | 段 1 已推 |
| 3 | 缺口分级 P0/P1/P2 + 排除项裁定 | 段 2 已推 |
| 4 | 来源 URL 总表 + 收口 marker | 全部推完 |

---

## 1. 上游 Pi 1.6/1.7/1.8 变更面

(段 1 待填)

## 2. one-agent 已实现面

(段 2 待填)

## 3. 缺口清单 (P0/P1/P2)

(段 3 待填)

## 4. 排除项

(段 4 待填)

## 5. 证据与来源 URL

(段 4 待填)
