"""Aggregate only. Never print page text, titles, macro bodies, or parameter values."""

from collections import Counter, defaultdict
from pathlib import Path
import json, re, sqlite3, sys

root = Path(
    sys.argv[1]
    if len(sys.argv) > 1
    else "~/hobby/fhir-community-search/exports"
).expanduser()


def connect(filename):
    db = sqlite3.connect(
        (root / filename).resolve().as_uri() + "?mode=ro", uri=True
    )
    db.execute("pragma query_only=on")
    db.execute("pragma temp_store=memory")
    return db


config = json.loads((Path(__file__).resolve().parents[1] / "deploy/ingestion.json").read_text())
excluded = config["content"]["confluence"]["excludedSpaces"]
db = connect("community.db")
raw = connect("community.db")
pages = dict(
    db.execute("""select p.id, p.space_key from pages p join spaces s using(space_key)
 where p.is_deleted=0 and p.space_key collate nocase not in (select value from json_each(?)) and s.excluded_reason is null
 and not exists (select 1 from excluded_pages x where x.id=p.id)""", (json.dumps(excluded),))
)
groups = defaultdict(set)
counts = Counter()
parents = {}
field_types = defaultdict(Counter)
actions = Counter()
filter_ids = {row[0] for row in db.execute("select id from filters")}
refs = Counter()
ancestors = {}
quarter_fields = Counter()


def mark(page, key):
    groups[key].add(page)
    counts[key] += 1


for page, seq, name, params, parent in raw.execute(
    "select page_id,seq,macro_name,params_json,parent_seq from page_macros order by page_id,seq"
):
    if page not in pages:
        continue
    mark(page, name)
    parents[page, seq] = name
    ancestors[page, seq] = parent
    if (
        name == "detailssummary"
        and parents.get((page, parent)) == "table-plus"
        and parents.get((page, ancestors.get((page, parent)))) == "table-filter"
    ):
        mark(page, "directoryStack")
    if parent is not None:
        mark(page, "nested/" + parents.get((page, parent), "?") + "/" + name)
    p = json.loads(params or "{}")
    if name == "confiform-entry-register" and p.get("registrationButtonLabel", "").casefold() in {"check in", "sign in"}:
        mark(page, "selfCheckIn")
    if name == "confiform-field-definition" and p.get("type") == "checkbox_group":
        mark(page, "checkboxField")
    if name == "confiform-field-definition":
        field_types[page][p.get("type")] += 1
    if name == "confiform-ifttt":
        if p.get("action") in [
            "Send Email",
            "WebService Request",
            "Create ConfiForms Entry",
            "Run JavaScript",
            "Redirect to URL",
        ]:
            actions[p["action"]] += 1
    if name == "jira":
        mark(
            page,
            "jira/"
            + ("query" if p.get("jqlQuery") else "key" if p.get("key") else "other"),
        )
    if (
        name == "confiform-field-definition"
        and p.get("type") == "checkbox_group"
        and re.search(r"\bQ[0-5]\b", p.get("fieldLabel", ""), re.I)
    ):
        mark(page, "quarterField")
        quarter_fields[page] += 1
        if re.search(r"\bQ0\b", p["fieldLabel"], re.I):
            mark(page, "hasQ0")
        if re.search(r"\bQ5\b", p["fieldLabel"], re.I):
            mark(page, "hasQ5")
    if name == "create-from-template":
        for t in ["@currentdate", "@spacekey", "@spacename"]:
            if t in p.get("title", "").lower():
                mark(page, "title/" + t)
    if name == "tasks-report-macro" and "," in p.get("spaces", ""):
        mark(page, "reportMultiple")
    if name == "jira":
        query = p.get("jqlQuery", "")
        for key in re.findall(r"""\bfilter\s*=\s*['"]?(\d+)\b""", query, re.I):
            refs[key] += 1
            if pages[page] in {"FHIR", "TSC", "FMG", "FHIRI", "BRR", "CDS", "HDH"}:
                mark(
                    page,
                    "demo/filterKnown" if key in filter_ids else "demo/filterMissing",
                )
            mark(page, "jql/resolvedId" if key in filter_ids else "jql/unknownId")
        for label, pattern in [
            ("saved", r"\bfilter\s*="),
            ("sorted", r"\border by\b"),
            ("user", r"\bcurrentuser\s*\("),
            ("labels", r"\blabels?\s*(?:=|in\b)"),
            ("project", r"\bproject\s*(?:=|in\b)"),
        ]:
            if re.search(pattern, query, re.I):
                mark(page, "jql/" + label)
    if name == "status-handy" and str(p.get("Status", "")).isnumeric():
        mark(page, "statusNumeric")
    if (
        name in ("publication-requests", "conference-call-attendance", "pss-simple")
        and not p
    ):
        mark(page, name + "/noParams")
    for key in [
        "filterId",
        "unique",
        "validation",
        "fields",
        "title",
        "labels",
        "assignees",
        "pages",
        "spaces",
        "sortBy",
        "columns",
        "sort",
        "columnTypes",
        "allowExport",
        "required",
        "enableSearch",
        "default",
        "spaceAndPage",
        "count",
        "totalrow",
        "fixedCols",
        "templateId",
        "cql",
        "pageSize",
    ]:
        if p.get(key) not in (None, "", "false", False):
            mark(page, name + "/" + key)
