import { parseQuery, type Node } from "../../src/query";
import { parseEmbedBody } from "../../src/blocks/model";
import { issueKey } from "../../src/wiki/format";
import { join, parts, viewPath } from "../issues/query";

/** Preserve prose. Expand only lines made entirely of issue references and
 * separators. Pasting a list never implies a durable saved filter. */
export function fixedAgenda(source: string) {
  return source
    .split(/\r?\n/)
    .flatMap((line) => {
      const raw = line.trim().replace(/^[-*+]\s+/, "");
      if (!raw) return [];
      const keys = raw
        .split(/[,;\s]+/)
        .filter(Boolean)
        .map((x) => issueKey(x) || (/^[A-Z][A-Z0-9_]+-\d+$/i.test(x) ? x.toUpperCase() : ""));
      return keys.length && keys.every(Boolean) ? keys.map((k) => "- " + k) : ["- " + raw];
    })
    .join("\n");
}

export function liveBody(q: string, columns: string[] = []) {
  const { terms, order } = parts(q);
  const show = columns.map((c) => c.replace(/^field:/, "")).filter((c) => c && !/[\r\n]/.test(c));
  return [join(terms, []), join([], order), show.length ? "show " + show.join(", ") : ""].filter(Boolean).join("\n");
}
export function issueNavigator(body: string, space?: string, columns?: string[]) {
  const parsed = parseEmbedBody(body);
  const query = [parsed.query, parsed.order].filter(Boolean).join(" ");
  try {
    const { root, order } = parseQuery(query);
    const resolve = (node: Node): Node => {
      if (node.kind === "clause")
        return space && node.field.toLowerCase() === "space"
          ? { ...node, values: node.values.map((v) => (v === "this space" ? space : v)) }
          : node;
      if (node.kind === "not") return { ...node, item: resolve(node.item) };
      return { ...node, items: node.items.map(resolve) };
    };
    return viewPath(join(root ? [resolve(root)] : [], order), columns || parsed.show);
  } catch {
    return viewPath(query, columns || parsed.show);
  }
}
