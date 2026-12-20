import { createRoot } from "react-dom/client";
import { useWorkspace } from "./workspace";
import SpaceAdmin from "./SpaceAdmin";
import { WorkInbox } from "./WorkInbox";
import { Redline } from "./Redline";

const root = createRoot(document.getElementById("root")!);
useWorkspace.setState({ me: "anne" });
function compare(version: string) {
  const prefix = (version + "\n").repeat(10);
  root.render(<Redline before={prefix + "old"} after={prefix + "new"} />);
}
compare("first");
window.addEventListener("compare", () => compare("second"));
window.addEventListener("admin", () => root.render(<SpaceAdmin />));
window.addEventListener("inbox", () => {
  useWorkspace.setState({ href: "/inbox", pins: ["issue:A-1"] });
  root.render(<WorkInbox me="anne" />);
});
window.addEventListener("unfollow", () => useWorkspace.setState({ pins: [] }));
