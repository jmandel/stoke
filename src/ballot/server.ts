// POST Task/$ballot. Eligibility and aggregate updates are decided here, never by the browser.
// The definition is the serialization point. Every accepted command changes it under If-Match,
// including a second vote by a different voter and a close racing an individual vote.
import { CS_TRANSITION, EXT, issueToTask, taskTrackerId, type Issue } from "../model";
import { canonicalOf, type QuestionnaireResponse } from "../forms/model";
import { checkResponse, normalizedItems } from "../workflow/engine";
import type { WfPrincipal } from "../workflow/server";
import {
  actions, BALLOT, ballotFields, ballotForm, ballotTracker, ballotWorkflow, baseChoices, CHAIR,
  eligible, focusOf, inWindow, loadBallot, makeDefinition, MEMBERS, newRecord, overall, person,
  resolved, voteChoices, type Command, type Round,
} from "./model";

export function ballotProtected(resource: any): boolean {
  if (!resource) return false;
  switch (resource.resourceType) {
    case "Task": return taskTrackerId(resource) === BALLOT;
    case "Basic": return [BALLOT, ballotWorkflow.id, ballotFields.id].includes(resource.id);
    case "Questionnaire": return resource.id === ballotForm.id || resource.url === ballotForm.url;
    case "QuestionnaireResponse": return resource.questionnaire?.split("|")[0] === ballotForm.url;
    default: return false;
  }
}

interface Dependencies {
  read(path: string): Promise<any>;
  deny(status: number, message: string): Error;
  send(writes: any[], principal: WfPrincipal): Promise<Response>;
}
type Deny = Dependencies["deny"];

function record(write: Issue, c: Command, actor: string, feedback: Issue | undefined, deny: Deny) {
  const task = issueToTask(write, ballotTracker);
  const ctx = { user: { resourceType: "Practitioner", id: actor }, issue: task };
  const values = { action: c.action, choice: c.choice, feedback: feedback?.key, reason: c.reason };
  const qr: QuestionnaireResponse = {
    resourceType: "QuestionnaireResponse", status: "completed", questionnaire: canonicalOf(ballotForm),
    subject: { reference: "Task/"+write.id },
    extension: [{ url: EXT.transitionRecord, extension: [
      { url: "workflow", valueReference: { reference: "Basic/"+ballotWorkflow.id } },
      { url: "code", valueCode: c.action },
      ...(write.versionId ? [{ url: "from", valueCode: write.raw.businessStatus.coding[0].code }] : []),
      { url: "to", valueCode: write.status },
    ] }],
    item: Object.entries(values).flatMap(([linkId, valueString]) => valueString ? [{linkId, answer:[{valueString}]}] : []),
  };
  const result = checkResponse(ballotForm, qr, ctx);
  if (result.errors.length) throw deny(422, result.errors.map(e => e.message).join("; "));
  qr.item = normalizedItems(ballotForm, result.state, ctx);
  const fullUrl = "urn:uuid:"+crypto.randomUUID();
  return [
    { ballot:true, method:"PUT", type:"Task", id:write.id, resource:task,
      ...(write.versionId ? { ifMatch: 'W/"'+write.versionId+'"' } : { creating:true }),
      transition: { coding: { system:CS_TRANSITION, code:c.action, display:actions[c.action] }, text:actions[c.action]+" · "+person(actor), also:fullUrl } },
    { ballot:true, method:"POST", type:"QuestionnaireResponse", resource:qr, fullUrl, recording:true },
  ];
}

