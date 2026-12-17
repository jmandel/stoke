import { applyDirectoryHeaders } from "./api";
import { test, expect, beforeAll, afterAll } from "bun:test";
import { appendResults, hasMore, discover, findPath, parseFind, issueExpression, globalSearch, issueKey } from "./discovery";
import { parseQuery } from "../src/query";
import { COMMUNITY, EXT, SYS_ISSUE_KEY, type Tracker, type Space } from "../src/model";
import type { Agenda } from "../src/calendar/types";
const spaces = [{ key: "FHIRI", id: "cf-fhiri" } as Space];
const search = { mode: "pages" as const, q: "minutes", body: true, space: "FHIRI" };
const row = (i: number) => ({
  resource: {
    resourceType: "Composition",
    id: String(i),
    title: "minutes",
    status: "final",
    subject: { reference: "Group/cf-fhiri" },
  },
});
test("scope and punctuation survive sharing and issue handoff", () => {
  const s = { ...search, mode: "issues" as const, q: 'literal "test" & quiz? + AND', start: 40 };
  expect(parseFind(findPath(s))).toEqual(s);
  const root = parseQuery(issueExpression(s)).root!;
  expect(root.kind === "and" && root.items[1]).toMatchObject({ field: "text", values: [s.q] });
});
test("unknown scope cannot widen the search", async () => {
  await expect(
    discover(search, [], new Map(), async () => {
      throw Error("read");
    }),
  ).rejects.toThrow("scope");
});
test("search uses HAPI full-text paging, with no phantom next page from the candidate count", async () => {
  const calls: string[] = [];
  const res = await discover({ ...search, start: 20 }, spaces, new Map(), async (path) => {
    calls.push(path);
    return calls.length === 1
      ? {
          resourceType: "Bundle",
          total: 3578,
          entry: Array.from({ length: 20 }, (_, i) => row(i)),
          link: [{ relation: "next", url: "http://hapi.invalid/fhir?_getpages=abc" }],
        }
      : { resourceType: "Bundle", entry: [row(20)], total: 3578 };
  });
  expect(calls[0]).toContain("subject=Group/cf-fhiri");
  expect(calls[1]).toBe("?_getpages=abc");
  expect(res.hits.map((h) => h.to)).toEqual(["/p/minutes/~20"]);
  expect(res.more).toBeFalse();
});

