"""Compare every imported date-free WGM choice to the independent macro index."""
from collections import defaultdict
from pathlib import Path
import json, os, re, sqlite3, sys, urllib.request

root = Path(os.getenv("STOKE_EXPORTS", "~/hobby/fhir-community-search/exports")).expanduser() / "confluence"
base = "http://127.0.0.1:" + ("8798" if "--demo" in sys.argv else "18879") + "/fhir/"


class Local(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Unexpected redirect")


def connect(name):
    db = sqlite3.connect((root / name).resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
    db.execute("pragma query_only=on")
    db.execute("pragma temp_store=memory")
    return db


pages = dict(connect("data.db").execute("""
select p.id,p.space_key from pages p join spaces s using(space_key)
where p.is_deleted=0 and p.status='current' and s.excluded_reason is null
and p.space_key in ('BRR','CDS','FHIRI','FHIR','FMG','HDH','TSC')
and not exists(select 1 from excluded_pages x where x.id=p.id)
"""))
choices = defaultdict(list)
rows = connect("raw.db").execute("""
select page_id,params_json from page_macros where macro_name='confiform-field-definition' order by page_id,seq
""")
for pid, params in rows:
    if pid not in pages:
        continue
    field = json.loads(params)
    label = field.get("fieldLabel", "")
    match = re.search(r"\bQ([0-5])\b", label, re.I)
    if field.get("type") == "checkbox_group" and match:
        choices[pid].append(label[:3].lower() + "-q" + match[1])
assert choices
for pid, expected in choices.items():
    with urllib.request.build_opener(Local).open(base + "Questionnaire/cf-quarters-" + str(pid), timeout=30) as r:
        q = json.load(r)
    assert q["status"] == "retired", pid
    assert q["useContext"][0]["valueReference"]["reference"] == "Group/cf-" + pages[pid].lower(), pid
    assert all(i["type"] == "boolean" and "initial" not in i for i in q["item"]), pid
    assert [i["linkId"] for i in q["item"]] == expected, pid
print(len(choices), "archived forms,", sum(map(len, choices.values())), "options verified")
