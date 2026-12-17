import { SYS_ISSUE_KEY } from "../../src/model";
import { read } from "../api";

export function localIssue(url: Pick<URL, "origin" | "pathname">, origin: string) {
  return url.origin === origin ? /^\/browse\/([A-Z][A-Z0-9_]+-\d+)\/?$/.exec(url.pathname)?.[1] : undefined;
}

export function previewContent(bundle: any, key: string) {
  const matches = (bundle.entry ?? []).filter(
    ({ resource: t }: any) =>
      t?.resourceType === "Task" &&
      t.identifier?.some((id: any) => id.system === SYS_ISSUE_KEY && id.value === key)
  );
  if (matches.length !== 1 || !matches[0].resource.description?.trim()) return;
  const task = matches[0].resource;
  return { title: task.description as string, status: task.businessStatus?.text as string | undefined };
}

// Keep large sets of minutes cheap. A deliberate hover or keyboard focus
// reads one projected Task with this reader's credentials. Never cache a
// preview between viewers or inject server text into the Markdown.
export function watchIssueLinks(root: HTMLElement) {
  const listeners = new AbortController();
  let active: HTMLAnchorElement | undefined;
  let dismiss: () => void = () => {};
  function enter(event: Event) {
    const link = event.target instanceof Element && event.target.closest<HTMLAnchorElement>("a.issue-ref");
    if (!link || link === active) return;
    const key = localIssue(new URL(link.href), location.origin);
    if (!key) return;
    dismiss();
    active = link;
    const request = new AbortController(),
      { signal } = request;
    let card: HTMLElement | undefined;
    const previous = link.getAttribute("aria-describedby");
    const show = async () => {
      const result = await read(
        "Task?identifier=" +
          encodeURIComponent(SYS_ISSUE_KEY + "|" + key) +
          "&_count=2&_elements=identifier,description,businessStatus&_total=none",
        signal
      );
      if (signal.aborted || !link.isConnected) return;
      const content = previewContent(result, key);
      if (!content) return;
      const box = link.getBoundingClientRect();
      card = document.createElement("div");
      card.className = "issue-ref-preview";
      card.id = "issue-" + crypto.randomUUID();
      card.setAttribute("role", "tooltip");
      const meta = document.createElement("small");
      meta.textContent = [key, content.status].filter(Boolean).join(" · ");
      card.append(meta, content.title);
      document.body.append(card);
      link.setAttribute("aria-describedby", card.id);
      const { width, height } = card.getBoundingClientRect();
      card.style.left = Math.max(10, Math.min(innerWidth - width - 10, box.left)) + "px";
      card.style.top =
        Math.max(10, box.bottom + height + 18 <= innerHeight ? box.bottom + 7 : box.top - height - 7) + "px";
    };
    const timer = window.setTimeout(() => show().catch(() => {}), event.type === "focusin" ? 0 : 240);
    dismiss = () => {
      request.abort();
      clearTimeout(timer);
      card?.remove();
      if (card && link.getAttribute("aria-describedby") === card.id) {
        if (previous) link.setAttribute("aria-describedby", previous);
        else link.removeAttribute("aria-describedby");
      }
      active = undefined;
      dismiss = () => {};
    };
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Escape") dismiss();
      },
      { signal }
    );
    window.addEventListener("scroll", dismiss, { signal, capture: true });
    window.addEventListener("resize", dismiss, { signal });
  }
  const { signal } = listeners;
  root.addEventListener(
    "pointerover",
    (e) => {
      if (e.pointerType !== "touch") enter(e);
    },
    { signal }
  );
  root.addEventListener("focusin", enter, { signal });
  root.addEventListener(
    "pointerout",
    (e) => {
      if (
        active &&
        active.contains(e.target as Node) &&
        !active.contains(e.relatedTarget as Node | null) &&
        document.activeElement !== active
      )
        dismiss();
    },
    { signal }
  );
  root.addEventListener("focusout", () => dismiss(), { signal });
  return () => {
    listeners.abort();
    dismiss();
  };
}
