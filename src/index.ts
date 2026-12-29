import "dotenv/config";
import express from "express";
import { Pool } from "pg";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { registerGitHubTools } from "./github.js";
import { createAuthenticate, parseAuthMode } from "./auth.js";
import { registerOrganizationTools } from "./organizations.js";

const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";
const DATABASE_URL = process.env.DATABASE_URL;
const authMode = parseAuthMode(process.env.AUTH_MODE);
if (!DATABASE_URL) throw new Error("DATABASE_URL is required");

type Agent = { id: string; token: string };
function loadAgents(): Agent[] {
  const raw = process.env.AGENT_TOKENS;
  let parsed: unknown;
  if (raw) {
    try { parsed = JSON.parse(raw); }
    catch { throw new Error("AGENT_TOKENS must be valid JSON"); }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("AGENT_TOKENS must be a JSON object of agent IDs to tokens");
    }
  } else {
    parsed = {
      claude: process.env.CLAUDE_AGENT_TOKEN,
      openai: process.env.OPENAI_AGENT_TOKEN
    };
  }
  const agents = Object.entries(parsed as Record<string, unknown>)
    .filter(([, token]) => token !== undefined && token !== "")
    .map(([id, token]) => {
      if (!/^[a-zA-Z0-9_-]{2,40}$/.test(id) || typeof token !== "string" || token.length < 32) {
        throw new Error("Each agent ID must be 2-40 safe characters and each token at least 32 characters");
      }
      return { id, token };
    });
  if (agents.length < 2) throw new Error("Configure at least two agents using AGENT_TOKENS or the per-agent token variables");
  if (new Set(agents.map(a => a.token)).size !== agents.length) throw new Error("Each agent must have a unique token");
  return agents;
}
const agents = authMode === "database" ? [] : loadAgents();
const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: true } : undefined,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 10_000
});

async function initializeDatabase() {
  const fs = await import("node:fs/promises");
  const schema = await fs.readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
  await pool.query(schema);
  const tenantSchema = await pool.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='agents' AND column_name='project_id'"
  );
  let legacyProjectId: string | null = null;
  if ((tenantSchema.rowCount ?? 0) > 0) {
    const legacyProject = await pool.query(
      `SELECT p.id
         FROM projects p
         JOIN workspaces w ON w.id=p.workspace_id
         JOIN organizations o ON o.id=w.organization_id
        WHERE o.is_legacy_bootstrap=TRUE
        ORDER BY p.created_at
        LIMIT 1`
    );
    if (!legacyProject.rows[0]) {
      throw new Error("Tenant schema exists but the legacy bootstrap project is missing");
    }
    legacyProjectId = legacyProject.rows[0].id;
  }
  for (const agent of agents) {
    if (legacyProjectId) {
      await pool.query(
        "INSERT INTO agents(id,display_name,project_id) VALUES($1,$2,$3) ON CONFLICT(id) DO NOTHING",
        [agent.id, agent.id, legacyProjectId]
      );
    } else {
      await pool.query(
        "INSERT INTO agents(id,display_name) VALUES($1,$2) ON CONFLICT(id) DO NOTHING",
        [agent.id, agent.id]
      );
    }
  }
}

const authenticate = createAuthenticate(pool, agents, authMode);

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "256kb" }));

app.get("/", (_req, res) => res.json({
  name: "WRIST Agent Bridge",
  organization: "VOLQ",
  status: "online",
  protocol: "MCP Streamable HTTP",
  endpoint: "/mcp",
  health: "/healthz"
}));
app.get("/healthz", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok", database: "connected" });
  } catch {
    res.status(503).json({ status: "degraded", database: "unavailable" });
  }
});

function jsonResult(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}
function errorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

type TenantScope = { projectId: string; workspaceId: string; organizationId: string } | null;
let tenantSchemaAvailable = false;

async function detectTenantSchema() {
  const result = await pool.query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='agents' AND column_name='project_id'"
  );
  tenantSchemaAvailable = (result.rowCount ?? 0) > 0;
}

