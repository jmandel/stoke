import { prepareForm } from "./form";
import { agentAuth } from "../../agent/server";
import { transaction } from "../commit";
import type { RequiredCheck } from "../validation";
// Mixed-scope reads and decisions for the isolated rehearsal proxy.
import type { SQL, TransactionSQL } from "bun";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  basicToToken,
  isTokenBasic,
  parseScope,
  tokenState,
  TOKEN_PREFIX,
} from "../../agent/model";
import { scopedCapability } from "./definitions";
import { authorityScope, resolveAccess } from "../access";
import type { BinaryFiles } from "../blobs";

import { SearchError } from "../query";
import { Engine } from "../store";
import { transition, FormFailure } from "../transition";
import { parseResource, serializeResource, validateResource } from "../wire";
import { deliverOne } from "../events";
import type { Notice } from "../events";

const headers = {
  "content-type": "application/fhir+json",
  "cache-control": "private, no-store",
};
const denied = () => new SearchError("Credential unavailable", 401);
const unavailable = () => new SearchError("Unavailable", 404);
const format = new RegExp(
  "^Bearer\\s+" + TOKEN_PREFIX + "([A-Za-z0-9-]{1,64})\\.([A-Za-z0-9_-]{43,})$",
  "i"
);

// Keep the Basic ID as a routing handle. Never retain the request or secret
// on a queue. A consumer's actor is the credential ID, not just its owner.
async function session(
  tx: TransactionSQL,
  token: string,
  proof?: Buffer,
  lock = false
) {
  const key = "Basic/" + token;
  const [row] = await tx.unsafe(
    `select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key=$1 and r.scope=$2 and not r.deleted ${
      lock ? "for share of r" : ""
    }`,
    [key, authorityScope]
  );
  if (!row) throw denied();
  const basic = parseResource(row.body);
  if (!isTokenBasic(basic)) throw denied();
  const record = basicToToken(basic);
  const hash = Buffer.from(record.secretHash ?? "");
  if (
    !hash.length ||
    (proof &&
      (proof.length !== hash.length || !timingSafeEqual(proof, hash))) ||
    !Number.isFinite(Date.parse(record.expires)) ||
    tokenState(record) !== "active"
  )
    throw denied();
  const grant = parseScope(record.scope);
  if (grant?.kind !== "issue")
    throw new SearchError("Expected an issue credential", 403);
  const practitioner = "Practitioner/" + record.owner;
  const device = "Device/" + record.device;
  const issue = "Task/" + grant.id;
  const rows =
    await tx`select r.key,r.scope,v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
    where r.key in (${practitioner},${device},${issue}) and (r.scope<>${authorityScope} or r.key=${device}) and not r.deleted`;
  const facts = new Map<string, { body: string; scope: string }>(
    rows.map((r: any) => [r.key, r])
  );
  const scope = facts.get(issue)?.scope;
  if (
    !scope ||
    !facts.has(practitioner) ||
    !facts.has(device) ||
    parseResource(facts.get(device)!.body).status !== "active" ||
    parseResource(facts.get(practitioner)!.body).active === false
  )
    throw denied();
  return {
    principal: {
      actor: key,
      practitioner,
      epoch: record.versionId!,
      delegation: { scope, issue },
    },
    method: "token" as const,
    agent: {
      device: record.device,
      owner: record.owner,
      label: record.label,
      scope: grant,
      token,
    },
  };
}

export async function viewer(tx: TransactionSQL, practitioner?: string) {
  if (!practitioner) return resolveAccess(tx, null);
  const [person] =
    await tx`select v.body,v.version from resource r join revision v
            on r.key=v.key and r.current_version=v.version
            where r.key=${practitioner} and r.kind='Practitioner' and r.scope='public' and not r.deleted`;
  if (!person || parseResource(person.body).active === false) throw denied();
  return resolveAccess(tx, {
    actor: practitioner,
    practitioner,
    epoch: String(person.version),
  });
}

