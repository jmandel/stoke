import { content, contentDecisions, excludedSpace } from "../src/port/contentPolicy";
import { Database } from "bun:sqlite";

// Reviewed HL7 International work group, product family and project spaces. Do not
// infer eligibility from global visibility or from a matching tracker code.
const approved = new Set(Object.values(content.confluence.spaces).flat());
export const approvedSpace = (key:string) => !excludedSpace(key) && approved.has(key);

export function candidateSpaces(db: Database) {
  return db.query<{ space_key: string }, []>(
    `SELECT space_key FROM spaces
     WHERE space_type='global' AND space_status='current' AND default_included=1
       AND excluded_reason IS NULL AND page_count>0
     ORDER BY space_key`
  ).all().map(row => row.space_key).filter(key => !excludedSpace(key));
}

// export-port reconstructs empty restriction arrays from this filtered snapshot.
// Refuse unexpected content before writing a single page to the staging store.
export function publicSpaces(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const keys = candidateSpaces(db).filter(approvedSpace);
    if (
      !keys.length ||
      keys.some((k) => !/^[a-z0-9-]+$/i.test(k)) ||
      new Set(keys.map((k) => k.toUpperCase())).size !== keys.length
    )
      throw Error("No eligible spaces or conflicting space keys");
    const marks = keys.map(() => "?").join(",");
    for (const [what, sql] of [
      ["page", "SELECT 1 FROM pages p JOIN excluded_pages e ON p.id=e.id"],
      [
        "ancestor",
        "SELECT 1 FROM pages p JOIN json_each(p.ancestors_json) a JOIN excluded_pages e ON e.id=json_extract(a.value,'$.id')",
      ],
      [
        "parent",
        "SELECT 1 FROM pages p LEFT JOIN pages parent ON parent.id=p.parent_id AND parent.space_key=p.space_key AND parent.is_deleted=0 WHERE p.parent_id IS NOT NULL AND parent.id IS NULL",
      ],
      ...["comments", "attachments"].map((table) => [
        table,
        `SELECT 1 FROM ${table} x LEFT JOIN pages p ON p.id=x.page_id AND p.space_key=x.space_key WHERE p.id IS NULL`,
      ]),
    ]) {
      const alias = what === "comments" || what === "attachments" ? "x" : "p";
      if (
        db
          .query(
            sql +
              (sql.includes(" WHERE ") ? " AND " : " WHERE ") +
              alias +
              ".space_key IN (" +
              marks +
              ") LIMIT 1"
          )
          .get(...keys)
      )
        throw Error("Unsafe or incomplete Confluence snapshot: " + what);
    }
    return keys;
  } finally {
    db.close();
  }
}

// Manually reviewed exceptions within otherwise eligible trees. The porter
// applies the same decision to descendants and comments.
export const withheldPages = { has: (id: string) => contentDecisions().withheldPageRoots.has(id) };
