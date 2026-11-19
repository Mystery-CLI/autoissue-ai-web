import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { githubFetch } from "@/lib/github";
import { scanRepository } from "@/lib/scan";

export const runtime = "nodejs";
export const maxDuration = 60;

type SearchIssue = { repository_url: string };
type SearchResponse = { total_count: number; items: SearchIssue[] };

function repositoryFromUrl(repositoryUrl: string): string | null {
  const match = repositoryUrl.match(/\/repos\/([^/]+\/[^/]+)$/);
  return match?.[1] ?? null;
}

export async function GET() {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 });

    const user = await githubFetch<{ login: string }>("/user");
    const repositories = new Set<string>();
    const query = "is:issue is:open assignee:" + user.login;
    let totalCount = 0;

    // GitHub Search finds assigned issues across all repositories the token can access,
    // including public repositories that are not returned by /user/repos.
    for (let page = 1; page <= 10; page++) {
      const search = await githubFetch<SearchResponse>(
        "/search/issues?q=" + encodeURIComponent(query) + "&per_page=100&page=" + page,
      );
      totalCount = search.total_count;
      for (const issue of search.items) {
        const fullName = repositoryFromUrl(issue.repository_url);
        if (fullName) repositories.add(fullName);
      }
      if (search.items.length < 100 || page * 100 >= totalCount) break;
    }

    const repositoryNames = [...repositories];
    const results = [];
    // Keep concurrency modest to avoid GitHub API rate limits.
    for (let i = 0; i < repositoryNames.length; i += 4) {
      const group = repositoryNames.slice(i, i + 4);
      const scanned = await Promise.all(group.map(async (fullName) => {
        try {
          return await scanRepository(fullName, user.login);
        } catch (error) {
          return {
            repository: fullName,
            description: null,
            defaultBranch: "",
            totalOpenIssues: 0,
            alreadyHasPr: 0,
            eligibleIssues: [],
            scanError: error instanceof Error ? error.message : "Could not scan this repository.",
          };
        }
      }));
      results.push(...scanned);
    }

    const repositoriesWithIssues = results.filter(
      (repo) =>
        repo.eligibleIssues.length > 0 ||
        ("assignedIssues" in repo && repo.assignedIssues.length > 0) ||
        ("scanWarnings" in repo && repo.scanWarnings.length > 0) ||
        "scanError" in repo,
    );
    return NextResponse.json({
      account: user.login,
      assignedOpenIssueCount: totalCount,
      repositoriesScanned: repositoryNames.length,
      repositories: repositoriesWithIssues,
      eligibleIssueCount: repositoriesWithIssues.reduce((sum, repo) => sum + repo.eligibleIssues.length, 0),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not scan your GitHub account.";
    const status = message.includes("connect your GitHub") || message.includes("connection could not be loaded") ? 401 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
