// Start the same reads as the UI so a concurrent visitor joins their in-flight
// work. Nothing is persisted across resets. Startup must not wait for HAPI.
export async function warmWorkspace(
  groups: string,
  directory: () => Promise<string>,
  outline: (id: string) => Promise<string>,
  failed: (kind: string) => void,
) {
  if (groups === "off") return;
  const ids = new Set(
    groups
      .split(",")
      .map((id) => id.trim())
      .filter(Boolean),
  );
  await Promise.all([
    directory().catch(() => failed("people")),
    (async () => {
      for (const id of ids) {
        if (!/^[A-Za-z0-9.-]{1,64}$/.test(id)) {
          failed("invalid Group id");
          continue;
        }
        try {
          await outline(id);
        } catch {
          failed("outline");
        }
      }
    })(),
  ]);
}
