// Every editor instance has a unique key, even when a browser duplicates a tab
// (which can clone sessionStorage) or when an older session is still leaving.
export type SerializedFields = Record<string, { prose: boolean; value: string | any[] }>;

export type Backup = {
  title: string;
  text: string;
  baseTitle: string;
  baseText: string;
  fields?: SerializedFields;
  baseFields?: SerializedFields;
  at: number;
};
export type SavedCopy = Backup & { key: string };

const sameFields = (a?: SerializedFields, b?: SerializedFields) =>
  JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One field as fieldsToRecord writes it: prose text, or a typed field's answer objects. */
export const validField = (v: unknown): v is SerializedFields[string] =>
  isRecord(v) &&
  (v.prose === true ? typeof v.value === "string" : v.prose === false && Array.isArray(v.value) && v.value.every(isRecord));

const validFields = (f: unknown): f is SerializedFields | undefined =>
  f === undefined || (isRecord(f) && Object.values(f).every(validField));

export function recoveryCopies(
  store: Storage,
  prefix: string,
  active: Set<string>,
  saved: { title: string; text: string; fields?: SerializedFields }
) {
  const copies: SavedCopy[] = [];
  // Freeze keys first, since removing obsolete copies changes the indexes.
  const keys = Array.from({ length: store.length }, (_, i) => store.key(i));
  for (const key of keys) {
    // The unsuffixed key belongs to the previous single-copy format.
    if (!key || active.has(key) || (key !== prefix && !key.startsWith(prefix + ":"))) continue;
    const raw = store.getItem(key);
    if (!raw) continue;
    let c: Backup;
    try {
      c = JSON.parse(raw);
    } catch {
      continue;
    }
    if (
      !c ||
      !Number.isFinite(c.at) ||
      [c.title, c.text, c.baseTitle, c.baseText].some((v) => typeof v !== "string") ||
      !validFields(c.fields) ||
      !validFields(c.baseFields)
    )
      continue;
    if (
      (c.title === saved.title && c.text === saved.text && sameFields(c.fields, saved.fields)) ||
      (c.title === c.baseTitle && c.text === c.baseText && sameFields(c.fields, c.baseFields))
    ) {
      if (store.getItem(key) === raw) store.removeItem(key);
      continue;
    }
    copies.push({ ...c, key });
  }
  return copies.sort((a, b) => b.at - a.at);
}

// Keep active editors out of the recovery list without expiring slow or sleeping
// tabs. Browsers release the lock when a document dies, including a crash.
export function holdSlot(key: string) {
  if (typeof navigator === "undefined" || !navigator.locks) return () => {};
  let release!: () => void;
  const untilClosed = new Promise<void>((resolve) => {
    release = resolve;
  });
  void navigator.locks.request(key, () => untilClosed).catch(() => {});
  return release;
}

export async function activeSlots(key: string) {
  const active = new Set([key]);
  try {
    for (const lock of (await navigator.locks.query()).held ?? []) if (lock.name) active.add(lock.name);
  } catch {
    /* Web Locks unavailable. Each writer still has an independent key. */
  }
  return active;
}