beforeAll(() => applyDirectoryHeaders(new Headers({"x-stoke-issue-filter":"1"})));
afterAll(() => applyDirectoryHeaders(new Headers()));
const context = {
  me: "",
  users: new Map(),
  trackers: [
    {
      id: "fhir",
      key: "FHIR",
      name: "Specification feedback",
      fields: [],
    },
  ] as unknown as Tracker[],
  spaces: [
    { id: "cf-fhiri", key: "FHIRI", name: "FHIR Infrastructure", homeUnit:"infra" },
    { id: "cf-oo", key: "OO", name: "Orders and Observations", homeUnit:"orders" },
    { id: "cf-fhir", key: "FHIR", name: "FHIR" },
  ] as Space[],
};
const empty = async () => ({ resourceType: "Bundle", entry: [] });
const agenda = async () => ({ calls: [], owners: [] }) as unknown as Agenda;
const task = (key: string, group: string, tracker = "fhir") => ({
  resource: {
    id: key,
    resourceType: "Task",
    identifier: [{ system: SYS_ISSUE_KEY, value: key }],
    description: "minutes",
    extension: [
      { url: EXT.issueTracker, valueReference: { reference: "Basic/" + tracker } },
      { url: COMMUNITY.responsibleUnit, valueReference: {
        reference: "Organization/" + (group === "FHIR Infrastructure" ? "infra" : "orders")
      } },
    ],
  },
});
test("the query and optional ranking context survive all-results links and URL fragments", () => {
  const q = "minutes space:FHIR-I? + & #";
  expect(parseFind(findPath({ q, mode: "all", near: "OO" }) + "#fragment")).toMatchObject({
    q,
    mode: "all",
    near: "OO",
  });
  expect(parseFind("/find?q=minutes").mode).toBe("all");
  expect(issueKey("https://jira.hl7.org/browse/fhir-54978")).toBe("FHIR-54978");
});
test("space navigation takes priority for aliases and codes", async () => {
  for (const [q, to] of [
    ["FHIR-I", "/s/FHIRI"],
    ["FHIRI", "/s/FHIRI"],
    ["OO", "/s/OO"],
  ]) {
    const r = await globalSearch(q, new AbortController().signal, context, undefined, { get: empty, agenda });
    expect(r.groups[0]).toMatchObject({ kind: "spaces", hits: [{ to }] });
  }
});
test("scoped search uses responsible group across trackers", async () => {
  const requests: string[] = [];
  const get = async (path: string) => {
    requests.push(decodeURIComponent(path));
    const wrong = { resource: { ...row(1).resource, subject: { reference: "Group/cf-oo" } } };
    return {
      resourceType: "Bundle",
      entry: path.startsWith("Task?")
        ? [
            task("FHIR-1", "FHIR Infrastructure"),
            task("OTHER-1", "FHIR Infrastructure", "other"),
            task("FHIR-2", "Orders and Observations"),
          ]
        : [wrong, row(2)],
    };
  };
  const r = await globalSearch("minutes space:FHIR-I", new AbortController().signal, context, undefined, {
    get,
    agenda,
  });
  expect(r.failed).toEqual([]);
  expect(r.groups.map((g) => g.hits.map((h) => h.to))).toEqual([
    ["/p/minutes/~2"],
    ["/browse/FHIR-1", "/browse/OTHER-1"],
  ]);
  expect(
    requests.every(
      (p) => p.includes("subject=Group/cf-fhiri") || p.includes("responsible-unit=Organization/infra"),
    ),
  ).toBeTrue();
  requests.length = 0;
  const product = await globalSearch("space:FHIR minutes", new AbortController().signal, context, undefined, {
    get,
    agenda,
  });
  expect(product.groups.flatMap((g) => g.hits.map((h) => h.to))).toEqual(["/browse/FHIR-1", "/browse/FHIR-2"]);
  expect(requests.some((p) => p.includes("tracker=Basic/fhir"))).toBeTrue();
});
test("invalid scope, stale searches and out-of-scope direct keys never produce unscoped links", async () => {
  const ctrl = new AbortController();
  let count = 0;
  const get = async () => {
    count++;
    return { resourceType: "Bundle", entry: [task("FHIR-1", "Orders and Observations")] };
  };
  const invalid = await globalSearch("space:UNKNOWN minutes", ctrl.signal, context, undefined, { get, agenda });
  expect(invalid.invalid).toBeTruthy();
  expect(count).toBe(0);
  const other = await globalSearch("FHIR-1 space:FHIR-I", ctrl.signal, context, undefined, { get, agenda });
  expect(other.groups).toEqual([]);
  const pending = globalSearch("FHIR-1", ctrl.signal, context, () => count++, { get, agenda });
  ctrl.abort();
  expect((await pending).groups).toEqual([]);
  expect(count).toBe(4); // two sources per key, no stale partial updates
});
test("a known key finds both the issue and scoped minutes, while invariant IDs remain searchable", async () => {
  expect(issueKey("bld-7", context.trackers)).toBeUndefined();
  expect(issueKey("fhir-7", context.trackers)).toBe("FHIR-7");
  expect(issueKey("https://jira.hl7.org/browse/other-2", context.trackers)).toBe("OTHER-2");
  expect(issueExpression({ ...search, q:"bld-7", mode:"issues" }, undefined, context.trackers)).toContain('text ~ "bld-7"');
  const requests: string[] = [];
  const get = async (path: string) => {
    requests.push(path);
    if (path.startsWith("Task?")) return {resourceType:"Bundle",entry:[task("FHIR-7", "FHIR Infrastructure")]};
    return { resourceType:"Bundle", entry:[row(123), {resource:{...row(456).resource,subject:{reference:"Group/other"}}}] };
  };
  const result = await globalSearch("space:FHIR-I FHIR-7", new AbortController().signal, context, undefined, {get, agenda});
  expect(requests).toHaveLength(2);
  expect(requests[1]).toContain("_text=FHIR-7");
  expect(requests[1]).toContain("subject=Group/cf-fhiri");
  expect(result.groups.flatMap(g => g.hits.map(h => h.to))).toEqual(["/browse/FHIR-7", "/p/minutes/~123"]);
});
test("a failed source does not suppress invited calls and only the next date per series is shown", async () => {
  const call = {
    title: "minutes",
    owner: "host",
    ownerName: "Other",
    series: "123",
    invites: [{ owner: "one" }],
  };
  const r = await globalSearch("minutes space:FHIR-I", new AbortController().signal, context, undefined, {
    get: async (path) => {
      if (path.startsWith("Task?")) throw Error("offline");
      return empty();
    },
    agenda: async (params) => {
      expect(params.get("space")).toBe("FHIRI");
      return {
        owners: [{ id: "one", space: "FHIRI" }],
        calls: [
          { ...call, id: "late", start: "2027-01-21T15:00:00Z" },
          { ...call, id: "unrelated", invites: [], start: "2027-01-03T15:00:00Z" },
          { ...call, id: "first", start: "2027-01-14T15:00:00Z" },
        ],
      } as unknown as Agenda;
    },
  });
  expect(r.failed).toEqual(["Issues"]);
  expect(r.groups.flatMap((g) => g.hits.map((h) => h.to))).toEqual([
    "/calendar?date=2027-01-14&view=agenda&call=first",
  ]);
});
test("current space boosts local candidates even when the first global page is full", async () => {
  const calls: string[] = [];
  const get = async (path: string) => {
    if (!path.startsWith("Composition?")) return empty();
    calls.push(path);
    if (path.includes("subject=Group/cf-fhiri")) return { resourceType: "Bundle", entry: [row(100)] };
    return {
      resourceType: "Bundle",
      entry: Array.from({ length: 21 }, (_, i) => ({
        resource: { ...row(i).resource, subject: { reference: "Group/cf-oo" } },
      })),
    };
  };
  const { groups } = await globalSearch(
    "minutes",
    new AbortController().signal,
    { ...context, current: "FHIRI" },
    undefined,
    { get, agenda },
  );
  const hits = groups[0].hits;
  expect(hits[0].context).toBe("FHIRI");
  expect(hits[1].context).toBe("OO");
  expect(calls.length).toBe(2);
});

