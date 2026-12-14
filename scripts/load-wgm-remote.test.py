"""Purely local checks of the load VM relay. No SSH or FHIR writes."""
import asyncio
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch
import zlib

spec = importlib.util.spec_from_file_location("relay", Path(__file__).with_name("load-wgm-remote.py"))
relay = importlib.util.module_from_spec(spec)
spec.loader.exec_module(relay)


class LinkTests(unittest.IsolatedAsyncioTestCase):
    async def receive(self, link, chunk):
        reader = asyncio.StreamReader()
        reader.feed_data(chunk)
        reader.feed_eof()
        with self.assertRaises(asyncio.IncompleteReadError):
            await link.receive(reader)

    async def test_drop_inside_batch_then_lost_ack(self):
        link = relay.Link()
        frame = relay.HEADER.pack(1, 0, 3) + b"one"
        await self.receive(link, frame[:-1])
        self.assertEqual(link.received, 0)
        await self.receive(link, frame)
        await self.receive(link, frame + relay.HEADER.pack(2, 0, 3) + b"two")
        self.assertEqual(link.received, 2)
        self.assertEqual(link.incoming.get_nowait(), b"one")
        self.assertEqual(link.incoming.get_nowait(), b"two")
        self.assertTrue(link.incoming.empty())

    async def test_resend_only_unacknowledged_batches(self):
        link = relay.Link()
        link.sent = 2
        link.pending.extend([(1, b"one"), (2, b"two")])
        link.pending_bytes = 6
        await self.receive(link, relay.HEADER.pack(0, 1, 0))
        self.assertEqual(link.pending_bytes, 3)

        class Capture:
            async def drain(self):
                raise ConnectionResetError()

        writer = Capture()
        frames = []
        writer.write = frames.append
        with self.assertRaises(ConnectionResetError):
            await link.send(writer, bytearray())
        self.assertEqual(frames, [relay.HEADER.pack(2, 0, 3) + b"two"])

    async def test_fail_closed_on_gap_forged_ack_or_wrong_host(self):
        for header in [(2, 0, 1), (0, 2, 0), (1, 0, relay.MAX_BYTES + 1)]:
            with self.assertRaises(RuntimeError):
                await self.receive(relay.Link(), relay.HEADER.pack(*header))
        with patch.object(relay.socket, "gethostname", return_value="development"):
            with self.assertRaises(SystemExit):
                await relay.remote()
        with self.assertRaises(ValueError):
            relay.launch("main")

    async def test_vm_cannot_initiate_connections_on_client(self):
        queue = asyncio.Queue()
        queue.put_nowait(zlib.compress(relay.FRAME.pack(1, -1)))
        with self.assertRaisesRegex(RuntimeError, "Unexpected connection"):
            await relay.Relay().deliver(queue, False)


if __name__ == "__main__":
    unittest.main()
