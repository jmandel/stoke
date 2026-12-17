"""Independent offline reconciliation of a replay against its collector snapshot."""
import collections
import json
import sqlite3
import sys
from pathlib import Path
from xml.etree import ElementTree as ET


def check(condition, message):
    if not condition:
        raise ValueError(message)


def count_answers(raw, kind):
    if kind not in ("checkbox_group", "multi", "file") or not raw.lstrip().startswith("<"):
        return 1
    count = 0
    for node in ET.fromstring("<root>" + raw + "</root>"):
        count += len(node.findall("value")) or int(bool(len(node) or (node.text or "").strip()))
    return count


def verify(archive, folder):
    report = json.loads((folder / "report.json").read_text())
    run = report["run"]

    def rows(name):
        with (folder / (name + ".ndjson")).open() as stream:
            for line in stream:
                yield json.loads(line)

    db = sqlite3.connect(archive.resolve().as_uri() + "?mode=ro", uri=True)
    db.execute("BEGIN")
    check(db.execute("SELECT finished FROM runs WHERE run=?", (run,)).fetchone() ==
          (report["finished"],), "Wrong source snapshot")
    forms = {q["url"] + "|" + q["version"]: q for q in rows("Questionnaire")}
    responses = {qr["id"]: qr for qr in rows("QuestionnaireResponse")}
    collections_by_id = {x["collection"]: x for x in rows("collections")}
    check(len(forms) == report["questionnaires"] and len(responses) == report["responses"]
          and len(collections_by_id) == report["instances"], "Resource counts disagree")
    links = {}
    for r in rows("responses"):
        c = collections_by_id[r["collection"]]
        key = (c["page"], c["name"], r["entry"])
        check(key not in links, "Duplicate source entry")
        qr = responses.pop(r["response"])
        check(qr["identifier"] == {"system": c["identifierSystem"], "value": r["entry"]}
              and qr["questionnaire"] == c["questionnaire"], "Wrong response collection")
        links[key] = qr
    check(not responses, "Orphan response")
    fields = {(p, n, k): t for p, n, k, t in db.execute(
        "SELECT page,name,field,kind FROM fields WHERE run=? AND lower(name) NOT LIKE '%attend%'", (run,))}
    counts = collections.Counter()
    for p, n, entry, data in db.execute(
            "SELECT page,name,id,answers FROM entries WHERE run=? AND lower(name) NOT LIKE '%attend%'", (run,)):
        qr = links.pop((p, n, entry))
        definition = {item["linkId"]: item for item in forms[qr["questionnaire"]]["item"]}
        items = qr.get("item", [])
        answers = {item["linkId"]: item["answer"] for item in items}
        check(len(answers) == len(items), "Repeated question in response")
        for k, v in json.loads(data).items():
            kind = fields.get((p, n, k))
            if not v.strip() or k == "__useragent" or kind == "captcha":
                continue
            size = count_answers(v, kind)
            if not size:
                continue
            values = answers.pop(k)
            check(len(values) == size and (size <= 1 or definition[k].get("repeats")),
                  "Answer multiplicity mismatch")
            t = definition[k]["type"].lower()
            allowed = {"url": ["uri"], "open-choice": ["coding", "string"], "text": ["string"]}
            for value in values:
                check(len(value) == 1 and next(iter(value))[5:].lower() in allowed.get(t, [t]),
                      "Answer type mismatch")
            counts["answeredFields"] += 1
            counts["answerValues"] += size
        check(not answers, "Unexpected answer")
        counts["responses"] += 1
    check(not links, "Source entries missing")
    for p in rows("placements"):
        c = collections_by_id[p["collection"]]
        check((c["page"], c["name"]) == (p["storage"], p["name"]) and
              c["questionnaire"] == p["questionnaire"] and p["questionnaire"] in forms,
              "Mismatched wiki collection")
        counts["placements"] += 1
    check(counts["placements"] == report["placements"], "Placement count mismatch")
    db.close()
    return dict(counts)


if __name__ == "__main__":
    if len(sys.argv) != 3:
        raise SystemExit("Usage: check-replay.py ARCHIVE_DB PRIVATE_FOLDER")
    print(json.dumps(verify(Path(sys.argv[1]), Path(sys.argv[2]))))