test("comma scopes use one union across wiki, calendar, product and work group", async () => {
  const paths: string[] = [];
  const result = await globalSearch(
    "space:oo,fhir,fhir-i minutes",
    new AbortController().signal,
    context,
    undefined,
    {
      get: async (p) => {
        paths.push(decodeURIComponent(p));
        return empty();
      },
      agenda: async (p) => {
        expect(p.get("space")).toBe("OO,FHIR,FHIRI");
        return agenda();
      },
    },
  );
  expect(result.failed).toEqual([]);
  expect(paths.some((p) => p.includes("subject=Group/cf-fhiri,Group/cf-oo,Group/cf-fhir"))).toBeTrue();
  const tasks = paths.filter((p) => p.startsWith("Task?"));
  expect(tasks.length).toBeGreaterThan(0);
  for (const path of tasks)
    expect(new URLSearchParams(path.slice(5)).get("_filter")).toBe(
      "(responsible-unit re Organization/infra or responsible-unit re Organization/orders) or tracker re Basic/fhir",
    );
  expect(paths.every((p) => p.startsWith("Task?") || p.startsWith("Composition?"))).toBeTrue();
  const invalid = await globalSearch(
    "minutes space:oo,unknown",
    new AbortController().signal,
    context,
    undefined,
    {
      get: async () => {
        throw Error("unexpected");
      },
      agenda,
    },
  );
  expect(invalid.invalid).toBeTruthy();
});

test("pasted titles preserve literal FHIR separators in every title search", async () => {
  const q = 'FHIR, release | $expand A\\B "quoted"';
  for (const mode of ["pages", "issues", "forms"] as const) {
    const calls: string[] = [];
    await discover({mode, q, body:false}, spaces, new Map(), async path => {
      calls.push(path);
      return {resourceType:"Bundle",entry:[]};
    });
    const params = new URLSearchParams(calls[0].split("?")[1]);
    expect(params.getAll(mode === "issues" ? "summary:contains" : "title:contains"))
      .toEqual(["FHIR\\,", "release", "\\|", "\\$expand", "A\\\\B", '"quoted"']);
  }
});

test("generic minutes surface the newest meeting across spaces before secondary searches finish", async () => {
  const paths: string[] = [];
  const release = Promise.withResolvers<void>();
  const first = Promise.withResolvers<string[]>();
  const result = globalSearch("minutes", new AbortController().signal, { ...context, me:"reader" },
    partial => {
      const pages = partial.groups.find(g => g.kind === "pages");
      if (pages) first.resolve(pages.hits.map(h => h.title));
    }, {
      agenda,
      get: async path => {
        paths.push(path);
        if (path.startsWith("Communication?")) await release.promise;
        if (!path.startsWith("Composition?") || path.includes("_text=")) return empty();
        return {resourceType:"Bundle",entry:[
          {resource:{ ...row(1).resource, title:"Minutes",date:"2006-01-01",author:[{reference:"Practitioner/reader"}]}},
          {resource:{ ...row(2).resource, title:"Minutes 2006-12-14",date:"2006-12-09",subject:{reference:"Group/cf-oo"}}},
          {resource:{ ...row(3).resource, title:"Minutes 2006-12-10",date:"2006-12-13"}},
        ]};
      },
    });
  const titles = await first.promise;
  release.resolve();
  expect(titles).toEqual(["Minutes 2006-12-14","Minutes 2006-12-10","Minutes"]);
  expect((await result).groups[0].hits.map(h => h.title)).toEqual(titles);
  expect(paths.some(p => p.includes("subject=") || p.includes("author="))).toBeFalse();
});

test("native discovery reads one window for later pages, including full-text issue search", async () => {
  for (const mode of ["pages","issues","comments"] as const) {
    const calls:string[] = [];
    const result = await discover({mode, q:"minutes", start:40, body:true}, context.spaces,
      context.users, async path => {
        calls.push(path);
        return mode === "pages"
          ? {resourceType:"Bundle",entry:Array.from({length:21},(_,i)=>row(i+40))}
          : empty();
      }, {...context, bounded:true});
    expect(calls).toHaveLength(1);
    const [kind,query] = calls[0].split("?");
    expect(kind).toBe({pages:"Composition",issues:"Task",comments:"Communication"}[mode]);
    expect(Object.fromEntries(new URLSearchParams(query))).toMatchObject({
      _offset:"40",_total:"none",_count:"21",_maxresults:"21",
    });
    if (mode==="pages") {
      expect(result.hits).toHaveLength(20);
      expect(result.hits[0].to).toEndWith("/~40");
      expect(result.more).toBeTrue();
    }
  }
});

test("annual title discovery can find the index behind a year of dated entries", async () => {
  const calls: URLSearchParams[] = [];
  const recent = Array.from({ length: 52 }, (_, i) => ({
    resource: {
      ...row(i).resource,
      title: "WG Minutes CC " + (i % 2 ? "2026-12-07" : "20261207"),
      date: new Date().toISOString(),
    },
  }));
  const index = { resource: { ...row(99).resource, title: "WG meeting minutes 2026", date: "2026-01-01" } };
  const get = async (path: string) => {
    if (!path.startsWith("Composition?") || path.includes("_text=")) return empty();
    const params = new URLSearchParams(path.split("?")[1]);
    calls.push(params);
    return { resourceType: "Bundle", entry: [...recent, index].slice(0, Number(params.get("_count"))) };
  };
  const result = await globalSearch(
    "WG minutes 2026 space:FHIR-I", new AbortController().signal, context, undefined, { get, agenda, bounded: true },
  );
  const hits = result.groups.find((g) => g.kind === "pages")!.hits;
  expect(hits).toHaveLength(10);
  expect(hits[0].title).toBe(index.resource.title);
  expect(calls).toHaveLength(1);
  expect(calls[0].get("subject")).toEqual("Group/cf-fhiri");
  expect(calls[0].get("_elements")?.split(",")).not.toContain("text");
  expect(calls[0].get("_maxresults")).toEqual(calls[0].get("_count"));
  for (const q of ["WG minutes", "WG minutes 2026-12-07", "2026"])
    await discover({ q, mode: "pages" }, spaces, new Map(), get, { preview: true });
  await discover({ q: "WG minutes 2026", mode: "pages" }, spaces, new Map(), get);
  expect(calls.slice(1).map((p) => p.get("_count"))).toEqual(["21", "21", "21", "21"]);
});

