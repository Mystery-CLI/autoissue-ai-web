import { githubFetch, githubFetchAll } from "@/lib/github";

type Issue = { number: number; title: string; body: string | null; html_url: string; labels: { name: string }[]; assignees?: { login: string }[]; created_at: string; updated_at: string; pull_request?: unknown };
type Pull = { number: number; title: string; body: string | null; html_url: string; state: string };
const refsIssue = (text: string, n: number) => new RegExp(`(?:^|[^\\w])#${n}(?:\\b|$)`, "i").test(text);
export async function scanRepository(fullName: string, assignedTo?: string) {
  const [repo, issues, pulls] = await Promise.all([
    githubFetch<any>(`/repos/${fullName}`),
    githubFetchAll<Issue>(`/repos/${fullName}/issues?state=open&sort=updated&direction=desc`),
    githubFetchAll<Pull>(`/repos/${fullName}/pulls?state=all&sort=updated&direction=desc`),
  ]);
  const issueOnly = issues.filter((i) => !i.pull_request && (!assignedTo || i.assignees?.some((assignee) => assignee.login.toLowerCase() === assignedTo.toLowerCase())));
  const eligible = issueOnly.filter((issue) => !pulls.some((pr) => refsIssue(`${pr.title}\n${pr.body || ""}`, issue.number)));
  return { repository: fullName, description: repo.description, defaultBranch: repo.default_branch, totalOpenIssues: issueOnly.length, alreadyHasPr: issueOnly.length - eligible.length, eligibleIssues: eligible.map((i) => ({ number: i.number, title: i.title, body: i.body, url: i.html_url, labels: i.labels.map((l) => l.name), updatedAt: i.updated_at })) };
}
