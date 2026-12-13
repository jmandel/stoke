"""Verify cross-page counts and sort order against the test HAPI directly."""
import http.client
import json
import platform
import sys
from urllib.parse import urlencode

if platform.node().split(".")[0] != "stoke-load":
    sys.exit("Run on the isolated load VM only")


def get(port, path):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=20)
    try:
        conn.request("GET", path, headers={"Accept": "application/fhir+json"})
        r = conn.getresponse()
        if r.status != 200:
            sys.exit(f"HTTP {r.status} on port {port}")
        return json.load(r)
    finally:
        conn.close()


def stats():
    return get(8799, "/ops/stats")["searches"]


def tasks(port, **kwargs):
    return get(port, "/fhir/Task?" + urlencode({"tracker": "Basic/tracker-fhir", **kwargs}))


def rows(b):
    return [(x["resource"]["id"],x["resource"]["meta"]["versionId"]) for x in b["entry"]]


before = stats()
total = tasks(8080, _summary="count")["total"]
if total < 1000:
    sys.exit("Missing FHIR seed")
first = []
for offset, order in [(0, "-modified,_id"), (25, "-modified,_id"), (0, "modified,_id")]:
    params = dict(_count=25, _offset=offset, _sort=order, _total="accurate")
    actual = tasks(8799, **params)
    direct = tasks(8080, **params)
    if actual["total"] != total or direct["total"] != total or rows(actual) != rows(direct) or len(rows(actual)) != 25:
        sys.exit("Mismatch between HAPI and proxy")
    if offset and set(first).intersection(rows(actual)):
        sys.exit("Page overlap")
    first = rows(actual)
after = stats()
print(json.dumps({"total":total, "rowsChecked":75, **{key:after[key]-before[key] for key in ("totalsReused","totalsRetried")}}))
