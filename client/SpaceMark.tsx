import {
  type LucideIcon, Wind, Sailboat, Braces, FlaskConical, HandHeart, Split, Waypoints, Dna, Network,
  Shapes, ListChecks, ClipboardCheck, Files, ChartNoAxesCombined, Siren, NotebookTabs, Wrench,
  ReceiptText, HeartPulse, Users, ScanLine, MessagesSquare, CodeXml, RefreshCw, Smartphone, Workflow,
  TestTubes, Contact, Stethoscope, Accessibility, Pill, Globe, ClipboardList, BookOpen, FileText,
  ShieldCheck, Boxes, Tags, SquareStack, Columns2, BookMarked, Layers3, Binary, BadgeCheck, Route,
} from "lucide-react";

// Hand-picked for the subject of each group. Color reinforces the silhouette
// but is never the only cue. Family marks retain their original geometry.
const colors = {
  iris:"#5453ba",pine:"#087873",sea:"#136c94",plum:"#88449b",berry:"#ae3f65",
  copper:"#ae5226",leaf:"#387244",ink:"#53647e",blue:"#345ebb",fire:"#dc481e",
};
type Mark = [keyof typeof colors, LucideIcon | string];
export const spaceMarks:Record<string,Mark>={
  FHIR:["fire","M7 8h19l-4 5H7zm0 7h13l-4 5H7zm0 7h8l-4 4H7z"],
  FHIRI:["iris","M6 13 16 6l10 7v5l-10-7-10 7zm0 8 10-7 10 7v5l-10-7-10 7z"],
  FMG:["pine","M6 10l9-5v10l-9 5zm11 0 9-5v10l-9 5zm-6 12 10-6v6l-10 5z"],
  ANT:["sea",Wind], AP:["blue",Sailboat], ARD:["plum",Braces], ATT:["pine",Route],
  BRR:["leaf",FlaskConical], CBCP:["iris",HandHeart], CDS:["blue",Split], CGP:["pine",Waypoints],
  CGW:["plum",Dna], CIC:["sea",Network], CIMI:["copper",Shapes], CONF:["leaf",ListChecks],
  CDA:["berry",ClipboardCheck], CPF:["berry",Files], CQIWC:["pine",ChartNoAxesCombined],
  EC:["berry",Siren], EHR:["blue",NotebookTabs], EST:["ink",Wrench], FM:["leaf",ReceiptText],
  HCD:["berry",HeartPulse], HSS:["sea",Users], IMIN:["iris",ScanLine], INM:["pine",MessagesSquare],
  ITS:["blue",CodeXml], LHS:["leaf",RefreshCw], MH:["iris",Smartphone], MNM:["plum",Workflow],
  OO:["sea",TestTubes], PA:["ink",Contact], PC:["pine",Stethoscope], PE:["blue",Accessibility],
  PHAR:["leaf",Pill], PHWG:["sea",Globe], PS:["iris",ClipboardList], PUB:["copper",BookOpen],
  SD:["iris",FileText], SEC:["pine",ShieldCheck], SOA:["plum",Boxes], TA:["copper",Tags],
  TSMG:["plum",BadgeCheck], V2MG:["sea",Columns2], VOC:["iris",BookMarked], VPF:["sea",Binary],
  TSC:["ink",SquareStack],
};
export function SpaceMark({code}:{code:string}){
  const [color,Glyph]=spaceMarks[code.toUpperCase()]??["ink",Layers3];
  return <svg className="space-mark" aria-hidden="true" viewBox="0 0 32 32" width="32" height="32">
    <rect width="32" height="32" rx="8" fill={colors[color]}/>
    {typeof Glyph==="string"?<path fill="white" d={Glyph}/>:<Glyph x={5} y={5} size={22} strokeWidth={2.1} color="white"/>}
  </svg>;
}
