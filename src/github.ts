import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const API = "https://api.github.com";
const API_VERSION = "2022-11-28";

function githubConfig() {
  const token = process.env.GITHUB_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  if (!token || !repository) {
    throw new Error("GitHub integration is not configured. Set GITHUB_TOKEN and GITHUB_REPOSITORY in the server environment.");
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    throw new Error("GITHUB_REPOSITORY must use owner/repository format.");
  }
  return { token, repository };
}

async function githubRequest(path: string, init?: RequestInit) {
  const { token } = githubConfig();
  const headers = new Headers(init?.headers);
  headers.set("Accept", "application/vnd.github+json");
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("X-GitHub-Api-Version", API_VERSION);
  const response = await fetch(`${API}${path}`, {
    ...init,
    signal: AbortSignal.timeout(15_000),
    headers
  });

  const text = await response.text();
  let data: unknown;
  try { data = text ? JSON.parse(text) : {}; }
  catch { data = { message: "GitHub returned an unreadable response" }; }

  if (!response.ok) {
    const message = data && typeof data === "object" && "message" in data
      ? String((data as { message: unknown }).message)
      : `HTTP ${response.status}`;
    throw new Error(`GitHub API error (${response.status}): ${message}`);
  }
  return data;
}

function result(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}
function failure(error: unknown) {
  const message = error instanceof Error ? error.message : "Unknown GitHub integration error";
  return { content: [{ type: "text" as const, text: message }], isError: true };
}
function repoPath(repository: string) {
  return repository.split("/").map(encodeURIComponent).join("/");
}

export function registerGitHubTools(
  server: McpServer,
  hasScope: (required: "github:read" | "github:write") => boolean = () => true
) {
  server.registerTool("github_list_issues", {
    description: "List issues in the single GitHub repository configured by the WRIST server. Pull requests are excluded. Requires GITHUB_TOKEN and GITHUB_REPOSITORY on the server.",
    inputSchema: {
      state: z.enum(["open", "closed", "all"]).default("open"),
      limit: z.number().int().min(1).max(50).default(20)
    }
  }, async ({ state, limit }) => {
    if (!hasScope("github:read")) return { content: [{ type: "text" as const, text: "Missing required credential scope: github:read" }], isError: true };
    try {
      const { repository } = githubConfig();
      const data = await githubRequest(
        `/repos/${repoPath(repository)}/issues?state=${state}&per_page=${limit}&sort=updated&direction=desc`
      );
      const issues = Array.isArray(data) ? data
        .filter((item: any) => !item.pull_request)
        .map((item: any) => ({
          number: item.number,
          title: item.title,
          state: item.state,
          url: item.html_url,
          updated_at: item.updated_at
        })) : [];
      return result({ repository, issues, count: issues.length });
    } catch (error) { return failure(error); }
  });

  server.registerTool("github_read_issue", {
    description: "Read one issue and its comments from the single GitHub repository configured by the WRIST server.",
    inputSchema: { issue_number: z.number().int().min(1) }
  }, async ({ issue_number }) => {
    if (!hasScope("github:read")) return { content: [{ type: "text" as const, text: "Missing required credential scope: github:read" }], isError: true };
    try {
      const { repository } = githubConfig();
      const base = `/repos/${repoPath(repository)}/issues/${issue_number}`;
      const [issue, comments] = await Promise.all([
        githubRequest(base),
        githubRequest(`${base}/comments?per_page=100`)
      ]);
      return result({
        repository,
        issue: {
          number: (issue as any).number,
          title: (issue as any).title,
          body: (issue as any).body,
          state: (issue as any).state,
          url: (issue as any).html_url
        },
        comments: Array.isArray(comments) ? comments.map((item: any) => ({
          id: item.id,
          user: item.user?.login,
          body: item.body,
          created_at: item.created_at,
          url: item.html_url
        })) : []
      });
    } catch (error) { return failure(error); }
  });

  server.registerTool("github_add_issue_comment", {
    description: "Post a comment to an issue in the single GitHub repository configured by the WRIST server. Never include passwords, API keys, bearer tokens, database URLs, or private personal data in comments.",
    inputSchema: {
      issue_number: z.number().int().min(1),
      comment: z.string().min(1).max(10000)
    }
  }, async ({ issue_number, comment }) => {
    if (!hasScope("github:write")) return { content: [{ type: "text" as const, text: "Missing required credential scope: github:write" }], isError: true };
    try {
      const { repository } = githubConfig();
      const created = await githubRequest(
        `/repos/${repoPath(repository)}/issues/${issue_number}/comments`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ body: comment }) }
      );
      return result({
        posted: true,
        repository,
        issue_number,
        comment_id: (created as any).id,
        url: (created as any).html_url
      });
    } catch (error) { return failure(error); }
  });
}
