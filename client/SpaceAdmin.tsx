import { TrackerRuleAdmin } from "./TrackerRules";
import { useListFilters } from "./useListFilters";
import {AgentButton} from "./Agent";
import {communityTarget} from "./../src/agent/community";
import React, { useState } from "react";
import { ArrowLeft, Globe, LockKeyhole, Plus, Search, Users, X } from "lucide-react";
import type { ManagedSpace, SpaceAccess, SpaceAdministration } from "../src/spaceAdmin";
import { useWorkspace, Link, notify, layer } from "./workspace";
import { request, ApiError } from "./api";
import { useSnapshot } from "./useData";
import { Avatar } from "./Avatar";
import { SpaceMark } from "./SpaceMark";
import { Dialog, DialogCancel } from "./ui/Dialog";
import { PageLoading } from "./PageLoading";

const path = "/api/admin/spaces";
type Group = SpaceAdministration["groups"][number];
type EditorProps = { data: SpaceAdministration; close: () => void; refresh: () => void };
const count = (length: number, one: string, many = one + "s") => length + " " + (length === 1 ? one : many);
const match = (value: string, query: string) => value.toLowerCase().includes(query.trim().toLowerCase());
const versionHeaders = (version: number) => ({ "if-match": 'W/"' + version + '"' });

function SearchField({ label, value, update }: { label: string; value: string; update: (query: string) => void }) {
  return (
    <div className="find-field">
      <Search size={16} />
      <input
        aria-label={label}
        placeholder={label}
        type="search"
        value={value}
        autoComplete="off"
        onChange={(e) => update(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.preventDefault();
        }}
      />
    </div>
  );
}

function Panel({
  heading,
  dirty,
  action,
  save,
  disabled,
  children,
  close,
  refresh,
}: {
  heading: string;
  dirty: boolean;
  action?: string;
  save: () => Promise<string>;
  disabled?: boolean;
  children: React.ReactNode;
  close: () => void;
  refresh: () => void;
}) {
  const me = useWorkspace((s) => s.me);
  const form = React.useRef<HTMLFormElement>(null);
  // Keep Save and any server error above the phone keyboard.
  React.useLayoutEffect(() => {
    const dialog = form.current?.closest("dialog");
    const viewport = window.visualViewport;
    if (!dialog || !viewport) return;
    const resize = () => {
      dialog.style.setProperty("--sa-height", viewport.height + "px");
      dialog.style.setProperty("--sa-top", viewport.offsetTop + "px");
    };
    resize();
    viewport.addEventListener("resize", resize);
    viewport.addEventListener("scroll", resize);
    return () => {
      viewport.removeEventListener("resize", resize);
      viewport.removeEventListener("scroll", resize);
    };
  }, []);
  const [busy, wait] = useState(false);
  const [error, fail] = useState<Error>();
  const conflict = error instanceof ApiError && error.status === 412;
  React.useEffect(() => {
    if (!dirty) return;
    const url = location.href;
    const state = history.state;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    // Intercept Back before the workspace's popstate listener unmounts the editor.
    function navigate(event: PopStateEvent) {
      if (window.confirm("Discard unsaved changes and leave settings?")) return;
      event.stopImmediatePropagation();
      history.pushState(state, "", url);
    }
    window.addEventListener("beforeunload", warn);
    window.addEventListener("popstate", navigate, true);
    return () => {
      window.removeEventListener("beforeunload", warn);
      window.removeEventListener("popstate", navigate, true);
    };
  }, [dirty]);

  function reloadSettings() {
    if (!dirty || window.confirm("Discard unsaved changes and reload settings?")) refresh();
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!action || disabled || busy || conflict) return;
    wait(true);
    fail(undefined);
    try {
      const message = await save();
      if (useWorkspace.getState().me !== me) return;
      // Back can unmount this editor while the write is in flight. Refresh
      // the catalog without clearing the destination's filter in that case.
      if (form.current?.isConnected) refresh();
      else void useWorkspace.getState().reload();
      notify(message);
    } catch (e) {
      fail(e as Error);
    } finally {
      wait(false);
    }
  }
  return (
    <Dialog title={heading} busy={busy} close={close} dirty={dirty} protectBackdrop
      className="folio-pop" bodyClassName="sa-editor">
      <form ref={form} className="sa-editor" onSubmit={submit}>
        <div className="sa-scroll">
          <fieldset disabled={busy || conflict}>{children}</fieldset>
        </div>
        {error && <p role="alert">{error.message}</p>}
        <footer>
          <DialogCancel disabled={busy}>{action ? "Cancel" : "Close"}</DialogCancel>
          {conflict ? (
            <button type="button" className="button primary" onClick={reloadSettings}>
              Reload settings
            </button>
          ) : (
            action && (
              <button type="submit" className="button primary" disabled={busy || disabled}>
                {busy ? "Saving…" : action}
              </button>
            )
          )}
        </footer>
      </form>
    </Dialog>
  );
}

