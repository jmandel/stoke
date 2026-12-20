import type { TransactionSQL } from "bun";
import { audienceUrl } from "../../calendar/model";

const extensions = audienceUrl.slice(0, -"audience".length);
const value = (name: string, path: string) => `$.extension[*] ? (@.url == "${extensions}${name}").${path}`;

/**
 * Which revisions of a call a reader may see, as a condition on `key` and `body`.
 *
 * All revisions of a call share its current row security scope, so opening a private
 * call to everyone would also open what it said while it was private. Check each
 * revision against the scope its own content called for (see `callScope`). A revision
 * whose scope cannot be worked out stays hidden. Deletions carry no content.
 */
export function visibleCallRevision(tx: TransactionSQL, scopes: string[]) {
  return tx`case
    when key < 'Appointment/' or key >= 'Appointment0' or body is null or position(${audienceUrl} in body) = 0 then true
    else coalesce((
      select c.audience = 'public' or ('calendar:' || c.audience || ':' ||
        case when c.space <> '' and c.owner ~ '^[0-9]+$' then 'cf-' || lower(c.space) else c.owner end
      ) = any(${tx.array(scopes)}::text[])
      from (select
        coalesce(jsonb_path_query_first(body::jsonb, ${value("audience", "valueCode")}::jsonpath) #>> '{}', 'public') as audience,
        jsonb_path_query_first(body::jsonb, ${value("owner", "valueReference.identifier.value")}::jsonpath) #>> '{}' as owner,
        jsonb_path_query_first(body::jsonb, ${value("space", "valueString")}::jsonpath) #>> '{}' as space
      ) c
    ), false) end`;
}
