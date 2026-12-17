// Shared offline profile builder. No account writes. Bindings are reviewed
// source keys, never name search results or authorization evidence.
import { projectRoles } from "./community-roles";
import { profileLink } from "../src/personLinks";
import {
  listingLabel,
  capacityNames,
  capacitySystem,
  membershipBasis,
} from "../src/profileMembership";
import type { ReportedMembership } from "../src/profileMembership";
import { Database } from "bun:sqlite";
import { sameRosterName } from "../src/port/reconciliation";
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve, dirname, join, sep } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import assert from "node:assert/strict";

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
function endDate(term: string) {
  const [month, year] = term.replace(/^Term ends /i, "").split(" ");
  const index = months.indexOf(month);
  assert(index >= 0 && /^\d{4}$/.test(year), "Review changed term format");
  return year + "-" + String(index + 1).padStart(2, "0");
}
const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
const write = (file: string, data: unknown) =>
  writeFileSync(file, JSON.stringify(data), { flag: "wx", mode: 0o600 });

type Binding = {
  name: string;
  id: string;
  accountName?: string;
  links?: string[];
  memberships?: ReportedMembership[];
};
type Appointment = {
  display: string;
  role: string;
  unit: string;
  path: string;
  term: string;
};
type Board = {
  name: string;
  role: string;
  photo: string;
  term?: string;
  group: string;
  source: string;
};

type Chair = { unit: string; sourceId: string; affiliation?: string };
export function makeProfile(
  binding: Binding,
  offices: Appointment[],
  board?: Board,
  chairs: Chair[] = [],
  listings: { issuer: string; label?: string }[] = []
) {
  const { name, id, links = [] } = binding;
  assert(/^[a-zA-Z0-9.-]{1,64}$/.test(id) && name && !name.includes("@"));
  assert(board || offices.length || listings.length);
  const person = "urn:uuid:" + randomUUID();
  const practitioner = {
    resourceType: "Practitioner",
    id,
    name: [{ text: name }],
    ...(board && { photo: [{ contentType: "image/png", data: board.photo }] }),
    ...(links.length && {
      telecom: links.map((value) => {
        assert(
          profileLink(value) || /^https:\/\/blog\.hl7\.org\/[\w-]+$/.test(value)
        );
        return { system: "url", value };
      }),
    }),
  };
  function appointment(
    unit: string,
    role: string,
    term: string | undefined,
    source: string
  ) {
    assert(![unit, role].some((t) => !t || t.includes("@")));
    assert(/^https:\/\/www\.hl7\.org\/[a-zA-Z0-9_./-]+\.cfm$/.test(source));
    return {
      fullUrl: "urn:uuid:" + randomUUID(),
      resource: {
        resourceType: "PractitionerRole",
        meta: { source },
        practitioner: { reference: person },
        organization: { display: unit },
        code: [{ text: role }],
        ...(term && { period: { end: endDate(term) } }),
      },
    };
  }
  const entry: unknown[] = [{ fullUrl: person, resource: practitioner }];
  if (board) {
    assert(
      board.name === name || board.name.startsWith(name + " "),
      "Review changed board name"
    );
    const unit = board.group.startsWith("Non-Voting")
      ? "Board of Directors · Non-voting"
      : "Board of Directors";
    entry.push(
      appointment(
        unit,
        board.role === "Appointed" ? "Appointed director" : board.role,
        board.term,
        board.source
      )
    );
  }
  for (const { path, role, unit, term } of offices) {
    assert(
      /^\/Special\/committees\/[\w-]+\/(?:[\w-]+\.cfm)?$/i.test(path),
      "Review committee path"
    );
    entry.push(
      appointment(
        unit,
        role,
        term,
        "https://www.hl7.org" + path.replace(/[^/]*$/, "leadership.cfm")
      )
    );
  }
  for (const chair of chairs) {
    assert(
      offices.some(
        (o) =>
          o.unit === chair.unit &&
          ["Co-Chair", "Interim Co-Chair"].includes(o.role)
      ),
      "Co-chair roster changed. Refresh the committee directory before publishing."
    );
  }
  for (const org of new Set(chairs.map((c) => c.affiliation))) {
    if (org)
      entry.push(
        appointment(
          org,
          "Affiliation",
          undefined,
          "https://www.hl7.org/about/hl7cochairs.cfm"
        )
      );
  }
  // The directory combines several kinds of membership. Only an explicit
  // declaration supplies a capacity. No lookup by company string.
  function add(resource: unknown) {
    const fullUrl = "urn:uuid:" + randomUUID();
    entry.push({ fullUrl, resource });
    return { reference: fullUrl };
  }
  function dates(period?: { start?: string; end?: string }) {
    if (!period) return {};
    const { start, end } = period;
    for (const day of [start, end])
      if (day !== undefined) {
        assert(
          /^\d{4}-\d{2}-\d{2}$/.test(day) &&
            Number.isFinite(Date.parse(day)) &&
            new Date(day).toISOString().slice(0, 10) === day,
          "Expected a calendar date"
        );
      }
    assert(
      (start || end) && !(start && end && start > end),
      "Review membership dates"
    );
    return { period: { start, end } };
  }
  for (const membership of binding.memberships ?? []) {
    const { issuer, period } = membership;
    assert(issuer?.trim() && !issuer.includes("@"));
    const shared = {
      practitioner: { reference: person },
      meta: { tag: [{ system: capacitySystem, code: "self-reported" }] },
    };
    if ("individual" in membership) {
      assert(membership.individual === true && !("organization" in membership));
      add({
        resourceType: "PractitionerRole",
        ...shared,
        organization: { display: issuer },
        ...dates(period),
        code: [
          {
            coding: [{ system: capacitySystem, code: "individual" }],
            text: capacityNames.individual,
          },
        ],
      });
      continue;
    }
    const { organization, roles } = membership;
    assert(
      organization?.trim() && !organization.includes("@") && roles?.length
    );
    const org = add({ resourceType: "Organization", name: organization });
    const basis = add({
      resourceType: "OrganizationAffiliation",
      meta: shared.meta,
      organization: { display: issuer },
      participatingOrganization: org,
      code: [{ text: "Member organization" }],
      ...dates(period),
    });
    for (const role of roles) {
      assert(
        ["representative", "key-contact", "voting-representative"].includes(
          role.kind
        )
      );
      assert(
        !(
          period?.end &&
          role.period?.start &&
          period.end < role.period.start
        ) &&
          !(
            period?.start &&
            role.period?.end &&
            period.start > role.period.end
          ),
        "No overlapping membership period"
      );
      add({
        resourceType: "PractitionerRole",
        ...shared,
        organization: org,
        ...dates(role.period),
        code: [
          {
            coding: [{ system: capacitySystem, code: role.kind }],
            text: capacityNames[role.kind],
          },
        ],
        extension: [{ url: membershipBasis, valueReference: basis }],
      });
    }
  }
  for (const { issuer, label } of listings) {
    assert(issuer && !issuer.includes("@") && !label?.includes("@"));
    add({
      resourceType: "List",
      mode: "snapshot",
      status: "current",
      title: "Membership directory",
      source: { display: issuer },
      entry: [
        {
          item: { reference: person },
          ...(label && {
            extension: [{ url: listingLabel, valueString: label }],
          }),
        },
      ],
    });
  }
  return { resourceType: "Bundle", type: "collection", entry };
}

