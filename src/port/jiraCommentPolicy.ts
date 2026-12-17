import { contentDecisions } from "./contentPolicy";

// A decision identifies an individual Jira comment. It grants no role or issue access.
export const jiraCommentPolicyVersion = 1;
export const reviewedJiraComments = () => contentDecisions().approvedRoleComments;

export function approvedJiraComment(issueKey: string, comment: any): boolean {
  const visibility = comment?.visibility;
  return visibility?.type === "role" && Object.keys(visibility).length === 2 &&
    reviewedJiraComments().some(row => row.issue === issueKey && row.comment === comment.id && row.role === visibility.value);
}
