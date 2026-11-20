# AutoIssue AI — Hosted GitHub Issue Agent

A polished, Vercel-hosted web app for scanning repositories and creating AI-assisted pull requests in controlled batches. No CLI is required for everyday use.

## User experience

1. Sign in with GitHub.
2. Select **Scan my GitHub account**.
3. AutoIssue scans accessible, non-archived repositories for open issues assigned to the connected GitHub user, excluding issues with an existing pull request reference or GitHub cross-reference event.
4. Review issues grouped by repository, select the ones you want, and choose separate PRs or one combined PR per repository.
5. Explicitly approve the selected issues. AutoIssue rechecks each issue and the source branch before publishing any PR.

The browser does not silently approve work. Each repository batch requires a confirmation. There is no unattended schedule or background autonomous run.

## Safety policy

- Only open GitHub issues are considered; pull requests are excluded.
- Existing PR references and GitHub issue-timeline cross-reference events are checked during scanning and rechecked before publishing.
- Issue state, assignment, lock status, comments, and timeline context are inspected; issues that are no longer open/assigned or have become linked to a PR are skipped.
- Repository guidance files such as `AGENTS.md`, `CONTRIBUTING.md`, and `README.md` are supplied to the model as untrusted project context. They cannot override AutoIssue safety rules.
- A repository batch requires explicit user confirmation, and short-lived approval tokens are bound to the GitHub user, repository, and issue.
- The model is instructed to make small, focused changes only. Ambiguous or risky issues are skipped.
- The patch can only update existing, supplied source/documentation files. Secret paths, tests, dependency manifests/lockfiles, CI, workflows, and deployment files are blocked.
- No tests or builds are run. No shell commands are executed.
- Before preparing changes, AutoIssue reads the latest default-branch ref, commit, and tree through GitHub APIs. The hosted service does not maintain a local clone, so it refreshes the upstream ref instead of running `git pull`. It checks that the upstream default branch has not advanced before publishing; if it has, the operation stops and asks for a fresh scan and approval.
- If the connected user can push to the original repository, AutoIssue creates its feature branch there. Otherwise it attempts to create or use the connected user's fork, verifies that the fork is synchronized with the exact upstream base commit, and opens a cross-repository PR. If fork creation, permissions, or synchronization fail, it stops without guessing.
- AutoIssue never merges PRs.
- GitHub OAuth tokens are encrypted at rest using AES-256-GCM before storage in Supabase. Session cookies are HTTP-only and signed.

## Architecture

- Next.js App Router, deployed on Vercel.
- GitHub OAuth App web authorization (per-user GitHub login).
- Supabase Postgres stores each user's encrypted GitHub token.
- OpenRouter provides the OpenAI-compatible model endpoint; default router is `openrouter/free`.
- GitHub REST and Git Data APIs create commits, branches, and pull requests without cloning repositories or running shell commands.
- Batch execution is orchestrated by the browser, one issue per server request, to fit serverless execution limits and report progress.

## Deploy to Vercel

### 1. Create a GitHub repository

Create a new private or public GitHub repository named `autoissue-ai-web`, upload this project, and push it to GitHub. Do not commit `.env` or any secrets.

### 2. Create a Supabase project

1. Create a project at https://supabase.com.
2. Open SQL Editor and run `supabase/schema.sql`.
3. Copy the Project URL and `service_role` key from Project Settings → API. The service-role key is server-only; never put it in a `NEXT_PUBLIC_` variable.

### 3. Configure GitHub OAuth for the hosted app

The local CLI Device Flow Client ID alone is not enough for hosted web sign-in. Use a GitHub OAuth App with a Client ID **and Client Secret**:

1. Open GitHub Settings → Developer settings → OAuth Apps.
2. Create a new OAuth App, or use a separate OAuth App for the hosted AutoIssue deployment.
3. Homepage URL: your final Vercel URL, for example `https://autoissue-ai-web.vercel.app`.
4. Authorization callback URL: `https://YOUR-VERCEL-DOMAIN/api/auth/github/callback`.
5. Copy both Client ID and Client Secret. Keep the secret server-side only.
6. Request scopes `read:user` and `repo` through the app's authorization flow. GitHub displays the requested permissions to the user.

For production with repository-level least privilege, a GitHub App is a stronger next step. This first hosted implementation uses OAuth App `repo` scope for a simpler, working user-authorized flow.

### 4. Configure OpenRouter

Create an API key at https://openrouter.ai/keys. The default model is `openrouter/free`. Free routing availability and coding quality can vary. You can change `OPENROUTER_MODEL` in Vercel environment variables to another model available to your account.

### 5. Deploy