test("a mixed All preview continues past the first few body hits without losing the title matches", async () => {
  const get = async (path: string) => {
    if (!path.startsWith("Composition?")) return empty();
    const narrative = path.includes("_text=");
    const start = Number(new URLSearchParams(path.split("?")[1]).get("_offset"));
    return {
      resourceType: "Bundle",
      entry: Array.from({ length: narrative ? 21 : 7 }, (_, i) => {
        const item = row(i + start);
        item.resource.title = i + start < 7 ? "Epic " + i : "Meeting " + (i + start);
        return item;
      }),
    };
  };
  const result = await globalSearch("epic space:FHIR-I", new AbortController().signal, context, undefined, {
    get, agenda, bounded: true,
  });
  const pages = result.groups[0];
  expect(pages).toMatchObject({ kind: "pages", body: true, hasTitleMatches: true, next: 20 });
  expect(pages.hits).toHaveLength(10);
  expect(pages.overflow).toHaveLength(10);
  const next = await discover({ mode: pages.kind, q: "epic", space: "FHIRI", body: pages.body, start: pages.next },
    context.spaces, context.users, get, { bounded: true });
  expect(new Set([...pages.hits, ...pages.overflow!, ...next.hits].map(h => h.to)).size).toBe(40);
});

test("appending full text continues one HAPI session and keeps each request local", async () => {
  for (const mode of ["comments", "pages"] as const) {
    const calls: string[] = [];
    const get = async (path: string) => {
      const index = calls.length;
      calls.push(path);
      const entry: any[] = Array.from({ length: 20 }, (_, i) => mode === "pages"
        ? row(index * 20 + i)
        : { resource: {
          resourceType: "Communication", id: "c" + (index * 20 + i),
          partOf: [{reference:"Composition/1"}], payload: [{contentString:"minutes"}],
        } });
      if (mode === "comments") entry.push({...row(1),search:{mode:"include"}});
      return {resourceType:"Bundle",entry,link:index < 2
        ? [{relation:"next",url:"https://other.invalid/fhir?_getpages=abc&_getpagesoffset=" + (index+1)*20}]
        : []};
    };
    const query = {q:"minutes",mode,body:true};
    const first = await discover(query,spaces,new Map(),get);
    const second = await discover({...query,start:20},spaces,new Map(),get,{cursor:first.cursor});
    const third = await discover({...query,start:40},spaces,new Map(),get,{cursor:second.cursor});
    expect(calls.slice(1)).toEqual(["?_getpages=abc&_getpagesoffset=20","?_getpages=abc&_getpagesoffset=40"]);
    expect(third.more).toBeFalse();
    expect(new Set([...first.hits,...second.hits,...third.hits].map(h => h.to)).size).toBe(60);
    await expect(discover({...query,q:"other"},spaces,new Map(),get,{cursor:first.cursor})).rejects.toThrow("Search changed");
    expect(calls.length).toBe(3);
  }
});

test("All keeps title-only and narrative-only hits past a full title preview", async () => {
  for (const count of [10, 19, 20, 21, 55]) {
    const signal = new AbortController().signal;
    const get = async (path: string) => {
      if (!path.startsWith("Composition?")) return empty();
      const params = new URLSearchParams(path.split("?")[1]);
      const start = Number(params.get("_offset"));
      const narrative = params.has("_text");
      const end = Math.min(narrative ? 35 : count, start + Number(params.get("_count")));
      return {resourceType:"Bundle", entry:Array.from({length:end-start}, (_,i) => {
        const id = i + start;
        return row(narrative && id >= 5 ? 100 + id : id);
      })};
    };
    const result = await globalSearch("minutes space:FHIR-I", signal, context, undefined, { get, agenda, bounded:true });
    let group = result.groups[0];
    const first = group.hits;
    for (let i = 0; i < 10 && hasMore(group); i++) {
      group = await appendResults(group, search, signal, context,
        s => discover(s, context.spaces, context.users, get, {bounded:true}));
    }
    expect(hasMore(group)).toBeFalse();
    expect(group.hits.slice(0,10)).toEqual(first);
    expect(group.hits.length).toBe(count + 30);
    expect(new Set(group.hits.map(h=>h.to)).size).toBe(count + 30);
  }
});

test("body previews share excerpt text with the full resource fallback", async () => {
  const { excerptUrl } = await import("../src/searchExcerpt");
  for (const compact of [false, true]) {
    const result = await discover(search, spaces, new Map(), async path => {
      const params = new URLSearchParams(path.split("?")[1]);
      expect(params.get("_stoke-excerpt")).toBe(compact ? "true" : null);
      expect(params.get("_elements")?.split(",").includes("text")).toBe(!compact);
      const text = "Annual minutes & updates";
      const resource = { ...row(1).resource, title: "Committee", ...(!compact && {text:{div:"<div>Annual minutes &amp; updates</div>"}}) };
      return {resourceType:"Bundle",entry:[{resource,search:{mode:"match",extension:compact ?
        [{url:"other",valueBoolean:true},{url:excerptUrl,valueString:text}] : []}}]};
    }, {excerpts:true, serverExcerpts:compact, bounded:true});
    expect(result.hits[0].excerpt).toBe("Annual minutes & updates");
  }
});

