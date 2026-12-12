import { demoBase } from "./demo-target";
// Only identities independently known for this demo belong here. Never infer
// a GitHub account from the spelling of a Confluence or Jira username.
import { EXT } from "../src/model";
import { sniffImage } from "../src/binary/model";
const base=demoBase+"/";
const headers={accept:"application/fhir+json","content-type":"application/fhir+json"};
for(const [id,login] of [["cf-jmandel","jmandel"]]){
  const result=await fetch(base+"Practitioner/"+id,{headers});
  if(result.status===404)continue;
  if(!result.ok)throw new Error("Profile read failed");
  const p:any=await result.json();
  if(!p.identifier?.some((x:any)=>x.system.endsWith("/username")&&x.value===login))continue;
  if(p.photo?.length)continue;
  const entries:any[]=[];
  if(!p.extension?.some((x:any)=>x.url===EXT.githubLogin)){
    (p.extension??=[]).push({url:EXT.githubLogin,valueString:login});
  }
  try{
    const avatar=await fetch("https://avatars.githubusercontent.com/"+login+"?s=96",{redirect:"error",signal:AbortSignal.timeout(7000)});
    if(avatar.ok){
      const bytes=new Uint8Array(await avatar.arrayBuffer()),contentType=sniffImage(bytes);
      if(contentType&&bytes.byteLength<256000){
        const imageId="picture-"+id;
        entries.push({resource:{resourceType:"Binary",id:imageId,contentType,data:Buffer.from(bytes).toString("base64"),securityContext:{reference:"Practitioner/"+id}},request:{method:"PUT",url:"Binary/"+imageId}});
        p.photo=[{contentType,url:"/fhir/Binary/"+imageId}];
      }
    }
  }catch{console.warn("Profile photo unavailable offline")}
  entries.push({resource:p,request:{method:"PUT",url:"Practitioner/"+id,ifMatch:'W/"'+p.meta.versionId+'"'}});
  const saved=await fetch(base,{method:"POST",headers,body:JSON.stringify({resourceType:"Bundle",type:"transaction",entry:entries})});
  if(!saved.ok)throw new Error("Profile transaction failed "+saved.status);
  console.log("Imported profile",id,entries.length-1,"photos");
}
