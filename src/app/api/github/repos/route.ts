import { NextResponse } from "next/server";
import { githubFetchAll } from "@/lib/github";

export const runtime = "nodejs";

type GitHubRepo = {
  id: number;
  full_name: string;
  private: boolean;
  description: string | null;
  default_branch: string;
  html_url: string;
  archived: boolean;
};

export async function GET() {
  try {
    const repositories = await githubFetchAll<GitHubRepo>(
      "/user/repos?visibility=all&affiliation=owner,collaborator,organization&sort=updated"
    );
    return NextResponse.json({
      repositories: repositories
        .filter((repo) => !repo.archived)
        .map(({ full_name, private: isPrivate, description, default_branch, html_url }) => ({
          full_name,
          private: isPrivate,
          description,
          default_branch,
          html_url,
        })),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not load GitHub repositories.";
    const status = message.includes("connect your GitHub") || message.includes("connection could not be loaded") ? 401 : 502;
    return NextResponse.json({ error: message }, { status });
  }
}
