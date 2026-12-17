// Reader panels can hold unsent input. Refine a list without replacing the
// document. Keep navigation to another version, citation or command distinct.
export function readerKey(me: string, path: string, params: URLSearchParams) {
  const route = [...params].filter(([key]) =>
    !/^(activity|threads|mentionsPage|ct|track|missingKickoff|trackRole|session(s|Day|Query|Speaker|Time|Track)|list\d+(Sort|Page)?)$/.test(key),
  );
  return JSON.stringify([me, path, route]);
}

export function listOffset(page: string | null, size: number, length: number) {
  const n = Number(page);
  if (!Number.isSafeInteger(n) || n < 2 || !length) return 0;
  return Math.min(n - 1, Math.floor((length - 1) / size)) * size;
}