// The preview uses contact IDs within one snapshot. Require a unique,
// unchanged directory record before projecting a reviewed person into it.
export function withDirectoryBindings(
  db: Database,
  leaders: Record<string, Binding>,
  rows: { key: string; names: string[]; target: string; targetName: string }[]
) {
  const result = new Map(Object.entries(leaders));
  const check = db.query<
    { affiliate_code: string; given_name: string; family_name: string },
    [string]
  >(
    "select affiliate_code,given_name,family_name from directory_entries where kind='Person' and source_id=?"
  );
  for (const row of rows) {
    const [system, contact] = JSON.parse(row.key);
    if (!system.startsWith("hl7.org/directory/")) continue;
    const matches = check.all(contact);
    assert(
      matches.length === 1 &&
        system === "hl7.org/directory/" + matches[0].affiliate_code,
      "Ambiguous or changed directory source"
    );
    const name = [matches[0].given_name, matches[0].family_name]
      .filter(Boolean)
      .join(" ")
      .trim();
    assert(
      name && row.names.length === 1 && row.names[0] === name,
      "Directory name changed"
    );
    const prior = result.get(contact);
    if (prior) assert(prior.id === row.target, "Conflicting profile binding");
    else
      result.set(contact, {
        id: row.target,
        name,
        accountName: row.targetName,
      });
  }
  // The preview joins appointments and portraits by local contact ID. A
  // separately reviewed board or office key may veto this join, never create it.
  for (const { key, target } of rows) {
    const [system, contact] = JSON.parse(key);
    if (system !== "hl7.org/board" && system !== "hl7.org/leadership") continue;
    const profile = result.get(contact);
    if (profile) assert(profile.id === target, "Conflicting profile binding for reviewed office");
  }
  return Object.fromEntries(result);
}