function People({
  people,
  managers,
  onChange,
}: {
  people: string[];
  managers?: string[];
  onChange: (people: string[], managers: string[]) => void;
}) {
  const users = useWorkspace((s) => s.users);
  const me = useWorkspace((s) => s.me);
  const duplicateNames = React.useMemo(() => {
    const known = new Set<string>();
    const duplicate = new Set<string>();
    for (const { name } of users.values()) {
      if (known.has(name)) duplicate.add(name);
      known.add(name);
    }
    return duplicate;
  }, [users]);
  const [query, search] = useState("");
  const [role, select] = useState("reader");
  const everyone = [...(managers ?? []), ...people];
  const results = [];
  if (query.trim())
    for (const user of users.values()) {
      if (match(user.name + " " + user.id + " " + (user.login ?? ""), query) && !everyone.includes(user.id))
        results.push(user);
      if (results.length === 9) break;
    }
  function assign(id: string, role: string) {
    const readers = people.filter((p) => p !== id);
    const admins = (managers ?? []).filter((p) => p !== id);
    if (role === "reader") readers.push(id);
    if (role === "manager") admins.push(id);
    onChange(readers, admins);
    search("");
  }
  return (
    <section className="sa-section">
      <h3>
        {managers ? "People" : "Members"} <small>{everyone.length}</small>
      </h3>
      {managers && (
        <p>Managers can change access. {managers.length === 1 && "Add another before removing the last one."}</p>
      )}
      <div className="sa-line">
        <SearchField label="Find a person" value={query} update={search} />
        {managers && (
          <select aria-label="Add as" value={role} onChange={(e) => select(e.target.value)}>
            <option value="reader">Reader</option>
            <option value="manager">Manager</option>
          </select>
        )}
      </div>
      {query.trim() && (
        <div className="sa-results">
          {results.length ? (
            results.map((user) => (
              <button type="button" key={user.id} onClick={() => assign(user.id, role)}>
                <Avatar user={user} size={26} />
                <span>
                  {user.name}
                  <small>{user.login ? "@" + user.login : user.id}</small>
                </span>
                <Plus />
              </button>
            ))
          ) : (
            <p>No other matching people</p>
          )}
        </div>
      )}
      {everyone.map((id) => {
        const manager = managers?.includes(id);
        const last = manager && managers?.length === 1;
        const user = users.get(id);
        const name = user?.name ?? id;
        const hint = duplicateNames.has(name) ? (user?.login ? "@" + user.login : id) : "";
        const label = hint ? name + " (" + hint + ")" : name;
        return (
          <div className="sa-line sa-person" key={id}>
            <Avatar id={id} size={28} />
            <span>
              {name}
              {id === me && <small> (you)</small>}
              {hint && <small className="sa-id">{hint}</small>}
            </span>
            {managers && (
              <select
                aria-label={"Role for " + label}
                disabled={last}
                value={manager ? "manager" : "reader"}
                onChange={(e) => assign(id, e.target.value)}
              >
                <option value="reader">Reader</option>
                <option value="manager">Manager</option>
              </select>
            )}
            <Remove label={"Remove " + label} disabled={last} remove={() => assign(id, "remove")} />
          </div>
        );
      })}
    </section>
  );
}

