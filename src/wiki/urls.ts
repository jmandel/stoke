// A title is descriptive. Only the immutable Composition id selects the page.
// Keep Confluence numbers familiar without colliding with native numeric ids.
export function pageUrl({id, title}: {id:string; title?:string}) {
  const slug = Array.from((title || "").normalize("NFKC").toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]+/gu,"-").replace(/^-/, ""))
    .slice(0,80).join("").replace(/-$/, "") || "page";
  const key = /^cf-\d+$/.test(id) ? id.slice(3) : /^\d+$/.test(id) ? "~"+id : id;
  return "/p/"+encodeURIComponent(slug)+"/"+key;
}

export function pageRoute(path:string) {
  const match = /^\/p\/[^/]+\/(~\d+|[\w.-]+)(\/edit)?\/?$/.exec(path);
  if (!match) return path;
  const key = match[1];
  const id = /^\d+$/.test(key) ? "cf-"+key : key.replace(/^~/,"");
  if (id==="new" || id==="." || id==="..") return path;
  return "/pages/"+id+(match[2] || "");
}
