import { SearchError } from "../query";
import { validateResource } from "../wire";

// A host can bind a pinned validator and terminology snapshot to this interface.
// It sees exactly the serialized revision, never mutable command objects.
export type RequiredCheck = {
  validate(body: string, signal: AbortSignal): Promise<unknown>;
  timeoutMs: number;
};

export async function requireValid(check: RequiredCheck, body: string) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let rejected: boolean;
  try {
    if (
      !Number.isSafeInteger(check.timeoutMs) ||
      check.timeoutMs <= 0 ||
      check.timeoutMs > 30000
    )
      throw Error();
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(Error());
        controller.abort();
      }, check.timeoutMs);
    });
    const outcome: any = await Promise.race([
      check.validate(body, controller.signal),
      deadline,
    ]);
    if (outcome?.resourceType !== "OperationOutcome") throw Error();
    validateResource(outcome);
    rejected = outcome.issue.some((i: any) => {
      if (!i.severity || !i.code) throw Error();
      return i.severity === "fatal" || i.severity === "error";
    });
  } catch {
    // The validator may include sensitive diagnostics in errors and outcomes.
    throw new SearchError("Required validation unavailable", 503);
  } finally {
    clearTimeout(timer);
  }
  if (rejected) throw new SearchError("Required validation failed", 422);
}
