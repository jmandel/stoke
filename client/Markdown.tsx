import { localIssue, watchIssueLinks } from "./wiki/issuePreview";
import { binaryPath, downloadBinary, useInlineFiles } from "./scopedMedia";
import { gforgeIssue } from "../src/port/gforge";
import { request, scopedWorkspace } from "./api";
import { isLegacyWiki } from "../src/port/legacyWiki";
import { creationFromPath } from "../src/wiki/creation";
import React, { useEffect, useMemo, useState } from "react";
import { marked } from "marked";
import DOMPurify from "dompurify";
import { go, useWorkspace } from "./workspace";
import { peopleIndex } from "./mentionHandles";
import { handlePattern } from "../src/blocks/model";

const GFORGE_URL_RE = /https?:\/\/gforge\.hl7\.org\/[^\s)"'<>]+/gi;
const gforgeResolvedCache = new Map<string, boolean>();

function extractGforgeKeys(markdown: string): string[] {
  if (!/gforge\.hl7\.org/i.test(markdown)) return [];
  const keys = new Set<string>();
  for (const match of markdown.matchAll(GFORGE_URL_RE)) {
    const key = gforgeIssue(match[0]);
    if (key) keys.add(key);
  }
  return [...keys];
}

export function Markdown({ text, className = "", recipients, wiki = false }: { text: string; wiki?: boolean; className?: string; recipients?: { reference?: string }[] }) {
  const users = useWorkspace((s) => (wiki || recipients?.length) && text.includes("@") ? s.users : undefined);
  const gforgeKeys = useMemo(() => extractGforgeKeys(text || ""), [text]);
  const [resolvedGforge, setResolvedGforge] = useState<ReadonlySet<string>>(() => {
    const cached = new Set<string>();
    for (const k of gforgeKeys) if (gforgeResolvedCache.get(k)) cached.add(k);
    return cached;
  });

  // Resolve GForge issue links in data/state before HTML rendering (never mutate DOM behind dangerouslySetInnerHTML).
  useEffect(() => {
    if (!gforgeKeys.length) {
      setResolvedGforge((prev) => (prev.size ? new Set() : prev));
      return;
    }
    const missing = gforgeKeys.filter((k) => !gforgeResolvedCache.has(k));
    const applyFromCache = () => {
      const next = new Set<string>();
      for (const k of gforgeKeys) if (gforgeResolvedCache.get(k)) next.add(k);
      setResolvedGforge((prev) => (prev.size === next.size && [...prev].every((k) => next.has(k)) ? prev : next));
    };
    if (!missing.length) {
      applyFromCache();
      return;
    }
    const controller = new AbortController();
    async function resolve() {
      for (let i = 0; i < missing.length; i += 50) {
        const batch = missing.slice(i, i + 50);
        const ids = batch.map((k) => "jira-" + k.toLowerCase());
        const bundle = await request("GET", "/fhir/Task?_id=" + ids.join(",") + "&_elements=identifier&_count=50", undefined, {}, controller.signal);
        if (controller.signal.aborted) return;
        const found = new Set<string>();
        for (const e of bundle.entry || []) {
          for (const id of e.resource?.identifier || []) {
            if (id.system?.endsWith("/sid/issue-key") && id.value) found.add(id.value);
          }
        }
        for (const k of batch) gforgeResolvedCache.set(k, found.has(k));
      }
      if (!controller.signal.aborted) applyFromCache();
    }
    resolve().catch(() => {}); // Preserve original href when lookup is unavailable.
    return () => controller.abort();
  }, [gforgeKeys]);

  const html = useMemo(() => {
    const result = DOMPurify.sanitize(marked.parse(text || "", { async: false, gfm: true }) as string, {
      USE_PROFILES: { html: true },
      FORBID_TAGS: [
        "style", "form", "iframe", "button", "object", "embed", "applet",
        "video", "source", "audio", "picture",
        "textarea", "select", "option", "optgroup", "fieldset", "legend", "datalist", "output",
        "template", "noscript", "dialog", "marquee", "base", "meta", "link", "svg", "math",
      ],
      FORBID_ATTR: ["style", "srcset", "autofocus", "formaction", "xlink:href"],
      SANITIZE_NAMED_PROPS: true,
      RETURN_DOM_FRAGMENT: true,
    });
    if (!result) return "";
    // Only allow disabled GFM task-list checkboxes; strip all other <input> elements (prevents form/credential spoofing).
    for (const input of result.querySelectorAll("input")) {
      const isTaskCheckbox = input.getAttribute("type")?.toLowerCase() === "checkbox" && input.hasAttribute("disabled");
      if (!isTaskCheckbox) {
        input.remove();
        continue;
      }
      const checked = input.hasAttribute("checked");
      for (const attr of Array.from(input.attributes)) input.removeAttribute(attr.name);
      input.setAttribute("type", "checkbox");
      input.setAttribute("disabled", "");
      if (checked) input.setAttribute("checked", "");
    }
    // Horizontal panning belongs to the grid, never to nearby paragraphs.
    for (const table of result.querySelectorAll("table")) {
      if (wiki) for (const cell of table.querySelectorAll("th,td")) {
        for (const node of [cell.firstChild, ...Array.from(cell.querySelectorAll("br"), (br) => br.nextSibling)]) {
          if (node instanceof Text)
            node.data = node.data.replace(/^(\s*)\[([ xX])\](?=\s|$)/, (_, space, mark) => space + (mark === " " ? "☐" : "☑"));
        }
      }
      const scroll = document.createElement("div");
      scroll.className = "md-grid-scroll";
      table.replaceWith(scroll);
      scroll.append(table);
    }
    for (const el of result.querySelectorAll("img")) {
      const path = el.getAttribute("src") || "";
      el.removeAttribute("data-stoke-file");
      if (!binaryPath.test(path)) el.replaceWith(document.createTextNode(el.alt || "[external image]"));
      else if (scopedWorkspace) {
        el.removeAttribute("src");
        el.dataset.stokeFile = path;
      }
    }
    for (const a of result.querySelectorAll("a")) {
      const rawHref = a.getAttribute("href");
      if (rawHref !== null) {
        const trimmed = rawHref.trim();
        const isLocal = trimmed.startsWith("#") || /^\/(?![/\\])/.test(trimmed);
        const proto = a.protocol.toLowerCase();
        if (!isLocal && proto !== "http:" && proto !== "https:" && proto !== "mailto:") {
          a.removeAttribute("href");
        }
      }
      if (/^\/fhir\/Binary\/[\w.-]+$/.test(a.getAttribute("href") || "")) a.download = "";
      if (isLegacyWiki(a.href)) {
        const cite = document.createElement("span");
        cite.title = a.href;
        cite.append(...a.childNodes, " ");
        const reason = document.createElement("em");
        reason.textContent = "(defunct wiki)";
        cite.append(reason);
        a.replaceWith(cite);
        continue;
      }
      if (/^https?:\/\/jira\.hl7\.org\/browse\/[A-Z]+-\d+$/.test(a.href)) a.href = a.pathname;
      const gforgeKey = gforgeIssue(a.href);
      if (gforgeKey && resolvedGforge.has(gforgeKey)) {
        a.setAttribute("href", "/browse/" + gforgeKey);
        if (!wiki) a.title = gforgeKey;
      }
      a.classList.remove("issue-ref", "issue-key");
      if (wiki && a.hasAttribute("href") && !a.closest("pre,code")) {
        const key = localIssue(a, location.origin);
        if (key) {
          a.classList.add("issue-ref");
          if (a.textContent?.trim() === key) a.classList.add("issue-key");
        }
      }
      if (a.origin === location.origin && creationFromPath(a.pathname + a.search)) a.classList.add("create-child");
      if (a.origin !== location.origin) { a.target = "_blank"; a.rel = "noopener noreferrer"; }
    }
    if (users) {
      const names = peopleIndex(users);
      // Wiki mentions are navigation only. Comments retain their recorded recipient boundary.
      const allowed = recipients && new Set(recipients.map((r) => r.reference));
      const walker = document.createTreeWalker(result, NodeFilter.SHOW_TEXT);
      const nodes: Text[] = [];
      while (walker.nextNode()) nodes.push(walker.currentNode as Text);
      for (const node of nodes) {
        if (node.parentElement?.closest("code,pre,a,textarea,title,noscript,template,style,script") || !node.data.includes("@")) continue;
        const fragment = document.createDocumentFragment();
        let pos = 0;
        for (const match of node.data.matchAll(handlePattern)) {
          const person = names.resolve(match[1]);
          if (!person || (allowed && !allowed.has("Practitioner/" + person.id))) continue;
          const link = document.createElement("a");
          link.href = "/people/" + encodeURIComponent(person.id);
          link.textContent = "@" + person.name;
          link.title = match[0];
          fragment.append(node.data.slice(pos, match.index), link);
          pos = match.index + match[0].length;
        }
        if (pos) { fragment.append(node.data.slice(pos)); node.replaceWith(fragment); }
      }
    }
    const wrapper = document.createElement("div");
    wrapper.append(result);
    return wrapper.innerHTML;
  }, [text, users, recipients, wiki, resolvedGforge]);

  const files = useInlineFiles(html);
  useEffect(() => {
    if (wiki && files.current && /issue-ref|gforge\.hl7\.org/i.test(html)) return watchIssueLinks(files.current);
  }, [wiki, html, files]);

  return (
    <div
      ref={files}
      className={"markdown " + className}
      dangerouslySetInnerHTML={{ __html: html }}
      onClick={(e) => {
        const link = (e.target as Element).closest("a");
        if (link && binaryPath.test(link.getAttribute("href") || "")) return downloadBinary(e, link);
        if (!link || e.ctrlKey || e.metaKey || e.shiftKey || link.origin !== location.origin || link.pathname.startsWith("/fhir/") || link.getAttribute("href")?.startsWith("#")) return;
        e.preventDefault();
        go(link.pathname + link.search + link.hash);
      }}
    />
  );
}
