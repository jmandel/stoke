import { hasUnits } from "../src/analytics/responsibility";
import { useState } from "react";
import {
  ChartNoAxesColumn,
  ChevronDown,
  Search,
  SquareTerminal,
  Table2,
  PanelsTopLeft,
  Plus,
  BookOpen,
} from "lucide-react";
import { chartExamples } from "../src/analytics/presets";
import { Link } from "./workspace";
import { Overlay } from "./wiki/Overlay";
import type { Catalog } from "./Analytics";

export function gallery(catalog: Catalog) {
  return [
    {
      title: "Workgroup decision flow",
      path: "/analytics#dashboard=flow",
      topic: "Dashboard",
      help: "Are decisions keeping pace with incoming FHIR issues? Inspect a week, prepare an agenda or follow changes through implementation.",
    },
    ...chartExamples(catalog.snapshot, hasUnits(catalog.views))
      .filter(
        (e) => catalog.views.some((v) => v.name === e.name) || catalog.reports.some((r) => r.name === e.name)
      )
      .map((e) => ({ ...e, topic: "Chart" })),
  ];
}

type Category = "Charts" | "Queries" | "Tables";
const menus = {
  Charts: {
    heading: "Charts and dashboards",
    placeholder: "Find a chart",
    help: "Open a visualization. Select Rows to inspect the data behind a chart.",
  },
  Queries: {
    heading: "SQL queries",
    placeholder: "Find a query",
    help: "Run or edit SQL to select and summarize rows from tables.",
  },
  Tables: {
    heading: "Tables",
    placeholder: "Find a table or column",
    help: "Browse rows from FHIR resources or the saved results of built-in queries.",
  },
};

export function queryPath(name: string) {
  // Keep the original link for this chart. Its underlying query can also be opened as rows.
  return "/analytics?report=" + encodeURIComponent(name) + (name === "time_to_resolution" ? "&query=1" : "");
}

type Item = { title: string; path: string; label: string; terms?: string };
function sections(catalog: Catalog, category: Category): [string, Item[]][] {
  if (category === "Charts") {
    const choices = gallery(catalog);
    return ["Dashboard", "Chart"].map((kind) => [
      kind + "s",
      choices.filter((x) => x.topic === kind).map((x) => ({ ...x, label: "", terms: x.help })),
    ]);
  }
  if (category === "Queries") {
    return [false, true].map((saved) => [
      saved ? "Saved queries" : "Built-in queries",
      catalog.reports
        .filter((x) => x.name.startsWith("saved_") === saved)
        .map((x) => ({
          title: x.title,
          path: queryPath(x.name),
          terms: x.name + " " + x.description,
          label: saved ? "" : x.description,
        })),
    ]);
  }
  return [
    [
      "FHIR source tables",
      catalog.views.map((v) => ({
        path: "/analytics?view=" + encodeURIComponent(v.name),
        title: v.title,
        label: v.name + " · " + v.resource + " · " + v.rows.toLocaleString() + " rows",
        terms: [v.description, ...Object.keys(v.columns)].join(" "),
      })),
    ],
    [
      "Precomputed tables",
      catalog.reports
        .filter((r) => r.parquet !== undefined)
        .map((r) => ({
          path: "/analytics?report=" + encodeURIComponent(r.name) + "&snapshot=1",
          title: r.title,
          label: r.name + " · Query snapshot · " + r.rows.toLocaleString() + " rows",
          terms: r.description,
        })),
    ],
  ];
}

