import {expect,test} from "bun:test";
import {pageUrl,pageRoute} from "./urls";

test("A page keeps its identity through renames, duplicate titles and space moves",()=>{
  const initial={id:"cf-40743678",title:"FHIR Structured Data Capture Minutes",space:"FHIRI"};
  const moved={...initial,space:"FHIR",title:"SDC Minutes"};
  expect(pageUrl(initial)).toBe("/p/fhir-structured-data-capture-minutes/40743678");
  expect(pageRoute(pageUrl(initial))).toBe(pageRoute(pageUrl(moved)));
  expect(pageRoute(pageUrl({...moved,id:"40743678"}))).toBe("/pages/40743678");
  expect(pageRoute("/pages/cf-40743678")).toBe("/pages/cf-40743678");
});
test("Unicode, punctuation, empty titles and long titles remain one URL segment",()=>{
  for(const title of ["../#? & /", "議事録 — São Paulo", "abc ".repeat(100), ""]){
    const path = pageUrl({id:"doc-5.1",title});
    expect(new URL(path,"https://example.org").pathname).toBe(path);
    expect(pageRoute(path+"/edit")).toBe("/pages/doc-5.1/edit");
  }
  expect(pageRoute("/pages/new")).toBe("/pages/new");
  expect(pageRoute("/p/not-a-command/new")).not.toBe("/pages/new");
});
