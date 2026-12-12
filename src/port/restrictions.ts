export const readRestricted = (x: any): boolean | undefined => {
  const r = x?.restrictions?.read?.restrictions;
  if (!r) return undefined;
  const n = (v: any) => (Array.isArray(v) ? v.length : v?.results?.length ?? v?.size ?? 0);
  return n(r.user) + n(r.group) > 0;
};