function Picker({
  catalog,
  category,
  active,
  close,
}: {
  catalog: Catalog;
  category: Category;
  active?: Category;
  close: () => void;
}) {
  const [query, search] = useState("");
  const words = query.toLowerCase().trim().split(/\s+/);
  const groups = sections(catalog, category).map(([title, list]) => ({
    title,
    list: list.filter((x) =>
      words.every((word) => [x.title, x.label, x.terms].join(" ").toLowerCase().includes(word))
    ),
  }));
  const results = groups.flatMap((x) => x.list);
  const { heading, placeholder } = menus[category];
  const fragment = new URLSearchParams(location.hash.slice(1));
  const preset = fragment.get("chart");
  const current =
    category === "Charts" && fragment.has("dashboard")
      ? "/analytics#dashboard=flow"
      : (category === "Tables" ? "/analytics" : location.pathname) +
        location.search +
        (category === "Charts" && preset ? "#chart=" + preset : "");
  return (
    <Overlay heading={heading} close={close}>
      <div className="an-picker">
        <label className="find-field">
          <Search size={16} />
          <input
            type="search"
            aria-label={placeholder}
            placeholder={placeholder}
            data-initial=""
            value={query}
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing && results.length === 1)
                e.currentTarget.closest(".an-picker")?.querySelector<HTMLAnchorElement>("section a")?.click();
            }}
          />
        </label>
        {!query && <small className="muted">{menus[category].help}</small>}
        {category === "Queries" && (
          <Link to="/analytics?sql=" onClick={close}>
            <Plus size={18} />
            New query
          </Link>
        )}
        {category === "Queries" && catalog.savedStatus}
        {category === "Tables" && (
          <Link to="/analytics/definitions" onClick={close}>
            <BookOpen size={18} />
            Data dictionary
          </Link>
        )}
        {groups.map(({ title, list }) => {
          const Icon =
            category === "Tables"
              ? Table2
              : category === "Queries"
              ? SquareTerminal
              : title === "Dashboards"
              ? PanelsTopLeft
              : ChartNoAxesColumn;
          return list.length ? (
            <section key={title}>
              <div className="eyebrow">
                {title} · {list.length}
              </div>
              {list.map((x) => (
                <Link
                  key={x.path}
                  to={x.path}
                  onClick={close}
                  aria-current={category === active && current === x.path ? "page" : undefined}
                >
                  <Icon size={18} />
                  <span>
                    {x.title}
                    {x.label && <small>{x.label}</small>}
                  </span>
                </Link>
              ))}
            </section>
          ) : title === "Saved queries" && !query && !catalog.savedStatus ? (
            <p className="muted" key={title}>
              No saved queries yet.
            </p>
          ) : null;
        })}
        {!results.length && !(category === "Queries" && catalog.savedStatus) && (
          <p role="status">
            No matches.{" "}
            <button
              className="button quiet small"
              onClick={(e) => {
                search("");
                e.currentTarget.closest(".an-picker")?.querySelector("input")?.focus();
              }}
            >
              Clear search
            </button>
          </p>
        )}
      </div>
    </Overlay>
  );
}

export function AnalyticsNav({
  catalog,
  active,
  home = false,
}: {
  catalog: Catalog;
  active?: Category;
  home?: boolean;
}) {
  const [menu, show] = useState<Category>();
  return (
    <>
      <nav className="an-top" aria-label="Analytics navigation">
        {!home && (
          <Link to="/analytics" className="an-root" aria-label="Analytics" title="Analytics home">
            <ChartNoAxesColumn size={18} />
            <span>Analytics</span>
          </Link>
        )}
        {(Object.keys(menus) as Category[]).map((key) => (
          <button
            key={key}
            className="an-nav-choice"
            title={menus[key].heading}
            aria-haspopup="dialog"
            aria-expanded={menu === key}
            aria-current={active === key ? "true" : undefined}
            onClick={() => show(key)}
          >
            {key}
            <ChevronDown size={14} />
          </button>
        ))}
        {!home && (
          <Link className="an-new" aria-label="New query" title="New query" to="/analytics?sql=">
            <Plus size={17} />
            <span>New query</span>
          </Link>
        )}
      </nav>
      {menu && <Picker category={menu} active={active} catalog={catalog} close={() => show(undefined)} />}
    </>
  );
}
export function ViewModes({ view, definition = false }: { view: Catalog["views"][number]; definition?: boolean }) {
  const suffix = "?view=" + encodeURIComponent(view.name);
  return (
    <>
      <div className="dict-meta">
        <code>{view.name}</code>
        <span>{view.resource}</span>
        <span>
          {view.rows.toLocaleString()} rows{!definition && view.rows > 1000 && " · Preview of first 1,000"}
        </span>
        <span>{Object.keys(view.columns).length} columns</span>
      </div>
      <nav className="tabs an-modes" aria-label="View details">
        <Link to={"/analytics" + suffix} aria-current={!definition ? "page" : undefined}>
          Explore rows
        </Link>
        <Link to={"/analytics/definitions" + suffix} aria-current={definition ? "page" : undefined}>
          Definition and joins
        </Link>
      </nav>
    </>
  );
}
