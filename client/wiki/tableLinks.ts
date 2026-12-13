// Old imports and new pastes use the same readable references. Resolve inside
// the rendered article so extra markup never enters a shared draft or a cell.
export function linkTables(root: HTMLElement) {
  const targets = new Map<string, HTMLElement | null>();
  for (const caption of root.querySelectorAll<HTMLElement>(".markdown p > strong:only-child")) {
    const title = caption.textContent ?? "";
    const key = /^Table (\d+)(?: — .+)?$/.exec(title)?.[1];
    if (!key || caption.parentElement?.textContent !== title) continue;
    targets.set(key, targets.has(key) ? null : caption);
  }
  for (const [key, target] of targets) {
    if (!target) continue;
    target.id = "stoke-table-" + key;
    target.tabIndex = -1;
  }
  for (const cell of root.querySelectorAll(".markdown :is(td,th)")) {
    if (!cell.textContent?.includes("See table ")) continue;
    for (const node of Array.from(cell.childNodes)) {
      if (!(node instanceof Text)) continue;
      const parts = node.data.split(/(See table \d+ below)/g);
      if (parts.length < 3) continue;
      node.replaceWith(
        ...parts.map((part, i) => {
          const target = i % 2 ? targets.get(part.split(" ")[2]) : null;
          if (!target) return part;
          const a = document.createElement("a");
          a.href = "#" + target.id;
          a.textContent = part;
          a.title = target.textContent ?? "";
          return a;
        }),
      );
    }
  }
}
