import { NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { githubFetch, githubFetchAll } from "@/lib/github";
import { scanRepository } from "@/lib/scan";

export const runtime = "nodejs";
export const maxDuration = 60;

type Repo = { full_name: string; archived: boolean; description: string | null; default_branch: string };

export async function GET() {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 });

    const [user, repositories] = await Promise.all([
      githubFetch<{ login: string }>("/user"),
      githubFetchAll<Repo>("/user/repos?visibility=all&affiliation=owner,collaborator,organization&sort=updated"),
    ]);

    const accessible = repositories.filter((repo) => !repo.archived);
    const results = [];
    // Keep concurrency modest to avoid GitHub API rate limits.
    for (let i = 0; i < accessible.length; i += 4) {
      const group = accessible.slice(i, i + 4);
      const scanned = await Promise.all(group.map(async (repo) => {
        try {
          const scan = await scanRepository(repo.full_name, user.login);
          return scan;
        } catch (error) {
          return {
            repository: repo.full_name,
            description: repo.description,
            defaultBranch: repo.default_branch,
            totalOpenIssues: 0,
            alreadyHasPr: 0,
            eligibleIssues: [],
            scanError: error instanceof Error ? error.message : "Could not scan this repository.",
          };
        }
      }));
      results.push(...scanned);
    }

    const repositoriesWithIssues = results.filter((repo) => repo.eligibleIssues.length > 0 || ("scanWarnings" in repo && repo.scanWarnings.length > 0) || "scanError" in repo);
    return NextResponse.json({
      account: user.login,
      repositoriesScanned: accessible.length,
      repositories: repositoriesWithIssues,
      eligibleIssueCount: repositoriesWithIssues.reduce((sum, repo) => sum + repo.eligibleIssues.length, 0),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not scan your GitHub account.";
    const status = message.includes("connect your GitHub") || message.includes("connection could not be loaded") ? 401 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
