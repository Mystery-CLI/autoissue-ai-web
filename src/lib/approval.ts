import { SignJWT, jwtVerify } from "jose";
import { env } from "@/lib/env";

const key = () => new TextEncoder().encode(env("SESSION_SECRET"));

export async function createIssueApproval(githubId: number, repository: string, issueNumber: number) {
  return new SignJWT({ purpose: "autoissue-issue-approval", githubId, repository, issueNumber })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("30m")
    .sign(key());
}

export async function verifyIssueApproval(token: string, githubId: number, repository: string, issueNumber: number) {
  const { payload } = await jwtVerify(token, key());
  return payload.purpose === "autoissue-issue-approval"
    && payload.githubId === githubId
    && payload.repository === repository
    && payload.issueNumber === issueNumber;
}
