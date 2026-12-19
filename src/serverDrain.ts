// Waiting for sockets alone misses handlers whose client disconnected.
// Keep the loopback FHIR worker alive until admitted work has settled.
export function requestDrain() {
  let closing = false;
  let active = 0;
  const idle = Promise.withResolvers<void>();
  function admit<A extends unknown[]>(handle: (...args: A) => Response | Promise<Response>) {
    return async (...args: A): Promise<Response> => {
      if (closing) return restarting();
      active++;
      try {
        return await handle(...args);
      } finally {
        active--;
        if (closing && active === 0) idle.resolve();
      }
    };
  }
  function close() {
    closing = true;
    if (active === 0) idle.resolve();
    return idle.promise;
  }
  return { admit, close, get closing() { return closing; } };
}

export function restarting() {
  return new Response("Stoke is restarting. Try again shortly.", {
    status: 503, headers: { "retry-after": "5", "cache-control": "no-store" }
  });
}

export function onTermination(shutdown: () => Promise<void>) {
  let started = false;
  const trigger = () => {
    if (started) return;
    started = true;
    void shutdown().then(() => {
      console.log("Stoke request drain complete");
      process.exit(0);
    }, () => {
      console.error("Stoke request drain failed");
      process.exit(1);
    });
  };
  process.on("SIGTERM", trigger);
  process.on("SIGINT", trigger);
}
