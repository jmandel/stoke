import { DomUtils } from "htmlparser2";
import { isTag, type Document, type Element } from "domhandler";
import { pageFormBlock, type PageFormBlock } from "../wiki/pageForm";
import { sha } from "./confluenceAuthors";

export type ArchivedFormPage = {
  page: number;
  version: number;
  xmlSha256: string;
  anchors: { id: string; macro: string; start: number; end: number; block: PageFormBlock }[];
};

// Bind to the actual parser nodes. Offsets count UTF-16 code units in the
// original storage XML. A stale packet must never attach to a similar macro.
export function formReplacements(
  doc: Document,
  xml: string,
  pageId: string | undefined,
  version: number | undefined,
  page: ArchivedFormPage
) {
  const fail = () => {
    throw Error("Stale ConfiForms placement on page " + page.page);
  };
  if (String(page.page) !== pageId || page.version !== version || sha(xml) !== page.xmlSha256) fail();
  const nodes = DomUtils.findAll((n) => n.name === "ac:structured-macro" || n.name === "ac:macro", doc.children);
  const offsets = new Map(nodes.map((n) => [n.startIndex, n]));
  const blocks = new Map<Element, string[]>();
  for (const anchor of page.anchors) {
    const node = offsets.get(anchor.start);
    if (
      !node ||
      node.endIndex! + 1 !== anchor.end ||
      !anchor.id ||
      node.attribs["ac:name"] !== anchor.macro ||
      node.attribs["ac:macro-id"] !== anchor.id
    )
      return fail();
    // Direct tables/registers can be inside a definition. The enclosing
    // definition consumes its whole subtree, so emit those controls with it.
    let host = node;
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (
        isTag(parent) &&
        parent.attribs["ac:name"] === "confiform" &&
        (parent.name === "ac:structured-macro" || parent.name === "ac:macro")
      )
        host = parent;
    }
    if (!blocks.has(host)) blocks.set(host, []);
    blocks.get(host)!.push(pageFormBlock(anchor.block));
  }
  return blocks;
}
