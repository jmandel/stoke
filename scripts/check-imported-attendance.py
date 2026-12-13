"""Compare live FHIR snapshots with the original Confluence HTML without emitting names."""
from collections import Counter
from pathlib import Path
import concurrent.futures, json, re, sqlite3, sys, urllib.request
from bs4 import BeautifulSoup

root = Path.home() / "hobby/fhir-community-search/exports/confluence/data.db"
db = sqlite3.connect(root.as_uri() + "?mode=ro&immutable=1", uri=True)
db.execute("pragma temp_store=memory")
base = "http://127.0.0.1:" + ("8196" if "--demo" in sys.argv else "8197") + "/fhir/"

class Local(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError("Unexpected redirect")

def get(path):
    with urllib.request.build_opener(Local).open(base + path, timeout=60) as r:
        return json.load(r)

def normalize(name):
    return " ".join(name.split())

def check(row):
    pid, body = row
    ref = "Composition/cf-" + str(pid)
    c = get(ref)
    def entries(sections):
        for s in sections:
            for e in s.get("entry", []):
                if re.fullmatch(r"QuestionnaireResponse/roll-[0-9a-f-]{36}", e.get("reference", "")):
                    yield e["reference"]
            yield from entries(s.get("section", []))
    refs = list(entries(c["section"]))
    if not refs:
        return Counter(preserved=1)
    assert len(refs)==1, pid
    qr = get(refs[0])
    assert qr["status"]=="completed" and qr["subject"]["reference"]==ref, pid
    assert qr["questionnaire"].endswith("/Questionnaire/stoke-attendance-v1|1"), pid
    tables = BeautifulSoup(body, "lxml").find_all("table")
    i, = [i for i,t in enumerate(tables) if "ex-officio" in t.get_text().lower() and "quorum" in t.get_text().lower()]
    def rows(t):
        return [[normalize(c.get_text(" ",strip=True)) for c in r.find_all(["td","th"])] for r in t.find_all("tr")]
    a,b = rows(tables[i]),rows(tables[i+1])
    expected = []
    def pair(role,mark,name):
        if name:
            expected.append((role,{"x":"present","regrets":"regrets","":"unmarked"}[mark.lower()],name))
        else:
            assert not mark,pid
    for j in [1,3]:
        pair("cochair",*a[1][j:j+2])
    pair("exofficio",*a[2][1:3])
    for r in b[1:]:
        for j in range(0,len(r),2):
            pair("guest" if j==6 else "member",*r[j:j+2])
    def field(items,key):
        a=next(x for x in items if x["linkId"]==key)["answer"][0]
        return a["valueString"] if "valueString" in a else a["valueCoding"]["code"]
    actual=[tuple(normalize(field(g["item"],key)) for key in ("role","mark","name")) for g in qr["item"] if g["linkId"]=="participant"]
    assert actual==expected, pid
    assert field(qr["item"],"rule")==a[0][0].split("=")[-1].strip(), pid
    assert field(qr["item"],"decision")=={"yes":"met","no":"unmet","yes/no":"unrecorded","":"unrecorded"}[a[0][1].lower()],pid
    return Counter((mark for role,mark,name in actual),pages=1)

rows = db.execute("""select p.id,body_storage from pages p join spaces s using(space_key)
where p.space_key='FMG' and p.status='current' and p.is_deleted=0 and s.excluded_reason is null
and not exists(select 1 from excluded_pages x where x.id=p.id)
and body_storage like '%ex-officio%' and body_storage like '%quorum%'""")
with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
    totals = sum(pool.map(check, rows), Counter())
assert totals["pages"]>0
print(dict(totals))
