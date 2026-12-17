"""Deterministic performance sample. Does not preserve cross-resource references.
Only for the disposable engine-restore-copy benchmark, never a deployable export.
"""
import hashlib
import json
import os
from pathlib import Path
import sys

os.umask(0o077)
source, pin, target, stride = sys.argv[1:]
source, target, stride = Path(source), Path(target).resolve(), int(stride)
if stride < 2 or Path(__file__).resolve().parents[1] in target.parents:
    raise ValueError("Choose a stride >=2 and a new private directory outside the checkout")
manifest = (source / "manifest.json").read_bytes()
if hashlib.sha256(manifest).hexdigest() != pin:
    raise ValueError("Input manifest mismatch")
data = json.loads(manifest)
target.mkdir(mode=0o700)
for table, detail in data["files"].items():
    if table not in ("resource", "revision", "receipt", "outbox", "event_delivery", "event_consumer"):
        raise ValueError("Unknown table")
    name = table + ".ndjson"
    original, sample = hashlib.sha256(), hashlib.sha256()
    rows = 0
    with (source / name).open("rb") as src, (target / name).open("xb") as dst:
        for row in src:
            original.update(row)
            if table not in ("resource", "revision") or not row.startswith(b'{"key":"'):
                raise ValueError("Expected a clean, ordered preview archive")
            key = row.split(b'"', 4)[3]
            if int.from_bytes(hashlib.sha256(key).digest()[:8], "big") % stride == 0:
                sample.update(row)
                dst.write(row)
                rows += 1
        if original.hexdigest() != detail["sha256"]:
            raise ValueError("Input checksum mismatch")
        detail.update(bytes=dst.tell(), rows=rows, sha256=sample.hexdigest())
        print(table, rows, dst.tell())
manifest = (json.dumps(data, indent=2) + "\n").encode()
(target / "manifest.json").write_bytes(manifest)
print(hashlib.sha256(manifest).hexdigest())
