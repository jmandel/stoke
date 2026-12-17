import { Link } from "../workspace";
import { useDirectory } from "./useDirectory";
import { Avatar } from "../Avatar";
import { user } from "./query";

export function PersonLink({
  id,
  display,
  avatar = false,
  fallback = "Unknown",
}: {
  id?: string;
  /** Keep the spelling recorded on a historical vote. */
  display?: string;
  avatar?: boolean;
  fallback?: string;
}) {
  const directory = useDirectory();
  if (!id) return <>{display ?? fallback}</>;
  const label = display ?? user(directory, id);
  if (!directory.users.has(id)) return <>{label}</>;
  return (
    <Link className={avatar ? "iq-person" : undefined} to={"/people/" + encodeURIComponent(id)}>
      {avatar && <Avatar id={id} size={21} />}
      {label}
    </Link>
  );
}