test("native search probes authored titles only when the main window overflows", async () => {
  const mine = { resource: { ...row(100).resource, author: [{ reference: "Practitioner/reader" }] } };
  for (const bounded of [true, false]) {
    for (const count of [0, 2, 20, 21]) {
      const requests: string[] = [];
      const entry = Array.from({ length: count }, (_, i) => i === count - 1 ? mine : row(i));
      const result = await globalSearch("minut space:FHIR-I", new AbortController().signal,
        { ...context, me: "reader" }, undefined, {
          bounded, agenda, get: async path => {
            if (!path.startsWith("Composition?")) return empty();
            requests.push(path);
            expect(path).toContain("subject=Group/cf-fhiri");
            if (path.includes("_text=")) return empty();
            return { resourceType: "Bundle", entry: path.includes("author=") ? (count ? [mine] : []) : entry };
          },
        });
      expect(result.failed).toEqual([]);
      expect(requests.filter(p => p.includes("author="))).toHaveLength(!bounded || count > 20 ? 1 : 0);
      expect(requests.some(p => p.includes("_text="))).toBe(count <= 20);
      if (!count) expect(result.groups).toHaveLength(0);
      else {
        const pages = result.groups.find(g => g.kind === "pages")!;
        expect(pages.hits[0].mine).toBeTrue();
        expect(pages.titleNext).toBe(count > 20 ? 20 : undefined);
        expect(pages.hits.concat(pages.overflow ?? []).filter(h => h.mine)).toHaveLength(1);
      }
    }
  }
});

test("issue discovery shows which field matched and preserves mode through paging and mixed scopes", async () => {
  const requests: string[] = [];
  const entry = task("FHIR-35142", "FHIR Infrastructure");
  entry.resource.description = "Add missing Asynchronous Scenario step";
  const resource = { ...entry.resource, extension: [
    ...entry.resource.extension,
    { url: EXT.issueField, extension:[
      {url:"key",valueCode:"specification"},{url:"value",valueString:"FHIR-us-exchange-routing"},
    ] },
  ] };
  const get = async (path: string) => {
    requests.push(path);
    return {resourceType:"Bundle",entry:[{resource}]};
  };
  const query = {mode:"issues" as const,q:"exchange asynchronous",body:true};
  const options = {...context,bounded:true,issueDiscovery:true,excerpts:true,serverExcerpts:true};
  for (const start of [0,20]) {
    const result = await discover({...query,start},context.spaces,context.users,get,options);
    const params = new URLSearchParams(requests.at(-1)!.split("?")[1]);
    expect(params.get("issue-discovery")).toBe(query.q);
    expect(params.has("_text")).toBeFalse();
    expect(params.get("_offset")).toBe(String(start));
    expect(params.get("_stoke-excerpt")).toBe("true");
    expect(result.hits[0]).toMatchObject({
      context:"FHIR-35142 · FHIR-us-exchange-routing",contextMatch:true,to:"/browse/FHIR-35142",
    });
  }
  await discover({...query,space:"FHIRI,FHIR"},context.spaces,context.users,get,options);
  const branches = new URLSearchParams(requests.at(-1)!.split("?")[1]).getAll("branch");
  expect(branches.length).toBe(2);
  for (const branch of branches) expect(new URLSearchParams(branch.slice(5)).get("issue-discovery")).toBe(query.q);

  for (const [q,enabled] of [[query.q,false],['"exchange asynchronous"',true],["exchange",true]] as const) {
    await discover({...query,q},context.spaces,context.users,get,{...options,issueDiscovery:enabled});
    expect(new URLSearchParams(requests.at(-1)!.split("?")[1]).get("_text")).toBe(q);
  }
  await discover({...query,body:false},context.spaces,context.users,get,options);
  expect(requests.at(-1)).toContain("summary:contains=");
  expect(requests.at(-1)).not.toContain("issue-discovery=");
});

test("minutes aliases widen title spellings only, while an explicit space remains binding", async () => {
  const requests: URLSearchParams[] = [];
  const get = async (path: string) => {
    if (!path.startsWith("Composition?")) return empty();
    const params = new URLSearchParams(path.split("?")[1]);
    if (params.has("_text")) return empty();
    requests.push(params);
    const entry = ["FHIR-I minutes 2023-09-12", "FHIR Infrastructure minutes 2026-12-07"]
      .map((title, i) => ({resource:{ ...row(i).resource, title }}));
    return { resourceType: "Bundle", entry };
  };
  const q = "fhir-i minutes";
  const r = await globalSearch(q, new AbortController().signal, context, undefined, { get, agenda, bounded: true });
  expect(r.failed).toEqual([]);
  expect(r.groups[0].hits[0].title).toContain("2026-12-07");
  expect(requests[0].getAll("title:contains")).toEqual(["fhir-i,FHIRI,FHIR Infrastructure", "minutes"]);
  expect(requests[0].has("subject")).toBeFalse();
  const page = await discover({ ...search, q, body: false }, context.spaces, context.users, get, { bounded: true });
  expect(requests.at(-1)?.get("subject")).toBe("Group/cf-fhiri");
  expect(page.hits[0].title).toContain("2026-12-07");
});

