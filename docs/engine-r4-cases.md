# R4 search observations for R53 and R54

All 74 synthetic cases returned the same recorded observations on Neon R53, local R53 and local R54. The loopback port is normalized. Each line describes a single case, sometimes grouping multiple requests. The status column gives the primary response in the harness. The observed column gives additional statuses where available. Request descriptions are shorthand. See the [review](engine-r4-review.md) for scope, corrections and interpretation.

## CapabilityStatement

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| CAP-01 | `GET /metadata` | 200 | `200, valid, 146 resources, fhirVersion=4.0.1` |
| CAP-02 | `GET /metadata (inspect Task.searchParam[_filter])` | 200 | `type="string", definition=undefined` |
| CAP-03 | `GET /MeasureReport?_include=MeasureReport:measure` | 200 | `advertisedInclude=true, advertisedRevInclude=true, included=[]` |
| CAP-04 | `GET /Task?issue-discovery=interoperability vs GET /metadata` | 200 | `advertised=false, runtimeMatches=[t-1]` |
| CAP-05 | `GET /scoped/fhir/metadata` | 200 | `200, valid, contained=4` |

## Bundle & JSON

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| WIRE-01 | `GET /Task?status=failed` | 200 | `hasEntry=true, entry=[], validateResource=Bundle.entry expected a non-empty array` |
| WIRE-02 | `GET /Task?_count=0` | 200 | `total=4, hasEntry=true, validateResource=Bundle.entry expected a non-empty array` |
| WIRE-03 | `GET /Task?_summary=count` | 200 | `total=4, hasEntry=true, validateResource=Bundle.entry expected a non-empty array` |
| WIRE-04 | `GET /Patient/_history` | 200 | `total=0, hasEntry=true, validateResource=Bundle.entry expected a non-empty array` |
| WIRE-05 | `GET /Task?status=requested` | 200 | `valid=true, type=searchset, total=1, self=self` |

## HTTP & POST _search

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| HTTP-01 | `POST /Task/_search body='status=requested'` | 200 | `ids=[t-1], self=http://127.0.0.1:PORT/engine/fhir/Task?status=requested` |
| HTTP-02 | `POST /Task/_search?status=requested body='priority=stat' CT='application/x-www-form-urlencoded; charset=utf-8'` | 200 | `ids=[t-1]` |
| HTTP-03 | `POST /Task/_search CT='Application/X-WWW-Form-Urlencoded; charset=utf-8'` | 415 | `HTTP 415: Expected form data` |
| HTTP-04 | `POST /Task/_search CT='application/x-www-form-urlencoded ; charset=utf-8'` | 415 | `HTTP 415: Expected form data` |
| HTTP-05 | `POST /Task/_search body=''` | 200 | `total=4, ids=[t-1,t-2,t-3,t-4]` |
| HTTP-06 | `GET /Task?status=requested Accept: application/fhir+xml` | 200 | `HTTP 200, content-type=application/fhir+json` |
| HTTP-07 | `GET /Task?_format=json` | 400 | `HTTP 400: Unsupported search parameter _format` |
| HTTP-08 | `GET /Task?nonexistentParam=foo (default / Prefer: handling=strict / Prefer: handling=lenient)` | 400 | `default=400, strict=400, lenient=400 (Unsupported search parameter nonexistentParam)` |
| HTTP-09 | `GET /Task?status=` | 400 | `HTTP 400: Empty or invalid search parameter` |
| HTTP-10 | `GET /Task/does-not-exist (Engine & ScopedService), POST /Task/t-1, POST /Task/_search text/plain` | 404 | `Engine 404=invalid, Scoped 404=invalid, 405=invalid, 415=invalid` |
| HTTP-11 | `GET /?_id=t-1` | 404 | `HTTP 404: Unknown path` |

