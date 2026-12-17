import { involvedOf, taskTrackerId } from "../src/model";

// Never copy response bodies, diagnostics, paths, request IDs or exception
// messages into a trace. Only one exact OperationOutcome has reference meaning.
export class CommentHttpError extends Error {
  readonly reference: boolean;
  constructor(readonly status: number, bytes: Uint8Array) {
    super("Comment HTTP error");
    this.reference = false;
    if (status === 422) {
      try {
        const body = JSON.parse(new TextDecoder().decode(bytes));
        this.reference =
          body.resourceType === "OperationOutcome" &&
          body.issue?.[0]?.diagnostics === "Missing or unavailable reference";
      } catch {
        /* A non-FHIR error is still an HTTP failure. */
      }
    }
  }
}

type Stage = "post" | "readComment" | "readTask";
type Failure = {
  stage: Stage;
  status?: number;
  reason: "reference" | "http" | "timeout" | "transport" | "invalidResponse" | "mismatch";
};
export type CommentMetrics = { postMs: number; overlap: boolean; failures: Failure[] };

function failure(stage: Stage, error: unknown): Failure {
  if (error instanceof CommentHttpError)
    return { stage, status: error.status, reason: error.reference ? "reference" : "http" };
  return {
    stage,
    reason:
      error instanceof Error && error.name === "TimeoutError"
        ? "timeout"
        : error instanceof SyntaxError
        ? "invalidResponse"
        : "transport",
  };
}

// Track actual concurrent submissions, excluding subsequent peer readbacks.
// Overlap on the client is evidence of competing work, not a DB lock sample.
export function commentActions() {
  const active = new Map<string, Set<CommentMetrics>>();
  return async function comment(
    ref: string,
    actor: string,
    message: string,
    submit: (resource: unknown) => Promise<any>,
    read: (key: string) => Promise<any>
  ) {
    const peers = active.get(ref) ?? new Set<CommentMetrics>();
    const metrics: CommentMetrics = { postMs: 0, overlap: peers.size > 0, failures: [] };
    for (const peer of peers) peer.overlap = true;
    peers.add(metrics);
    active.set(ref, peers);
    const start = performance.now();
    let posted;
    try {
      posted = await submit({
        resourceType: "Communication",
        status: "completed",
        partOf: [{ reference: ref }],
        payload: [{ contentString: message }],
      });
    } catch (e) {
      metrics.failures.push(failure("post", e));
      return metrics;
    } finally {
      metrics.postMs = Math.round((performance.now() - start) * 100) / 100;
      peers.delete(metrics);
      if (!peers.size) active.delete(ref);
    }
    if (typeof posted?.id !== "string" || !/^[a-zA-Z0-9.-]{1,64}$/.test(posted.id)) {
      metrics.failures.push({ stage: "post", reason: "invalidResponse" });
      return metrics;
    }
    // Record both reads even if one fails first. Never retry a failed POST.
    const [seen, parent] = await Promise.allSettled([read("Communication/" + posted.id), read(ref)]);
    if (seen.status === "rejected") metrics.failures.push(failure("readComment", seen.reason));
    else if (
      seen.value?.id !== posted.id ||
      seen.value?.partOf?.[0]?.reference !== ref ||
      seen.value?.sender?.reference !== "Practitioner/" + actor ||
      seen.value?.payload?.[0]?.contentString !== message
    )
      metrics.failures.push({ stage: "readComment", reason: "mismatch" });
    if (parent.status === "rejected") metrics.failures.push(failure("readTask", parent.reason));
    else if ("Task/" + parent.value?.id !== ref || !involvedOf(parent.value).includes(actor))
      metrics.failures.push({ stage: "readTask", reason: "mismatch" });
    return metrics;
  };
}

export function commentFixtureProblem(resource: any) {
  if (resource.resourceType === "Practitioner" && resource.active === false) return "inactive";
  if (resource.resourceType === "Task" && !taskTrackerId(resource)) return "missingTracker";
}

// Only on a failed traced preflight. Recheck halves in the same public
// snapshot to locate the first bad sample without revealing its references.
export async function checkCommentDeck(
  keys: string[],
  check: (batch: string[]) => Promise<void>,
  invalidFixture?: (index: number) => never
) {
  const invalid = (e: unknown) =>
    e instanceof Error &&
    (e.message === "Missing or unavailable reference" ||
      e.message === "Missing or unavailable rehearsal resource");
  try {
    await check(keys);
  } catch (e) {
    if (!invalidFixture || !invalid(e)) throw e;
    let low = 0,
      high = keys.length;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      try {
        await check(keys.slice(low, mid));
        low = mid;
      } catch (other) {
        if (!invalid(other)) throw other;
        high = mid;
      }
    }
    invalidFixture(low);
  }
}
