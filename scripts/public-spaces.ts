import { Database } from "bun:sqlite";

// Approved global spaces in the December 2026 public release. New spaces require review.
const approved = new Set(
  "ADDC AFCP AHP AP ARB ARD ASD ATT Ant BC BFG BP BPM BRR CBCP CDA CDS CFGEI CGP CGW CH CIC CIMI COD CONF CPF CQIWC CR CSD CSP DPFAH DVP EC EHR EST FA FAST FCP FCPCC FHIR FHIRI FM FMG FOTT GOC GP GRAV HA HAA HAAFCC HAAUCOREWG HAAUEREQWG HAFWG HAGOC HARMZTN HATSC HATXWG HAV2WG HB HBC2C HCADR HCD HCO HCR HD HDH HE HEU HF HFR HG HI HIN HJ HK HL7 HL7E HL7EV HL7GERM HLAT HLN HN HNETH HNZ HP HS HSA HSS HWG IAT IHEJP IMIN IMP INM ISD ITS JIC LHS MH MnM OO OOF OSSD PA PAC PC PE PH PHAR PHWG PIC PLA PMC PMF PS PSS PUB QFA RH RWM S4SN SD SEC SF SGB SOA SOF SVPR TA TPTF TSC TSMG UG USR USRPM V2MG VA VMAH VOC VPCDD2 VPF WGB".split(
    " "
  )
);

// export-port reconstructs empty restriction arrays from this filtered snapshot.
// Refuse unexpected content before writing a single page to the staging store.
export function publicSpaces(path: string) {
  const db = new Database(path, { readonly: true });
  try {
    const keys = (
      db
        .query(
          `SELECT space_key FROM spaces
      WHERE space_type='global' AND space_status='current' AND default_included=1
        AND excluded_reason IS NULL AND upper(space_key) <> 'HL7BM' AND page_count>0
      ORDER BY space_key`
        )
        .all() as { space_key: string }[]
    )
      .map((row) => row.space_key)
      .filter((key) => approved.has(key));
    if (
      !keys.length ||
      keys.some((k) => !/^[a-z0-9-]+$/i.test(k)) ||
      new Set(keys.map((k) => k.toUpperCase())).size !== keys.length
    )
      throw Error("No eligible spaces or conflicting space keys");
    const marks = keys.map(() => "?").join(",");
    for (const [what, sql] of [
      ["page", "SELECT 1 FROM pages p JOIN excluded_pages e ON p.id=e.id"],
      [
        "ancestor",
        "SELECT 1 FROM pages p JOIN json_each(p.ancestors_json) a JOIN excluded_pages e ON e.id=json_extract(a.value,'$.id')",
      ],
      [
        "parent",
        "SELECT 1 FROM pages p LEFT JOIN pages parent ON parent.id=p.parent_id AND parent.space_key=p.space_key AND parent.is_deleted=0 WHERE p.parent_id IS NOT NULL AND parent.id IS NULL",
      ],
      ...["comments", "attachments"].map((table) => [
        table,
        `SELECT 1 FROM ${table} x LEFT JOIN pages p ON p.id=x.page_id AND p.space_key=x.space_key WHERE p.id IS NULL`,
      ]),
    ]) {
      const alias = what === "comments" || what === "attachments" ? "x" : "p";
      if (
        db
          .query(
            sql +
              (sql.includes(" WHERE ") ? " AND " : " WHERE ") +
              alias +
              ".space_key IN (" +
              marks +
              ") LIMIT 1"
          )
          .get(...keys)
      )
        throw Error("Unsafe or incomplete Confluence snapshot: " + what);
    }
    return keys;
  } finally {
    db.close();
  }
}

// Manually reviewed exceptions within otherwise eligible trees. The porter
// applies the same decision to descendants and comments.
export const withheldPages = new Set(["193662902","144976321"]);
