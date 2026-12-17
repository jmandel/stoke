"""Cross-check the seven-space demo against source selectors on the unedited seed.
Read original hierarchy, labels and report params, then count stored actions on
matching pages independently of Stoke's query engine. Never emit item text."""

import collections, concurrent.futures, json, pathlib, sqlite3, sys, urllib.request

base = "http://127.0.0.1:" + ("8798" if "--demo" in sys.argv else "18879") + "/fhir/"
root = pathlib.Path.home() / "hobby/fhir-community-search/exports"


def db(name):
    return sqlite3.connect((root / name).as_uri() + "?mode=ro", uri=True)


class Local(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Unexpected redirect")


def get(path):
    with urllib.request.build_opener(Local).open(base + path, timeout=60) as r:
        return json.load(r)


spaces = {"FHIR", "FHIRI", "TSC", "FMG", "CDS", "BRR", "HDH"}
config = json.loads((pathlib.Path(__file__).resolve().parents[1] / "deploy/ingestion.json").read_text())
spaces.difference_update(config["content"]["confluence"]["excludedSpaces"])
pages = {
    str(p): (s, str(parent), set(json.loads(labels or "[]")))
    for p, s, parent, labels in db("community.db").execute(
        "select id,space_key,parent_id,labels_json from pages where is_deleted=0 and id not in(select id from excluded_pages)"
    )
    if s in spaces
}
reports = collections.defaultdict(list)
for p, params in db("community.db").execute(
    "select page_id,params_json from page_macros where macro_name='tasks-report-macro' order by page_id,seq"
):
    if str(p) in pages:
        reports[str(p)].append(json.loads(params))
actions = collections.defaultdict(collections.Counter)
path = "Composition?status=final,amended&category:not=archived&action-done=true,false&_elements=id,extension&_count=500"
while path:
    b = get(path)
    for e in b.get("entry", []):
        c = e["resource"]
        if not c["id"].startswith("cf-"):
            continue
        for x in c.get("extension", []):
            if x["url"].endswith("/action-item"):
                done = next(
                    v["valueBoolean"] for v in x["extension"] if v["url"] == "done"
                )
                actions[c["id"][3:]][done] += 1
    path = next(
        (
            x["url"].split("/fhir/")[-1]
            for x in b.get("link", [])
            if x["relation"] == "next"
        ),
        None,
    )


def values(p, k):
    return {s.strip() for s in p.get(k, "").split(",") if s.strip()}


def matches(page, p):
    space, _, labels = pages[page]
    if values(p, "labels") and not values(p, "labels") & labels:
        return False
    roots = values(p, "pages")
    if space in values(p, "spaces"):
        return True
    if not roots and not values(p, "spaces"):
        return True
    while page in pages:
        if page in roots:
            return True
        page = pages[page][1]
    return False


def verify(key):
    url = "Composition/cf-" + key
    params = get(url + "/$render")["parameter"]
    runs = [
        e["part"]
        for e in params
        if e["name"] == "embed"
        and any(i.get("valueCode") == "actions" for i in e["part"])
    ]
    active = [
        p
        for p in reports[key]
        if not p.get("createddateFrom") and values(p, "spaces") <= spaces
    ]
    blocked = len(reports[key]) - len(active)
    if blocked:
        c = get(url)
        assert "Action report unavailable" in json.dumps(c["section"]), key
    assert len(active) == len(runs), (key, len(active), len(runs))
    count = 0
    for p, parts in zip(active, runs):
        fields = {v["name"]: v for v in parts}
        assert "error" not in fields and not fields["truncated"]["valueBoolean"], key
        observed = collections.Counter(
            next(
                f["valueReference"]["reference"]
                for f in v["part"]
                if f["name"] == "resource"
            )
            for v in parts
            if v["name"] == "row"
        )
        expected = collections.Counter(
            {
                "Composition/cf-" + page: a[p.get("status") == "complete"]
                for page, a in actions.items()
                if page in pages and matches(page, p)
            }
        )
        assert observed == expected, (key, observed - expected, expected - observed)
        assert sum(observed.values()) == fields["total"]["valueInteger"]
        count += sum(observed.values())
    return len(active), blocked, count


with concurrent.futures.ThreadPoolExecutor(3) as pool:
    results = list(pool.map(verify, reports))
assert len(results) > 0
print(
    len(results),
    "pages checked. Live reports, unavailable reports, rows:",
    *map(sum, zip(*results))
)
