import { Link } from "../workspace";
import { useDirectory } from "./useDirectory";
import { Avatar } from "../Avatar";
import { user } from "./query";

export function PersonLink({
  id,
  avatar = false,
  fallback = "Unknown",
}: {
  id?: string;
  avatar?: boolean;
  fallback?: string;
}) {
  const directory = useDirectory();
  if (!id) return <>{fallback}</>;
  if (!directory.users.has(id)) return <>{user(directory, id)}</>;
  return (
    <Link className={avatar ? "iq-person" : undefined} to={"/people/" + encodeURIComponent(id)}>
      {avatar && <Avatar id={id} size={21} />}
      {user(directory, id)}
    </Link>
  );
}
