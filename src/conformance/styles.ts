export const styles = `
:root{color-scheme:light dark;--ink:#172235;--dim:#566483;--line:#d9dfea;--surface:#f3f6fb;--accent:#3345bf;--paper:#fff}
@media(prefers-color-scheme:dark){:root{--ink:#f2f5ff;--dim:#b3bfd6;--line:#344057;--surface:#212e44;--accent:#a4b6ff;--paper:#151d2b}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.5 system-ui,sans-serif;overflow-wrap:anywhere}
nav,main{width:min(1080px,93%);margin:auto}
header{background:#182135;color:white}
nav{height:58px;display:flex;align-items:center;gap:22px;font-size:14px}
nav a{color:#edf1ff}
nav a:last-child{margin-left:auto}
.brand{font-weight:800;font-size:21px;letter-spacing:-.04em}
.brand svg{height:25px;vertical-align:-5px}
main{padding:38px 0 95px}
h1,h2{letter-spacing:-.035em;line-height:1.14}
h1{font-size:clamp(29px,5vw,42px);margin:6px 0 16px}
h2{font-size:24px;margin:38px 0 12px;scroll-margin-top:18px}
section h2:first-child{margin-top:0}
small{font-size:13px;font-weight:700;color:var(--dim);letter-spacing:.08em}
p{max-width:78ch}
a{font-weight:600;text-decoration:none;color:var(--accent)}
a:hover{text-decoration:underline}
.links{display:flex;gap:6px 22px;flex-wrap:wrap;font-size:14px}
.links a{padding:7px 0}
form{display:grid;grid-template-columns:1fr auto auto auto;gap:9px;padding:16px;margin-top:20px;background:var(--surface);border-radius:10px}
input,select,button{min-width:0;color:var(--ink);background:var(--paper);font:inherit;border:1px solid var(--line);border-radius:6px;padding:0 12px;height:44px}
button{background:#3a4cc1;color:white;padding:0 20px;cursor:pointer;font-weight:600}
.stats{color:var(--dim);font-size:14px;margin:10px 0 30px}
.stats a{margin-left:10px}
.grid{display:grid;grid-template-columns:225px 1fr;gap:45px}
aside{display:grid;align-self:start;position:sticky;top:18px;font-size:14px}
aside a{display:flex;justify-content:space-between;padding:10px 0;border-bottom:1px solid var(--line)}
article{border-bottom:1px solid var(--line);padding:10px 0}
span,article code{font-size:13px;color:var(--dim)}
article span{margin-left:8px}
code{font:14px/1.45 ui-monospace,monospace}
.scroll{overflow:auto;margin:12px 0}
table{width:100%;border-collapse:collapse;font-size:15px}
td,th{text-align:left;vertical-align:top;padding:11px;border-bottom:1px solid var(--line)}
th{background:var(--surface);font-size:13px;overflow-wrap:normal}
td:first-child{width:30%}
td:last-child{min-width:13em}
@media(max-width:760px){
main{padding-top:23px}nav{gap:12px}
form{grid-template-columns:minmax(0,1fr) minmax(0,1fr);padding:9px;gap:7px}
input,button{grid-column:1/-1}
select{padding:0 5px;font-size:14px}
.grid{display:block}
aside{position:static;grid-template-columns:repeat(2,minmax(0,1fr));column-gap:16px;margin:0 0 28px}
aside strong{display:none}
aside a{min-height:44px}
table{min-width:560px}
td,th{padding:7px}
}
`;