export class ScopedService {
  private reader: Engine;
  constructor(
    private db: SQL,
    readonly base: string,
    private pepper: string,
    files?: BinaryFiles,
    private requiredCheck?: RequiredCheck
  ) {
    if (!pepper) throw Error("Missing token pepper");
    this.reader = new Engine(db, base, files);
  }

  // Reuse the same management API and issuance rules as the public demo.
  // Only this trusted route can read the owner's credential records.
  async manage(req: Request, user: string) {
    const actor = "Practitioner/" + user;
    const read = async (path: string) => {
      const response = await this.handle(
        new Request(this.base + "/" + path),
        actor
      );
      if (response.status === 404) return undefined;
      if (!response.ok)
        throw new SearchError("Cannot load workspace data", response.status);
      return parseResource(await response.text());
    };
    const registry = agentAuth({
      upstream: this.base,
      pepper: this.pepper,
      read,
      practitionerName: async (id) =>
        (await read("Practitioner/" + id))?.name?.[0]?.text ?? id,
      resolveForm: async () => undefined,
      deny: (status, message) => new SearchError(message, status),
      registry: {
        accepts: (scope) => scope.kind === "issue",
        load: async (id) => {
          const [row] = await this
            .db`select v.body from resource r join revision v
            on r.key=v.key and r.current_version=v.version
            where r.key=${
              "Basic/" + id
            } and r.scope=${authorityScope} and not r.deleted`;
          if (!row) return;
          const basic = parseResource(row.body);
          if (isTokenBasic(basic) && basic.author?.reference === actor)
            return basicToToken(basic);
        },
        mine: async (owner) => {
          if (owner !== user) throw denied();
          const rows = await this
            .db`select v.body from resource r join revision v
            on r.key=v.key and r.current_version=v.version
            where r.kind='Basic' and r.scope=${authorityScope} and not r.deleted
            and v.body::jsonb#>>'{author,reference}'=${actor} order by v.recorded desc,r.key`;
          return rows
            .map((r: any) => parseResource(r.body))
            .filter(isTokenBasic)
            .map(basicToToken);
        },
        commit: async (entry) =>
          transaction(
            this.db,
            { actor, scope: authorityScope },
            {
              resourceType: "Bundle",
              type: "transaction",
              entry,
            }
          ),
      },
    });
    return registry.route(req, user);
  }

  // Trusted, per-consumer worker. The registered actor names a non-reusable
  // authority credential, rechecked every time, including crash recovery.
  deliver(id: string, send: (n: Notice) => Promise<void>) {
    return deliverOne(this.db, id, {
      send,
      resolveAccess: async (tx, actor, key) => {
        if (!/^Basic\/[A-Za-z0-9-]{1,64}$/.test(actor)) return null;
        try {
          const { principal } = await session(tx, actor.slice(6));
          const access = await resolveAccess(tx, principal);
          // A single issue subscription never emits unrelated public keys.
          return key === principal.delegation.issue ? access : null;
        } catch (e) {
          if (e instanceof SearchError && [401, 403].includes(e.status))
            return null;
          throw e;
        }
      },
    });
  }

