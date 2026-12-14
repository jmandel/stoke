#!/usr/bin/env python3
"""Run the WGM driver against only the isolated stoke-load loopback proxy.

Hundreds of separate SSH forwarding channels can stall before Stoke sees
the requests. Carry the same TCP streams through one compressed SSH session.
No HTTP parsing, response caching, retries or public listener.
"""
import asyncio
import json
import os
from pathlib import Path
import shlex
import socket
import struct
import subprocess
import sys
import zlib

# Per connection, send an open frame, bytes in order, then a close frame.
FRAME = struct.Struct(">Ii")  # stream number, length (-1 opens, 0 closes)
SIZE = struct.Struct(">I")   # compressed batch size
HOST = "stoke-load.exe.xyz"
LOOPBACK = "127.0.0.1"


class Relay:
    def __init__(self):
        self.sockets = {}
        self.buffer = bytearray()
        self.serial = 0

    def attach(self, reader, writer, number=None):
        if number is None:
            self.serial += 1
            number = self.serial
            self.buffer.extend(FRAME.pack(number, -1))
        self.sockets[number] = writer
        asyncio.create_task(self.copy(number, reader, writer))

    async def copy(self, number, reader, writer):
        try:
            while data := await reader.read(65536):
                self.buffer.extend(FRAME.pack(number, len(data)))
                self.buffer.extend(data)
        except ConnectionError:
            # Propagate the close. The driver owns failure detection and retry.
            pass
        finally:
            self.buffer.extend(FRAME.pack(number, 0))
            self.sockets.pop(number, None)
            writer.close()

    async def send(self, writer):
        while True:
            await asyncio.sleep(0.008)
            if self.buffer:
                batch = zlib.compress(self.buffer, 1)
                self.buffer.clear()
                writer.write(SIZE.pack(len(batch)) + batch)
                await writer.drain()

    async def receive(self, reader, on_vm):
        while True:
            size, = SIZE.unpack(await reader.readexactly(SIZE.size))
            raw = zlib.decompress(await reader.readexactly(size))
            i = 0
            while i < len(raw):
                number, length = FRAME.unpack_from(raw, i)
                i += FRAME.size
                writer = self.sockets.get(number)
                if length == -1:
                    if not on_vm or writer:
                        raise RuntimeError("Unexpected connection request")
                    r, w = await asyncio.open_connection(LOOPBACK, 8799)
                    self.attach(r, w, number)
                    continue
                if length < 0 or i + length > len(raw):
                    raise RuntimeError("Invalid relay frame")
                # An idle socket can close while the other end is sending.
                # Never reopen it for an in-flight request.
                if writer and not writer.is_closing():
                    if length:
                        writer.write(raw[i:i + length])
                    else:
                        writer.close()
                i += length


async def remote():
    if socket.gethostname() != "stoke-load":
        raise SystemExit("Expected isolated load VM")
    build = (Path.home() / "stoke-workspace-load/current/BUILD").read_text().strip()
    loop = asyncio.get_running_loop()
    reader = asyncio.StreamReader()
    await loop.connect_read_pipe(lambda: asyncio.StreamReaderProtocol(reader), sys.stdin.buffer)
    transport, protocol = await loop.connect_write_pipe(asyncio.streams.FlowControlMixin, sys.stdout.buffer)
    writer = asyncio.StreamWriter(transport, protocol, None, loop)
    writer.write((build + "\n").encode())
    relay = Relay()
    await asyncio.gather(relay.send(writer), relay.receive(reader, True))


async def run(profile):
    root = Path(__file__).resolve().parents[1]
    scratch = Path.home() / "hobby/.agent-scratch/stoke-build/rehearsal"
    scratch.mkdir(mode=0o700, parents=True, exist_ok=True)
    expected = subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", os.getenv("STOKE_LOAD_COMMIT", "HEAD") + "^{commit}"],
        cwd=root, text=True,
    ).strip()
    # Send only this script. No shell environment, source data or auth files.
    command = "exec python3 -Bu -c " + shlex.quote(Path(__file__).read_text()) + " relay"
    ssh = await asyncio.create_subprocess_exec(
        "ssh", "-T", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", HOST, command,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
    )
    driver = None
    tasks = []
    try:
        build = (await asyncio.wait_for(ssh.stdout.readline(), 15)).decode().strip()
        if build != expected:
            raise SystemExit("Check the load deployment and STOKE_LOAD_COMMIT before running.")
        relay = Relay()
        async with await asyncio.start_server(relay.attach, LOOPBACK, 18880):
            print(json.dumps(dict(phase="target", host=HOST, build=build, profile=profile)), flush=True)
            env = dict(PATH=os.environ["PATH"], HOME=str(Path.home()), TMPDIR=str(scratch),
                       STOKE_WGM_REHEARSAL=str(os.getpid()), BUN_CONFIG_MAX_HTTP_REQUESTS="640")
            driver = await asyncio.create_subprocess_exec(
                "bun", "--no-env-file", "scripts/load-wgm.ts", profile, cwd=root, env=env,
            )
            wait = asyncio.create_task(driver.wait())
            tasks = [wait, asyncio.create_task(relay.receive(ssh.stdout, False)),
                     asyncio.create_task(relay.send(ssh.stdin))]
            done, _ = await asyncio.wait(
                tasks, timeout=6300 if profile == "quarter" else 360, return_when=asyncio.FIRST_COMPLETED,
            )
            for task in done:
                task.result()
            if wait not in done:
                raise SystemExit("Load run timed out or lost its SSH relay.")
            return wait.result()
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for process in [driver, ssh]:
            if process and process.returncode is None:
                process.terminate()
                await process.wait()


if __name__ == "__main__":
    if sys.argv[1:] == ["relay"]:
        asyncio.run(remote())
    elif len(sys.argv) == 2 and sys.argv[1] in ("pair", "community", "sustained", "quarter"):
        sys.exit(asyncio.run(run(sys.argv[1])))
    else:
        raise SystemExit("Expected pair, community, sustained or quarter")
