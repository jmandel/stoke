import { useState } from "react";
import type { Coverage } from "../../src/ballot/authority";
import { useData } from "../useData";
import { read, write } from "../api";
import { Link, useWorkspace } from "../workspace";

const path = "Basic/$ballot-seats";
export function OrganizationSeats() {
  const me = useWorkspace((s) => s.me);
  const [rev, refresh] = useState(0);
  const { data, error } = useData(me ? path : "", (s) => read<Coverage>(path, s), String(rev));
  if (!me) return null;
  if (error) return <p role="alert">Unable to check representative assignments.</p>;
  return data?.map((group) => (
    <details key={group.organization} className="org-seats">
      <summary>
        {group.name} · {group.seats.filter((s) => s.member).length} of {group.seats.length} seats assigned
      </summary>
      {group.seats.map((seat, i) => (
        <Seat
          key={seat.id + seat.version}
          group={group}
          seat={seat}
          number={i + 1}
          refresh={() => refresh((n) => n + 1)}
        />
      ))}
    </details>
  ));
}
type Group = Coverage[number];
function Seat({
  group,
  seat,
  number,
  refresh,
}: {
  group: Group;
  seat: Group["seats"][number];
  number: number;
  refresh: () => void;
}) {
  const [value, set] = useState(seat.member ?? "");
  const [pending, busy] = useState(false);
  const [error, fail] = useState("");
  const name = (id: string) => group.candidates.find((c) => c.id === id)?.name || "Unavailable";
  async function save() {
    busy(true);
    fail("");
    try {
      await write("POST", path, {
        resourceType: "Parameters",
        parameter: Object.entries({ seat: seat.id, version: seat.version, member: value }).map(
          ([name, valueString]) => ({ name, valueString }),
        ),
      });
      refresh();
    } catch (e) {
      fail(e instanceof Error ? e.message : "Unable to update the seat.");
    } finally {
      busy(false);
    }
  }
  return (
    <div className="org-seat">
      <label>
        Seat {number}
        <select
          aria-label={"Representative for seat " + number}
          className="input"
          disabled={pending || !!seat.coverage.length}
          value={value}
          onChange={(e) => set(e.target.value)}
        >
          <option value="">Unassigned</option>
          {group.candidates
            .filter((c) => seat.member === c.id || !group.seats.some((s) => s.member === c.id))
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
      </label>
      {seat.coverage.length > 0 && <small>Reserved by active registrations</small>}
      {value !== (seat.member ?? "") && (
        <button className="button" disabled={pending} onClick={save}>
          {value ? "Designate" : "Release seat"}
        </button>
      )}
      {seat.coverage.map((c) => (
        <div key={c.round}>
          <Link to={"/ballots?round=" + c.round}>{c.title}</Link> ·{" "}
          {c.following ? "Following " + name(c.following) : "Independent"} ·{" "}
          {c.returned ? "Returned" : "No return"}
        </div>
      ))}
      {error && <p role="alert">{error}</p>}
    </div>
  );
}
