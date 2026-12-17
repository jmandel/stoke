// Private to isolated rehearsal tests. No real OAuth or persistent sessions.
import { createHmac } from "node:crypto";

const subjects = { admin: 123, filer: 124, reviewer: 125 };
export const testStewardEnvironment = {
  GITHUB_CLIENT_ID: "synthetic", GITHUB_CLIENT_SECRET: "synthetic",
  STOKE_IDENTITY_BINDINGS: JSON.stringify({ "gh-admin": subjects.admin }),
};

export const testSourceEnvironment = {
  ...testStewardEnvironment,
  STOKE_IDENTITY_BINDINGS: JSON.stringify(Object.fromEntries(
    Object.entries(subjects).map(([key, id]) => ["gh-" + key, id]))),
  STOKE_SOURCE_REPAIRS: "/tmp/source-repairs.json",
};

// Same signed-in person with the current and pre-subject session formats.
export function testStewardCookies(pepper: string, login: keyof typeof subjects = "admin") {
  return [subjects[login], undefined].map(githubId => {
    const value = Buffer.from(JSON.stringify({
      login, practitioner: "gh-" + login, name: "Test steward", githubId, exp: Date.now() + 120000,
    })).toString("base64url");
    return value + "." + createHmac("sha256", pepper).update(value).digest("base64url");
  });
}
