"""colab-lab 后台：Colab runtime 租赁、任务调度与管理面板。

布局：
  * 每个 `*.py` 都是一段可独立跑的脚本（`python3 harness/<tool>.py …`），
    统一入口是 `python3 -m harness <tool> …`（见 `__main__.py`）。
  * 测试在 `tests/`，跑 `cd tests && python3 -m unittest discover`。

为什么保持裸 import（`import cred`）而不改包内相对 import：
  脚本是直接当 `__main__` 跑的（`python3 harness/admin_app.py`），相对
  import 在这种调用下会报 "attempted relative import with no known parent
  package"。各模块顶部的 `sys.path.insert(0, <harness 目录>)` 就是为此
  服务的——两种调用方式（脚本直跑 / `python3 -m harness …`）都走同一条路。
  环境变量集中在 `config.py` 读，不要再各处 `os.environ.get`。
"""
