// Match the partial indexes in indexed.sql. Both arms use the same visible
// active terms. The uncommon oversized entries need a heap value recheck.
// fields contains SQL bind markers supplied by the compiler, never user text.
export function taskTerms(fields: string[], joinHits = false) {
  return ["<=", ">"].map(op => `
    select t.key,t.code,t.system,t.value from ${joinHits ? "hits join term t using(key)" : "term t"}
    where t.code in (${fields.join(",")}) and t.key >= 'Task/' and t.key < 'Task0'
      and t.code not in ('_text','_content','summary')
      and octet_length(t.value)+octet_length(coalesce(t.system,''))+
        octet_length(t.scope)+octet_length(t.code)+octet_length(t.key) ${op} 1800`).join(" union all ");
}

// Both ordinary search and the Task listing consult the same authorized presence terms.
export function presentException(alias: string, field: string) {
  return `exists(select from term t where t.key=${alias}.key and t.code='@present' and t.folded_digest=md5(lower(${field}))::uuid and t.value=${field})`;
}

// System-only Coding/Identifier tokens are recorded under code='@system' with
// value=param.code and system=<URI> so they never fabricate a searchable code.
export function systemTokenExists(alias: string, field: string, condition?: string) {
  return `exists(select from term t where t.key=${alias}.key and t.code='@system' and t.folded_digest=md5(lower(${field}))::uuid and t.value=${field}${condition ? ` and (${condition})` : ""})`;
}
