import { githubFetch, githubFetchAll } from "@/lib/github";

type Issue = {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  labels: { name: string }[];
  assignees?: { login: string }[];
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
};
type ScanWarning = { issueNumber: number; message: string };

export async function scanRepository(fullName: string, assignedTo: string) {
  const login = assignedTo.trim();
  if (!login) throw new Error("Could not identify the connected GitHub account.");

  const [repo, issues] = await Promise.all([
    githubFetch<any>("/repos/" + fullName),
    githubFetchAll<Issue>(
      "/repos/" + fullName + "/issues?state=open&assignee=" + encodeURIComponent(login) + "&sort=updated&direction=desc",
    ),
  ]);

  const assignedIssues = issues.filter(
    (issue) =>
      !issue.pull_request &&
      issue.assignees?.some((assignee) => assignee.login.toLowerCase() === login.toLowerCase()),
  );
  const timelineLinked = new Set<number>();
  const scanWarnings: ScanWarning[] = [];

  // Use GitHub issue timeline cross-reference events as the source of truth.
  // A bare "#123" in an unrelated PR body (for example dependency release notes)
  // is not proof that the PR is linked to this issue. If verification fails,
  // keep the issue out of the automation queue and report it for review.
  for (let i = 0; i < assignedIssues.length; i += 5) {
    const batch = assignedIssues.slice(i, i + 5);
    const checks = await Promise.all(
      batch.map(async (issue) => {
        try {
          const events = await githubFetchAll<any>(
            "/repos/" + fullName + "/issues/" + issue.number + "/timeline",
          );
          return {
            number: issue.number,
            linked: events.some(
              (event) => event.event === "cross-referenced" && Boolean(event.source?.issue?.pull_request),
            ),
          };
        } catch (error) {
          const detail = error instanceof Error ? error.message : "GitHub timeline request failed.";
          return { number: issue.number, linked: false, warning: detail };
        }
      }),
    );

    for (const check of checks) {
      if (check.linked) timelineLinked.add(check.number);
      if (check.warning) {
        scanWarnings.push({
          issueNumber: check.number,
          message:
            "Could not verify linked pull requests for issue #" +
            check.number +
            ": " +
            check.warning +
            ". This issue was not offered for fixing.",
        });
      }
    }
  }

  const eligible = assignedIssues.filter(
    (issue) => !timelineLinked.has(issue.number) && !scanWarnings.some((warning) => warning.issueNumber === issue.number),
  );
  const eligibleNumbers = new Set(eligible.map((issue) => issue.number));
  const warningNumbers = new Set(scanWarnings.map((warning) => warning.issueNumber));
  const assignedIssueDetails = assignedIssues.map((issue) => ({
    number: issue.number,
    title: issue.title,
    body: issue.body,
    url: issue.html_url,
    labels: issue.labels.map((label) => label.name),
    updatedAt: issue.updated_at,
    status: eligibleNumbers.has(issue.number)
      ? "eligible" as const
      : warningNumbers.has(issue.number)
        ? "needs_review" as const
        : "already_has_pr" as const,
  }));

  return {
    repository: fullName,
    description: repo.description,
    defaultBranch: repo.default_branch,
    totalOpenIssues: assignedIssues.length,
    alreadyHasPr: assignedIssues.length - eligible.length - scanWarnings.length,
    scanWarnings,
    assignedIssues: assignedIssueDetails,
    eligibleIssues: assignedIssueDetails.filter((issue) => issue.status === "eligible"),
  };
}
