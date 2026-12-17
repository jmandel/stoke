// Stream an already filtered public release into PostgreSQL CSV. Publication
// eligibility must be established upstream, including for historical versions.
// Write to a temporary file and only COPY it if the whole conversion succeeds.
import { parseResource, serializeResource, validateResource } from "../src/engine/wire";
import { indexedValues } from "../src/engine/search/text";
import { SYS_ISSUE_KEY } from "../src/model";

const older = process.argv.includes("--older");
const decoder = new TextDecoder("utf-8", { fatal: true });
const output = Bun.stdout.writer({ highWaterMark: 1024 * 1024 });
let pending = "", total = 0, normalized = 0;

// Legacy Jira prose sometimes represents a line break with VT or STX.
// Only normalize prose fields. Leave identifiers, URLs and codes untouched.
function normalizeText(node: any) {
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === "string" && ["contentString", "text", "valueMarkdown", "valueString"].includes(key)) {
      node[key] = value.replace(/[\u0002\u000b]/g, "\n");
    } else if (typeof value === "object") {
      normalizeText(value);
    }
  }
}

function emit(line: string) {
  if (!line.trim()) return;
  total++;
  const r = parseResource(line);
  const key = r.resourceType + "/" + r.id;
  // A source-approved issue can have a Draft workflow state. Editing
  // drafts such as unpublished wiki pages remain outside this export.
  const issue = r.resourceType === "Task" &&
    r.identifier?.some((id: any) => id.system === SYS_ISSUE_KEY && id.value);
  if (
    !r.id || !/^[A-Z][a-zA-Z]+\/[A-Za-z0-9.-]{1,64}$/.test(key) ||
    !/^[1-9]\d*$/.test(r.meta?.versionId) || !r.meta?.lastUpdated ||
    r.meta.security?.length || r.securityLabel?.length ||
    (r.status === "draft" && !issue) || ["preliminary", "entered-in-error"].includes(r.status)
  ) throw Error("Invalid public input " + key);
  if (r.resourceType === "PractitionerRole" && !r.id.startsWith("sim-ballot-")) throw Error("Real role");
  if (/T\d\d:\d\d:\d\d(\.\d+)?$/.test(r.meta.lastUpdated)) r.meta.lastUpdated += "Z";
  if (/\\u000[2bB]/.test(line)) {
    normalizeText(r);
    normalized++;
  }
  validateResource(r);
  const terms = older ? [] : indexedValues(r).map(({ code, value, system, occurrence }, ordinal) =>
    ({ ordinal, code, value, system, occurrence })
  );
  // ASCII US and RS cannot occur unescaped in serialized JSON.
  output.write([key, r.meta.versionId, r.meta.lastUpdated, serializeResource(r), JSON.stringify(terms)].join("\x1f") + "\n");
}

for await (const chunk of Bun.stdin.stream()) {
  const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
  pending = lines.pop()!;
  for (const line of lines) emit(line);
  await output.flush();
}
emit(pending + decoder.decode());
await output.end();
console.error({ total, normalized });