## Common Parameters

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| COM-01 | `GET /Task?_id=t-1,t-2 \| _id=t-1&_id=t-2 \| _id:not=t-1,t-2 \| _id:missing=true` | 200 | `OR=[t-1,t-2], AND=[], :not=[t-3,t-4], :missing=[]` |
| COM-02 | `GET /Task?_id=\|t-1 and GET /Task?_id=Task/t-1` | 400 | `_id=\|t-1 -> HTTP 400 (Invalid logical ID); _id=Task/t-1 -> HTTP 400` |
| COM-03 | `GET /Task?_lastUpdated=gt2026-03-15T10:30:00Z` | 200 | `[t-2,t-4]` |
| COM-04 | `_tag, _security, _source, _profile (base & \|1.0)` | 200 | `tag=[t-1], sec=[t-1], src=[t-1], profUnver=[t-1,t-2], profVer=[t-1]` |
| COM-05 | `_text="review notes" \| _text=interoperability OR epsilon \| Binary?_text=hello \| Task?_text:missing=true` | 200 | `phrase=[t-1], OR=[], Binary=400, :missing=400` |
| COM-06 | `GET /Communication?_content=terminology and GET /Task?_content=interoperability` | 400 | `Communication=[c-1], Task=HTTP 400 (Content search supports Communication payloads only)` |

## String

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| STR-01 | `family=smi \| family:exact=Smith \| family:exact=smith \| name:contains=marie` | 200 | `smi=[p-smith], exactSmith=[p-smith], exactsmith=[], marie=[p-smith]` |
| STR-02 | `Practitioner?given=Jose \| Composition?title=Eclair \| Task?summary:contains=cafe` | 200 | `Jose=[], Eclair=[comp-2], cafe=[t-2]` |
| STR-03 | `GET /Practitioner?family=OBrien` | 200 | `[]` |

## Token

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| TOK-01 | `identifier=STK-1 \| sys\|STK-1 \| sys\| \| \|NO-SYSTEM-ID \| \|STK-1 \| active=false` | 200 | `c=[t-1], s\|c=[t-1], s\|=[t-1], \|noSys=[t-2], \|hasSys=[], bool=[p-accent]` |
| TOK-02 | `GET /Practitioner?identifier=NPI-200 (stored: npi-200)` | 200 | `[] (exact case-sensitive)` |

## Escaping

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| ESC-01 | `code=sys\|a\\|b & summary:contains=with comma\\|pipe\$dollar\\slash` | 200 | `tokenEsc=[t-1], strEsc=[t-1]` |

## Token & :missing

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| TOK-03 | `GET /Basic?code:missing=true and GET /Task?resolution:missing=true` | 200 | `Basic=[b-text-only], Task=[t-1,t-2,t-3,t-4]` |
| TOK-04 | `code:text=... \| status:in=... \| identifier:of-type=...` | 400 | `:text=400, :in=400, :of-type=400` |

## Date

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| DATE-01 | `authored-on=2026-03-15T10:00:00Z \| modified=2026-03-15 \| ne \| sa \| eb` | 200 | `tz=[t-1], day=[t-1,t-2], ne=[t-3,t-4], sa=[t-4], eb=[t-3]` |
| DATE-02 | `modified=2026-03-15T10:30Z \| 2026-03-15T10:30 \| 2026-03-15T10:30:00 \| .1234567Z` | 400 | `Thh:mmZ=400, Thh:mm=400, noTZ=400, 7frac=400` |
| DATE-03 | `authored-on=ge2026-06-01 \| gt2026-06-01 \| le2026-01-15` | 200 | `ge=[t-3], gt=[t-3], le=[t-3]` |
| DATE-04 | `GET /Task?modified=ap2026-03-15` | 400 | `HTTP 400: Invalid date comparison` |
| DATE-05 | `GET /Appointment?date=ge2026-05-01T13:00:00Z&date=le2026-05-01T15:00:00Z` | 200 | `[appt-1]` |
| DATE-06 | `authored-on=2026-03-15 \| modified=2026-02-29 \| modified=2024-02-29` | 200 | `eq=[t-1], 2026-02-29=400, 2024-02-29=200` |

