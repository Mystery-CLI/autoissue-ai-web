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
type Pull = { number: number; title: string; body: string | null; html_url: string; state: string };
type ScanWarning = { issueNumber: number; message: string };

const refsIssue = (text: string, n: number) =>
  new RegExp("(?:^|[^\\w])#" + n + "(?:\\b|$)", "i").test(text);

export async function scanRepository(fullName: string, assignedTo: string) {
  const login = assignedTo.trim();
  if (!login) throw new Error("Could not identify the connected GitHub account.");

  const [repo, issues, pulls] = await Promise.all([
    githubFetch<any>("/repos/" + fullName),
    githubFetchAll<Issue>(
      "/repos/" + fullName + "/issues?state=open&assignee=" + encodeURIComponent(login) + "&sort=updated&direction=desc",
    ),
    githubFetchAll<Pull>("/repos/" + fullName + "/pulls?state=all&sort=updated&direction=desc"),
  ]);

  const assignedIssues = issues.filter(
    (issue) =>
      !issue.pull_request &&
      issue.assignees?.some((assignee) => assignee.login.toLowerCase() === login.toLowerCase()),
  );
  const textUnlinked = assignedIssues.filter(
    (issue) => !pulls.some((pr) => refsIssue(pr.title + "\n" + (pr.body || ""), issue.number)),
  );

  const timelineLinked = new Set<number>();
  const scanWarnings: ScanWarning[] = [];

  // Check GitHub cross-reference events too. A PR can be linked without
  // mentioning #N in its title or body. If verification fails, keep the issue
  // out of the automation queue but report exactly which issue needs review.
  for (let i = 0; i < textUnlinked.length; i += 5) {
    const batch = textUnlinked.slice(i, i + 5);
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

  const eligible = textUnlinked.filter(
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
