import test from "node:test";
import assert from "node:assert/strict";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Pool } from "pg";
import { registerOrganizationTools } from "../src/organizations.js";

type Handler = (args?: Record<string, unknown>) => Promise<any>;
function setup(options: { failAudit?: boolean; deleteRows?: number; allowed?: boolean } = {}) {
  const calls: string[] = [];
  const handlers = new Map<string, Handler>();
  let released = false;
  const client = {
    async query(sql: string) {
      calls.push(sql.trim().split(/\\s+/).slice(0, 3).join(" "));
      if (sql.includes("DELETE FROM organization_memberships")) {
        return { rows: options.deleteRows === 0 ? [] : [{ user_id: "user-2" }], rowCount: options.deleteRows ?? 1 };
      }
      if (sql.includes("INSERT INTO workspaces")) return { rows: [{ id: "workspace-2" }], rowCount: 1 };
      if (sql.includes("INSERT INTO projects")) return { rows: [{ id: "project-2" }], rowCount: 1 };
      if (sql.includes("INSERT INTO agents")) return { rows: [{ id: "agent_new", project_id: "project-1" }], rowCount: 1 };
      if (sql.includes("UPDATE agents")) return { rows: [{ id: "agent_b", project_id: "project-2" }], rowCount: 1 };
      if (sql.includes("INSERT INTO audit_logs") && options.failAudit) throw new Error("audit unavailable");
      return { rows: [], rowCount: 1 };
    },
    release() { released = true; }
  };
  const pool = {
    connect: async () => client,
    query: async () => ({ rows: [], rowCount: 0 })
  } as unknown as Pool;
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) { handlers.set(name, handler); }
  } as unknown as McpServer;
  registerOrganizationTools(server, pool, "claude", {
    organizationId: "org-1", workspaceId: "workspace-1", projectId: "project-1"
  }, () => options.allowed ?? true);
  return { handlers, calls, get released() { return released; } };
}

function isError(result: any) { return result.isError === true; }

test("agent credentials cannot transfer organization ownership", async () => {
  const state = setup();
  const result = await state.handlers.get("organization_upsert_member")!({
    email: "new-owner@example.test",
    display_name: "New Owner",
    role: "owner"
  });
  assert.equal(isError(result), true);
  assert.equal(state.calls.length, 0);
  assert.equal(state.released, false);
});

test("member removal and audit event commit in one transaction", async () => {
  const state = setup();
  const result = await state.handlers.get("organization_remove_member")!({ user_id: "11111111-1111-4111-8111-111111111111" });
  assert.equal(isError(result), false);
  assert.ok(state.calls[0].startsWith("BEGIN"));
  assert.ok(state.calls.some(call => call.includes("DELETE FROM organization_memberships")));
  assert.ok(state.calls.some(call => call.includes("INSERT INTO audit_logs")));
  assert.ok(state.calls.includes("COMMIT"));
  assert.equal(state.released, true);
});

test("audit failure rolls back member removal", async () => {
  const state = setup({ failAudit: true });
  const result = await state.handlers.get("organization_remove_member")!({ user_id: "11111111-1111-4111-8111-111111111111" });
  assert.equal(isError(result), true);
  assert.ok(state.calls.includes("ROLLBACK"));
  assert.equal(state.calls.includes("COMMIT"), false);
  assert.equal(state.released, true);
});

test("owner or missing membership is not removed", async () => {
  const state = setup({ deleteRows: 0 });
  const result = await state.handlers.get("organization_remove_member")!({ user_id: "11111111-1111-4111-8111-111111111111" });
  assert.equal(isError(result), true);
  assert.ok(state.calls.includes("ROLLBACK"));
  assert.equal(state.calls.includes("COMMIT"), false);
});

test("organization management scope is checked before database access", async () => {
  const state = setup({ allowed: false });
  const result = await state.handlers.get("organization_remove_member")!({ user_id: "11111111-1111-4111-8111-111111111111" });
  assert.equal(isError(result), true);
  assert.equal(state.calls.length, 0);
  assert.equal(state.released, false);
});

test("workspace creation rolls back if its audit event cannot be written", async () => {
  const state = setup({ failAudit: true });
  const result = await state.handlers.get("workspace_create")!({ name: "Workspace", slug: "workspace" });
  assert.equal(isError(result), true);
  assert.ok(state.calls.some(call => call.includes("INSERT INTO workspaces")));
  assert.ok(state.calls.some(call => call.includes("INSERT INTO audit_logs")));
  assert.ok(state.calls.includes("ROLLBACK"));
  assert.equal(state.calls.includes("COMMIT"), false);
  assert.equal(state.released, true);
});

test("agent registration writes its audit record in the same transaction", async () => {
  const state = setup();
  const result = await state.handlers.get("agent_register")!({
    agent_id: "agent_new",
    display_name: "New Agent"
  });
  assert.equal(isError(result), false);
  assert.ok(state.calls.some(call => call.includes("INSERT INTO agents")));
  assert.ok(state.calls.some(call => call.includes("INSERT INTO audit_logs")));
  assert.ok(state.calls.includes("COMMIT"));
  assert.equal(state.released, true);
});
