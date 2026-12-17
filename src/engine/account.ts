import type { SQL, TransactionSQL } from "bun";
import { parseResource } from "./wire";

// Only a live, public account can be selected. Historical attribution may
// name an inactive account. Neither path retains a positive identity result.
export async function publicPractitioner(tx: SQL | TransactionSQL, practitioner: string, historical = false) {
  const [person] =
    await tx`select v.body,v.version from resource r join revision v
            on r.key=v.key and r.current_version=v.version
            where r.key=${practitioner} and r.kind='Practitioner' and r.scope='public' and not r.deleted`;
  if (!person || (!historical && parseResource(person.body).active === false)) return;
  return person.version;
}
