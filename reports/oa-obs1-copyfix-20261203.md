# OA OBS-1 旧文案修正刀 — oa-obs1-copyfix-20261203

- 日期：2026-12-03（UTC）
- 仓库：`stickland1101/one-agent`，workdir `/home/collin/one-agent`（租约 `/work/one-agent`，独占 `tree:0` 稀疏取树）
- 分支：`oa-obs1-copyfix-20261203`（**branch-only，全程不写 main、不重建上架**）
- 基线：`main @ 095b674d1b251110b62382947baef946fcc11369`
- 报告：本文件（骨架先 push；段1 前必须已 push）

## 0. Gate0 接棒自证

- `git ls-remote` main = `095b674d1b251110b62382947baef946fcc11369` → **与派发钉值相等**。
- git 凭据经 helper 静默判定 **PRESENT_NONEMPTY**（全程未 `cat/echo` 凭据内容）。
- 取树：`git clone --filter=tree:0 --sparse --depth=1 --branch main`，`sparse-checkout set src scripts eslint-rules tests reports worker public`（**含 `eslint-rules` / `scripts`**，避免 2619 稀疏假红）。
- 禁面：不推 main、不改 `public/` 与上架面、不碰 A4 面文件（`worker/src` 128 上限 + `CREDENTIAL_SHAPES`）。

## 1. 旧文案定位与同族登记（段1）

_（待填）_

## 2. 文案修正 + 单测 + 双 tsc（段2）

_（待填）_

## 3. build 产物断言 + 真机抽验（段3）

_（待填）_

OA-OBS1-COPYFIX-PARTIAL
