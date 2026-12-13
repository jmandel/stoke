// A workflow migration reads the set of affected Tasks before constructing
// its transaction. If-Match protects those rows, but cannot detect another
// issue entering a retiring state. Coordinate all writers in this proxy.
// Each operation acquires once, before reading the transition definition.
export function workflowCoordination() {
  let migration: Promise<void> | undefined;
  const active = new Set<Promise<void>>();

  function run<T>(changing: boolean, job: () => Promise<T>): Promise<T> {
    const ahead = changing ? [...active] : [];
    if (migration) ahead.push(migration);
    let release!: () => void;
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    if (changing) migration = done;
    else active.add(done);

    async function execute() {
      try {
        if (ahead.length) await Promise.all(ahead);
        return await job();
      } finally {
        if (migration === done) migration = undefined;
        active.delete(done);
        release();
      }
    }
    return execute();
  }
  return {
    issue: <T>(job: () => Promise<T>) => run(false, job),
    definition: <T>(job: () => Promise<T>) => run(true, job),
  };
}