test("a slow issue title never holds up calls, comments, forms or page text", async () => {
  const paths: string[] = [];
  const pages = Promise.withResolvers<void>();
  const issues = Promise.withResolvers<void>();
  const calendar = Promise.withResolvers<void>();
  const pageText = Promise.withResolvers<void>();
  const result = globalSearch("minutes", new AbortController().signal, context, undefined, {
    bounded: true,
    get: async path => {
      paths.push(path.split("?")[0] + (path.includes("_text=") ? " text" : ""));
      if (path.startsWith("Composition?")) {
        if (path.includes("_text=")) pageText.resolve();
        await pages.promise;
      }
      if (path.startsWith("Task?")) await issues.promise;
      return empty();
    },
    agenda: async () => { paths.push("calls"); calendar.resolve(); return agenda(); },
  });
  expect(paths.sort()).toEqual(["Composition","Task"]);
  pages.resolve();
  await Promise.all([calendar.promise, pageText.promise]);
  expect(paths.sort()).toEqual(
    ["Composition", "Task", "calls", "Communication", "Questionnaire", "Composition text"].sort()
  );
  issues.resolve();
  expect((await result).failed).toEqual([]);
  expect(paths).toContain("Task text");
});

test("aborted title requests do not start queued result groups or publish stale hits", async () => {
  const ctrl = new AbortController();
  const finish = Promise.withResolvers<void>();
  const calls: string[] = [];
  const result = globalSearch("minutes", ctrl.signal, context, () => calls.push("partial"), {
    bounded: true,
    get: async path => {
      calls.push(path.split("?")[0]);
      await finish.promise;
      return { resourceType:"Bundle", entry:[row(1)] };
    },
    agenda: async () => { calls.push("calls"); return agenda(); },
  });
  ctrl.abort();
  finish.resolve();
  expect(await result).toEqual({groups:[],failed:[]});
  expect(calls.sort()).toEqual(["Composition","Task"]);
});

test("comment previews and later pages request just the fields needed for navigation on supporting servers", async () => {
  const issue = task("FHIR-35142", "FHIR Infrastructure").resource;
  const page = {resourceType:"Composition",id:"cf-432",status:"final",title:"March minutes"};
  const comment = (id:string, target:string) => ({search:{mode:"match"},resource:{
    resourceType:"Communication",id,status:"completed",sent:"2026-02-03T01:00:00Z",
    partOf:[{reference:target}],payload:[{contentString:"Check quorum"}],
  }});
  for (const typedElements of [true,false]) for (const payloadText of [true,false]) for (const start of [0,20]) {
    const get = async (path:string) => {
      const p = new URLSearchParams(path.split("?")[1]);
      expect(p.get("_include")).toBe("Communication:part-of");
      expect(p.get("payload-text")).toBe(payloadText ? "quorum" : null);
      expect(p.get("_content")).toBe(payloadText ? null : "quorum");
      expect(p.get("_offset")).toBe(String(start));
      expect(p.get("_elements")).toBe(typedElements
        ? "Communication.partOf,Communication.sent,Communication.payload,Task.identifier,Composition.title,Composition.category"
        : null);
      return {resourceType:"Bundle",entry:[
        comment("one","Task/"+issue.id),comment("two","Composition/cf-432"),comment("three","Composition/other"),
        {search:{mode:"include"},resource:typedElements?{resourceType:"Task",id:issue.id,identifier:issue.identifier}:issue},
        {search:{mode:"include"},resource:page},
        {search:{mode:"include"},resource:{...page,id:"other",status:"preliminary"}},
      ]};
    };
    const result = await discover({mode:"comments",q:"quorum",start},spaces,new Map(),get,{bounded:true,typedElements,payloadText});
    expect(result.hits.map(h => h.to)).toEqual(["/browse/FHIR-35142#one","/p/march-minutes/432?comment=two"]);
  }
});

test("a remembered meeting day matches numeric titles and keeps scope, year and other constraints", async () => {
  const q = "minutes December 7, 2026 review";
  const requests: URLSearchParams[] = [];
  const get = async (path: string) => {
    requests.push(new URLSearchParams(path.split("?")[1]));
    return empty();
  };
  for (const body of [false, true]) {
    await discover({ ...search, q, body }, context.spaces, context.users, get, { ...context, bounded: true });
  }
  const [title, narrative] = requests;
  expect(title.get("subject")).toBe("Group/cf-fhiri");
  const groups = title.getAll("title:contains");
  expect(groups).toContain("minutes");
  expect(groups).toContain("review");
  expect(groups).toContain("2026");
  const dates = groups.find(group => group.includes(","))!.split(",");
  for (const day of ["12-07", "1207", "december 7", "dec 07"]) expect(dates).toContain(day);
  expect(narrative.get("_text")).toBe(q);
  expect(narrative.has("title:contains")).toBeFalse();
});