function Remove({ label, disabled, remove }: { label: string; disabled?: boolean; remove: () => void }) {
  return (
    <button
      className="icon-button"
      type="button"
      aria-label={label}
      title={label}
      onClick={remove}
      disabled={disabled}
    >
      <X />
    </button>
  );
}

function Audiences({
  policy,
  update,
  data,
}: {
  policy: SpaceAccess;
  update: (p: SpaceAccess) => void;
  data: SpaceAdministration;
}) {
  const [query, search] = useState("");
  const choices = [
    ...data.groups.map((g) => ({ ...g, field: "groups" as const })),
    ...data.chairUnits.map((g) => ({ id: g.id, name: g.name + " co-chairs", field: "chairs" as const })),
  ];
  const enabled = choices.filter(
    (g) =>
      !policy[g.field].includes(g.id) &&
      match(g.name + " " + g.id, query) &&
      (query.trim() || g.field === "groups")
  );
  function toggle(field: "groups" | "chairs", id: string) {
    const set = policy[field];
    update({ ...policy, [field]: set.includes(id) ? set.filter((i) => i !== id) : [...set, id] });
    search("");
  }
  return (
    <>
      <People
        people={policy.people}
        managers={policy.managers}
        onChange={(people, managers) => update({ ...policy, people, managers })}
      />
      <section className="sa-section">
        <h3>Groups</h3>
        <p>Give everyone in a group read access.</p>
        {(["groups", "chairs"] as const).map((field) =>
          policy[field]
            .filter((id) => id !== "*")
            .map((id) => {
              const name =
                choices.find((g) => g.field === field && g.id === id)?.name ??
                (field === "chairs" ? id + " co-chairs" : id);
              return (
                <div className="sa-line sa-person" key={field + id}>
                  <Users />
                  <span>{name}</span>
                  <Remove label={"Remove group " + name} remove={() => toggle(field, id)} />
                </div>
              );
            })
        )}
        <SearchField label="Find groups or co-chairs" value={query} update={search} />
        {(enabled.length > 0 || query.trim()) && (
          <div className="sa-results">
            {enabled.length ? (
              enabled.slice(0, query.trim() ? 12 : 3).map((g) => (
                <button type="button" key={g.field + g.id} onClick={() => toggle(g.field, g.id)}>
                  <Users />
                  <span>
                    {g.name}
                    {"members" in g && g.members && <small> · {count(g.members.length, "member")}</small>}
                  </span>
                  <Plus />
                </button>
              ))
            ) : (
              <p>No other matching groups</p>
            )}
          </div>
        )}
      </section>
      <section className="sa-section">
        <h3>Broader access</h3>

        <label className="sa-check">
          <input
            type="checkbox"
            checked={policy.signedIn}
            onChange={(e) => update({ ...policy, signedIn: e.target.checked })}
          />
          Anyone signed in
        </label>
        <label className="sa-check">
          <input
            type="checkbox"
            checked={policy.members}
            onChange={(e) => update({ ...policy, members: e.target.checked })}
          />
          Verified HL7 members
        </label>
        <label className="sa-check">
          <input type="checkbox" checked={policy.chairs.includes("*")} onChange={() => toggle("chairs", "*")} />
          All current co-chairs
        </label>
      </section>
    </>
  );
}

// Membership order has no effect on access.
function sameMembers(a: string[], b: string[]) {
  const ids = new Set(a);
  return a.length === b.length && b.every((id) => ids.has(id));
}

