import assert from "node:assert/strict";

export const origin = "http://127.0.0.1:18009", base = origin + "/fhir";

// Run only in the isolated release-test container. The public origin used
// for FHIR references can differ from the local worker's transport address.
export async function servePackage(
  site: { url: string; objects: string; build: string },
  probe?: (terminate: () => Promise<number>) => Promise<void>,
  options: { previous?: boolean; publicOrigin?: string; secret?: string; countViews?: boolean; testSteward?: boolean | "sourceReview" } = {}
) {
  const { build } = site;
  const tests = options.testSteward && await import("./engine-test-identity");
  const fixture = tests && (options.testSteward === "sourceReview" ? tests.testSourceEnvironment : tests.testStewardEnvironment);
  const child = Bun.spawn([process.execPath, "--no-env-file", "scripts/engine-demo.ts"], {
    cwd: options.previous ? "/previous" : "/app", stdout: "ignore", stderr: "pipe",
    env: {
      ...fixture,
      PATH: process.env.PATH, HOME: "/tmp", NODE_ENV: "production",
      STOKE_DEMO: "1", STOKE_KEEP_DRAFT_HISTORY: "1", STOKE_DEMO_BIND: "127.0.0.1",
      STOKE_ENGINE_REHEARSAL: site.url, STOKE_PUBLIC_PROJECTIONS: "1", STOKE_ENGINE_MIXED: "1",
      STOKE_BINARY_SWEEP: "off", STOKE_BUILD_ID: build.slice(0,16),
      ...(options.previous && { STOKE_ENGINE_OBJECTS: site.objects }),
      ...(options.countViews && {STOKE_COUNT_VIEWS:"1",STOKE_ANALYTICS_DIR:"/tmp/counts"}),
      PORT: new URL(origin).port, PUBLIC_URL: options.publicOrigin ?? origin, SESSION_SECRET: options.secret ?? crypto.randomUUID(),
    },
  });
  const diagnostics = new Response(child.stderr).text();
  try {
    for (let i=0; i<150; i++) {
      if (child.exitCode !== null) {
        const log = await diagnostics;
        if (probe) throw Error("Preview exited: " + log.slice(-1500));
        assert.notEqual(child.exitCode, 0);
        assert.match(log, /Search index generation mismatch|upgrade-fold-string.sql/);
        return;
      }
      const res = await fetch(origin + "/auth/me", {signal: AbortSignal.timeout(1000)}).catch(() => null);
      if (res?.ok) {
        assert(probe, "A mismatched worker accepted traffic");
        const directory = await fetch(base + "/Practitioner/$directory");
        assert.equal(directory.status, 200);
        assert.equal(directory.headers.get("x-stoke-build"), build.slice(0,16));
        assert.equal(directory.headers.get("x-stoke-engine"), "native-postgres");
        await probe(() => {
          child.kill("SIGTERM");
          return child.exited;
        });
        return;
      }
      await Bun.sleep(100);
    }
    throw Error("Preview did not become ready");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited;
    await diagnostics;
  }
}