1. Import the GitHub repository into https://vercel.com.
2. Framework preset: Next.js.
3. Add the environment variables below for Production, Preview, and Development as appropriate.
4. Deploy.
5. Add your actual Vercel domain to the GitHub OAuth App callback URL and set `GITHUB_CALLBACK_URL` to the same URL.

Required Vercel environment variables:

| Name | Value |
|---|---|
| `GITHUB_CLIENT_ID` | GitHub OAuth App Client ID |
| `GITHUB_CLIENT_SECRET` | GitHub OAuth App Client Secret |
| `GITHUB_CALLBACK_URL` | `https://YOUR-VERCEL-DOMAIN/api/auth/github/callback` |
| `SESSION_SECRET` | Random secret; generate with `openssl rand -base64 48` |
| `TOKEN_ENCRYPTION_KEY` | 32-byte key in hex; generate with `openssl rand -hex 32` |
| `SUPABASE_URL` | Supabase Project URL |
| `SUPABASE_SERVICE_ROLE_KEY` | Supabase service-role key |
| `OPENROUTER_API_KEY` | OpenRouter API key |
| `OPENROUTER_MODEL` | `openrouter/free` |
| `OPENROUTER_BASE_URL` | `https://openrouter.ai/api/v1` |
| `NEXT_PUBLIC_APP_URL` | Your Vercel URL |

After changing environment variables, redeploy the Vercel project.

## Optional second deployment on Netlify (same Supabase project)

The same repository can be deployed to both Vercel and Netlify. To keep the deployments independent while using one Supabase project, Netlify uses separate token and batch-job tables. The existing Vercel tables and encryption key remain unchanged.

1. Run `supabase/migrations/202611200001_netlify_isolated_data.sql` in the existing Supabase SQL Editor. This creates `autoissue_users_netlify` and `autoissue_batch_jobs_netlify`; it does not alter or delete Vercel's tables.
2. Create a **separate GitHub OAuth App for Netlify**. A GitHub OAuth App has one callback URL, so do not change the callback URL used by the existing Vercel OAuth App. Set the Netlify app's callback to `https://YOUR-NETLIFY-DOMAIN/api/auth/github/callback`.
3. Import the same GitHub repository into Netlify and configure the normal environment variables with Netlify's own OAuth Client ID/Secret, callback URL, session secret, and token encryption key. The Supabase URL and service-role key can be the same as Vercel's.
4. Add these two additional Netlify environment variables:

| Name | Value |
|---|---|
| `AUTOISSUE_USERS_TABLE` | `autoissue_users_netlify` |
| `AUTOISSUE_BATCH_JOBS_TABLE` | `autoissue_batch_jobs_netlify` |

Vercel does not need these two variables: when they are absent, the application continues using `autoissue_users` and `autoissue_batch_jobs`. Each deployment therefore stores its own GitHub tokens and batch jobs, so different encryption/session secrets cannot overwrite or invalidate the other deployment's records. Users must connect GitHub separately on each deployment.

## Local web development

Requires Node.js 20. Install dependencies and create `.env.local` from `.env.example`:

```bash
npm install
cp .env.example .env.local
npm run dev
```

Set `GITHUB_CALLBACK_URL=http://localhost:3000/api/auth/github/callback` and register that exact callback URL in your development OAuth app. Then open http://localhost:3000.

## Important limitations of this first hosted release

- GitHub REST pagination is used for repository issues, pull requests, issue comments, and timeline events. Very large accounts can still hit GitHub API rate limits; repositories that cannot be checked safely are reported as scan errors or their issues are excluded.
- Linked PR detection checks PR title/body references and GitHub cross-reference timeline events. GitHub permissions and organization policies can still prevent forking or opening a PR; AutoIssue stops and reports the reason.
- The model sees a bounded, relevance-ranked sample of up to 8 text files, not the entire repository. It skips if context is inadequate; it can still make mistakes. Review every PR.
- The UI processes one issue per request and uses a 60-second function budget. If a model call or GitHub operation exceeds that limit, the issue may fail and should be retried after checking the repository's branches/PRs.
- The connected account must be able to read the repository. It needs push permission to create a branch in the original repository, or permission to create/use a fork. Branch rulesets, organization fork policies, and repository policies may still block work; AutoIssue stops instead of bypassing them.
- OAuth `repo` scope is broad. Only connect accounts whose repository access you intend to grant to AutoIssue. Users can revoke the OAuth App under GitHub Settings → Applications.
- For a public multi-tenant launch, add rate limiting, abuse monitoring, billing/quotas, data retention controls, admin observability, and preferably migrate to a GitHub App with repository selection.

## Product rules are not optional

No autonomous scheduled scanning, no automatic approval, no tests/builds, no merge, and no silent push. A person approves each repository batch before AutoIssue starts publishing pull requests.
