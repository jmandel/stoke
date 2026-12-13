import { expect, test } from "bun:test";
import { importIdentity } from "./importIdentity";
import { jiraToMarkdown } from "./jira";
import { convertStorage } from "./confluence";

const email = "Example.User+test@example.invalid";
test("the public seed keeps ordinary names intact and masks email-derived handles consistently", () => {
  const { masked, label } = importIdentity(true);
  const name = label(email);
  expect(name).toMatch(/^member-[a-f0-9]{24}$/);
  expect(label(email.toUpperCase())).toBe(name);
  expect(label(email.replace("@", "%40"))).toBe(name);
  expect(label("Different@example.invalid")).not.toBe(name);
  expect(label("Someone <" + email + ">")).not.toContain(email);
  expect(masked(email)).toBe(true);
  expect(masked("regular-name")).toBe(false);
  expect(label("A. Author")).toBe("A. Author");
  expect(label("regular-name")).toBe("regular-name");
  expect(jiraToMarkdown("[~" + email + "]", { user: (u) => "jira-" + label(u) })).toBe("@jira-" + name);
  const result = convertStorage(`<ac:link><ri:user ri:username="${email}"/></ac:link>`, {
    user: ({username}) => ({ name: "A. Author", handle: "cf-" + label(username!) })
  });
  expect(result.markdown.trim()).toBe("@cf-" + name);
});
test("private seeds keep their existing identities", () => {
  const { masked, label } = importIdentity(false);
  expect(masked(email)).toBe(false);
  expect(label(email)).toBe(email);
});
