// Private import only. A Jira account key identifies an account, not necessarily
// a distinct human. Keep the legacy username namespace separate from real keys.
import { approvedJiraComment } from "./jiraCommentPolicy";
export const jiraAccountSystem = "jira.hl7.org/account";
export const jiraHandleSystem = "jira.hl7.org";
export class JiraAccounts {
  private keys = new Map<string, string | null>();

  observe(issue: any) {
    const add = (u: any) => {
      if (!u?.name || !u.key) return;
      const handle = u.name.toLowerCase();
      const old = this.keys.get(handle);
      this.keys.set(handle, old === undefined || old === u.key ? u.key : null);
    };
    add(issue.fields.reporter);
    add(issue.fields.assignee);
    add(issue.fields.creator);
    for (const c of issue.fields.comment?.comments ?? []) add(c.author);
    for (const h of issue.changelog?.histories ?? []) add(h.author);
  }

  identity(username: string): [string, string] {
    const handle = username.toLowerCase();
    const key = this.keys.get(handle);
    if (key === null) throw Error("Ambiguous Jira username across account keys. Review the source export.");
    return key ? [jiraAccountSystem, key] : [jiraHandleSystem, handle];
  }
}

// For a reviewed mirror, the current raw revision must independently prove
// the specific comment's key. A username observed on another issue is not
// enough. Keep the witness out of exported Jira and FHIR data.
export class JiraCommentAccounts extends JiraAccounts {
  private keysByComment = new WeakMap<object,string | null>();
  observeSelected(doc:any, raw:any) {
    const comments = raw.fields?.comment;
    for (const [i,c] of (doc.comments ?? []).entries()) {
      const evidence = comments?.comments?.[i];
      const key = comments?.startAt === 0 && comments.total === doc.comments.length &&
        comments.comments?.length === comments.total && evidence?.id && (!evidence.visibility || approvedJiraComment(doc.key, evidence)) &&
        evidence.created === c.created_at && evidence.body === c.body &&
        evidence.author?.name === c.author?.username && evidence.author?.displayName === c.author?.name &&
        typeof evidence.author?.key === "string" && evidence.author.key.trim() ? evidence.author.key : null;
      const prior = this.keysByComment.get(c);
      this.keysByComment.set(c, prior === undefined || prior === key ? key : null);
    }
  }
  commentKey(comment:object) {
    return this.keysByComment.get(comment) ?? undefined;
  }
}
