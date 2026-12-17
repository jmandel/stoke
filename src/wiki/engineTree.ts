import type { SQL } from "bun";
import { scopedRead, type AccessSource } from "../engine/store";
import { SearchError } from "../engine/query";

const publicAccess = { actor: "public", epoch: "1", scopes: ["public"] };

// The Group and every outline term are independently scoped in one snapshot.
// Never hydrate page bodies or perform repair writes on a navigation request.
export function tree(db: SQL, space: string, access: AccessSource = publicAccess) {
  return scopedRead(db, access, async tx => {
    // Terms already contain serialized JSON. Order by the stable logical key
    // so a plan change or a rebuild cannot invalidate an unchanged outline.
    const [group] = await tx`select (
        select coalesce(string_agg(value, ',' order by key), '')
        from term where code='@outline' and system=${space}
      ) as entries from resource where key=${"Group/" + space} and not deleted`;
    if (!group) throw new SearchError("Unavailable", 404);
    return "[" + group.entries + "]";
  });
}
