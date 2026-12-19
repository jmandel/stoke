import { useWorkspace } from "../workspace";

export function PersonInput({ value, set }: { value: string; set: (x: string) => void }) {
  const users = useWorkspace((s) => s.users);
  return (
    <>
      <input
        className="input"
        type="search"
        list="iq-directory"
        value={value}
        onChange={(e) => set(e.target.value)}
        placeholder="Unassigned"
      />
      <datalist id="iq-directory">
        {[...users.values()]
          .filter((u) => (u.name + " " + u.login + " " + u.id).toLowerCase().includes(value.toLowerCase()))
          .slice(0, 70)
          .map((u) => (
            <option key={u.id} value={u.id}>
              {u.name}
            </option>
          ))}
      </datalist>
    </>
  );
}
