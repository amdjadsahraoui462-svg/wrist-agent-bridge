import type { Pool, PoolClient } from "pg";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

type OrganizationScope = { organizationId: string; workspaceId: string; projectId: string } | null;
type ScopeCheck = (required: "organization:read" | "organization:manage") => boolean;

function ok(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }] };
}
function denied(required: string) {
  return { content: [{ type: "text" as const, text: `Missing required credential scope: ${required}` }], isError: true };
}
function failed(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

export function registerOrganizationTools(
  server: McpServer,
  pool: Pool,
  agentId: string,
  scope: OrganizationScope,
  hasScope: ScopeCheck
) {
  const ready = () => scope ? null : failed("Organization management requires migration 001 and a valid project assignment.");
  const auditedTransaction = async <T>(
    action: string,
    resourceType: string,
    metadata: Record<string, unknown>,
    operation: (client: PoolClient) => Promise<{ value: T; resourceId: string }>
  ): Promise<T> => {
    if (!scope) throw new Error("Organization scope unavailable");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await operation(client);
      await client.query(
        `INSERT INTO audit_logs(organization_id,workspace_id,actor_agent_id,action,resource_type,resource_id,metadata)
         VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`,
        [scope.organizationId, scope.workspaceId, agentId, action, resourceType, result.resourceId, JSON.stringify(metadata)]
      );
      await client.query("COMMIT");
      return result.value;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  };

  server.registerTool("organization_get", {
    description: "Read the organization that contains this agent's assigned project. Requires organization:read."
  }, async () => {
    if (!hasScope("organization:read")) return denied("organization:read");
    const unavailable = ready(); if (unavailable) return unavailable;
    const result = await pool.query("SELECT id,name,slug,created_at FROM organizations WHERE id=$1", [scope!.organizationId]);
    return ok({ organization: result.rows[0] ?? null });
  });

  server.registerTool("organization_list_members", {
    description: "List users and roles in this agent's organization. Requires organization:read."
  }, async () => {
    if (!hasScope("organization:read")) return denied("organization:read");
    const unavailable = ready(); if (unavailable) return unavailable;
    const result = await pool.query(
      `SELECT u.id,u.email,u.display_name,om.role,om.created_at
         FROM organization_memberships om JOIN users u ON u.id=om.user_id
        WHERE om.organization_id=$1
        ORDER BY CASE om.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'member' THEN 2 ELSE 3 END,u.email`,
      [scope!.organizationId]
    );
    return ok({ members: result.rows, count: result.rows.length });
  });

  server.registerTool("organization_upsert_member", {
    description: "Add a user to this organization or update their role. Only trusted organization:manage agent credentials should use this tool.",
    inputSchema: {
      email: z.string().email().max(254),
      display_name: z.string().trim().min(1).max(120),
      role: z.enum(["owner", "admin", "member", "viewer"])
    }
  }, async ({ email, display_name, role }) => {
    if (!hasScope("organization:manage")) return denied("organization:manage");
    const unavailable = ready(); if (unavailable) return unavailable;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const insertedUser = await client.query(
        `INSERT INTO users(email,display_name) VALUES(lower($1),$2)
         ON CONFLICT DO NOTHING
         RETURNING id,email,display_name`,
        [email, display_name]
      );
      const user = insertedUser.rows[0]
        ? insertedUser
        : await client.query(
            "SELECT id,email,display_name FROM users WHERE lower(email)=lower($1) FOR UPDATE",
            [email]
          );
      if (!user.rows[0]) throw new Error("User lookup failed after email conflict");
      const userId = user.rows[0].id;
      const organization = await client.query(
        "SELECT owner_user_id FROM organizations WHERE id=$1 FOR UPDATE",
        [scope!.organizationId]
      );
      if (!organization.rowCount) throw new Error("Organization not found");
      if (role !== "owner" && organization.rows[0].owner_user_id === userId) {
        throw new Error("Transfer organization ownership before changing the current owner's role");
      }
      if (role === "owner") {
        await client.query(
          "UPDATE organization_memberships SET role='admin' WHERE organization_id=$1 AND role='owner' AND user_id<>$2",
          [scope!.organizationId, userId]
        );
      }
      const membership = await client.query(
        `INSERT INTO organization_memberships(organization_id,user_id,role)
         VALUES($1,$2,$3)
         ON CONFLICT(organization_id,user_id) DO UPDATE SET role=EXCLUDED.role
         RETURNING organization_id,user_id,role,created_at`,
        [scope!.organizationId, userId, role]
      );
      if (role === "owner") {
        await client.query("UPDATE organizations SET owner_user_id=$2 WHERE id=$1", [scope!.organizationId, userId]);
      }
      await client.query(
        `INSERT INTO audit_logs(organization_id,workspace_id,actor_agent_id,action,resource_type,resource_id,metadata)
         VALUES($1,$2,$3,'organization.member.upsert','user',$4,$5::jsonb)`,
        [scope!.organizationId, scope!.workspaceId, agentId, userId, JSON.stringify({ email: user.rows[0].email, role })]
      );
      await client.query("COMMIT");
      return ok({ user: user.rows[0], membership: membership.rows[0] });
    } catch (error) {
      await client.query("ROLLBACK");
      return failed(error instanceof Error ? error.message : "Membership update failed");
    } finally {
      client.release();
    }
  });

  server.registerTool("organization_remove_member", {
    description: "Remove a non-owner user from this organization. Transfer ownership before removing the current owner.",
    inputSchema: { user_id: z.string().uuid() }
  }, async ({ user_id }) => {
    if (!hasScope("organization:manage")) return denied("organization:manage");
    const unavailable = ready(); if (unavailable) return unavailable;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await client.query(
        `DELETE FROM organization_memberships om
          WHERE om.organization_id=$1 AND om.user_id=$2
            AND NOT EXISTS (SELECT 1 FROM organizations o WHERE o.id=om.organization_id AND o.owner_user_id=om.user_id)
          RETURNING user_id`,
        [scope!.organizationId, user_id]
      );
      if (!result.rowCount) {
        await client.query("ROLLBACK");
        return failed("Membership not found or user is the organization owner. Transfer ownership first.");
      }
      await client.query(
        `INSERT INTO audit_logs(organization_id,workspace_id,actor_agent_id,action,resource_type,resource_id,metadata)
         VALUES($1,$2,$3,'organization.member.remove','user',$4,'{}'::jsonb)`,
        [scope!.organizationId, scope!.workspaceId, agentId, user_id]
      );
      await client.query("COMMIT");
      return ok({ removed: true, user_id });
    } catch {
      await client.query("ROLLBACK");
      return failed("Membership removal failed; no changes were committed.");
    } finally {
      client.release();
    }
  });

  server.registerTool("workspace_list", {
    description: "List workspaces in this agent's organization. Requires organization:read."
  }, async () => {
    if (!hasScope("organization:read")) return denied("organization:read");
    const unavailable = ready(); if (unavailable) return unavailable;
    const result = await pool.query(
      "SELECT id,name,slug,created_at FROM workspaces WHERE organization_id=$1 ORDER BY name",
      [scope!.organizationId]
    );
    return ok({ workspaces: result.rows, count: result.rows.length });
  });

  server.registerTool("workspace_create", {
    description: "Create a workspace in this agent's organization. Requires organization:manage.",
    inputSchema: {
      name: z.string().trim().min(1).max(120),
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80)
    }
  }, async ({ name, slug }) => {
    if (!hasScope("organization:manage")) return denied("organization:manage");
    const unavailable = ready(); if (unavailable) return unavailable;
    try {
      const workspace = await auditedTransaction("organization.workspace.create", "workspace", { slug }, async client => {
        const result = await client.query(
          "INSERT INTO workspaces(organization_id,name,slug) VALUES($1,$2,$3) RETURNING id,organization_id,name,slug,created_at",
          [scope!.organizationId, name, slug]
        );
        return { value: result.rows[0], resourceId: result.rows[0].id };
      });
      return ok({ created: true, workspace });
    } catch {
      return failed("Workspace creation failed; no changes were committed.");
    }
  });

  server.registerTool("project_list", {
    description: "List projects across workspaces in this agent's organization. Requires organization:read."
  }, async () => {
    if (!hasScope("organization:read")) return denied("organization:read");
    const unavailable = ready(); if (unavailable) return unavailable;
    const result = await pool.query(
      `SELECT p.id,p.workspace_id,p.name,p.slug,p.description,p.created_at
         FROM projects p JOIN workspaces w ON w.id=p.workspace_id
        WHERE w.organization_id=$1 ORDER BY w.name,p.name`,
      [scope!.organizationId]
    );
    return ok({ projects: result.rows, count: result.rows.length });
  });

  server.registerTool("project_create", {
    description: "Create a project inside a workspace belonging to this agent's organization. Requires organization:manage.",
    inputSchema: {
      workspace_id: z.string().uuid(),
      name: z.string().trim().min(1).max(120),
      slug: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
      description: z.string().max(2000).optional()
    }
  }, async ({ workspace_id, name, slug, description }) => {
    if (!hasScope("organization:manage")) return denied("organization:manage");
    const unavailable = ready(); if (unavailable) return unavailable;
    try {
      const project = await auditedTransaction("organization.project.create", "project", { workspace_id, slug }, async client => {
        const result = await client.query(
          `INSERT INTO projects(workspace_id,name,slug,description)
           SELECT id,$2,$3,$4 FROM workspaces WHERE id=$1 AND organization_id=$5
           RETURNING id,workspace_id,name,slug,description,created_at`,
          [workspace_id, name, slug, description ?? null, scope!.organizationId]
        );
        if (!result.rowCount) throw new Error("Workspace not found in this organization");
        return { value: result.rows[0], resourceId: result.rows[0].id };
      });
      return ok({ created: true, project });
    } catch {
      return failed("Project creation failed; no changes were committed.");
    }
  });

  server.registerTool("project_assign_agent", {
    description: "Move an existing agent to another project in the same organization. Cross-organization moves are rejected. Requires organization:manage.",
    inputSchema: {
      agent_id: z.string().regex(/^[a-zA-Z0-9_-]{2,40}$/),
      project_id: z.string().uuid()
    }
  }, async ({ agent_id, project_id }) => {
    if (!hasScope("organization:manage")) return denied("organization:manage");
    const unavailable = ready(); if (unavailable) return unavailable;
    try {
      const agent = await auditedTransaction("organization.agent.assign_project", "agent", { project_id }, async client => {
        const result = await client.query(
          `UPDATE agents a SET project_id=p.id
             FROM projects p JOIN workspaces target_w ON target_w.id=p.workspace_id
            WHERE a.id=$1 AND p.id=$2 AND target_w.organization_id=$3
              AND EXISTS (
                SELECT 1 FROM projects current_p
                JOIN workspaces current_w ON current_w.id=current_p.workspace_id
                WHERE current_p.id=a.project_id AND current_w.organization_id=$3
              )
            RETURNING a.id,a.display_name,a.project_id`,
          [agent_id, project_id, scope!.organizationId]
        );
        if (!result.rowCount) throw new Error("Agent or target project not found in this organization");
        return { value: result.rows[0], resourceId: agent_id };
      });
      return ok({ assigned: true, agent });
    } catch {
      return failed("Agent assignment failed; no changes were committed.");
    }
  });
  server.registerTool("agent_register", {
    description: "Register a new agent in a project belonging to this organization. Requires organization:manage.",
    inputSchema: {
      agent_id: z.string().regex(/^[a-zA-Z0-9_-]{2,40}$/),
      display_name: z.string().trim().min(1).max(120),
      project_id: z.string().uuid().optional()
    }
  }, async ({ agent_id, display_name, project_id }) => {
    if (!hasScope("organization:manage")) return denied("organization:manage");
    const unavailable = ready(); if (unavailable) return unavailable;
    const targetProject = project_id ?? scope!.projectId;
    try {
      const agent = await auditedTransaction("organization.agent.register", "agent", { project_id: targetProject }, async client => {
        const result = await client.query(
          `INSERT INTO agents(id,display_name,project_id)
           SELECT $1,$2,p.id
             FROM projects p JOIN workspaces w ON w.id=p.workspace_id
            WHERE p.id=$3 AND w.organization_id=$4
           RETURNING id,display_name,project_id,created_at`,
          [agent_id, display_name, targetProject, scope!.organizationId]
        );
        if (!result.rowCount) throw new Error("Target project not found in this organization");
        return { value: result.rows[0], resourceId: agent_id };
      });
      return ok({ registered: true, agent });
    } catch {
      return failed("Agent registration failed; check that the ID is unused and the project belongs to this organization.");
    }
  });

}