## Number

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| NUM-01 | `rank=100 \| rank=100.0 \| rank=1e2 \| rank=gt100.49 \| rank=ne100` | 200 | `100=[t-1,t-2], 100.0=[t-1], 1e2=[t-1,t-2,t-3], gt=[t-3], ne=[t-3]` |
| NUM-02 | `GET /Task?rank=1e999 and GET /Task?rank=1e-999` | 200 | `1e999=HTTP 200, 1e-999=HTTP 200` |

## Reference

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| REF-01 | `owner=Practitioner/p-smith vs owner=<base>/Practitioner/p-smith` | 200 | `relQuery=[t-1,t-4], absQuery=[t-3], verQuery=[t-4], ext=[t-3]` |
| REF-02 | `GET /Task?owner=p-shared-id and GET /Task?owner=p-smith` | 200 | `owner=p-shared-id->[t-2] (matches Device!), owner=p-smith->[t-1,t-4] (missed t-3 local abs URL!)` |
| REF-03 | `owner:Practitioner=p-smith \| owner:Device=p-shared-id \| owner:Practitioner=Practitioner/p-smith \| owner:Task=t-1` | 200 | `Pract=p-smith->[t-1,t-4], Dev=[t-2], Pract=Pract/p-smith->HTTP 400, invalid->HTTP 400` |
| REF-04 | `Basic?subject:identifier=... & Basic?subject:missing=true` | 200 | `:identifier=HTTP 400, subject:missing=true->[b-ident-ref,b-text-only,b-tracker]` |
| REF-05 | `GET /Task?tracker=Basic/b-tracker and GET /Task?space=Group/g-alpha` | 200 | `tracker=[t-1,t-2], space=[t-1,t-2]` |
| REF-06 | `GET /Task?owner:not=Practitioner/p-smith` | 200 | `HTTP 200, ids=[t-2,t-3]` |

## Canonical Reference

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| CAN-01 | `QuestionnaireResponse?questionnaire=... (base & \|1.0)` | 200 | `base=[qr-1], ver=[qr-1]` |
| CAN-02 | `MeasureReport?measure=http://example.org/Measure/m-1 and \|1.0` | 400 | `base=HTTP 200 [], ver=HTTP 400 (Unexpected token system)` |

## URI

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| URI-01 | `Questionnaire?url=... \| url:below=... \| url:above=... \| Composition?from-template:below=.../a` | 400 | `exact=[q-1], url:below=HTTP 400, url:above=HTTP 400, from-template:below(.../a)=[comp-1,comp-2]` |

## Composite

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| COMP-01 | `action-owner-state=Practitioner/p-smith$false vs $true` | 200 | `$false=[comp-1], $true=[]` |

## AND / OR / :not

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| BOOL-01 | `label=alpha&label=beta \| status=requested,draft \| label:not=beta` | 200 | `AND=[t-1], OR=[t-1,t-4], :not=[t-2,t-3,t-4]` |

## Chaining & _has

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| CHAIN-01 | `owner:Practitioner.family=Smith \| part-of.owner:Practitioner.family=Smith \| owner.family=Smith \| owner._id=p-smith \| _has \| nested _has` | 200 | `ch1=[t-1,t-4] (missed local abs ref t-3), ch2=[t-2], ch3(untyped)=[t-1,t-4], ch4=HTTP 400, has1=[t-1,t-2], nestedHas=[t-1]` |

## _include & _revinclude

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| INC-01 | `_include=Task:owner \| :Device \| * \| _revinclude \| :iterate \| dedup` | 200 | `inc1=1/[Practitioner/p-smith], dev=[Device/p-shared-id], wild=[Basic/b-tracker,Group/g-alpha,Practitioner/p-smith], rev=[Communication/c-1,Task/t-2], iter=[Device/p-shared-id,Practitioner/p-smith,Task/t-1], hasDup=false` |
| INC-02 | `GET /Task?_id=t-3&_include=Task:owner` | 200 | `included=[]` |
| INC-03 | `GET /Task?_sort=_id&_count=1&_include=Task:owner -> follow link[next]` | 200 | `pg1=[t-1]+inc[Practitioner/p-smith] total=4; pg2=[t-2]+inc[Device/p-shared-id]` |