test("a filtered first window keeps the title and body continuations independent", async () => {
  for (const kind of ["pages", "issues"] as const) for (const hidden of ["titles", "body", "both"]) {
    const signal = new AbortController().signal;
    const q = "minutes", query = { q, mode: "all" as const, space: "FHIRI" };
    const get = async (path: string) => {
      if (!path.startsWith(kind === "pages" ? "Composition?" : "Task?")) return empty();
      const params = new URLSearchParams(path.split("?")[1]);
      const body = params.has("_text");
      const filtered = hidden === "both" || hidden === (body ? "body" : "titles");
      const start = Number(params.get("_offset"));
      const entry = [];
      for (let i = start; i < (filtered ? 21 : 1); i++) {
        const omit = filtered && i < 20;
        const id = (body ? 200 : 100) + i;
        if (kind === "issues") entry.push(task("FHIR-" + id, omit ? "Orders and Observations" : "FHIR Infrastructure"));
        else {
          const item = row(id);
          if (omit) item.resource.status = "preliminary";
          entry.push(item);
        }
      }
      return { resourceType: "Bundle", entry };
    };
    const result = await globalSearch("minutes space:FHIR-I", signal, context, undefined, { get, agenda, bounded: true });
    expect(result.failed).toEqual([]);
    let group = result.groups.find(g => g.kind === kind)!;
    expect(group).toBeDefined();
    for (let n = 0; hasMore(group) && n < 5; n++)
      group = await appendResults(group, query, signal, context,
        s => discover(s, context.spaces, context.users, get, { ...context, bounded: true }));
    const ids = [hidden === "body" ? 100 : 120, hidden === "titles" ? 200 : 220];
    expect(group.hits.map(h => h.to).sort()).toEqual(ids.map(i => kind === "pages" ? "/p/minutes/~" + i : "/browse/FHIR-" + i));
    expect(hasMore(group)).toBeFalse();
  }
});

test("short HAPI preview followed by a split server page resumes at the first unseen match", async () => {
  const counts = [5, 17, 16, 15];
  const get = async (path: string) => {
    if (path.startsWith("Composition?") ? !path.includes("_text=") : !path.startsWith("?_getpages=")) return empty();
    const page = Number(new URLSearchParams(path.split("?")[1]).get("_getpages"));
    const start = counts.slice(0, page).reduce((n, m) => n + m, 0);
    return { resourceType: "Bundle", entry: Array.from({ length: counts[page] }, (_, i) => row(start + i)),
      link: page === counts.length - 1 ? [] : [{ relation: "next", url: "?_getpages=" + (page + 1) }] };
  };
  const signal = new AbortController().signal;
  const result = await globalSearch("minutes space:FHIR-I", signal, context, undefined, { get, agenda });
  let group = result.groups[0];
  for (let i = 0; i < 8 && hasMore(group); i++)
    group = await appendResults(group, search, signal, context, (s, _signal, _context, cursor) =>
      discover(s, context.spaces, context.users, get, { cursor }));
  expect(group.hits.map(h => h.to)).toEqual(Array.from({ length: 53 }, (_, i) => "/p/minutes/~" + i));
  expect(hasMore(group)).toBeFalse();
});

test("a late primary title window has the same tie order as an early one", async () => {
  const signal = new AbortController().signal;
  const me = "reader";
  const ref = { reference: "Practitioner/" + me };
  const attested = { resource: { ...row(1).resource, attester: [{ party: ref }] } };
  const authored = { resource: { ...row(2).resource, author: [ref] } };
  async function run(personalFirst: boolean) {
    const get = async (path: string) => {
      if (!path.startsWith("Composition?") || path.includes("_text=")) return empty();
      const personal = path.includes("author=");
      if (personal !== personalFirst) await new Promise<void>(resolve => queueMicrotask(resolve));
      return { resourceType: "Bundle", entry: personal ? [authored] : [attested, authored] };
    };
    const result = await globalSearch("minut space:FHIR-I", signal, { ...context, me }, undefined, { get, agenda });
    return result.groups[0].hits.map(h => h.to);
  }
  const expected = ["/p/minutes/~1", "/p/minutes/~2"];
  expect(await run(false)).toEqual(expected);
  expect(await run(true)).toEqual(expected);
});

test("paired continuation retries both offsets and deduplicates by issue key or immutable page across windows", async () => {
  for (const kind of ["pages", "issues"] as const) {
    const q = "exchange asynchronous";
    const signal = new AbortController().signal;
    const query = { q, mode: "all" as const, space: "FHIRI" };
    const requests: [string, number][] = [];
    const range = (from: number, n: number) => Array.from({ length: n }, (_, i) => from + i);
    const titles = range(1, 45);
    const bodies = [...range(21, 20), ...range(60, 20), ...range(1, 10), ...range(80, 7)];
    let fail = false;
    const get = async (path: string) => {
      if (!path.startsWith(kind === "pages" ? "Composition?" : "Task?")) return empty();
      const params = new URLSearchParams(path.split("?")[1]);
      const body = params.has(kind === "pages" ? "_text" : "issue-discovery");
      const start = Number(params.get("_offset"));
      requests.push([body ? "body" : "title", start]);
      if (fail && body) throw Error("later request failed");
      const entry = (body ? bodies : titles).slice(start, start + Number(params.get("_count"))).map(i => {
        const name = body ? "Renamed " + i : q + " " + i;
        if (kind === "pages") return { resource: { ...row(i).resource, title: name } };
        const item = task("FHIR-" + i, "FHIR Infrastructure");
        item.resource.description = name;
        return item;
      });
      return { resourceType: "Bundle", entry };
    };
    const options = { ...context, bounded: true, issueDiscovery: true };
    const result = await globalSearch(q + " space:FHIR-I", signal, context, undefined, { ...options, get, agenda });
    let group = result.groups.find(g => g.kind === kind)!;
    const append = () => appendResults(group, query, signal, context, s => discover(s, context.spaces, context.users, get, options));
    const prefix = group.hits;
    group = await append();
    expect(requests).toEqual([["title", 0]]);
    fail = true;
    await expect(append()).rejects.toThrow("later request failed");
    expect(group).toMatchObject({ titleNext: 20, next: 0 });
    fail = false;
    for (let n = 0; hasMore(group) && n < 10; n++) group = await append();
    expect(hasMore(group)).toBeFalse();
    expect(group.hits.slice(0, 10)).toEqual(prefix);
    expect(requests).toEqual([["title", 0], ["title", 20], ["body", 0], ["title", 20], ["body", 0],
      ["title", 40], ["body", 20], ["body", 40]]);
    expect(group.hits.map(h => h.to)).toEqual([...titles, ...range(60, 27)].map(i =>
      kind === "issues" ? "/browse/FHIR-" + i : "/p/" + (i <= 45 ? "exchange-asynchronous-" : "renamed-") + i + "/~" + i));
  }
});

