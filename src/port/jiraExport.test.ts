import {Database} from "bun:sqlite";
import {test,expect} from "bun:test";
import {jiraSelection} from "./jiraExport";

function source(restricted=false){
 const db=new Database(":memory:");
 db.run("create table issues(key text,data text)");
 if(restricted)db.run("create table restricted(key text); insert into restricted values('A-1'),('A-9');");
 for(const key of ["A-1","A-2","A-3"]){
 const security=restricted&&key==="A-2"?{fields:{security:""},security_level:"internal"}:{};
 db.run("insert into issues values(?,?)",[key,JSON.stringify({key,...security})]);
 }
 return db;
}
test("a restriction in either export wins in either order, even with no matching issue row",()=>{
 for(const order of [[true,false],[false,true]]){
 const selection=jiraSelection();
 for(const x of order){const db=source(x);selection.include(db);db.close()}
 expect([...selection.byKey.keys()]).toEqual(["A-3"]);
 expect([...selection.excluded].sort()).toEqual(["A-1","A-2","A-9"]);
 }
});
test("malformed key pairs halt before planning",()=>{
 const db=source();
 db.run("update issues set key='B-4' where key='A-1'");
 expect(()=>jiraSelection().include(db)).toThrow(/different key/);
 db.close();
});