## _sort

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| SORT-01 | `_sort=rank \| -rank \| label \| -label` | 200 | `rankAsc=[t-1,t-2,t-3,t-4], rankDesc=[t-3,t-2,t-1,t-4], labelAsc=[t-1,t-2,t-3,t-4], labelDesc=[t-1,t-2,t-3,t-4]` |
| SORT-02 | `Task?_sort=authored-on \| -authored-on & Composition?_sort=title` | 200 | `dateAsc=[t-3,t-2,t-1,t-4], dateDesc=[t-1,t-2,t-3,t-4], titleAsc=[comp-2,comp-1]` |

## Projection Parity

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| PARITY-01 | `5 Task queries with and without _summary=false` | 200 | `5/5 exact matches` |

## _elements

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| ELM-01 | `GET /Composition?_id=comp-1&_elements=title vs _elements=Composition.title` | 200 | `unqualified keys=[resourceType,id,title,meta] valid=Composition missing status \| qualified keys=[resourceType,id,status,type,date,author,title,meta] valid=OK` |
| ELM-02 | `GET /Observation?_id=obs-1&_elements=value vs _elements=Observation.value` | 200 | `unqualified has valueQuantity=false keys=[resourceType,id,meta] \| qualified has valueQuantity=true` |
| ELM-03 | `GET /Task?_id=t-1&_elements=status&_include=Task:owner` | 200 | `included keys=[resourceType,id,meta,active,identifier,name]` |
| ELM-04 | `GET /Task/t-1?_elements=status \| GET /Task?_elements=id&_elements=status` | 400 | `read=HTTP 400 (Unsupported read parameters), repeated=HTTP 400 (Duplicate search control)` |

## _summary & _total

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| SUM-01 | `_summary=true\|text\|data & _total=none\|estimate` | 400 | `sumTrue=400, sumText=400, sumData=400, totNone.total=4, totEst.total=4` |

## Pagination

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| PAG-01 | `GET /Task?_sort=_id&_count=2 -> follow link[next] \| _cursor=invalidtoken \| _count=1001` | 200 | `pg1=[t-1,t-2], pg2=[t-3,t-4], pg2Links=[self], badCur=410, cntOver=400` |

## _filter (Trial-Use)

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| FLT-01 | `boolean (or/and/not), authored-on po 2026-03-15, summary ew, rank pr false, owner re` | 200 | `bool=[t-1,t-4], po=[t-1,t-2,t-3], ew=[t-2], pr=[t-4], re=[t-1,t-4]` |
| FLT-02 | `Questionnaire?_filter=url eq "..." \| Task?_filter=_profile eq "..." \| _source eq "..."` | 400 | `url=HTTP 400 (Unsupported _filter comparison), _profile=HTTP 400, _source=HTTP 400` |
| FLT-03 | `Task?_filter=authored-on eq 2026-03-15T10:00:00Z (stored: 2026-03-15T12:00:00+02:00)` | 200 | `ids=[]` |
| FLT-04 | `label ne alpha \| not (label eq alpha) \| code eq "...\|a\|b" & "...\|a\\|b" \| repeated _filter` | 400 | `ne=[t-1], not(eq)=[t-3,t-4], pipeRaw=HTTP 400 (Invalid token), pipeEsc=HTTP 400, repeatedFilter=[t-1]` |
| FLT-05 | `_filter=status in ... \| _filter=rank ap 100` | 400 | `in=HTTP 400, ap=HTTP 400` |
| FLT-06 | `Task?_filter=status exact requested and rank within 100 and _has:Communication:part-of[_content match "terminology"]` | 200 | `HTTP 200, ids=[t-1]` |

## Stoke Extensions

| Case | Request | Status | Observed |
| --- | --- | ---: | --- |
| EXT-01 | `Task/$or \| _maxresults=2&_count=2&_total=none \| _stoke-excerpt=true \| POST / batch` | 200 | `$or=[t-1,t-4], boundedHasTotal=false, excerptExt=0, batch=200 (2 entries)` |
