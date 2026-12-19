MERGE-COLAB-AF-DONE
批次 AF 结算报告

合入 beta 分支: fix/merge-colab-batch-ae-20261219@2e13be5b67ea2023d1c56243a7351044a7c35927
合入 beta 分支: fix/merge-colab-batch-c-20261218@f9159fb88b6c3c3b598f71dbbb7db92a4c18bf3e
合入 beta 分支: fix/merge-colab-batch-d-20261218@2b75d76a3d2e392ca5fc8bb6fe924f27f8802b59
合入 beta 分支: fix/merge-colab-batch-f-20261218@88d4f61239d015b913c3b25af24a1e04eade4402
合入 beta 分支: fix/merge-colab-batch-i-20261219@f0c107a98eb93976c7d622a71f20e322f3939b28

beta 旧头: b07a140ab626b9022e86cb7d68d35365b716ade8
beta 新头: b8663d35edf62de0f620ae125c7dfa14cfe002e5

冲突跳过: 无
已合未删清单: fix/branch-cleanup-colab-20261219@77eb207f0f543620cdd41f6d4991a11185a81777(已是 beta 祖先)

冒烟节:
模块: Go toolchain verify scripts/verify_go_toolchain.sh
命令: bash scripts/verify_go_toolchain.sh
结果: OK go1.27.5 on PATH and temporary-module go test passed
模块: pytest tests/test_executor_go_toolchain_20261215.py
命令: python -m pytest tests/test_executor_go_toolchain_20261215.py -v
结果: 9 passed
源支删除: ae/c/d/f/i 已删除成功; branch-cleanup-colab-20261219 保留未删(已合未删清单)
新问题: 无