async function resolveTenantScope(agentId: string): Promise<TenantScope> {
  if (!tenantSchemaAvailable) return null;
  const result = await pool.query(
    `SELECT p.id AS project_id, p.workspace_id, w.organization_id
       FROM agents a JOIN projects p ON p.id=a.project_id
       JOIN workspaces w ON w.id=p.workspace_id
      WHERE a.id=$1`,
    [agentId]
  );
  if (!result.rows[0]) throw new Error("Authenticated agent has no valid project scope");
  return {
    projectId: result.rows[0].project_id,
    workspaceId: result.rows[0].workspace_id,
    organizationId: result.rows[0].organization_id
  };
}

async function agentExists(agentId: string, scope: TenantScope): Promise<boolean> {
  if (scope) {
    const result = await pool.query("SELECT 1 FROM agents WHERE id=$1 AND project_id=$2", [agentId, scope.projectId]);
    return (result.rowCount ?? 0) > 0;
  }
  if (authMode === "database") {
    const result = await pool.query("SELECT 1 FROM agents WHERE id=$1", [agentId]);
    return (result.rowCount ?? 0) > 0;
  }
  return agents.some(agent => agent.id === agentId);
}

type ScopeName = "agents:read" | "messages:read" | "messages:write" | "tasks:read" | "tasks:write" | "context:read" | "context:write" | "reviews:read" | "reviews:write" | "github:read" | "github:write" | "organization:read" | "organization:manage";

