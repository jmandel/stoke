"""Only invoked from run.sh, with a synthetic database on an isolated network."""

import json
import subprocess
import sys
from urllib.parse import urlsplit

db, app = sys.argv[1:3]


def request(scope, path, data=None, expected=(200, 201)):
    body = json.dumps(data) if data else ""
    method = "POST" if body else "GET"
    raw = (
        f"{method} /fhir{path} HTTP/1.0\r\nHost: {app}:8080\r\n"
        f"X-Spike-Identity: {scope}\r\nAccept: application/fhir+json\r\n"
        "Content-Type: application/fhir+json\r\n"
        f"Content-Length: {len(body)}\r\n\r\n{body}"
    )
    parts = subprocess.check_output(
        ["docker", "exec", "-i", db, "nc", app, "8080"], input=raw.encode(), timeout=30
    ).split(b"\r\n\r\n", 1)
    status = int(parts[0].split()[1])
    assert status in expected, (scope, path, status, parts[1][:750])
    return json.loads(parts[1])


def create(scope, kind, **fields):
    return request(scope, "/" + kind, {"resourceType": kind, **fields})["id"]


def walk(scope, path, field):
    result = []
    for _ in range(10):
        page = request(scope, path)
        values = [entry["resource"][field] for entry in page.get("entry", [])]
        print(scope, field, page["total"], values, flush=True)
        result += values
        next_url = next(
            (link["url"] for link in page["link"] if link["relation"] == "next"), None
        )
        if not next_url:
            assert page["total"] == len(result)
            return result
        path = "?" + urlsplit(next_url).query
    raise ValueError("Too many pages")


def seed():
    for n, name in [(2, "admin"), (3, "ops")]:
        request(
            "public",
            "/$partition-management-create-partition",
            {
                "resourceType": "Parameters",
                "parameter": [
                    {"name": "id", "valueInteger": n},
                    {"name": "name", "valueCode": name},
                ],
            },
        )
    user = create("public", "Practitioner", name=[{"family": "Proof"}])
    owner = {"reference": "Practitioner/" + user}
    rows = []
    for i, scope in enumerate(["ops", "public", "admin", "public", "ops", "admin"], 1):
        day = f"2026-11-{i:02}"
        task = create(
            scope,
            "Task",
            status="requested",
            intent="order",
            owner=owner,
            authoredOn=day,
            description=str(i),
        )
        page = create(
            scope,
            "Composition",
            status="final",
            type={"text": "Minutes"},
            title=str(i),
            author=[owner],
            date=day + "T14:00:00Z",
        )
        rows.append((scope, task, page))
    return owner, rows


def search():
    for kind, field, sort in [
        ("Task", "description", "authored-on"),
        ("Composition", "title", "date"),
    ]:
        for scope, expected in [
            ("admin", "6432"),
            ("public", "42"),
            ("ops", "5421"),
            ("both", "654321"),
        ]:
            result = walk(
                scope, f"/{kind}?_sort=-{sort}&_count=2&_total=accurate", field
            )
            assert "".join(result) == expected, result


def history(rows):
    for kind, index in [("Task", 1), ("Composition", 2)]:
        path = f"/{kind}/" + rows[2][index]
        for suffix in ["", "/_history/1", "/_history"]:
            expected = "Bundle" if suffix == "/_history" else kind
            assert request("admin", path + suffix)["resourceType"] == expected
            assert (
                request("public", path + suffix, expected=(404,))["resourceType"]
                == "OperationOutcome"
            )
        print(kind, "admin and public read, vread and instance history passed")


def workflow(owner, rows):
    path = "Task/" + rows[2][1]
    task = request("admin", "/" + path)
    task["status"] = "completed"
    action = {
        "resourceType": "QuestionnaireResponse",
        "status": "completed",
        "author": owner,
        "subject": {"reference": path},
    }
    prov = {
        "resourceType": "Provenance",
        "agent": [{"who": owner}],
        "target": [{"reference": path}],
        "recorded": "2026-11-03T14:10:00Z",
    }
    tx = {
        "resourceType": "Bundle",
        "type": "transaction",
        "entry": [
            {
                "resource": task,
                "request": {"method": "PUT", "url": path, "ifMatch": 'W/"1"'},
            },
            {
                "resource": action,
                "request": {"method": "POST", "url": "QuestionnaireResponse"},
            },
            {"resource": prov, "request": {"method": "POST", "url": "Provenance"}},
        ],
    }
    result = request("admin", "", tx)
    print([e["response"]["location"] for e in result["entry"]])

    assert result["type"] == "transaction-response"
    assert request("admin", "/" + path + "/_history")["total"] == 2
    assert request("admin", "/" + path)["status"] == "completed"
    for scope, expected in [
        ("admin", [3, 4, 1, 1]),
        ("public", [2, 2, 0, 0]),
        ("ops", [4, 4, 0, 0]),
        ("both", [5, 6, 1, 1]),
    ]:
        counts = [
            request(scope, url)["total"]
            for url in [
                "/Task?status=requested",
                "/Composition?status=final",
                "/QuestionnaireResponse",
                "/Provenance",
            ]
        ]
        print(scope, "requested tasks, final pages, responses and provenance", counts)
        assert counts == expected


if __name__ == "__main__":
    owner, rows = seed()
    print(owner, rows)
    search()
    history(rows)
    workflow(owner, rows)