export function buildProfiles(
  dbFile: string,
  boardDir: string,
  review: string,
  directory: string,
  approved?: string,
  memberships?: ReadonlyMap<string, ReportedMembership[]>
) {
  const manifest = read(join(boardDir, "observations.json"));
  const chairs: Chair[] = read(join(boardDir, "chairs.json")).chairs;
  const { entry } = read(join(boardDir, "leaders.fhir.json"));
  const leaders: Record<string, Binding> = read(review);
  assert(
    memberships ||
      Object.values(leaders).every(({ memberships }) =>
        memberships === undefined || (Array.isArray(memberships) && !memberships.length)
      ),
    "Review declarations.json before projecting private membership facts"
  );
  const accounts = new Map<string, string>(read(directory).map((u: any) => [u.id, u.name]));
  const db = new Database(dbFile, { readonly: true });
  try {
    const bindings = withDirectoryBindings(
      db,
      leaders,
      approved ? read(approved) : []
    );
    const roles =
      db.query(`select display,role,name unit,path,term_end term from directory_roles
      join directory_units on unit_path=path where contact_id=? order by role,unit`);
    const listings = db.query(
      "select affiliate_name issuer, organization_label label from directory_entries where kind='Person' and source_id=? order by position"
    );
    const seen = new Set<string>();
    const index = [];
    const profiles = new Map<string, ReturnType<typeof makeProfile>>();
    const shared = new Map<string, ReturnType<typeof makeProfile>>();
    for (const source of manifest.sources)
      assert(
        Object.hasOwn(bindings, source.sourceId),
        "Review new board member"
      );
    for (const chair of chairs)
      assert(Object.hasOwn(bindings, chair.sourceId), "Review new co-chair");
    for (const [contact, binding] of Object.entries(bindings)) {
      const { id, name, accountName } = binding;
      assert(!seen.has(id), "Duplicate profile binding");
      seen.add(id);
      if (accountName)
        assert(
          sameRosterName(accounts.get(id) ?? "", accountName),
          "Account changed, review binding"
        );
      else
        assert(
          id.startsWith("leader-") && !accounts.has(id),
          "Review unlinked profile"
        );
      const offices = roles.all(contact) as Appointment[];
      const source = manifest.sources.find((r: any) => r.sourceId === contact);
      let board: Board | undefined;
      if (source) {
        const person = entry.find(
          (e: any) => e.fullUrl === source.fullUrl
        ).resource;
        const office = entry.find(
          (e: any) => e.fullUrl === source.observation
        ).resource;
        assert(office.practitioner.reference === source.fullUrl);
        const photo = person.photo[0].data;
        assert.equal(
          createHash("sha256")
            .update(Buffer.from(photo, "base64"))
            .digest("hex"),
          source.sha256
        );
        board = {
          name: person.name[0].text,
          role: office.code[0].text,
          photo,
          source: manifest.source,
          group: source.group,
          term: source.term,
        };
      } else if (Object.hasOwn(leaders, contact) || offices.length) {
        assert(
          offices.some(
            (o) => sameRosterName(o.display, name) || o.display.startsWith(name + " ")
          ),
          "Review changed office holder"
        );
      }
      const roster = chairs.filter((c) => c.sourceId === contact);
      const rows = listings.all(contact) as {
        issuer: string;
        label?: string;
      }[];
      // Publish only the reviewed display fields. A personal declaration of
      // representation or voting capacity stays in the private projection.
      const common = makeProfile(
        { id, name, links: binding.links },
        offices,
        board,
        roster,
        rows
      );
      shared.set(id, common);
      const claims = memberships?.get(id);
      const bundle = claims?.length
        ? makeProfile({ id, name, links: binding.links, memberships: claims }, offices, board, roster, rows)
        : common;
      const first = (bundle.entry[1] as any).resource;
      index.push({
        contact,
        id,
        name,
        ...(board && {
          board: {
            unit: first.organization.display,
            role: first.code[0].text,
            term: source.term?.replace(/^Term ends /i, "") ?? "",
          },
        }),
      });
      profiles.set(id, bundle);
    }
    for (const id of memberships?.keys() ?? [])
      assert(profiles.has(id), "Review missing profile for declared membership holder");
    return { index, profiles, shared };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  process.umask(0o077);
  const [, , dbFile, boardDir, review, directory, output, approved, declarations] =
    process.argv;
  assert(
    output,
    "Supply community.db, board snapshot directory, bindings.json, workspace users JSON and a new private destination"
  );
  const parent = realpathSync(dirname(resolve(output)));
  const repo = realpathSync(resolve(import.meta.dir, ".."));
  assert(parent !== repo && !parent.startsWith(repo + sep));
  let memberships;
  if (declarations !== undefined) {
    assert(
      approved && resolve(approved) === resolve(dirname(approved), "bindings.json"),
      "Supply the reviewed packet bindings.json"
    );
    memberships = projectRoles(dbFile, directory, dirname(approved), undefined, declarations).result.memberships;
  }
  const { index, profiles } = buildProfiles(
    dbFile,
    boardDir,
    review,
    directory,
    approved,
    memberships
  );
  mkdirSync(output, { mode: 0o700 });
  for (const [id, bundle] of profiles)
    write(join(output, id + ".json"), bundle);
  write(join(output, "_index.json"), index);
  console.log(
    profiles.size,
    "profiles,",
    index.filter((p) => p.board).length,
    "board members"
  );
}
