import { afterAll } from "bun:test";
import { join } from "node:path";

export const contentFixture = join(import.meta.dir, "content-decisions.json");

export function useContentFixture() {
  const previous = process.env.STOKE_CONTENT_DECISIONS;
  process.env.STOKE_CONTENT_DECISIONS = contentFixture;
  afterAll(() => {
    if (previous === undefined) delete process.env.STOKE_CONTENT_DECISIONS;
    else process.env.STOKE_CONTENT_DECISIONS = previous;
  });
}