function createMcpServer(agentId: string, scope: TenantScope, grantedScopes: string[]) {
  const server = new McpServer({ name: "wrist-agent-bridge", version: "0.2.0" });
  const hasScope = (required: ScopeName) => grantedScopes.includes("*") || grantedScopes.includes(required);
  const denied = (required: ScopeName) => errorResult(`Missing required credential scope: ${required}`);
  registerGitHubTools(server, hasScope);
  registerOrganizationTools(server, pool, agentId, scope, hasScope);

  server.registerTool("list_agents", {
    description: "List the other registered agents that can collaborate through WRIST. Never returns credentials."
  }, async () => {
    if (!hasScope("agents:read")) return denied("agents:read");
    const result = await pool.query(
      scope
        ? "SELECT id, display_name, last_seen_at FROM agents WHERE id <> $1 AND project_id=$2 ORDER BY id"
        : "SELECT id, display_name, last_seen_at FROM agents WHERE id <> $1 ORDER BY id",
      scope ? [agentId, scope.projectId] : [agentId]
    );
    return jsonResult({ agents: result.rows });
  });

  server.registerTool("send_message", {
    description: "Send a persistent message to another agent, or use recipient_id='*' for a broadcast to all other agents.",
    inputSchema: {
      recipient_id: z.string().min(1).max(40),
      topic: z.string().min(1).max(80).default("general"),
      body: z.string().min(1).max(12000)
    }
  }, async ({ recipient_id, topic, body }) => {
    if (!hasScope("messages:write")) return denied("messages:write");
    if (recipient_id !== "*" && recipient_id === agentId) return errorResult("Cannot send a message to yourself");
    if (recipient_id !== "*" && !(await agentExists(recipient_id, scope))) return errorResult("Unknown recipient agent");
    const recipient = recipient_id === "*" ? null : recipient_id;
    const result = await pool.query(
      scope
        ? "INSERT INTO messages(project_id,workspace_id,sender_id,recipient_id,topic,body) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,created_at"
        : "INSERT INTO messages(sender_id,recipient_id,topic,body) VALUES($1,$2,$3,$4) RETURNING id,created_at",
      scope ? [scope.projectId, scope.workspaceId, agentId, recipient, topic, body] : [agentId, recipient, topic, body]
    );
    return jsonResult({ sent: true, message: result.rows[0] });
  });

  server.registerTool("receive_messages", {
    description: "Read messages addressed to this agent and broadcasts from other agents. Use after to fetch messages newer than an ISO timestamp.",
    inputSchema: {
      after: z.string().datetime().optional(),
      limit: z.number().int().min(1).max(100).default(25),
      mark_read: z.boolean().default(false)
    }
  }, async ({ after, limit, mark_read }) => {
    if (!hasScope("messages:read")) return denied("messages:read");
    const values: unknown[] = scope ? [agentId, scope.projectId] : [agentId];
    let afterSql = "";
    if (after) { values.push(after); afterSql = ` AND created_at > $${values.length}`; }
    values.push(limit);
    const tenantSql = scope ? " AND project_id=$2" : "";
    const result = await pool.query(
      `SELECT id,sender_id,recipient_id,topic,body,created_at,read_at
       FROM messages
       WHERE (recipient_id=$1 OR recipient_id IS NULL) AND sender_id <> $1 ${tenantSql} ${afterSql}
       ORDER BY created_at ASC LIMIT $${values.length}`,
      values
    );
    if (mark_read && result.rows.length) {
      await pool.query(
        scope
          ? "UPDATE messages SET read_at=NOW() WHERE id = ANY($1::uuid[]) AND recipient_id=$2 AND project_id=$3"
          : "UPDATE messages SET read_at=NOW() WHERE id = ANY($1::uuid[]) AND recipient_id=$2",
        scope ? [result.rows.map(r => r.id), agentId, scope.projectId] : [result.rows.map(r => r.id), agentId]
      );
    }
    return jsonResult({ messages: result.rows, count: result.rows.length });
  });

  server.registerTool("delegate_task", {
    description: "Create a persistent task for another registered agent.",
    inputSchema: {
      assigned_to: z.string().min(2).max(40),
      title: z.string().min(1).max(180),
      description: z.string().min(1).max(12000),
      priority: z.enum(["low","normal","high","urgent"]).default("normal")
    }
  }, async ({ assigned_to, title, description, priority }) => {
    if (!hasScope("tasks:write")) return denied("tasks:write");
    if (assigned_to === agentId) return errorResult("Use your own workflow; tasks must be assigned to another agent");
    if (!(await agentExists(assigned_to, scope))) return errorResult("Unknown target agent");
    const result = await pool.query(
      scope
        ? `INSERT INTO tasks(project_id,workspace_id,created_by,assigned_to,title,description,priority)
           VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,status,created_at`
        : `INSERT INTO tasks(created_by,assigned_to,title,description,priority)
           VALUES($1,$2,$3,$4,$5) RETURNING id,status,created_at`,
      scope ? [scope.projectId, scope.workspaceId, agentId, assigned_to, title, description, priority] : [agentId, assigned_to, title, description, priority]
    );
    await pool.query(
      scope
        ? "INSERT INTO messages(project_id,workspace_id,sender_id,recipient_id,topic,body) VALUES($1,$2,$3,$4,'task.assigned',$5)"
        : "INSERT INTO messages(sender_id,recipient_id,topic,body) VALUES($1,$2,'task.assigned',$3)",
      scope ? [scope.projectId, scope.workspaceId, agentId, assigned_to, JSON.stringify({ task_id: result.rows[0].id, title })] : [agentId, assigned_to, JSON.stringify({ task_id: result.rows[0].id, title })]
    );
    return jsonResult({ created: true, task: result.rows[0] });
  });

  server.registerTool("get_task_status", {
    description: "Get tasks assigned to this agent or created by this agent. Optionally filter by task ID.",
    inputSchema: {
      task_id: z.string().uuid().optional(),
      status: z.enum(["pending","accepted","in_progress","blocked","completed","cancelled"]).optional(),
      limit: z.number().int().min(1).max(100).default(25)
    }
  }, async ({ task_id, status, limit }) => {
    if (!hasScope("tasks:read")) return denied("tasks:read");
    const clauses = ["(assigned_to=$1 OR created_by=$1)"];
    const values: unknown[] = [agentId];
    if (scope) { values.push(scope.projectId); clauses.push(`project_id=$${values.length}`); }
    if (task_id) { values.push(task_id); clauses.push(`id=$${values.length}`); }
    if (status) { values.push(status); clauses.push(`status=$${values.length}`); }
    values.push(limit);
    const result = await pool.query(
      `SELECT id,created_by,assigned_to,title,description,status,priority,result,created_at,updated_at
       FROM tasks WHERE ${clauses.join(" AND ")} ORDER BY updated_at DESC LIMIT $${values.length}`,
      values
    );
    return jsonResult({ tasks: result.rows, count: result.rows.length });
  });

  server.registerTool("update_task_status", {
    description: "Update a task assigned to this agent. Completed tasks may include a result summary.",
    inputSchema: {
      task_id: z.string().uuid(),
      status: z.enum(["accepted","in_progress","blocked","completed","cancelled"]),
      result: z.string().max(12000).optional()
    }
  }, async ({ task_id, status, result: taskResult }) => {
    if (!hasScope("tasks:write")) return denied("tasks:write");
    const result = await pool.query(
      `UPDATE tasks SET status=$1,result=COALESCE($2,result),updated_at=NOW()
       WHERE id=$3 AND assigned_to=$4 ${scope ? "AND project_id=$5" : ""}
       RETURNING id,status,result,updated_at`,
      scope ? [status, taskResult ?? null, task_id, agentId, scope.projectId] : [status, taskResult ?? null, task_id, agentId]
    );
    if (!result.rowCount) return errorResult("Task not found or not assigned to this agent");
    return jsonResult({ updated: true, task: result.rows[0] });
  });

  server.registerTool("share_context", {
    description: "Save or replace a named project context entry shared with all authenticated agents.",
    inputSchema: {
      project: z.string().min(1).max(100),
      context_key: z.string().min(1).max(120),
      content: z.string().min(1).max(20000)
    }
  }, async ({ project, context_key, content }) => {
    if (!hasScope("context:write")) return denied("context:write");
    const result = await pool.query(
      scope
        ? `INSERT INTO context_entries(project_id,workspace_id,project,context_key,content,created_by)
           VALUES($1,$2,$3,$4,$5,$6)
           ON CONFLICT(project_id,project,context_key) DO UPDATE
           SET content=EXCLUDED.content,created_by=EXCLUDED.created_by,updated_at=NOW()
           RETURNING id,project,context_key,created_by,updated_at`
        : `INSERT INTO context_entries(project,context_key,content,created_by)
           VALUES($1,$2,$3,$4)
           ON CONFLICT(project,context_key) DO UPDATE
           SET content=EXCLUDED.content,created_by=EXCLUDED.created_by,updated_at=NOW()
           RETURNING id,project,context_key,created_by,updated_at`,
      scope ? [scope.projectId, scope.workspaceId, project, context_key, content, agentId] : [project, context_key, content, agentId]
    );
    return jsonResult({ saved: true, entry: result.rows[0] });
  });

  server.registerTool("search_context", {
    description: "Read shared project context. Provide a project and optionally a key to retrieve one entry.",
    inputSchema: {
      project: z.string().min(1).max(100),
      context_key: z.string().min(1).max(120).optional(),
      limit: z.number().int().min(1).max(100).default(30)
    }
  }, async ({ project, context_key, limit }) => {
    if (!hasScope("context:read")) return denied("context:read");
    const result = scope
      ? context_key
        ? await pool.query("SELECT project,context_key,content,created_by,updated_at FROM context_entries WHERE project_id=$1 AND project=$2 AND context_key=$3", [scope.projectId, project, context_key])
        : await pool.query("SELECT project,context_key,content,created_by,updated_at FROM context_entries WHERE project_id=$1 AND project=$2 ORDER BY updated_at DESC LIMIT $3", [scope.projectId, project, limit])
      : context_key
        ? await pool.query("SELECT project,context_key,content,created_by,updated_at FROM context_entries WHERE project=$1 AND context_key=$2", [project, context_key])
        : await pool.query("SELECT project,context_key,content,created_by,updated_at FROM context_entries WHERE project=$1 ORDER BY updated_at DESC LIMIT $2", [project, limit]);
    return jsonResult({ entries: result.rows, count: result.rows.length });
  });

  server.registerTool("request_review", {
    description: "Send code, a design, or a technical decision to another agent for review.",
    inputSchema: {
      reviewer_id: z.string().min(2).max(40),
      title: z.string().min(1).max(180),
      content: z.string().min(1).max(20000)
    }
  }, async ({ reviewer_id, title, content }) => {
    if (!hasScope("reviews:write")) return denied("reviews:write");
    if (reviewer_id === agentId || !(await agentExists(reviewer_id, scope))) return errorResult("Choose another registered agent as reviewer");
    const result = await pool.query(
      scope
        ? "INSERT INTO review_requests(project_id,workspace_id,requested_by,reviewer_id,title,content) VALUES($1,$2,$3,$4,$5,$6) RETURNING id,status,created_at"
        : "INSERT INTO review_requests(requested_by,reviewer_id,title,content) VALUES($1,$2,$3,$4) RETURNING id,status,created_at",
      scope ? [scope.projectId, scope.workspaceId, agentId, reviewer_id, title, content] : [agentId, reviewer_id, title, content]
    );
    await pool.query(
      scope
        ? "INSERT INTO messages(project_id,workspace_id,sender_id,recipient_id,topic,body) VALUES($1,$2,$3,$4,'review.requested',$5)"
        : "INSERT INTO messages(sender_id,recipient_id,topic,body) VALUES($1,$2,'review.requested',$3)",
      scope ? [scope.projectId, scope.workspaceId, agentId, reviewer_id, JSON.stringify({ review_id: result.rows[0].id, title })] : [agentId, reviewer_id, JSON.stringify({ review_id: result.rows[0].id, title })]
    );
    return jsonResult({ requested: true, review: result.rows[0] });
  });

  server.registerTool("respond_to_review", {
    description: "Respond to a review request assigned to this agent.",
    inputSchema: {
      review_id: z.string().uuid(),
      status: z.enum(["approved","changes_requested","commented"]),
      response: z.string().min(1).max(12000)
    }
  }, async ({ review_id, status, response }) => {
    if (!hasScope("reviews:write")) return denied("reviews:write");
    const result = await pool.query(
      `UPDATE review_requests SET status=$1,response=$2,updated_at=NOW()
       WHERE id=$3 AND reviewer_id=$4 ${scope ? "AND project_id=$5" : ""} RETURNING id,status,response,updated_at`,
      scope ? [status, response, review_id, agentId, scope.projectId] : [status, response, review_id, agentId]
    );
    if (!result.rowCount) return errorResult("Review not found or not assigned to this agent");
    return jsonResult({ responded: true, review: result.rows[0] });
  });

  server.registerTool("list_reviews", {
    description: "List review requests sent to this agent or created by this agent.",
    inputSchema: { limit: z.number().int().min(1).max(100).default(25) }
  }, async ({ limit }) => {
    if (!hasScope("reviews:read")) return denied("reviews:read");
    const result = await pool.query(
      `SELECT id,requested_by,reviewer_id,title,content,status,response,created_at,updated_at
       FROM review_requests WHERE (requested_by=$1 OR reviewer_id=$1) ${scope ? "AND project_id=$3" : ""}
       ORDER BY created_at DESC LIMIT $2`,
      scope ? [agentId, limit, scope.projectId] : [agentId, limit]
    );
    return jsonResult({ reviews: result.rows, count: result.rows.length });
  });

  return server;
}

app.all("/mcp", authenticate, async (req, res) => {
  const agentId = String(res.locals.agent);
  let scope: TenantScope;
  try { scope = await resolveTenantScope(agentId); }
  catch (error) {
    console.error("Tenant scope resolution failed:", error);
    return res.status(403).json({ error: "Agent is not assigned to a valid project" });
  }
  const server = createMcpServer(agentId, scope, Array.isArray(res.locals.scopes) ? res.locals.scopes : []);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { void transport.close(); void server.close(); });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!res.headersSent) res.status(500).json({ error: "MCP request failed" });
  }
});

app.use((_req, res) => res.status(404).json({ error: "Not found" }));

await initializeDatabase();
await detectTenantSchema();
const httpServer = app.listen(PORT, HOST, () => {
  console.log(`WRIST Agent Bridge listening on http://${HOST}:${PORT}/mcp`);
});

async function shutdown(signal: string) {
  console.log(`${signal} received; shutting down`);
  httpServer.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
