import { readFileSync } from "node:fs";
import defaults from "./attachment-policy.json";

export function downloadPolicy(path = process.env.STOKE_ATTACHMENT_POLICY) {
  const policy = path ? JSON.parse(readFileSync(path, "utf8")) : defaults;
  const other = policy?.otherFiles;
  if (
    !["all", "none"].includes(policy?.inlineImages) ||
    !other ||
    ![policy.maxFileBytes, other.bytesBelow, other.priorityPerExtension].every(
      (n) => Number.isSafeInteger(n) && n >= 0
    ) ||
    other.bytesBelow > policy.maxFileBytes + 1
  )
    throw Error(
      "Invalid attachment policy. Use inlineImages all or none and nonnegative integer limits within maxFileBytes."
    );
  return policy as typeof defaults;
}

export function extension(title: string) {
  return /\.([a-z][a-z0-9+-]{0,11})$/i.exec(title)?.[1]?.toLowerCase() ?? "";
}

function* rotate<T>(groups: T[][]) {
  let active = groups;
  for (let i = 0; active.length; i++) {
    active = active.filter((group) => i < group.length);
    for (const group of active) yield group[i]!;
  }
}

export function planDownloads<
  T extends { space: string; ext: string; size: number; key: string }
>(
  inventory: T[],
  inline: Set<string>,
  { maxFileBytes, otherFiles: policy }: typeof defaults
) {
  const counts = new Map<string, number>();
  const larger = new Map<string, T[]>();
  const buckets = new Map<string, Map<string, T[]>>();
  for (const item of inventory) {
    const { ext, space, size, key } = item;
    if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
    if (size > maxFileBytes || inline.has(key)) continue;
    if (size >= policy.bytesBelow) {
      if (ext) {
        if (!larger.has(ext)) larger.set(ext, []);
        larger.get(ext)!.push(item);
      }
      continue;
    }
    if (!buckets.has(ext)) buckets.set(ext, new Map());
    const spaces = buckets.get(ext)!;
    if (!spaces.has(space)) spaces.set(space, []);
    spaces.get(space)!.push(item);
  }
  const types = [...counts].sort(
    ([a, n], [b, m]) => m - n || a.localeCompare(b)
  );
  const coverage = [];
  const groups = [];
  for (const [ext, total] of types) {
    const small = [...rotate([...(buckets.get(ext)?.values() ?? [])])];
    const need = Math.max(0, policy.priorityPerExtension - small.length);
    const extra = need
      ? (larger.get(ext) ?? [])
          .sort((a, b) => a.size - b.size || a.key.localeCompare(b.key))
          .slice(0, need)
      : [];
    coverage.push({
      ext,
      total,
      belowLimit: small.length,
      aboveLimit: extra.length,
    });
    groups.push(
      [...small, ...extra].map((item, i) => ({
        ...item,
        priority: i < policy.priorityPerExtension,
      }))
    );
  }
  const unnamed = [...rotate([...(buckets.get("")?.values() ?? [])])];
  groups.push(unnamed.map((item) => ({ ...item, priority: false })));
  return { ordered: [...rotate(groups)], coverage };
}
