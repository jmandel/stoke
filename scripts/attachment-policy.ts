import { readFileSync } from "node:fs";
import defaults from "./attachment-policy.json";
import { MAX_IMAGE_BYTES } from "../src/binary/model";

export function downloadPolicy(path = process.env.STOKE_ATTACHMENT_POLICY) {
  const policy = path ? JSON.parse(readFileSync(path, "utf8")) : defaults;
  const other = policy?.otherFiles;
  if (
    !["all", "none"].includes(policy?.inlineImages) ||
    !other ||
    ![
      other.bytesBelow,
      other.priorityExtensions,
      other.priorityPerExtension,
    ].every((n) => Number.isSafeInteger(n) && n >= 0) ||
    other.bytesBelow > MAX_IMAGE_BYTES + 1
  )
    throw Error(
      "Invalid attachment policy. Use inlineImages all or none and nonnegative integer limits within the Binary size ceiling."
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
>(inventory: T[], inline: Set<string>, policy: typeof defaults.otherFiles) {
  const counts = new Map<string, number>();
  const buckets = new Map<string, Map<string, T[]>>();
  for (const item of inventory) {
    const { ext, space, size, key } = item;
    if (ext) counts.set(ext, (counts.get(ext) ?? 0) + 1);
    if (inline.has(key) || size >= policy.bytesBelow) continue;
    if (!buckets.has(ext)) buckets.set(ext, new Map());
    const spaces = buckets.get(ext)!;
    if (!spaces.has(space)) spaces.set(space, []);
    spaces.get(space)!.push(item);
  }
  const top = [...counts]
    .sort(([a, n], [b, m]) => m - n || a.localeCompare(b))
    .slice(0, policy.priorityExtensions);
  const popular = new Set(top.map(([ext]) => ext));
  const groups = [...buckets].map(([ext, spaces]) =>
    [...rotate([...spaces.values()])].map((item, i) => ({
      ...item,
      priority: popular.has(ext) && i < policy.priorityPerExtension,
    }))
  );
  const ordered = [...rotate(groups)];
  return {
    ordered,
    top: top.map(([ext, total]) => ({
      ext,
      total,
      eligible: [...(buckets.get(ext)?.values() ?? [])].reduce(
        (sum, items) => sum + items.length,
        0
      ),
    })),
  };
}
