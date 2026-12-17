// Minimal shell for the offline Community browser test. Navigation, search,
// state, network reads and the two screens use the actual client.
import { createRoot } from "react-dom/client";
import { Directory } from "../client/Directory";
import { Person } from "../client/Person";
import { read } from "../client/api";
import { useWorkspace } from "../client/workspace";
import { setActingAs } from "../src/fhir";
import type { User } from "../src/model";

const users = await read<User[]>("Practitioner/$directory");
const me = new URLSearchParams(location.search).has("session") ? "" : "viewer";
setActingAs(me);
useWorkspace.setState({ me, users: new Map(users.map((u) => [u.id, u])), loading: false });

function Page() {
  const id = useWorkspace((s) => s.path.split("/")[2]);
  const user = useWorkspace((s) => s.users.get(id));
  return <main>{id ? <Person id={id} user={user} /> : <Directory />}</main>;
}
createRoot(document.querySelector("#app")!).render(<Page />);
