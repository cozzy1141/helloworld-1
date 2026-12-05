# pi 1.8.0 串行合入报告

- 远端：https://github.com/stickland1101/colab-lab.git
- main-writer：colab-lab；后端落点：GitHub main；租约：colab-lab-pi180merge-20261205
- 独占目录：/work/colab-lab-pi180merge-20261205
- 基线 main：31c03b772b4e1e79b24e2e9ff643e192859d47c9
- 合入顺序：feat/pi-180-upgrade-20261204 @ 3464200d4e886cb97662e6c6a7095ed10ec581e5
- 其次：fix/pi-acp-180-bundle-20261204 @ a03c7baed553f6c17014db6246157d5f11238f02

## 段 0：Gate0 与分支骨架

Gate0 已通过：凭据双路径检查成功并以权限 600 写入 ~/.config/git/credentials；
credential.helper 已设为 store；显式远端 ls-remote rc=0。
远端核对：main=31c03b772b4e1e79b24e2e9ff643e192859d47c9，
feat=3464200d4e886cb97662e6c6a7095ed10ec581e5，
fix=a03c7baed553f6c17014db6246157d5f11238f02，
prep=3bd74dfc17d3bde65f3f6e5ff79d1abef400be17。

仓库采用 tree:0 + sparse + no-checkout 取仓，未使用共享根 /work/colab-lab，
未使用 blob:none，未执行全量 fetch。当前分支 merge/pi180-serial-20261205，
已从基线 main 建立；本段提交后推送并通过显式 URL 回读自证。

后续门：独立复核两步 merge-tree、串行两次 --no-ff merge、pin/树差异核对、
双侧全量 pytest 对称性、推 main、GHCR manifest、ACP 冒烟、regime 事件与终稿。
