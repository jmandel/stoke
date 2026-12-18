import type { SQL } from "bun";
import { directoryScope } from "../../community/account";
import { profileDestination } from "../../personLinks";
import { parseResource } from "../wire";

type Actor = { practitioner?: string; method?: string };

// Only participant sessions can read directory contacts. This operation projects
// current FHIR heads without exposing other role scopes or account identifiers.
export function communityReader(db: SQL, principal: (req: Request) => Promise<Actor>,
  origin: string, tailnet: boolean) {
  const host = new URL(origin).host;
  return async (req: Request) => {
    const headers = { "cache-control":"private, no-store", "cross-origin-resource-policy":"same-origin",
      "x-content-type-options":"nosniff", "content-type":"application/fhir+json" };
    const deny = (status:number) => new Response(null, { status, headers });
    if (req.method !== "GET" || req.headers.get("host") !== host || req.headers.get("sec-fetch-site") !== "same-origin" ||
        (tailnet && !req.headers.get("tailscale-user-login"))) return deny(404);
    const actor = await principal(req).catch(() => undefined);
    if (!actor?.practitioner || !["picked","github"].includes(actor.method ?? "")) return deny(403);
    const url = new URL(req.url);
    const profile = url.pathname === "/fhir/Practitioner/$profile";
    const id = url.searchParams.get("id");
    if (profile && (!id || !/^[A-Za-z0-9.-]{1,64}$/.test(id))) return deny(400);
    const key = profile ? "Practitioner/" + id : "";
    const photo = profile && url.searchParams.get("_elements") === "photo";
    try {
      return await db.begin("isolation level repeatable read read only", async tx => {
        const [viewer] = await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
          where r.key=${"Practitioner/" + actor.practitioner} and r.scope='public' and not r.deleted`;
        if (!viewer || parseResource(viewer.body).active === false) return deny(403);
        const rows = !profile
          ? await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
              where r.scope=${directoryScope} and not r.deleted order by r.key`
          : photo
          ? await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
              where r.scope=${directoryScope} and not r.deleted and r.key=${key} order by r.key`
          : await tx`with matched as (
                select ${key}::text collate "C" as key
                union
                select t.key from term t
                where t.scope=${directoryScope}
                  and t.code in ('practitioner','item')
                  and t.folded_digest=md5(lower(${key}))::uuid
                  and t.value=${key}
                  and ((t.code='practitioner' and t.key>='PractitionerRole/' and t.key<'PractitionerRole0')
                    or (t.code='item' and t.key>='List/' and t.key<'List0'))
              )
              select v.body from matched m
              join resource r on r.key=m.key
              join revision v on v.key=r.key and v.version=r.current_version
              where r.scope=${directoryScope} and not r.deleted
                and (r.key=${key} or r.kind='PractitionerRole'
                  or (r.kind='List' and v.body::jsonb#>>'{entry,0,item,reference}'=${key}))
              order by r.key`;
        if (!profile && !rows.length) return deny(503);
        const resources: any[] = rows.map((row: {body:string}) => parseResource(row.body));
        const refs = profile ? [key] : [...new Set(resources.map(r =>
          r.practitioner?.reference ?? r.entry?.[0]?.item?.reference).filter(Boolean))];
        const people = profile
          ? await tx`select v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
              where r.scope='public' and not r.deleted and r.kind='Practitioner' and r.key=${key}`
          : await tx`with target_keys as (
                select unnest(${tx.array(refs)}::text[]) collate "C" as key
                union
                select v.key from revision v
                where v.key>='Practitioner/' and v.key<'Practitioner0' and v.scope='public'
                  and position('https://stoke.exe.xyz/fhir/StructureDefinition/profile-destination' in v.body)>0
              )
              select v.body from target_keys k
              join resource r on r.key=k.key
              join revision v on v.key=r.key and v.version=r.current_version
              where r.scope='public' and not r.deleted and r.kind='Practitioner'
                and (r.key=any(${tx.array(refs)}::text[]) or position(${profileDestination} in v.body)>0)`;
        for (const row of people) {
          const p = parseResource(row.body);
          const redirect = p.extension?.filter((e:any) => e.url===profileDestination);
          resources.push({ resourceType:"Practitioner", id:p.id, name:p.name,
            ...(redirect?.length && {extension:redirect}),
            ...(profile && { photo:p.photo, telecom:p.telecom?.filter((c:any)=>c.system==="url") }) });
        }
        const person = profile && resources.find(r => r.resourceType==="Practitioner" && r.id===id);
        if (profile && !person) return deny(404);
        const result = photo ? (person.photo?.length ? [{resourceType:"Practitioner",id,photo:person.photo}] : [])
          : person && person.extension?.some((e:any)=>e.url===profileDestination)
            ? [{resourceType:"Practitioner",id,extension:person.extension}] : resources;
        return Response.json({resourceType:"Bundle",type:"collection",entry:result.map(resource => ({
          fullUrl: origin + "/fhir/" + resource.resourceType + "/" + resource.id, resource,
        }))},{headers});
      });
    } catch { return deny(503); }
  };
}
