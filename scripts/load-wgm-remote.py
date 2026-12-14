#!/usr/bin/env python3
"""Run the WGM driver against only the isolated stoke-load loopback proxy.

Hundreds of separate SSH forwarding channels can stall before Stoke sees
the requests. Carry the same TCP streams through one compressed SSH session.
No HTTP parsing, response caching, retries or public listener.
"""
import asyncio
import json
import os
import secrets
import time
import socket
import struct
import subprocess
import sys
import zlib
from collections import deque
from pathlib import Path

# Per connection, send an open frame, bytes in order, then a close frame.
FRAME = struct.Struct(">Ii")  # stream number, length (-1 opens, 0 closes)
HEADER = struct.Struct(">III")  # sequence, highest received sequence, compressed bytes
MAX_BYTES = 16 * 1024 * 1024
HOST = "stoke-load.exe.xyz"
LOOPBACK = "127.0.0.1"


SSH = ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=5", HOST]
REMOTE = "hobby/.agent-scratch/stoke-load-driver"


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

    async def deliver(self, incoming, on_vm):
        # Keep delivery independent of the SSH connection. In particular a
        # reconnect must not replay half a batch if open_connection yields.
        while True:
            raw = zlib.decompress(await incoming.get())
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


class Link:
    """Resume the same streams after a gateway reset, without retrying HTTP."""

    def __init__(self):
        self.received = self.sent = self.pending_bytes = 0
        self.pending = deque()
        self.incoming = asyncio.Queue()
        self.ready = asyncio.Event()
        self.last_contact = time.monotonic()

    async def send(self, writer, buffer):
        flushed = last = 0
        while True:
            if buffer:
                data = zlib.compress(buffer, 1)
                buffer.clear()
                self.sent += 1
                self.pending.append((self.sent, data))
                self.pending_bytes += len(data)
                if self.pending_bytes > MAX_BYTES:
                    raise RuntimeError("Load relay fell behind")
            for seq, payload in self.pending:
                if seq > flushed:
                    writer.write(HEADER.pack(seq, self.received, len(payload)) + payload)
                    flushed = seq
                    last = time.monotonic()
            if time.monotonic() - last > .15:
                writer.write(HEADER.pack(0, self.received, 0))
                last = time.monotonic()
            await writer.drain()
            await asyncio.sleep(.008)

    async def receive(self, reader):
        while True:
            seq, ack, n = HEADER.unpack(await asyncio.wait_for(reader.readexactly(HEADER.size), 5))
            if n > MAX_BYTES or seq > self.received + 1 or ack > self.sent or bool(seq) != bool(n):
                raise RuntimeError("Invalid relay sequence")
            data = await asyncio.wait_for(reader.readexactly(n), 5)
            self.last_contact = time.monotonic()
            self.ready.set()
            while self.pending and self.pending[0][0] <= ack:
                self.pending_bytes -= len(self.pending.popleft()[1])
            if seq > self.received:
                self.incoming.put_nowait(data)
                self.received = seq

    async def connect(self, reader, writer, buffer):
        jobs = [asyncio.create_task(self.send(writer, buffer)), asyncio.create_task(self.receive(reader))]
        try:
            done, _ = await asyncio.wait(jobs, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                task.result()
        except (asyncio.IncompleteReadError, ConnectionError, asyncio.TimeoutError):
            pass
        finally:
            for task in jobs:
                task.cancel()
            await asyncio.gather(*jobs, return_exceptions=True)
            writer.close()


async def remote():
    if socket.gethostname() != "stoke-load":
        raise SystemExit("Expected isolated load VM")
    sock = Path(__file__).with_suffix(".sock")
    relay, link, lock = Relay(), Link(), asyncio.Lock()

    async def accept(reader, writer):
        async with lock:
            await link.connect(reader, writer, relay.buffer)

    try:
        async with await asyncio.start_unix_server(accept, sock):
            delivery = asyncio.create_task(relay.deliver(link.incoming, True))
            while time.monotonic() - link.last_contact < 15:
                if delivery.done():
                    delivery.result()
                await asyncio.sleep(1)
    finally:
        sock.unlink(missing_ok=True)


def launch(build):
    # The VM service has its own lifetime. Only a private Unix socket is
    # reachable over SSH. Only the relay script goes into its scratch dir.
    if len(build) != 40 or any(c not in "0123456789abcdef" for c in build):
        raise ValueError("Expected commit hash")
    name = "wgm-" + secrets.token_hex(8)
    command = f"""
        set -eu
        umask 077
        test "$(hostname)" = stoke-load
        test "$(cat ~/stoke-workspace-load/current/BUILD)" = {build}
        command -v socat >/dev/null
        mkdir -p ~/{REMOTE}
        cd ~/{REMOTE}
        trap 'rm -f {name}.py' EXIT
        cat > {name}.py
        systemd-run --user --collect --unit={name} --working-directory="$PWD" \
          -p RuntimeMaxSec=6300 -p UMask=0077 /usr/bin/python3 -B "$PWD/{name}.py" relay
        for i in $(seq 1 50); do
          if test -S {name}.sock; then exit 0; fi
          sleep .1
        done
        exit 1
    """
    subprocess.run([*SSH, command], input=Path(__file__).read_bytes(), timeout=20, check=True)
    return name


async def connect(name, relay, link):
    attempt = 0
    while time.monotonic() - link.last_contact < 12:
        ssh = await asyncio.create_subprocess_exec(
            *SSH, f"cd ~/{REMOTE} && exec socat - UNIX-CONNECT:{name}.sock",
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        )
        try:
            if attempt:
                print(json.dumps(dict(phase="reconnect", ts=time.time(), seq=attempt)), flush=True)
            attempt += 1
            await link.connect(ssh.stdout, ssh.stdin, relay.buffer)
        finally:
            if ssh.returncode is None:
                ssh.terminate()
            await ssh.wait()
        await asyncio.sleep(.1)
    raise RuntimeError("Load SSH connection lost")


async def run(profile):
    root = Path(__file__).resolve().parents[1]
    scratch = Path.home() / "hobby/.agent-scratch/stoke-build/rehearsal"
    scratch.mkdir(mode=0o700, parents=True, exist_ok=True)
    expected = subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", os.getenv("STOKE_LOAD_COMMIT", "HEAD") + "^{commit}"],
        cwd=root, text=True,
    ).strip()
    driver = None
    tasks = []
    try:
        relay = Relay()
        async with await asyncio.start_server(relay.attach, LOOPBACK, 18880):
            name = launch(expected)
            link = Link()
            tasks.extend([asyncio.create_task(relay.deliver(link.incoming, False)),
                          asyncio.create_task(connect(name, relay, link))])
            await asyncio.wait_for(link.ready.wait(), 10)
            print(json.dumps(dict(phase="target", host=HOST, build=expected, profile=profile)), flush=True)
            env = dict(PATH=os.environ["PATH"], HOME=str(Path.home()), TMPDIR=str(scratch),
                       STOKE_WGM_REHEARSAL=str(os.getpid()), BUN_CONFIG_MAX_HTTP_REQUESTS="640")
            driver = await asyncio.create_subprocess_exec(
                "bun", "--no-env-file", "scripts/load-wgm.ts", profile, cwd=root, env=env,
            )
            wait = asyncio.create_task(driver.wait())
            tasks.append(wait)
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
        if driver and driver.returncode is None:
            driver.terminate()
            await driver.wait()


if __name__ == "__main__":
    if sys.argv[1:] == ["relay"]:
        asyncio.run(remote())
    elif len(sys.argv) == 2 and sys.argv[1] in ("pair", "community", "sustained", "quarter"):
        sys.exit(asyncio.run(run(sys.argv[1])))
    else:
        raise SystemExit("Expected pair, community, sustained or quarter")