// Changes only the request's freshly loaded objects. No side effects before send().
export function planBallot(round: Round, cmd: Command, actor: string, deny: Deny, date = new Date()) {
  const { def, submissions, votes, feedback } = round;
  const c = cmd;
  if (!c || typeof c.action !== "string" || !Object.hasOwn(actions, c.action)) throw deny(400, "Unknown ballot action");
  if (c.round !== def.id || !c.version || c.version !== def.versionId) throw deny(409,"The ballot changed. Review the updated round and retry.");
  const individual = ["register","vote","position","withdraw"].includes(c.action);
  if (individual ? !MEMBERS.some(m => m.id === actor) : actor !== CHAIR)
    throw deny(403,individual ? "This account has no voting entitlement." : "Only the local coordinator can advance the round.");
  const targeted = c.action === "vote" || c.action === "withdraw";
  const issue = feedback.find(f => f.id === c.feedback);
  if (targeted && !issue) throw deny(422, "Choose feedback within this ballot.");
  if (targeted && (!c.feedbackVersion || c.feedbackVersion !== issue?.versionId)) throw deny(409, "Feedback changed. Review the new version first.");
  if (!targeted && c.feedback != null) throw deny(422, "Unexpected feedback reference");
  if (c.action !== "withdraw" && c.reason != null) throw deny(422,"Unexpected reason");
  if (!["vote","position"].includes(c.action) && c.choice != null) throw deny(422,"Unexpected position");
  const before = def.status;
  const check = (phase: string) => {
    if (before !== phase) throw deny(409, "This action is unavailable in the current ballot period.");
  };
  const now = date.toISOString();
  const number = Number(def.fields.round[0]);
  const affected = new Set<Issue>([def]);
  const sub = round.submission(actor);
  switch (c.action) {
    case "start":
      check("dormant");
      def.status = "registration";
      def.fields.started = [now];
      break;
    case "register": {
      check("registration");
      if (sub) throw deny(409,"This member is already registered.");
      const s = newRecord("sub-"+number+"-"+actor, "submission", person(actor)+" · Round "+number,
        "pending", def.space, number, actor, now);
      s.parent = def.id;
      submissions.push(s);
      affected.add(s);
      break;
    }
    case "open":
      check("registration");
      def.status = "open";
      def.fields.opened = [now];
      def.fields.deadline = [new Date(date.getTime() + 7*86400000).toISOString()];
      break;
    case "position":
    case "vote":
    case "withdraw": {
      if (!sub) throw deny(403,"Registration is required to participate.");
      if (c.action !== "withdraw" && !inWindow(def,date.getTime())) throw deny(409,"Voting is not open.");
      if (c.action === "position") {
        if (!c.choice || !baseChoices.includes(c.choice)) throw deny(422,"Choose an overall position.");
        sub.fields.explicit = [c.choice];
      } else if (issue) {
        let vote = round.vote(actor, issue.id);
        if (c.action === "withdraw") {
          check("closed");
          if (vote?.status !== "negative" || vote.fields.atclose?.[0] !== "negative" || !resolved(issue))
            throw deny(409,"Withdrawal requires an outstanding negative and a work group disposition.");
          if (typeof c.reason !== "string" || !c.reason.trim() || c.reason.length>2000) throw deny(422,"Give a withdrawal reason (up to 2,000 characters).");
          vote.status = "withdrawn";
          vote.fields.reason = [c.reason.trim()];
          vote.resolved = now;
          vote.raw = { ...vote.raw, output:[{ type:{text:"Disposition reviewed"},valueReference:{reference:"Task/"+issue.id+"/_history/"+issue.versionId} }] };
        } else {
          if (!eligible(issue)) throw deny(422,"Feedback is outside the eligible specification, state or issue type.");
          if (!c.choice || !voteChoices.includes(c.choice)) throw deny(422,"Choose a comment vote.");
          if (c.choice === "unvoted" && (!vote || vote.status === "unvoted")) throw deny(409,"No active vote to remove.");
          if (!vote) {
            vote = newRecord("vote-"+number+"-"+actor+"-"+issue.id, "vote", person(actor)+" · "+issue.key,
              c.choice, def.space, number, actor, now);
            vote.parent = sub.id;
            vote.raw = {focus:{reference:"Task/"+issue.id}};
            vote.fields.feedback = [issue.key];
            vote.links = [{type:"relates to",target:issue.id}];
            votes.push(vote);
          }
          vote.status = c.choice;
        }
        affected.add(vote);
      }
      sub.status = overall(sub.fields.explicit?.[0],round.positions(actor).map(v=>v.status));
      // Do not turn a prior negative into an affirmative merely because it was withdrawn.
      if (c.action === "withdraw" && !round.positions(actor).some(v=>v.status==="negative")) sub.status = "withdrawn";
      affected.add(sub);
      break;
    }
    case "close":
      check("open");
      def.status = "closed";
      def.fields.closed = [now];
      for (const rec of [...submissions, ...votes]) {
        rec.fields.atclose = [rec.status];
        affected.add(rec);
      }
      for (const vote of votes) {
        const f = feedback.find(i => i.id===focusOf(vote));
        if (!f) throw deny(409,"Missing feedback. Cannot produce a complete close record.");
        vote.fields.original = [f.key+" · v"+f.versionId+" · "+f.summary+"\n\n"+f.description];
      }
      break;
    case "finalize":
      check("closed");
      def.status = "final";
      def.fields.locked = [now];
      def.resolved = now;
      for (const vote of votes) {
        const f = feedback.find(i => i.id===focusOf(vote))!;
        if (vote.status !== "unvoted" && !resolved(f)) throw deny(409,"Resolve all cited feedback before locking the round.");
        vote.fields.atlock = [[f.key+" · v"+f.versionId, f.status, f.resolution, f.fields.resolutiondescription?.[0]].filter(Boolean).join(" · ")];
        affected.add(vote);
      }
      break;
    case "next":
      check("final");
      affected.add(makeDefinition(number+1,def.space,now));
      break;
  }
  def.fields.total = [String(1+submissions.length+votes.length)];
  def.fields.eventid = [crypto.randomUUID()];
  return Array.from(affected).flatMap(i=>record(i,c,actor,issue,deny));
}

export function ballotServer(d: Dependencies) {
  return {
    async act(body: Command, principal: WfPrincipal) {
      if (process.env.STOKE_DEMO !== "1") throw d.deny(403,"The local ballot exercise is disabled.");
      if (!principal.practitioner || principal.method !== "picked" || principal.agent)
        throw d.deny(403,"Choose a local exercise account. Agent credentials cannot cast votes.");
      let round: Round;
      try { round = await loadBallot(d.read); } catch (e) { throw d.deny(409,(e as Error).message); }
      return d.send(planBallot(round,body,principal.practitioner,d.deny),principal);
    },
  };
}
