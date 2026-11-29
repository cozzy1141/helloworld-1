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
        self.up_c, self.port_c = await self._upstream("C")
        self.proxy = cp.ColabProxy(
            "127.0.0.1",
            0,
            {
                "colab-a": cp.Upstream("colab-a", "127.0.0.1", self.port_a),
                "colab-b": cp.Upstream("colab-b", "127.0.0.1", self.port_b),
                "colab-c": cp.Upstream("colab-c", "127.0.0.1", self.port_c),
            },
            self.control,
            self.status,
            default_target="colab-a",
            poll_s=0.05,
        )
        self.port = await self.proxy.start()

    async def asyncTearDown(self) -> None:
        await self.proxy.stop()
        for srv in (self.up_a, self.up_b, self.up_c):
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

    def _write_balance(
        self,
        targets: list[str],
        weights: dict[str, int],
        generation: int,
        *,
        path: Path | None = None,
    ) -> None:
        cp.write_json(
            path or self.control,
            {
                "mode": "balance",
                "targets": targets,
                "weights": weights,
                "generation": generation,
                "updated": 1.0,
            },
        )

    async def _close(self, *writers) -> None:
        for w in writers:
            w.close()
        for w in writers:
            await w.wait_closed()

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

    # —— v2 均衡模式 ——

    async def test_balance_picks_least_connections_with_equal_weights(self) -> None:
        # 等权是加权选择 (counts / weight) 的退化情形：必须与旧版“最少连接”一致。
        self._write_balance(["colab-a", "colab-b"], {"colab-a": 1, "colab-b": 1}, 1)
        st = await self._wait_status(lambda d: d.get("mode") == "balance")
        self.assertEqual(st["targets"], ["colab-a", "colab-b"])
        self.assertEqual(st["weights"], {"colab-a": 1, "colab-b": 1})
        self.assertEqual(st["target"], "")

        # 平局（都 0）→ 字典序首个 colab-a。
        r1, w1 = await self._connect()
        self.assertEqual(await r1.readexactly(2), b"A:")
        # a=1, b=0 → colab-b。
        r2, w2 = await self._connect()
        self.assertEqual(await r2.readexactly(2), b"B:")
        # a=1, b=1 → 又轮到 colab-a。
        r3, w3 = await self._connect()
        self.assertEqual(await r3.readexactly(2), b"A:")
        # a=2, b=1 → colab-b。
        r4, w4 = await self._connect()
        self.assertEqual(await r4.readexactly(2), b"B:")

        await self._wait_status(
            lambda d: d.get("connections", {}).get("colab-a") == 2
            and d.get("connections", {}).get("colab-b") == 2
            and d.get("connections", {}).get("colab-c") == 0
        )
        await self._close(w1, w2, w3, w4)

    async def test_balance_heavy_weight_attracts_new_connections(self) -> None:
        # 权重悬殊（1:10）且初始连接数相同时，新连接应明显倾向高权重端。
        self._write_balance(["colab-a", "colab-b"], {"colab-a": 1, "colab-b": 10}, 1)
        await self._wait_status(lambda d: d.get("mode") == "balance")

        writers = []
        labels: list[bytes] = []
        for _ in range(11):
            r, w = await self._connect()
            labels.append(await r.readexactly(2))
            writers.append(w)
        # 稳态 counts_a:counts_b ≈ 1:10；首个连接平局按字典序给 a。
        self.assertGreaterEqual(labels.count(b"B:"), 8, f"连接分布未倾斜：{labels}")
        self.assertLessEqual(labels.count(b"A:"), 3)
        st = await self._wait_status(
            lambda d: d.get("connections", {}).get("colab-a")
            + d.get("connections", {}).get("colab-b")
            == 11
        )
        self.assertEqual(st["weights"], {"colab-a": 1, "colab-b": 10})
        await self._close(*writers)

    async def test_balance_zero_weight_target_is_removed(self) -> None:
        self._write_balance(["colab-a", "colab-b"], {"colab-a": 0, "colab-b": 1}, 1)
        st = await self._wait_status(lambda d: d.get("mode") == "balance")
        self.assertEqual(st["weights"], {"colab-a": 0, "colab-b": 1})

        # colab-a 权重 0，即使它当前连接数更少也不能被选中。
        r1, w1 = await self._connect()
        r2, w2 = await self._connect()
        self.assertEqual(await r1.readexactly(2), b"B:")
        self.assertEqual(await r2.readexactly(2), b"B:")
        await self._wait_status(
            lambda d: d.get("connections", {}).get("colab-b") == 2
            and d.get("connections", {}).get("colab-a") == 0
        )
        await self._close(w1, w2)

    async def test_balance_all_zero_weights_keeps_previous_set(self) -> None:
        self._write_balance(["colab-a", "colab-b"], {"colab-a": 1, "colab-b": 1}, 1)
        await self._wait_status(lambda d: d.get("mode") == "balance" and d.get("generation") == 1)

        # 全 0 权重 / 空目标集：保持上一个有效目标集，不切空。
        self._write_balance(["colab-a", "colab-b"], {"colab-a": 0, "colab-b": 0}, 2)
        await asyncio.sleep(0.2)
        st = json.loads(self.status.read_text())
        self.assertEqual(st["generation"], 1, "全 0 权重不能推进已生效 generation")
        self.assertEqual(st["weights"], {"colab-a": 1, "colab-b": 1})

        r, w = await self._connect()
        self.assertEqual(await r.readexactly(2), b"A:")
        await self._close(w)

    async def test_balance_generation_prevents_rollback(self) -> None:
        self._write_balance(["colab-a"], {"colab-a": 1}, 5)
        await self._wait_status(lambda d: d.get("generation") == 5 and d.get("mode") == "balance")

        self._write_balance(["colab-b"], {"colab-b": 1}, 4)  # 迟到的旧写入
        await asyncio.sleep(0.2)
        st = json.loads(self.status.read_text())
        self.assertEqual((st["generation"], st["targets"]), (5, ["colab-a"]))
        r, w = await self._connect()
        self.assertEqual(
            await r.readexactly(2), b"A:", "stale writer 不能把均衡目标集切回去"
        )
        await self._close(w)

    async def _connect_http(self, trace: str | None = None, header_name: str = "X-Bridge-Sticky"):
        """发一条带粘性头的 HTTP 请求，返回 (reader, writer, head)。

        上游会立刻写 label（A:/B:/C:），再把收到的 head 原样 echo 回来
        （前缀 label + ":"），因此读 label 可判定落点，读 echo 可验证
        偷看的字节被原样转发。
        """
        r, w = await self._connect()
        head = b"POST /v1/fs/put?dest=/tmp/.acp-env HTTP/1.1\r\nHost: 127.0.0.1\r\n"
        if trace is not None:
            head += f"{header_name}: {trace}\r\n".encode("ascii")
        head += b"Content-Length: 0\r\n\r\n"
        w.write(head)
        await w.drain()
        return r, w, head

    async def test_sticky_same_trace_same_upstream(self) -> None:
        """同一 trace 的两次调用 pin 到同一租约（env PUT 与 session/new 的场景）。

        等权均衡、无 hint 时第二次会去最少连接的另一租约；带同一 trace 时
        第二次必须仍落第一次的租约，且偷看的请求头被原样转发给上游。
        """
        self._write_balance(
            ["colab-a", "colab-b", "colab-c"],
            {"colab-a": 1, "colab-b": 1, "colab-c": 1},
            1,
        )
        await self._wait_status(lambda d: d.get("mode") == "balance")

        # 第一次：全 0 连接，平局取字典序首个 colab-a；记录 pin。
        r1, w1, head1 = await self._connect_http("trace-1")
        self.assertEqual(await r1.readexactly(2), b"A:")
        # 偷看的头原样转发：上游 echo 回 "A:" + head。
        self.assertEqual(await r1.readexactly(len(head1) + 2), b"A:" + head1)

        # 第二次：同一 trace。无粘性时均衡会选 B/C（A 已有 1 连接）；
        # 有粘性时必须仍落 A。
        r2, w2, head2 = await self._connect_http("trace-1")
        self.assertEqual(await r2.readexactly(2), b"A:")
        self.assertEqual(await r2.readexactly(len(head2) + 2), b"A:" + head2)

        # 第三次：不同 trace，无 pin，走均衡。A=2, B=0, C=0 → B。
        r3, w3, _head3 = await self._connect_http("trace-2")
        self.assertEqual(await r3.readexactly(2), b"B:")

        # 第四次：无头，走均衡。A=2, B=1, C=0 → C。
        r4, w4, _head4 = await self._connect_http(None)
        self.assertEqual(await r4.readexactly(2), b"C:")

        st = await self._wait_status(lambda d: d.get("sticky") == 2)
        self.assertEqual(st["sticky"], 2, "trace-1 与 trace-2 各一个 pin")
        await self._close(w1, w2, w3, w4)

    async def test_sticky_header_case_insensitive(self) -> None:
        """头名大小写不敏感：小写的 x-bridge-sticky 同样能 pin。"""
        self._write_balance(["colab-a", "colab-b"], {"colab-a": 1, "colab-b": 1}, 1)
        await self._wait_status(lambda d: d.get("mode") == "balance")

        r1, w1, _ = await self._connect_http("trace-ci", "X-Bridge-Sticky")
        self.assertEqual(await r1.readexactly(2), b"A:")
        # 小写头名、同一 trace：必须仍落 A（均衡会选 B）。
        r2, w2, _ = await self._connect_http("trace-ci", "x-bridge-sticky")
        self.assertEqual(await r2.readexactly(2), b"A:")
        await self._close(w1, w2)

    async def test_sticky_expired_pin_rebalances(self) -> None:
        """过期的 pin 被忽略，重新按均衡选路。"""
        self._write_balance(["colab-a", "colab-b"], {"colab-a": 1, "colab-b": 1}, 1)
        await self._wait_status(lambda d: d.get("mode") == "balance")
        # 直接注入一个已过期的 pin（指向 colab-b）。
        self.proxy._sticky["trace-exp"] = ("colab-b", 0.0)
        r, w, _ = await self._connect_http("trace-exp")
        # pin 过期被清除；全 0 连接平局取字典序首个 colab-a，不是 pin 的 B。
        self.assertEqual(await r.readexactly(2), b"A:")
        await self._close(w)

    async def test_sticky_dead_target_falls_back(self) -> None:
        """pin 指向的目标已不在 active 集时，忽略 pin、按均衡选路。"""
        self._write_balance(["colab-a", "colab-b"], {"colab-a": 1, "colab-b": 1}, 1)
        await self._wait_status(lambda d: d.get("mode") == "balance")
        # 注入一个有效 pin，指向 colab-a。
        self.proxy._sticky["trace-dead"] = ("colab-a", 9999999999.0)
        # 把 colab-a 权重降为 0（摘掉），只剩 colab-b。
        self._write_balance(["colab-a", "colab-b"], {"colab-a": 0, "colab-b": 1}, 2)
        await self._wait_status(
            lambda d: d.get("generation") == 2 and d.get("mode") == "balance"
        )
        r, w, _ = await self._connect_http("trace-dead")
        # pin 的 colab-a 已不在 active 集，忽略 pin，走均衡 → colab-b。
        self.assertEqual(await r.readexactly(2), b"B:")
        await self._close(w)

    def test_extract_sticky_trace(self) -> None:
        """_extract_sticky_trace：正常、大小写、缺失、非法值。"""
        self.assertEqual(
            cp._extract_sticky_trace(
                b"POST /x HTTP/1.1\r\nHost: h\r\nX-Bridge-Sticky: abc-123_.\r\n\r\n"
            ),
            "abc-123_.",
        )
        self.assertEqual(
            cp._extract_sticky_trace(b"GET / HTTP/1.1\r\nx-bridge-sticky: t1\r\n\r\n"),
            "t1",
        )
        self.assertEqual(cp._extract_sticky_trace(b"GET / HTTP/1.1\r\nHost: h\r\n\r\n"), "")
        self.assertEqual(cp._extract_sticky_trace(b""), "")
        # 非法值：含空格/斜杠、过长、空。
        self.assertEqual(
            cp._extract_sticky_trace(b"GET / HTTP/1.1\r\nX-Bridge-Sticky: a b\r\n\r\n"), ""
        )
        self.assertEqual(
            cp._extract_sticky_trace(b"GET / HTTP/1.1\r\nX-Bridge-Sticky: a/b\r\n\r\n"), ""
        )
        self.assertEqual(
            cp._extract_sticky_trace(
                b"GET / HTTP/1.1\r\nX-Bridge-Sticky: " + b"x" * 129 + b"\r\n\r\n"
            ),
            "",
        )
        self.assertEqual(
            cp._extract_sticky_trace(b"GET / HTTP/1.1\r\nX-Bridge-Sticky:\r\n\r\n"), ""
        )
        # 非 ASCII 头块不崩。
        self.assertEqual(cp._extract_sticky_trace(b"\xff\xfe\r\n\r\n"), "")

    async def test_legacy_control_runs_single_mode(self) -> None:
        self._write_control("colab-b", 3)
        st = await self._wait_status(lambda d: d.get("generation") == 3)
        self.assertEqual(st["mode"], "single")
        self.assertEqual(st["target"], "colab-b")
        self.assertEqual(st["targets"], ["colab-b"])
        self.assertEqual(st["weights"], {"colab-b": 1})
        r, w = await self._connect()
        self.assertEqual(await r.readexactly(2), b"B:")
        await self._close(w)

    async def test_dial_failure_closes_without_failover(self) -> None:
        control = self.dir / "control-fail.json"
        status = self.dir / "status-fail.json"
        self._write_balance(
            ["colab-0dead", "colab-b"],
            {"colab-0dead": 1, "colab-b": 1},
            1,
            path=control,
        )
        proxy = cp.ColabProxy(
            "127.0.0.1",
            0,
            {
                # 字典序在 colab-b 之前，平局时会被选中；127.0.0.1:1 必然拒连。
                "colab-0dead": cp.Upstream("colab-0dead", "127.0.0.1", 1),
                "colab-b": cp.Upstream("colab-b", "127.0.0.1", self.port_b),
            },
            control,
            status,
            poll_s=0.05,
        )
        port = await proxy.start()
        try:
            st = json.loads(status.read_text())
            self.assertEqual(st["mode"], "balance")
            r, w = await asyncio.open_connection("127.0.0.1", port)
            # 选中上游拨号失败：当前连接直接关闭，不重试到 colab-b。
            self.assertEqual(await asyncio.wait_for(r.read(1), timeout=2.0), b"")
            st = json.loads(status.read_text())
            self.assertEqual(st["connections"]["colab-b"], 0)
            self.assertEqual(st["connections"]["colab-0dead"], 0)
            w.close()
            await w.wait_closed()
        finally:
            await proxy.stop()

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
