import {pageUrl} from "../src/wiki/urls";
import { TreeTail, TREE_BATCH } from "./TreeTail";
import React, { useState } from "react";
import { ChevronRight, ChevronDown, FileText, Home } from "lucide-react";
import { Link } from "./workspace";
import type { Tree } from "./tree";

// Render only visible branches. Keep sibling order from the FHIR outline.
export function PageHierarchy({ tree, space, spaceKey }: { tree: Tree; space: string; spaceKey:string }) {
  const key = "directory." + space;
  const [limit, reveal] = useState(TREE_BATCH);
  const [expanded, expand] = useState<Set<string>>(() => {
    const saved = sessionStorage.getItem(key) ?? sessionStorage.getItem("branches." + space);
    const opened = new Set<string>(saved ? JSON.parse(saved) : []);
    if (tree.home) opened.add(tree.home.id);
    return opened;
  });
  function toggle(id: string) {
    const next = new Set(expanded);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    sessionStorage.setItem(key, JSON.stringify([...next]));
    expand(next);
  }
  let rendered = 0;
  let more = false;
  function branch(parent: string, depth: number): React.ReactNode {
    const children = tree.children.get(parent) ?? [];
    return (
      <ul>
        {children.map((row) => {
          if (rendered >= limit) {
            more = true;
            return null;
          }
          rendered++;
          const count = tree.children.get(row.id)?.length ?? 0;
          const open = expanded.has(row.id);
          return (
            <li key={row.id}>
              <div className="directory-row" style={{ paddingInlineStart: Math.min(depth, 6) * 14 }}>
                {count > 0 ? (
                  <button
                    aria-label={(open ? "Collapse " : "Expand ") + row.title}
                    aria-expanded={open}
                    onClick={() => toggle(row.id)}
                  >
                    {open ? <ChevronDown size={18} /> : <ChevronRight size={18} />}
                  </button>
                ) : (
                  <span>
                    <FileText size={15} />
                  </span>
                )}
                <Link to={row.home ? "/s/"+spaceKey : pageUrl(row)}>
                  {row.home && <Home size={15} />}
                  <span>{row.title}</span>
                  {count > 0 && <small title={count + " child pages"}>{count}</small>}
                </Link>
              </div>
              {count > 0 && open && branch(row.id, depth + 1)}
            </li>
          );
        })}
      </ul>
    );
  }
  return (
    <nav aria-label="Page hierarchy" className="directory-tree">
      {branch("", 0)}
      {more && <TreeTail extend={() => reveal(limit + TREE_BATCH)} />}
    </nav>
  );
}