for page, fields in field_types.items():
    if fields["checkbox_group"]:
        mark(page, "hasCheckboxGroups")
    if fields["checkbox_group"] >= 10:
        mark(page, "manyCheckboxGroups")
    if len(fields) == 2 and fields["checkbox_group"] and fields["text"]:
        mark(page, "textAndChecks")
    if fields["user"]:
        mark(page, "userField")
for page, kind, n in raw.execute(
    "select page_id,element,count from page_elements where element in ('ac:task','ac:link','ri:attachment','ac:layout-section','ac:placeholder','ri:user')"
):
    if page in pages:
        groups[kind].add(page)
        counts[kind] += n
for page, ref in db.execute(
    "select page_id,ref_type from page_refs where ref_type in ('github','fhir-url','jira','zulip','package')"
):
    if page in pages:
        mark(page, "ref/" + ref)
for page, loc, res in db.execute("select page_id,location,resolution from comments"):
    if page in pages:
        mark(page, "comments/" + str(loc))
        if loc == "inline":
            mark(page, "inline/" + str(res))
for page, version in db.execute("select page_id,version_number from attachments"):
    if page in pages:
        mark(page, "attachments/metadata")
        if (version or 0) > 1:
            mark(page, "attachments/revised")
for page, parent, title, body in db.execute(
    "select id,parent_id,title,body_storage from pages where is_deleted=0"
):
    if page not in pages:
        continue
    if re.search("minutes|meeting notes", title, re.I):
        mark(page, "minutesTitle")
    if parent in pages and parent in groups["create-from-template"]:
        mark(page, "underCreate")
    if re.search("attend|roll call", title, re.I):
        mark(page, "attendanceTitle")
    if re.search("attend", title, re.I):
        mark(page, "attendTitle")
    if re.search("wgm", title, re.I):
        mark(page, "wgmTitle")
    if re.search("connectathon", title, re.I):
        mark(page, "connectathonTitle")
    if re.search("approval|decision|request", title, re.I):
        mark(page, "decisionTitle")
    if page in groups["ac:task"]:
        for task in re.findall(r"<ac:task>(.*?)</ac:task>", body or "", re.S):
            content = re.search(r"<ac:task-body>(.*?)</ac:task-body>", task, re.S)
            if not content or (
                not re.sub(r"<[^>]*>|&nbsp;|&#160;", "", content.group(1)).strip()
                and not re.search(
                    r"<(?:ri:|ac:(?:link|image|structured-macro)|time\b)",
                    content.group(1),
                )
            ):
                mark(page, "task/noVisibleBody")
            for tag, pattern in [
                ("empty", r"<ac:task-body\s*/>|<ac:task-body>\s*</ac:task-body>"),
                ("assigned", "<ri:user"),
                ("date", "<time "),
                ("complete", "<ac:task-status>complete<"),
            ]:
                if re.search(pattern, task):
                    mark(page, "task/" + tag)
print("pages", len(pages), "spaces", len(set(pages.values())), "actions", dict(actions))
for name in sorted(groups):
    if name.startswith("nested/") and len(groups[name]) < 25:
        continue
    c = Counter(pages[p] for p in groups[name])
    print(name, counts[name], len(groups[name]), len(c), c.most_common(1)[0])
