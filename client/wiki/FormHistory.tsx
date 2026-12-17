import { useState } from "react";
import { EXT_PAGE, type Page } from "../../src/wiki/model";
import { dataOn } from "../../src/wiki/structured";
import { pageUrl } from "../../src/wiki/urls";
import { answerText } from "../../src/forms/model";
import { Link } from "../workspace";
import { Redline } from "../Redline";
import { Overlay } from "./Overlay";

export const formSave = (page: Page): string | undefined =>
  page.raw.extension?.find((e: any) => e.url === EXT_PAGE.formSave)?.valueReference?.reference;
const saved = (p: Page) => new Date(p.date!).toLocaleString(undefined, {dateStyle:"medium",timeStyle:"short"});

export function FormHistory({ records }: { records: Page[] }) {
  const [pair, compare] = useState<[Page,Page]>();
  const history = records.filter(formSave);
  if (!history.length) return null;
  const current = records[0];
  return <>
    <strong>Form history</strong>
    <p className="muted">Saved in Confluence before import</p>
    <ol className="form-history">
      {history.map((v,i) => {
        const newer = history[i-1] ?? current;
        return <li key={v.versionId}>
          <Link to={pageUrl(v) + "?version=" + v.versionId}>{saved(v)}</Link>
          <strong>{v.raw.author[0].display}</strong>
          {dataOn(newer.raw) && <button className="button small" onClick={() => compare([v,newer])}>
            {i ? "Compare with next save" : "Compare with current page"}
          </button>}
        </li>;
      })}
    </ol>
    {pair && <Changes older={pair[0]} newer={pair[1]} close={()=>compare(undefined)} />}
  </>;
}

function Changes({ older, newer, close }: {older:Page;newer:Page;close:()=>void}) {
  const before = new Map<string,any>(dataOn(older.raw)!.qr.item.map((i:any)=>[i.linkId,i]));
  const changed = dataOn(newer.raw)!.qr.item.filter((i:any)=>
    JSON.stringify(i.answer ?? []) !== JSON.stringify(before.get(i.linkId)?.answer ?? []));
  const show = (i:any) => (i?.answer ?? []).map(answerText).join("\n");
  return <Overlay heading="Changes to the form" close={close}>
    <p>{saved(older)} → {formSave(newer) ? saved(newer) : "Current page"}</p>
    {!changed.length && <p>No answers changed between these saves.</p>}
    {changed.map((item:any) => {
      const prior = before.get(item.linkId);
      const a = show(prior), b = show(item);
      return <section key={item.linkId}>
        <h3>{item.text}</h3>
        <Redline before={a===b ? JSON.stringify(prior?.answer) : a} after={a===b ? JSON.stringify(item.answer) : b}/>
      </section>;
    })}
  </Overlay>;
}