  // The host supplies an authenticated Practitioner reference. A request
  // header alone never establishes identity here. Bearer grants take precedence.
  async handle(request: Request, practitioner?: string): Promise<Response> {
    try {
      const url = new URL(request.url);
      const prefix = new URL(this.base).pathname + "/";
      if (!url.pathname.startsWith(prefix)) throw unavailable();
      const path = url.pathname.slice(prefix.length);
      if (request.method === "GET" && path === "metadata") {
        return Response.json(scopedCapability(), { headers });
      }
      const auth = request.headers.get("authorization");
      const parts = auth === null ? null : format.exec(auth);
      if (auth !== null && !parts) throw denied();
      const proof = parts
        ? Buffer.from(
            createHmac("sha256", this.pepper)
              .update(parts[2])
              .digest("base64url")
          )
        : undefined;
      const taskOp =
        /^(Task\/[A-Za-z0-9.-]{1,64})\/\$(populate|transition|validate-transition)$/.exec(
          path
        );
      const target = taskOp?.[1];
      const action = taskOp?.[2];
      const identify = async (tx: TransactionSQL) => {
        if (!parts)
          return {
            access: await viewer(tx, practitioner),
            person: practitioner,
          };
        const { principal } = await session(tx, parts[1], proof);
        if (principal.delegation.issue !== target) throw unavailable();
        return {
          access: await resolveAccess(tx, principal),
          person: principal.practitioner,
        };
      };
      if (target && action === "populate" && request.method === "GET") {
        if (
          [...url.searchParams.keys()].some(
            (key) =>
              !["transition", "previousOnly"].includes(key) ||
              url.searchParams.getAll(key).length !== 1
          )
        )
          throw new SearchError("Unexpected form parameters");
        return await prepareForm(
          this.db,
          target,
          Object.fromEntries(url.searchParams),
          identify
        );
      }
      if (!target || request.method !== "POST")
        return this.reader.handle(request, async (tx) => {
          if (parts)
            return resolveAccess(
              tx,
              (await session(tx, parts[1], proof)).principal
            );
          return viewer(tx, practitioner);
        });
      if (!parts) throw denied();
      if (
        url.search ||
        !/^application\/(fhir\+)?json(?:;|$)/i.test(
          request.headers.get("content-type") ?? ""
        )
      )
        throw new SearchError("Expected FHIR JSON Parameters", 415);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 1024 * 1024)
        throw new SearchError("Operation too large", 413);
      let input: any;
      try {
        input = parseResource(raw);
        validateResource(input);
      } catch {
        throw new SearchError("Invalid FHIR Parameters");
      }
      if (action === "populate") {
        if (
          input.resourceType !== "Parameters" ||
          input.parameter?.length !== 1 ||
          input.parameter[0].name !== "transition" ||
          !input.parameter[0].valueCode
        )
          throw new SearchError("Expected a transition");
        return await prepareForm(this.db, target, input, identify);
      }
      const authorize = (tx: TransactionSQL) =>
        session(tx, parts[1], proof, true);
      const { agent, principal } = await this.db.begin(async (tx) =>
        session(tx, parts[1], proof)
      );
      if (principal.delegation.issue !== target) throw unavailable();
      if (input.resourceType !== "Parameters" || input.parameter?.length !== 2)
        throw new SearchError("Expected transition and questionnaireResponse");
      const code = input.parameter.find(
        (p: any) => p.name === "transition"
      )?.valueCode;
      const qr = input.parameter.find(
        (p: any) => p.name === "questionnaireResponse"
      )?.resource;
      const ifMatch = request.headers.get("if-match");
      if (!ifMatch) throw new SearchError("Expected If-Match", 428);
      const key = request.headers.get("idempotency-key") ?? crypto.randomUUID();
      if (!key || key.length > 160)
        throw new SearchError("Invalid operation key");
      const result = await transition(
        this.db,
        {
          scope: principal.delegation.scope,
          practitioner: principal.practitioner,
          device: "Device/" + agent.device,
          authenticate: authorize,
          requiredCheck: this.requiredCheck,
        },
        {
          task: target,
          preview: action === "validate-transition",
          key,
          transition: code,
          questionnaireResponse: qr,
          ifMatch,
        }
      );
      if (action === "validate-transition")
        return Response.json(result, { headers });
      const entry = result.entry[0];
      return new Response(serializeResource(entry.resource), {
        headers: {
          ...headers,
          etag: entry.response.etag,
          location: this.base + "/" + entry.response.location,
        },
      });
    } catch (e) {
      if (e instanceof FormFailure)
        return Response.json(e.outcome, { status: e.status, headers });
      const status = e instanceof SearchError ? e.status : 500;
      const code =
        (
          {
            401: "login",
            403: "forbidden",
            404: "not-found",
            409: "conflict",
            412: "conflict",
            422: "business-rule",
            503: "transient",
            500: "exception",
          } as Record<number, string>
        )[status] ?? "invalid";
      return Response.json(
        {
          resourceType: "OperationOutcome",
          issue: [
            {
              severity: "error",
              code,
              diagnostics:
                e instanceof SearchError ? e.message : "Cannot process request",
            },
          ],
        },
        { status, headers }
      );
    }
  }
}
