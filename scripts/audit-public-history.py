"""Verify the original public export plus recovered parents in disposable PostgreSQL."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys
import os
import time

try:
    from orjson import loads
except ImportError:
    from json import loads

HEADS = ("core.public", "fix", "actions", "hfix", "revisions.public",
         "analytics", "provenance", "provenance-extra")
HISTORY = "versions.public"
FIXES = "credential-fixes"
FIELDS = {"Communication": ("partOf",), "Provenance": ("target", "entity"),
          "QuestionnaireResponse": ("subject",)}
SEP = b"\x1f"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def checked(path, expected):
    data = path.read_bytes()
    require(hashlib.sha256(data).hexdigest() == expected, "Incorrect digest for " + path.name)
    return data


def inputs(source, pin):
    expected = loads(checked(source / "expected.json", pin))
    review = loads(checked(source / "review.json", expected["inputs"]["review"]))
    require(expected["manifest"] == review["manifest"], "Unreviewed export")
    manifest = checked(source / "bundles/bundles.sha256", expected["manifest"])
    sums = {}
    for line in manifest.decode().splitlines():
        digest, name = line.split("  ")
        require(name not in sums, "Duplicate export file")
        sums[name] = digest
    require(set(sums) == {n + ".zst" for n in (*HEADS, HISTORY, FIXES)}, "Unexpected export layout")
    return sums, review, expected


def issue_heads(source, pin, output):
    # The capacity-test database contains synthetic Tasks sharing issue keys
    # with genuine later imports. Always derive placement from the export.
    sums, _, _ = inputs(source, pin)
    fixes = {}
    for k, v, _, body in rows(source, FIXES, sums):
        require((k, v) not in fixes, "Repeated correction")
        fixes[k, v] = body
    digest = hashlib.sha256()
    count = 0
    with output.open("xb") as out:
        for name in HEADS:
            for k, v, recorded, body in rows(source, name, sums):
                if not k.startswith((b"Group/", b"Organization/", b"Task/", b"Basic/tracker-")):
                    continue
                body = fixes.pop((k, v), body)
                r = loads(body)
                require(key(r).encode() == k and r["meta"]["versionId"].encode() == v and
                        r["meta"]["lastUpdated"].encode() == recorded, "Head identity mismatch")
                line = json.dumps(dict(key=key(r), version=int(v), scope="public", body=body.decode()),
                                  ensure_ascii=False, separators=(",", ":")).encode() + b"\n"
                out.write(line)
                digest.update(line)
                count += 1
    print(json.dumps(dict(heads=count, sha256=digest.hexdigest())))


def recovered(recovery, review, expected):
    require(loads((recovery / "receipt.json").read_bytes()) == expected, "Recovery receipt mismatch")
    owners = [loads(line) for line in checked(recovery / "resources.ndjson", expected["resources"]).splitlines()]
    require(len(owners) == expected["owners"] == len(set(review["excluded"])), "Missing recovered parent")
    require(sorted(key(r) for r in owners) == sorted(review["excluded"]), "Wrong recovered parents")
    require(len(set(review["dependents"])) == expected["children"], "Missing reviewed dependent")
    return owners, set(review["dependents"])


def key(r):
    return r["resourceType"] + "/" + r["id"]


def rows(source, name, sums):
    path = source / "bundles" / (name + ".zst")
    with path.open("rb") as f:
        def verify():
            f.seek(0)
            require(hashlib.file_digest(f, "sha256").hexdigest() == sums[path.name],
                    "Bundle checksum mismatch for " + name)
        verify()
        f.seek(0)
        with subprocess.Popen(["zstd", "-dc"], stdin=f, stdout=subprocess.PIPE) as proc:
            for line in proc.stdout:
                k, v, recorded, body, _ = line.split(SEP)
                yield k, v, recorded, body
            require(proc.wait() == 0, "Decompression failed for " + name)
        verify()


def project(r, head):
    # Preserve every ownership field consumed by engine-public-load.sql. Do
    # not copy any unrelated narrative or derived terms into the audit DB.
    meta = r["meta"]
    require(not meta.get("security") and not r.get("securityLabel"), "Security label in public export")
    links = {k: r[k] for k in FIELDS.get(r["resourceType"], ()) if k in r}
    return SEP.join([key(r).encode(), meta["versionId"].encode(), b"t" if head else b"f",
                     json.dumps(links, separators=(",", ":")).encode()]) + b"\n"


def stream(source, sums, owners, remaining):
    fixes = {}
    for k, v, recorded, body in rows(source, FIXES, sums):
        require((k, v) not in fixes, "Repeated correction")
        fixes[k, v] = body
    for r in owners:
        require(r["meta"]["versionId"] == "1", "Unexpected recovered version")
        yield project(r, True)
    for name in (*HEADS, HISTORY):
        count = 0
        for k, v, recorded, body in rows(source, name, sums):
            r = loads(fixes.pop((k, v), body))
            require(key(r).encode() == k and r["meta"]["versionId"].encode() == v and
                    r["meta"]["lastUpdated"].encode() == recorded, "Export identity mismatch in " + name)
            if name != HISTORY:
                remaining.discard(key(r))
            yield project(r, name != HISTORY)
            count += 1
        print(name, count, file=sys.stderr, flush=True)
    require(not remaining and not fixes, "Missing dependent or unapplied correction")


def audit(source, recovery, pin):
    sums, review, expected = inputs(source, pin)
    owners, children = recovered(recovery, review, expected)
    loader = Path(__file__).with_name("engine-public-load.sql").read_bytes()
    container = subprocess.check_output([
        "docker", "run", "-d", "--log-driver=none", "--network", "none", "--memory", "8g", "--cpus", "2",
        "-e", "POSTGRES_HOST_AUTH_METHOD=trust", "--tmpfs", "/var/lib/postgresql/data",
        "postgres:16-alpine"], text=True).strip()
    cmd = ["docker", "exec", "-i", container, "psql", "-XqAt", "-U", "postgres", "-v", "ON_ERROR_STOP=1"]
    try:
        for _ in range(60):
            if not subprocess.call(["docker", "exec", container, "pg_isready", "-q", "-U", "postgres", "-h", "127.0.0.1"]):
                break
            time.sleep(.5)
        subprocess.run(cmd, check=True, input=b"""
            create unlogged table revision(key text collate "C" not null, version int check(version>0) not null,
              head boolean not null, body text not null, scope text default 'public');
        """)
        copy = r"copy revision(key,version,head,body) from stdin with(format csv,delimiter E'\x1f',quote E'\x1e')"
        with subprocess.Popen(cmd + ["-c", copy], stdin=subprocess.PIPE) as proc:
            for line in stream(source, sums, owners, children):
                proc.stdin.write(line)
            proc.stdin.close()
            require(proc.wait() == 0, "Ownership projection failed")
        counts = subprocess.check_output(cmd, input=b"""
            create unique index on revision(key,version);
            create unlogged table resource as select key,version current_version,scope,false deleted from revision where head;
            create unique index on resource(key);
            analyze;
            do $$begin
              if exists(select from revision v left join resource r using(key)
                        where not v.head and (r.key is null or r.current_version<=v.version))
              then raise exception 'History lacks a newer public head'; end if;
            end$$;
            select 'heads',count(*) from resource;
            select 'revisions',count(*) from revision;
        """)
        subprocess.run(cmd + ["-v", "audit_only=1"], input=loader, check=True)
        totals = {name: int(n) for name, n in (line.split("|") for line in counts.decode().splitlines())}
        require(totals.keys() == {"heads", "revisions"}, "Missing ownership totals")
        print(json.dumps(dict(receipt=pin, loader=hashlib.sha256(loader).hexdigest(), **totals)))
    finally:
        subprocess.run(["docker", "rm", "-fv", container], check=True, stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    os.umask(0o077)
    parser.add_argument("action", choices=["extract", "audit"])
    parser.add_argument("source", type=Path, help="Private inputs/recovery directory")
    parser.add_argument("path", type=Path, help="Fresh output heads file for extract or restore recovery directory for audit")
    parser.add_argument("pin", help="Approved SHA-256 of expected.json")
    args = parser.parse_args()
    if args.action == "extract":
        issue_heads(args.source, args.pin, args.path)
    else:
        audit(args.source, args.path, args.pin)
