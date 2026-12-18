// Apply at the import boundary so the narrative, stored fields and version
// history agree. Applies only to new builds of the public demonstration.
import { publicText } from "../src/port/sitePolicy";
export { publicText };
export const publicReplacer =
  process.env.STOKE_SPACES === "public"
    ? (_key: string, value: unknown) =>
        typeof value === "string" ? publicText(value) : value
    : undefined;
