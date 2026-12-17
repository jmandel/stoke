import { editorMarkdown, fieldRanges, structuredContent } from "../../wiki/structured";
import { createHash } from "node:crypto";
import { compositionToPage, contentOf, draftComposition, draftIdOf } from "../../wiki/model";
import { hashText } from "../doc";
import { DocError, type Docs, type DocPrincipal } from "./docs";

// Agents specify one exact quotation. Neither server offsets nor a complete
// client-authored document travel back. Read and mutate the room synchronously
// after authorization. Only the conditional FHIR checkpoint may yield.
export async function editDraft(
  docs: Docs,
  principal: DocPrincipal,
  snapshot: { page: any; draft?: any; name: string },
  input: string | undefined,
  save: (body: any, headers: Headers) => Promise<Response>,
) {
  const { page, draft, name } = snapshot;
  const doc = "Composition/" + draftIdOf(page.id);
  const current = draft ?? page;
  const base = "Composition/" + current.id + "/_history/" + current.meta.versionId;
  const room = docs.liveDraft(doc);
  if (room && room.base !== base)
    throw new DocError(409, "The editor is synchronizing. Read the draft again.", "conflict");
  const model = compositionToPage(current);
  const title = room?.title ?? model.title;
  const markdown = room?.markdown ?? editorMarkdown(model);
  const revision = createHash("sha256")
    .update(JSON.stringify([base, room?.lineage, title, markdown]))
    .digest("hex");
  if (input === undefined) {
    return Response.json(
      {
        resourceType: "Parameters",
        parameter: [
          { name: "revision", valueString: revision },
          { name: "live", valueBoolean: !!room },
          { name: "base", valueString: base },
          { name: "title", valueString: title },
          ...(markdown ? [{ name: "markdown", valueString: markdown }] : []),
        ],
      },
      { headers: { "content-type": "application/fhir+json", "cache-control": "private, no-store" } },
    );
  }
  const { expected, find, replace, linkId } = parse(input);
  if (expected !== revision) throw new DocError(409, "Draft changed. Read again before editing.", "conflict");
  const fields = fieldRanges(markdown);
  const scope = linkId ? fields.get(linkId) : undefined;
  if (linkId && !scope) throw new DocError(422, "Unknown field");
  if (!find && (!scope || scope.from !== scope.to))
    throw new DocError(409, "Only an empty field can be filled without a quote.", "conflict");
  const at = markdown.indexOf(find, scope?.from);
  const again = find ? markdown.indexOf(find, at + 1) : -1;
  const limit = scope?.to ?? markdown.length;
  if (at < 0 || at + find.length > limit || (again !== -1 && again + find.length <= limit))
    throw new DocError(409, "Quote a passage that occurs exactly once.", "conflict");

  // Preserve shared character identities in the surrounding context.
  let start = 0,
    end = 0;
  while (start < find.length && find[start] === replace[start]) start++;
  while (end < Math.min(find.length, replace.length) - start && find.at(-end - 1) === replace.at(-end - 1)) end++;
  if (start && /[\uD800-\uDBFF]/.test(find[start - 1])) start--;
  if (end && /[\uDC00-\uDFFF]/.test(find[find.length - end])) end--;
  const next = markdown.slice(0, at) + replace + markdown.slice(at + find.length);
  if (
    fields.size &&
    (![...fields.values()].some((f) => at >= f.from && at + find.length <= f.to) ||
      /<!-- (?:stoke-field|\/?stoke-document)/.test(replace))
  )
    throw new DocError(422, "Quote text inside one answer. Leave field markers unchanged.");
  let body;
  try {
    body = draftComposition(page, { ...contentOf(model), title, ...structuredContent(next) }, draft);
  } catch {
    throw new DocError(422, "Cannot preserve the draft structure. Edit a smaller passage.");
  }
  const headers = new Headers();
  if (draft) headers.set("if-match", 'W/"' + draft.meta.versionId + '"');
  if (room) {
    room.replace(principal, name, at + start, find.length - start - end, replace.slice(start, replace.length - end));
    headers.set("x-stoke-doc-lineage", room.lineage);
  }
  // A browser may save first. Never retry a stale snapshot over that save.
  const response = await save(body, headers);
  if (room && response.ok) {
    const saved = (await response.clone().json()) as any;
    if (saved.id === body.id && saved.meta?.versionId)
      room.saved(principal, name, doc + "/_history/" + saved.meta.versionId, hashText(title, next));
  }
  return response;
}

function parse(input: string) {
  let body;
  try {
    body = JSON.parse(input);
  } catch {
    throw new DocError(400, "Expected FHIR Parameters");
  }
  const parts = body?.parameter;
  const field = (key: string) => parts.find((p: any) => p?.name === key)?.valueString;
  if (
    body?.resourceType !== "Parameters" ||
    !Array.isArray(parts) ||
    (parts.length !== 3 && !(parts.length === 4 && typeof field("linkId") === "string" && field("linkId")))
  )
    throw new DocError(422, "Supply revision, find and replace as valueString");
  const expected = field("revision"),
    find = field("find") ?? (parts.length === 3 && field("linkId") ? "" : undefined),
    replace = field("replace");
  if (
    typeof find !== "string" ||
    (!find && !field("linkId")) ||
    !find.isWellFormed() ||
    ![expected, replace].every((s) => typeof s === "string" && s.length && s.isWellFormed()) ||
    find === replace
  )
    throw new DocError(422, "Supply a revision and two different, nonempty passages");
  return { expected, find, replace, linkId: field("linkId") };
}
