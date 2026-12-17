// Both React and the Markdown reader produce anchors. Mark the final URL once,
// including links in sheets and portals. Never insert text in editable content.
export function markExternalLinks(root: HTMLElement) {
  const previous = new WeakMap<HTMLAnchorElement, { title: string | null; hint: string }>();
  function mark(link: HTMLAnchorElement) {
    const old = previous.get(link);
    if (old) {
      if (link.title === old.hint) {
        if (old.title === null) link.removeAttribute("title");
        else link.title = old.title;
      }
      if (link.getAttribute("aria-description") === link.dataset.externalLink)
        link.removeAttribute("aria-description");
      delete link.dataset.externalLink;
      previous.delete(link);
    }
    if (link.isContentEditable || !/^https?:$/.test(link.protocol) || link.origin === location.origin || !link.host) return;
    const label = "External link to " + link.host;
    const title = link.getAttribute("title");
    const hint = title ? title + " · " + label : label;
    link.dataset.externalLink = label;
    if (!link.hasAttribute("aria-description")) link.setAttribute("aria-description", label);
    link.title = hint;
    previous.set(link, { title, hint });
  }
  function scan(node: Element) {
    if (node instanceof HTMLAnchorElement) mark(node);
    else node.querySelectorAll<HTMLAnchorElement>("a[href]").forEach(mark);
  }
  scan(root);
  const observer = new MutationObserver(changes => {
    for (const change of changes) {
      if (change.type === "attributes" && change.target instanceof HTMLAnchorElement) mark(change.target);
      else for (const node of change.addedNodes) if (node instanceof Element) scan(node);
    }
  });
  observer.observe(root, { childList: true, subtree: true, attributeFilter: ["href"] });
  return () => observer.disconnect();
}