test("only the cursor-capable release promotes native previews", async () => {
  const { supportsCursorExcerpts } = await import("./api");
  const headers = new Headers();
  expect(supportsCursorExcerpts(headers)).toBeFalse();
  headers.set("x-stoke-excerpts", "1");
  headers.set("x-stoke-bounded-search", "3");
  expect(supportsCursorExcerpts(headers)).toBeFalse();
  headers.set("x-stoke-cursor-excerpts", "1");
  expect(supportsCursorExcerpts(headers)).toBeTrue();
  headers.set("x-stoke-bounded-search", "2");
  expect(supportsCursorExcerpts(headers)).toBeFalse();
});

test("wide title previews survive promotion, two independent cursors and a failed retry", async () => {
  const query = { q: "minutes 2026", space: "FHIRI", mode: "all" as const };
  const paths: string[] = [];
  let fail = false;
  const get = async (path: string) => {
    if (!path.startsWith("Composition?")) return empty();
    paths.push(path);
    const params = new URLSearchParams(path.split("?")[1]);
    const token = params.get("_cursor");
    if (token === "body" && fail) throw Error("transient");
    const body = token === "body" || params.has("_text");
    const preview = params.has("_maxresults");
    const count = token ? 5 : Number(params.get("_count"));
    const start = body ? (token ? 140 : 100) : (token ? 100 : 0);
    return {
      resourceType: "Bundle",
      entry: Array.from({ length: count }, (_, i) => row(i + start)),
      link: preview || token ? [] : [{ relation: "next", url: "https://untrusted.invalid/?_cursor=" + (body ? "body" : "title") }],
    };
  };
  const signal = new AbortController().signal;
  const result = await globalSearch("minutes 2026 space:FHIR-I", signal, context, undefined, { get, agenda, bounded: true });
  let group = result.groups.find(g => g.kind === "pages")!;
  const append = () => appendResults(group, query, signal, context, (s, _, __, cursor, pinnedCount) =>
    discover(s, spaces, new Map(), get, { bounded: true, pinnedCount, cursor }), true);
  while (group.overflow?.length) group = await append();
  const before = group.hits;
  expect(before).toHaveLength(80);
  expect(paths).toHaveLength(1);
  group = await append();
  expect(group.hits.slice(0, 80)).toEqual(before);
  expect(paths.map(path => new URLSearchParams(path.split("?")[1]).get("_count"))).toEqual(["81", "100", "40"]);
  while (group.overflow?.length) group = await append();
  fail = true;
  await expect(append()).rejects.toThrow("transient");
  fail = false;
  group = await append();
  expect(group.hits).toHaveLength(145);
  expect(hasMore(group)).toBeFalse();
  expect(paths.slice(3)).toEqual(["Composition?_cursor=title", "Composition?_cursor=body", "Composition?_cursor=title", "Composition?_cursor=body"]);
});

test("promotion honors a deep link and reuses its exact search on subsequent pages", async () => {
  const paths: string[] = [];
  const get = async (path: string) => {
    paths.push(path);
    if (path === "Composition?_cursor=resumed") return { resourceType: "Bundle", entry: [row(140)] };
    return {
      resourceType: "Bundle",
      entry: Array.from({ length: 40 }, (_, i) => row(100 + i)),
      link: [{ relation: "next", url: "/fhir/Composition?_cursor=resumed" }],
    };
  };
  const signal = new AbortController().signal;
  const deepLink = { ...search, start: 100 };
  const original = await discover(deepLink, spaces, new Map(), get, { bounded: true });
  const append = (group: Parameters<typeof appendResults>[0]) => appendResults(group, deepLink, signal, context,
    (s, _, __, cursor, pinnedCount) => discover(s, spaces, new Map(), get, { bounded: true, pinnedCount, cursor }), true);
  const first = await append({ kind: "pages", label: "Pages", body: true, hits: original.hits, next: 120 });
  const last = await append(first);
  expect(last.hits).toHaveLength(41);
  expect(last.hits.at(-1)?.to).toBe("/p/minutes/~140");
  expect(paths[1]).toContain("_offset=100");
  expect(paths[2]).toBe("Composition?_cursor=resumed");
});

test("refresh completed body matches when only the title preview has more results", async () => {
  const calls: boolean[] = [];
  const signal = new AbortController().signal;
  const group = await appendResults({
    kind: "pages", label: "Pages", body: true, titleNext: 20,
    hits: [{ title: "Old match", context: "FHIRI", to: "/p/minutes/~1" }],
  }, { q: "minutes", mode: "all" }, signal, context, async s => {
    calls.push(!!s.body);
    return {
      hits: s.body ? [{ title: "Updated match", context: "FHIRI", to: "/p/minutes/~1" }] : [],
      more: false,
    };
  }, true);
  expect(calls).toEqual([false, true]);
  expect(group.hits.map(hit => hit.title)).toEqual(["Updated match"]);
  expect(hasMore(group)).toBeFalse();
});
