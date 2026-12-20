export function issueRoute(path: string) {
  if (!path.startsWith("/issues/") || path === "/issues/" || path === "/issues/new" ||
      /^\/issues\/workflows\/[a-zA-Z0-9.-]{1,64}$/.test(path)) return;
  const key = /^\/issues\/([A-Z][A-Z0-9_]*-\d+)\/?$/i.exec(path);
  return key ? "/browse/" + key[1].toUpperCase() : "missing";
}
