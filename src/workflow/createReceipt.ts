// The immutable Create QuestionnaireResponse doubles as the receipt. No second
// database, expiration window or process-local lock is needed after a restart.
import { createHash } from "node:crypto";
import { EXT, NS, SYS_ISSUE_KEY } from "../model";
import type { WfDeps, WfPrincipal } from "./server";

const system = NS + "/sid/issue-create-digest";
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const sorted = (value: any): any =>
  Array.isArray(value)
    ? value.map(sorted)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, sorted(value[key])]),
        )
      : value;

export function createReceipt(d: WfDeps, p: WfPrincipal, get: (key: string) => any) {
  const request = get("requestId");
  if (request === undefined) return;
  if (!p.practitioner) throw d.deny(401, "Sign in before creating an issue.", "login");
  if (
    p.method === "import" ||
    typeof request !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(request)
  )
    throw d.deny(400, "Use a new random UUID (v4) as requestId for each new issue. Omit it on import.", "invalid");
  const id = "create-" + hash(JSON.stringify([p.practitioner, p.agent?.device, request.toLowerCase()])).slice(0, 56);
  // The form stamps authored on every submit. Its answers, target and source
  // revision must match, including the order of repeating answers.
  const qr = { ...get("questionnaireResponse") };
  delete qr.authored;
  const value = hash(
    JSON.stringify(
      sorted({
        tracker: get("tracker"),
        space: get("space"),
        transition: get("transition"),
        issueType: get("issueType"),
        issue: get("issue"),
        questionnaireResponse: qr,
      }),
    ),
  );
  async function replay() {
    const record = await d.read("QuestionnaireResponse/" + id);
    if (!record) return;
    const ref = record.subject?.reference;
    if (
      record.author?.reference !== "Practitioner/" + p.practitioner ||
      !record.extension?.some((e: any) => e.url === EXT.transitionRecord) ||
      record.identifier?.system !== system ||
      !/^Task\/[A-Za-z0-9.-]{1,64}$/.test(ref)
    )
      throw d.deny(409, "The issue creation receipt could not be verified.", "conflict");
    const task = await d.read(ref);
    const key = task?.identifier?.find((x: any) => x.system === SYS_ISSUE_KEY)?.value;
    if (!key) throw d.deny(409, "This request already created an issue that is now unavailable.", "conflict");
    if (record.identifier.value !== value)
      throw d.deny(
        409,
        "This form already created " + key + ". Open it to review your changes or start a new issue.",
        "conflict",
      );
    return new Response(JSON.stringify(task), {
      status: 200,
      headers: {
        "content-type": "application/fhir+json",
        etag: 'W/"' + task.meta.versionId + '"',
        "cache-control": "no-store",
      },
    });
  }
  return { id, identifier: { system, value }, replay };
}
