#!/usr/bin/env python3
"""稳定入口代理的离线测试：真 asyncio TCP，不碰网络/生产端口。"""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "harness"))

import colab_proxy as cp  # noqa: E402


class ColabProxyTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.control = self.dir / "control.json"
        self.status = self.dir / "status.json"
        self.up_a, self.port_a = await self._upstream("A")
        self.up_b, self.port_b = await self._upstream("B")
        self.proxy = cp.ColabProxy(
            "127.0.0.1",
            0,
            {
                "colab-a": cp.Upstream("colab-a", "127.0.0.1", self.port_a),
                "colab-b": cp.Upstream("colab-b", "127.0.0.1", self.port_b),
            },
            self.control,
            self.status,
            default_target="colab-a",
            poll_s=0.05,
        )
        self.port = await self.proxy.start()

    async def asyncTearDown(self) -> None:
        await self.proxy.stop()
        for srv in (self.up_a, self.up_b):
            srv.close()
            await srv.wait_closed()
        self.tmp.cleanup()

    async def _upstream(self, label: str):
        async def handler(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            writer.write(label.encode() + b":")
            await writer.drain()
            try:
                while True:
                    data = await reader.read(1024)
                    if not data:
                        break
                    writer.write(label.encode() + b":" + data)
                    await writer.drain()
            except (ConnectionError, asyncio.CancelledError):
                pass
            finally:
                try:
                    writer.close()
                except Exception:  # noqa: BLE001
                    pass

        srv = await asyncio.start_server(handler, "127.0.0.1", 0)
        return srv, srv.sockets[0].getsockname()[1]

    def _write_control(self, target: str, generation: int) -> None:
        cp.write_json(self.control, {"target": target, "generation": generation, "updated": 1.0})

    async def _wait_status(self, pred, timeout: float = 3.0) -> dict:
        loop = asyncio.get_running_loop()
        end = loop.time() + timeout
        last = None
        while loop.time() < end:
            try:
                last = json.loads(self.status.read_text())
            except (OSError, json.JSONDecodeError):
                last = None
            if last and pred(last):
                return last
            await asyncio.sleep(0.02)
        self.fail(f"status condition not met; last={last}")

    async def _connect(self):
        return await asyncio.open_connection("127.0.0.1", self.port)

    async def test_switch_affects_only_new_connections(self) -> None:
        self._write_control("colab-a", 1)
        await self._wait_status(lambda d: d.get("generation") == 1)

        r1, w1 = await self._connect()
        self.assertEqual(await r1.readexactly(2), b"A:")
        w1.write(b"x")
        await w1.drain()
        self.assertEqual(await r1.readexactly(3), b"A:x")

        self._write_control("colab-b", 2)
        await self._wait_status(lambda d: d.get("generation") == 2)

        # 旧连接仍然钉在 A。
        w1.write(b"y")
        await w1.drain()
        self.assertEqual(await r1.readexactly(3), b"A:y")

        # 新连接走 B。
        r2, w2 = await self._connect()
        self.assertEqual(await r2.readexactly(2), b"B:")
        st = await self._wait_status(
            lambda d: d.get("connections", {}).get("colab-a") == 1
            and d.get("connections", {}).get("colab-b") == 1
        )
        self.assertEqual(st["target"], "colab-b")

        w1.close()
        w2.close()
        await w1.wait_closed()
        await w2.wait_closed()
        await self._wait_status(
            lambda d: d.get("connections", {}).get("colab-a") == 0
            and d.get("connections", {}).get("colab-b") == 0
        )

    async def test_missing_control_uses_default(self) -> None:
        r, w = await self._connect()
        self.assertEqual(await r.readexactly(2), b"A:")
        w.close()
        await w.wait_closed()

    async def test_invalid_target_keeps_last(self) -> None:
        self._write_control("colab-a", 1)
        await self._wait_status(lambda d: d.get("generation") == 1)
        self._write_control("does-not-exist", 2)
        await asyncio.sleep(0.2)

        r, w = await self._connect()
        self.assertEqual(await r.readexactly(2), b"A:")
        w.close()
        await w.wait_closed()
        st = json.loads(self.status.read_text())
        self.assertEqual((st["target"], st["generation"]), ("colab-a", 1))

    async def test_start_applies_existing_control(self) -> None:
        await self.proxy.stop()
        self._write_control("colab-b", 7)
        proxy = cp.ColabProxy(
            "127.0.0.1",
            0,
            {
                "colab-a": cp.Upstream("colab-a", "127.0.0.1", self.port_a),
                "colab-b": cp.Upstream("colab-b", "127.0.0.1", self.port_b),
            },
            self.control,
            self.status,
            default_target="colab-a",
            poll_s=0.05,
        )
        port = await proxy.start()
        try:
            st = json.loads(self.status.read_text())
            self.assertEqual((st["target"], st["generation"]), ("colab-b", 7))
            r, w = await asyncio.open_connection("127.0.0.1", port)
            self.assertEqual(await r.readexactly(2), b"B:")
            w.close()
            await w.wait_closed()
        finally:
            await proxy.stop()
        # 让 tearDown 的 self.proxy.stop() 仍然可用（幂等）。
        self.proxy = proxy

    async def test_status_file_permissions(self) -> None:
        st = await self._wait_status(lambda d: d.get("target") == "colab-a")
        self.assertEqual(st["version"], 1)
        mode = os.stat(self.status).st_mode & 0o777
        self.assertEqual(mode, 0o600)

    async def test_non_utf8_control_does_not_kill_polling(self) -> None:
        self._write_control("colab-a", 1)
        await self._wait_status(lambda d: d.get("generation") == 1)
        self.control.write_bytes(b"\xff\xfe not utf8")
        await asyncio.sleep(0.2)
        r, w = await self._connect()
        self.assertEqual(await r.readexactly(2), b"A:", "坏 control 必须保持上一个 target")
        w.close()
        await w.wait_closed()

    async def test_stale_generation_is_ignored(self) -> None:
        self._write_control("colab-a", 5)
        await self._wait_status(lambda d: d.get("generation") == 5)
        self._write_control("colab-b", 4)  # 迟到的旧写入
        await asyncio.sleep(0.2)
        r, w = await self._connect()
        self.assertEqual(await r.readexactly(2), b"A:", "旧的 generation 不能把流量切回去")
        w.close()
        await w.wait_closed()
        st = json.loads(self.status.read_text())
        self.assertEqual((st["target"], st["generation"]), ("colab-a", 5))

    def test_unknown_default_target_rejected(self) -> None:
        with self.assertRaises(ValueError):
            cp.ColabProxy(
                "127.0.0.1",
                0,
                {"a": cp.Upstream("a", "127.0.0.1", 1)},
                self.control,
                self.status,
                default_target="nope",
            )

    def test_write_json_does_not_chmod_existing_parent(self) -> None:
        shared = self.dir / "shared"
        shared.mkdir()
        os.chmod(shared, 0o755)
        cp.write_json(shared / "status.json", {"ok": True})
        self.assertEqual(
            os.stat(shared).st_mode & 0o777, 0o755, "不能把已存在的共享目录 chmod 0700"
        )

    async def test_stop_closes_live_connections(self) -> None:
        r, w = await self._connect()
        self.assertEqual(await r.readexactly(2), b"A:")
        await self.proxy.stop()
        self.assertEqual(await asyncio.wait_for(r.read(1), timeout=1.0), b"")


if __name__ == "__main__":
    unittest.main()