for a, b in [
    ("tasks-report-macro", "create-from-template"),
    ("nested/details/status-handy", "vote"),
    ("quarterField", "attendTitle"),
    ("quarterField", "wgmTitle"),
    ("quarterField", "confiform-entry-edit"),
    ("quarterField", "confiform-table"),
    ("quarterField", "nested/table-filter/confiform-table"),
    ("task/noVisibleBody", "minutesTitle"),
    ("title/@currentdate", "title/@spacekey"),
    ("tasks-report-macro", "tasks-report-macro/labels"),
    ("status-handy", "decisionTitle"),
    ("nested/details/status-handy", "ref/jira"),
    ("detailssummary", "connectathonTitle"),
    ("ref/zulip", "ref/fhir-url"),
    ("ref/zulip", "minutesTitle"),
    ("ref/package", "ref/jira"),
    ("ref/github", "ref/jira"),
    ("ref/github", "minutesTitle"),
    ("jql/saved", "jira/count"),
    ("jql/saved", "jira/columns"),
    ("confiform-ifttt", "connectathonTitle"),
    ("table-filter", "quarterField"),
    ("ac:task", "minutesTitle"),
    ("ac:task", "ref/jira"),
    ("ref/jira", "ref/zulip"),
    ("ref/jira", "ref/fhir-url"),
    ("ref/github", "ref/fhir-url"),
    ("ref/jira", "jira"),
    ("details", "create-from-template"),
    ("details", "status-handy"),
    ("detailssummary", "create-from-template"),
    ("table-filter", "jira"),
    ("table-filter", "details"),
    ("table-filter", "minutesTitle"),
    ("table-filter", "confiform"),
    ("table-filter", "table-plus"),
    ("table-filter", "status-handy"),
    ("status-handy", "minutesTitle"),
    ("status-handy", "ac:task"),
    ("confiform", "confiform-table"),
    ("confiform", "attendanceTitle"),
    ("confiform", "minutesTitle"),
    ("confiform", "conference-call-attendance"),
    ("confiform", "vote"),
    ("confiform", "publication-requests"),
    ("confiform", "hasCheckboxGroups"),
    ("confiform", "ac:task"),
    ("conference-call-attendance", "minutesTitle"),
    ("conference-call-attendance", "publication-requests"),
    ("create-from-template", "children"),
    ("include", "excerpt"),
    ("vote", "ref/jira"),
    ("publication-requests", "ref/jira"),
    ("pss-simple", "ref/jira"),
    ("sql-query", "table-filter"),
]:
    print(a, b, len(groups[a] & groups[b]))

print(
    "numeric filter IDs",
    len(refs),
    "found",
    len(set(refs) & filter_ids),
    "used multiple times",
    sum(n > 1 for n in refs.values()),
)
print("macro rows", len(parents), "pages", len(set(p for p, n in parents)))
for name in [
    "quarterField",
    "nested/details/status-handy",
    "directoryStack",
    "confiform-ifttt",
    "tasks-report-macro",
    "jira/query",
    "conference-call-attendance",
    "publication-requests",
    "nested/table-filter/jira",
]:
    for space in ["TSC", "FMG", "FHIR", "FHIRI", "BRR", "CDA", "PHWG", "VOC"]:
        matches = sorted(p for p in groups[name] if pages[p] == space)
        if matches:
            print(name, space, len(matches), "example ids", matches[-2:])

print(
    "quarter + response editing, table and filters",
    len(
        groups["quarterField"]
        & groups["confiform-entry-edit"]
        & groups["confiform-table"]
        & groups["table-filter"]
    ),
)

print("Quarter field counts per page", Counter(quarter_fields.values()).most_common(10))
print("Pages with Q5 fields", len(groups["hasQ5"]))
print("Pages with Q0 fields", len(groups["hasQ0"]))
print("Outside FMG/TSC", Counter(count for p,count in quarter_fields.items() if pages[p] not in ("FMG","TSC")))

checkins = groups["selfCheckIn"]
print("Self check-in buttons", counts["selfCheckIn"], "pages", len(checkins),
      "spaces", len({pages[p] for p in checkins}),
      "pages with quarter fields", len(checkins & groups["quarterField"]),
      "pages with entry editing", len(checkins & groups["confiform-entry-edit"]),
      "pages with table", len(checkins & groups["confiform-table"]))