function SpaceEditor({ item, data, close, refresh }: EditorProps & { item?: ManagedSpace }) {
  const me = useWorkspace((s) => s.me);
  const [name, rename] = useState("");
  const [key, rekey] = useState("");
  const [confirmed, confirm] = useState(false);
  const [restricted, restrict] = useState(item ? !!item.policy : data.restricted);
  const [policy, edit] = useState<SpaceAccess>(() => {
    if (item?.policy) {
      const { version, ...access } = item.policy;
      return access;
    }
    return { people: [], managers: [me], groups: [], chairs: [], members: false, signedIn: false };
  });
  const [initial] = useState({ restricted, policy });
  const dirty = !!name || !!key || restricted !== initial.restricted ||
    policy.members !== initial.policy.members || policy.signedIn !== initial.policy.signedIn ||
    (["people", "managers", "groups", "chairs"] as const).some(
      (field) => !sameMembers(policy[field], initial.policy[field])
    );
  const lock =
    item?.visibilityLock ||
    (!data.restricted
      ? "This server currently supports public spaces only."
      : !data.canCreate
      ? "Only a workspace administrator can change visibility."
      : "");
  const change = !!item && restricted !== !!item.policy;
  const visibility = restricted ? "restricted" : "public";
  const action = !item
    ? "Create space"
    : change
    ? restricted
      ? "Make restricted"
      : "Make public"
    : restricted
    ? "Save access"
    : undefined;
  async function save() {
    const input = { visibility, ...(restricted && { policy }) };
    if (!item) {
      await request("POST", path, { name, key, ...input });
      return "Created " + key;
    }
    await request(
      "PUT",
      path,
      { id: item.id, ...(change ? input : { policy }) },
      versionHeaders(item.policy?.version ?? item.version)
    );
    return "Access updated for " + item.key;
  }
  return (
    <Panel
      heading={!item ? "Create space" : action ? "Manage access" : "View access"}
      dirty={dirty}
      action={action}
      disabled={change && !restricted && !confirmed}
      save={save}
      close={close}
      refresh={refresh}
    >
      {item ? (
        <div className="sa-item">
          <SpaceMark code={item.key} />
          <div>
            <strong>{item.name}</strong>
            <small>{item.key}</small>
          </div>
        </div>
      ) : (
        <div className="sa-name">
          <label>
            Name
            <input
              className="input"
              required
              maxLength={120}
              value={name}
              onChange={(e) => rename(e.target.value)}
            />
          </label>
          <label>
            Space key
            <input
              className="input"
              required
              pattern="[A-Z][A-Z0-9\-]{1,23}"
              maxLength={24}
              placeholder="TEAM"
              value={key}
              onChange={(e) => rekey(e.target.value.toUpperCase())}
            />
          </label>
        </div>
      )}
      <section className="sa-visibility">
        <h3>Who can read this space?</h3>
        <div className="sa-choice" role="group" aria-label="Visibility">
          <button
            type="button"
            disabled={!!lock && restricted}
            aria-pressed={!restricted}
            onClick={() => restrict(false)}
          >
            <Globe /> Public
          </button>
          <button
            type="button"
            disabled={!!lock && !restricted}
            aria-pressed={restricted}
            onClick={() => {
              restrict(true);
              confirm(false);
            }}
          >
            <LockKeyhole /> Restricted
          </button>
        </div>
        <p>
          {restricted
            ? "Only the people and groups below can read this space."
            : "Anyone can read this space and its history, even without signing in."}{" "}
          Tracker permissions are separate.
        </p>
        {lock && <p className="sa-note">{lock}</p>}
        {change && (
          <p className="sa-note">
            {restricted
              ? "Previously downloaded copies will remain available to their recipients."
              : "Making this space public removes the current access restrictions."}
          </p>
        )}
        {change && !restricted && (
          <label className="sa-check">
            <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
            Share this space and its history publicly
          </label>
        )}
      </section>
      {restricted && <Audiences policy={policy} update={edit} data={data} />}
      {restricted && item?.policy?.managers.includes(me) && !policy.managers.includes(me) && (
        <p className="sa-note">Saving removes your manager role.</p>
      )}
    </Panel>
  );
}

