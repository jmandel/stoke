import { content } from "../src/port/contentPolicy";
import { publicSpaces } from "./public-spaces";
// Only these two isolated Compose projects can be seeded.
export const rehearsal = process.env.STOKE_REHEARSAL === "1";
export const demoBase = rehearsal
  ? "http://127.0.0.1:8197/fhir"
  : "http://127.0.0.1:8196/fhir";
export const demoSpaces =
  process.env.STOKE_SPACES === "public"
    ? publicSpaces(
        (process.env.STOKE_EXPORTS ||
          process.env.HOME + "/hobby/fhir-community-search/exports") +
          "/community.db"
      )
    : content.confluence.demoSpaces;
