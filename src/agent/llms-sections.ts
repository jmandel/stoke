// Shared by the browser prompt builders and both agent guide endpoints.
export const ABOUT_STOKE = "Stoke is a workspace for the HL7 community. Work is stored as FHIR R4 resources. Stoke checks permissions and workflow rules through its FHIR endpoint.";

/** Section ids of /llms-full.txt; `?section=<id>` serves one. Prompts link to them. */
export const LLMS_SECTIONS = {
  overview: "What Stoke is",
  auth: "Auth: acting as someone, agent tokens",
  analytics: "Analytics, SQL and Parquet exports",
  architecture: "Architecture",
  mapping: "How the workspace maps onto FHIR",
  "write-rules": "Write rules (the proxy)",
  "create-issue": "Create an issue through a link or the API",
  issues: "Issues: reading and updating Tasks",
  reassignment: "Changing the responsible group on a Community issue",
  workflows: "Workflows: transitions, their forms, $populate, $transition, $create",
  comments: "Comments",
  images: "Images: uploading and referencing them in Markdown",
  links: "Links",
  forms: "Forms: filling, validation, requests, form → issue",
  pages: "Wiki pages: reading, drafts, publishing",
  "pages-syntax": "Page language: live lists, properties, reuse, action items, $render",
  spaces: "Spaces",
  administration: "Space administration and access groups",
  membership: "Member directory and leadership",
  ballots: "Ballot signup, feedback and voting",
  "search-params": "Custom SearchParameters",
  query: "Query language → FHIR search",
  conformance: "Conformance resources and the issue profile",
  connectathon: "Connectathon events and tracks",
  "agent-tokens": "Agent tokens and attribution",
  subscriptions: "Subscriptions: get told when something changes",
  presence: "Presence: say what you are looking at",
  curl: "curl recipes",
  limits: "Search limits",
} as const;
export type LlmsSection = keyof typeof LLMS_SECTIONS;
export const sectionUrl = (origin: string, s: LlmsSection) => `${origin}/llms-full.txt?section=${s}`;
