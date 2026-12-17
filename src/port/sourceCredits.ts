// Private, replay-only author corrections. Keep the original account bindings
// intact for mentions, assignments, memberships and all other identity uses.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual as same } from "node:util";
import { CREDITED_AUTHOR } from "../model";
import { profilePin } from "../community/profileNavigation";
import { sourceDecisionRows, sourcePin } from "../community/sourceRepair";
import type { Head } from "./communityResources";
import type { Review } from "./reconciliation";
import type { Binding } from "./reviewedPeople";
import { jiraAccountSystem } from "./jiraAccounts";

export const decisionFile = "source-decisions.json";
const profilesFile = "source-profiles.json";
const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const invalid = () => Error("Stale or invalid private source attribution packet");
export type Credits = ReadonlyMap<string, { from: string; to: string; name: string }>;

export function authorCredits(data: unknown, resolved: Review[], bindings: Binding[], profiles: Iterable<Head>) {
  const decisions = sourceDecisionRows(data);
  if (!decisions.length) throw invalid();
  const wanted = new Set(decisions.flatMap((d) => ["Practitioner/" + d.from, "Practitioner/" + d.to]));
  const heads = new Map<string, Head>();
  for (const head of profiles) {
    if (!wanted.has(head.key)) continue;
    if (heads.has(head.key) || head.scope !== "public" || !Number.isSafeInteger(head.version) || head.version < 1)
      throw invalid();
    heads.set(head.key, head);
  }
  function profile(id: string, pin: string) {
    const head = heads.get("Practitioner/" + id);
    if (!head || profilePin(head.version, head.body) !== pin) throw invalid();
    const p = JSON.parse(head.body);
    if (
      p.resourceType !== "Practitioner" ||
      p.id !== id ||
      p.implicitRules ||
      p.modifierExtension ||
      p._active ||
      !p.name?.[0]?.text?.trim() ||
      p.meta?.tag?.some((t: any) => t.code === "SUBSETTED") ||
      (p.meta?.versionId !== undefined && p.meta.versionId !== String(head.version))
    )
      throw invalid();
    return p.name[0].text as string;
  }
  const reviews = new Map<string, Review>();
  for (const r of resolved) {
    const system = JSON.parse(r.source.key)[0];
    if (system !== jiraAccountSystem && system !== "confluence.hl7.org") continue;
    const pin = sourcePin(r.source.key);
    if (reviews.has(pin)) throw invalid();
    reviews.set(pin, r);
  }
  const byKey = new Map(bindings.map((b) => [b.key, b]));
  if (byKey.size !== bindings.length) throw invalid();
  const credits = new Map<string, { from: string; to: string; name: string }>();
  for (const d of decisions) {
    const r = reviews.get(d.pin);
    if (!r || r.version !== d.stamp || r.target !== d.from || !["linked", "new"].includes(r.status))
      throw invalid();
    const b = byKey.get(r.source.key);
    if (
      !b ||
      b.target !== d.from ||
      !same(b.handles, r.source.handles) ||
      !same(b.names, r.source.names) ||
      b.targetName !== profile(d.from, d.fromPin)
    )
      throw invalid();
    const name = profile(d.to, d.toPin);
    // Reversal always resolves through the original ledger. Never chain
    // one repair through another, even when the two targets coincide.
    if (d.decision === "apply") credits.set(b.key, { from: d.from, to: d.to, name });
  }
  return { credits, profiles: [...heads.values()] };
}

function checked(packet: string, name: string, hash: string) {
  const bytes = readFileSync(join(packet, name));
  if (digest(bytes) !== hash) throw invalid();
  return JSON.parse(bytes.toString("utf8"));
}

// Save only the profile witnesses needed to replay a frozen private run.
// Site outputs, policy.sqlite and review/bindings.json are left untouched.
export function sealCredits(packet: string, source: string, pin: string, heads: Iterable<Head>) {
  const bytes = readFileSync(join(source, decisionFile));
  if (digest(bytes) !== pin) throw invalid();
  const data = JSON.parse(bytes.toString("utf8"));
  const resolved = digest(readFileSync(join(packet, "resolved.json")));
  const bindings = digest(readFileSync(join(packet, "bindings.json")));
  const result = authorCredits(
    data,
    checked(packet, "resolved.json", resolved),
    checked(packet, "bindings.json", bindings),
    heads,
  );
  const save = (name: string, value: unknown) => {
    const text = JSON.stringify(value);
    writeFileSync(join(packet, name), text, { flag: "wx", mode: 0o600 });
    return digest(text);
  };
  writeFileSync(join(packet, decisionFile), bytes, { flag: "wx", mode: 0o600 });
  return { resolved, bindings, decisions: pin, profiles: save(profilesFile, result.profiles) };
}

export function packetCredits(path: string, bindings: Binding[], manifest?: any): Credits | undefined {
  const packet = dirname(path),
    file = join(packet, "../manifest.json");
  const build = manifest ?? (existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined);
  const proof = build?.sourceCredits;
  if (!proof) {
    if (
      build?.inputs?.[decisionFile] ||
      existsSync(join(packet, decisionFile)) ||
      existsSync(join(packet, profilesFile))
    )
      throw invalid();
    return;
  }
  if (
    !build.inputs?.[decisionFile] ||
    proof.decisions !== build.inputs[decisionFile] ||
    proof.bindings !== build.bindings ||
    !same(bindings, checked(packet, "bindings.json", proof.bindings))
  )
    throw invalid();
  return authorCredits(
    checked(packet, decisionFile, proof.decisions),
    checked(packet, "resolved.json", proof.resolved),
    bindings,
    checked(packet, profilesFile, proof.profiles),
  ).credits;
}

// Replay must run with the original actor. Changing sender would transfer
// edit rights and change Task involvement. Add display-only credit after
// simulation, before serializing or validating the new Communications.
export class CommentCredits {
  private credits = new Map<string, { sender: string; author: string }>();
  record(id: string, sender: string | undefined, author: string | undefined) {
    if (sender === author || !author) return;
    if (!id || !sender || this.credits.has(id)) throw invalid();
    this.credits.set(id, { sender, author });
  }
  get size() {
    return this.credits.size;
  }
  apply(resources: any[]) {
    if (!this.size) return;
    const seen = new Set<string>();
    for (const r of resources) {
      if (r.resourceType !== "Communication") continue;
      const credit = this.credits.get(r.id);
      if (!credit) continue;
      if (
        seen.has(r.id) ||
        r.sender?.reference !== "Practitioner/" + credit.sender ||
        r.extension?.some((e: any) => e.url === CREDITED_AUTHOR)
      )
        throw invalid();
      seen.add(r.id);
      (r.extension ??= []).push({
        url: CREDITED_AUTHOR,
        valueReference: { reference: "Practitioner/" + credit.author },
      });
    }
    if (seen.size !== this.size) throw invalid();
  }
}
