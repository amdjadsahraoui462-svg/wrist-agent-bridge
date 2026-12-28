import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { Pool } from "pg";

const connectionString = process.env.WRIST_TEST_DATABASE_URL;

test("tenant migrations preserve legacy rows and enforce ownership and tenant integrity", {
  skip: !connectionString
}, async () => {
  const pool = new Pool({ connectionString });
  try {
    const schema = await readFile(new URL("../db/schema.sql", import.meta.url), "utf8");
    await pool.query(schema);
    await pool.query(
      `INSERT INTO agents(id,display_name) VALUES ('agent_a','Agent A'),('agent_b','Agent B');
       INSERT INTO messages(sender_id,recipient_id,topic,body) VALUES ('agent_a','agent_b','test','legacy message');
       INSERT INTO tasks(created_by,assigned_to,title,description) VALUES ('agent_a','agent_b','legacy task','fixture');
       INSERT INTO context_entries(project,context_key,content,created_by) VALUES ('legacy','shared','fixture','agent_a');
       INSERT INTO review_requests(requested_by,reviewer_id,title,content) VALUES ('agent_a','agent_b','legacy review','fixture');`
    );

    for (const migration of [
      "001_multitenant_foundation.sql",
      "002_tenant_context_uniqueness.sql",
      "003_tenant_integrity_and_owner_invariants.sql"
    ]) {
      const sql = await readFile(new URL(`../db/migrations/${migration}`, import.meta.url), "utf8");
      await pool.query(sql);
    }

    const legacy = await pool.query(
      `SELECT a.project_id,p.workspace_id,w.organization_id
         FROM agents a JOIN projects p ON p.id=a.project_id
         JOIN workspaces w ON w.id=p.workspace_id
        WHERE a.id='agent_a'`
    );
    assert.equal(legacy.rowCount, 1);
    const scope = legacy.rows[0];

    for (const table of ["messages", "tasks", "context_entries", "review_requests"]) {
      const result = await pool.query(`SELECT project_id,workspace_id FROM ${table} LIMIT 1`);
      assert.equal(result.rowCount, 1);
      assert.equal(result.rows[0].project_id, scope.project_id);
      assert.equal(result.rows[0].workspace_id, scope.workspace_id);
    }

    const userA = await pool.query(
      "INSERT INTO users(email,display_name) VALUES('owner@example.test','Owner') RETURNING id"
    );
    const userB = await pool.query(
      "INSERT INTO users(email,display_name) VALUES('second@example.test','Second') RETURNING id"
    );
    const organization = await pool.query(
      "INSERT INTO organizations(name,slug) VALUES('Invariant Test','invariant-test') RETURNING id"
    );
    const organizationId = organization.rows[0].id;
    await pool.query("BEGIN");
    await pool.query("UPDATE organizations SET owner_user_id=$2 WHERE id=$1", [organizationId,userA.rows[0].id]);
    await pool.query(
      "INSERT INTO organization_memberships(organization_id,user_id,role) VALUES($1,$2,'owner')",
      [organizationId,userA.rows[0].id]
    );
    await pool.query("COMMIT");

    await assert.rejects(
      pool.query(
        "INSERT INTO organization_memberships(organization_id,user_id,role) VALUES($1,$2,'owner')",
        [organizationId,userB.rows[0].id]
      )
    );

    await pool.query("BEGIN");
    await pool.query("UPDATE organizations SET owner_user_id=$2 WHERE id=$1", [organizationId,userB.rows[0].id]);
    await assert.rejects(pool.query("COMMIT"));
    await pool.query("ROLLBACK");

    await assert.rejects(
      pool.query("INSERT INTO users(email,display_name) VALUES('OWNER@EXAMPLE.TEST','Duplicate')")
    );

    const secondWorkspace = await pool.query(
      "INSERT INTO workspaces(organization_id,name,slug) VALUES($1,'Second Workspace','second-workspace') RETURNING id",
      [scope.organization_id]
    );
    await assert.rejects(
      pool.query(
        `INSERT INTO messages(project_id,workspace_id,sender_id,recipient_id,topic,body)
         VALUES($1,$2,'agent_a','agent_b','invalid-tenant-pair','must fail')`,
        [scope.project_id,secondWorkspace.rows[0].id]
      )
    );
  } finally {
    await pool.end();
  }
});