function GroupEditor({ item, data, close, refresh }: EditorProps & { item?: Group }) {
  const [name, rename] = useState(item?.name ?? "");
  const [members, set] = useState(item?.members ?? []);
  const affected = data.spaces.filter((s) => item && s.policy?.groups.includes(item.id));
  async function save() {
    if (item) await request("PUT", path + "?group", { name, id: item.id, members }, versionHeaders(item.version!));
    else await request("POST", path + "?group", { name, members });
    return item ? "Group updated" : "Created " + name;
  }
  return (
    <Panel
      heading={item ? "Edit group" : "Create group"}
      dirty={name !== (item?.name ?? "") || !sameMembers(members, item?.members ?? [])}
      action={item ? "Save group" : "Create group"}
      save={save}
      close={close}
      refresh={refresh}
    >
      <label>
        Group name
        <input className="input" maxLength={120} value={name} required onChange={(e) => rename(e.target.value)} />
      </label>
      <p>
        {affected.length
          ? "Membership changes affect access to " + affected.map((s) => s.name).join(", ") + "."
          : "Add this group under Manage access to give its members read access to a restricted space."}
      </p>
      <People people={members} onChange={set} />
    </Panel>
  );
}

function Summary({ space }: { space: ManagedSpace }) {
  const p = space.policy;
  const total = p ? p.managers.length + p.people.length : 0;
  const groups = p ? p.groups.length + p.chairs.filter((id) => id !== "*").length : 0;
  const audience = p
    ? [
        p.signedIn ? "Anyone signed in" : "",
        p.members ? "Verified HL7 members" : "",
        p.chairs.includes("*") ? "All co-chairs" : "",
        p.people.length || groups ? count(total, "person", "people") : "",
        groups ? count(groups, "group") : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  return (
    <div className="sa-summary">
      <span className={p ? "sa-private" : "sa-public"}>
        {p ? (
          <>
            <LockKeyhole /> Restricted
          </>
        ) : (
          <>
            <Globe /> Public
          </>
        )}
      </span>
      {p && <small>{audience || "Managers only"}</small>}
    </div>
  );
}

export default function SpaceAdmin() {
  const me = useWorkspace((s) => s.me);
  const spaces = useWorkspace((s) => s.spaces);
  const [revision, reload] = useState(0);
  const { data, error } = useSnapshot(me ? "manage-spaces/" + revision : "", (signal) =>
    request<SpaceAdministration>("GET", path, undefined, {}, signal)
  );
  const [dialog, show] = useState<{ type: "group"; item?: Group } | { type: "space"; item?: ManagedSpace }>();
  const { text: query, search: filter, params } = useListFilters();
  const groups = params.get("view") === "groups";
  const rules = params.get("view") === "rules";
  const switchTab = (view: string) => filter("", { view, tracker: "", action: "" });
  const close = () => show(undefined);
  const refresh = () => {
    if (!dialog?.item) filter("");
    close();
    reload((n) => n + 1);
    void useWorkspace.getState().reload();
  };
  const tabs = data?.canCreate && data.restricted;
  const groupList = tabs && groups;
  const locked = (space: ManagedSpace) => !space.policy && (!data?.restricted || !!space.visibilityLock);
  const filtered = data?.spaces
    .filter((s) => match(s.name + " " + s.key, query))
    .sort((a, b) => Number(locked(a)) - Number(locked(b)));
  const fixedAt = tabs ? filtered?.findIndex(locked) : -1;
  const filteredGroups = data?.groups.filter((g) => match(g.name, query));
  return (
    <article className="landing narrow sa-admin">
      <Link to="/spaces" className="flex">
        <ArrowLeft size={15} />
        Space directory
      </Link>
      <div className="flex"><h1>{tabs ? "Workspace administration" : "Space administration"}</h1><span className="push"><AgentButton target={communityTarget("administration")} /></span></div>
      {!me ? (
        <button className="button" onClick={() => layer("account")}>
          Choose an account
        </button>
      ) : error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <PageLoading />
      ) : (groups || rules) && !tabs ? (
        <>
          <p role="status">
            {rules ? "Tracker rules are" : "Group management is"} unavailable {data.restricted ? "for this account." : "in this workspace."}
          </p>
          <button className="button" onClick={() => switchTab("")}>
            View spaces
          </button>
        </>
      ) : (
        <>
          {tabs && (
            <div className="tabs">
              <button
                aria-pressed={!groups && !rules}
                onClick={() => switchTab("")}
              >
                Spaces <small>{data.spaces.length}</small>
              </button>
              <button
                aria-pressed={groups}
                onClick={() => switchTab("groups")}
              >
                Groups <small>{data.groups.length}</small>
              </button>
              <button aria-pressed={rules} onClick={() => switchTab("rules")}>Tracker rules</button>
            </div>
          )}
          {rules ? <TrackerRuleAdmin /> : <div className="sa-tools">
            <SearchField label={groupList ? "Filter groups" : "Filter spaces"} value={query} update={filter} />
            {data.canCreate && (
              <button
                className="button primary"
                onClick={() => show(groupList ? { type: "group" } : { type: "space" })}
              >
                <Plus /> {groupList ? "Create group" : "Create space"}
              </button>
            )}
          </div>}
          {rules ? null : groupList ? (
            <>
              <p className="muted">
                Give a group read access under Manage access. Membership changes apply everywhere the group has
                access.
              </p>
              {filteredGroups?.map((g) => (
                <div key={g.id} className="sa-row sa-group">
                  <div className="sa-item">
                    <Users />
                    <div>
                      <strong>{g.name}</strong>
                      <small>{g.members ? count(g.members.length, "member") : "Managed externally"}</small>
                    </div>
                  </div>
                  {g.version && g.members && (
                    <button
                      className="button"
                      aria-label={"Edit members of " + g.name}
                      onClick={() => show({ type: "group", item: g })}
                    >
                      Edit members
                    </button>
                  )}
                </div>
              ))}
              {!filteredGroups?.length && (
                <p className="muted">
                  {query ? "No matching groups" : "Create a group to manage access for several people together."}
                </p>
              )}
            </>
          ) : (
            <>
              {filtered?.map((space, index) => (
                <React.Fragment key={space.id}>
                  {index === fixedAt && <h2 className="sa-fixed">Public spaces with fixed visibility</h2>}
                  <div className="sa-row">
                    <div className="sa-item">
                      <SpaceMark code={space.key} />
                      <div>
                        {spaces.some((s) => s.id === space.id) ? (
                          <Link to={"/s/" + space.key}>{space.name}</Link>
                        ) : (
                          <strong>{space.name}</strong>
                        )}
                        <small>{space.key}</small>
                      </div>
                    </div>
                    <Summary space={space} />
                    <button
                      className="button"
                      aria-label={(locked(space) ? "View access to " : "Manage access to ") + space.name}
                      onClick={() => show({ type: "space", item: space })}
                    >
                      {locked(space) ? "View access" : "Manage access"}
                    </button>
                  </div>
                </React.Fragment>
              ))}
              {!filtered?.length && <p className="muted">No matching spaces</p>}
            </>
          )}
          {dialog?.type === "space" && (
            <SpaceEditor data={data} item={dialog.item} close={close} refresh={refresh} />
          )}
          {dialog?.type === "group" && (
            <GroupEditor data={data} item={dialog.item} close={close} refresh={refresh} />
          )}
        </>
      )}
    </article>
  );
}
