// Test-only Bun preload script for Suite D (ballot-oauth-reimport.test.ts).
// Intercepts ONLY GitHub's OAuth token/user endpoints and forwards them to a local
// loopback mock server configured via STOKE_TEST_GITHUB_MOCK_URL. All other fetches pass through untouched.
const mockBase = process.env.STOKE_TEST_GITHUB_MOCK_URL;
if (mockBase) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: any, init?: RequestInit) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
    if (rawUrl === "https://github.com/login/oauth/access_token") {
      return realFetch(`${mockBase}/login/oauth/access_token`, init);
    }
    if (rawUrl === "https://api.github.com/user") {
      return realFetch(`${mockBase}/user`, init);
    }
    return realFetch(input, init);
  }) as typeof fetch;
}
