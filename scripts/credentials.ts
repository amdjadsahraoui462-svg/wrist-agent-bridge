import "dotenv/config";
import { createHash, randomBytes } from "node:crypto";
import { Pool } from "pg";

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_URL is required");

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: true } : undefined
});

function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function option(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find(value => value.startsWith(prefix))?.slice(prefix.length);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command === "issue") {
    const agentId = option("agent");
    if (!agentId || !/^[a-zA-Z0-9_-]{2,40}$/.test(agentId)) {
      throw new Error("Usage: npm run credentials -- issue --agent=AGENT_ID [--expires-days=30] [--scopes=agents:read,messages:read,messages:write,tasks:read,tasks:write,context:read,context:write,reviews:read,reviews:write,github:read,github:write]");
    }
    const daysRaw = option("expires-days");
    const days = daysRaw === undefined ? null : Number(daysRaw);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) {
      throw new Error("--expires-days must be an integer from 1 to 365");
    }
    const allowedScopes = new Set([
      "agents:read", "messages:read", "messages:write",
      "tasks:read", "tasks:write", "context:read", "context:write",
      "reviews:read", "reviews:write", "github:read", "github:write",
      "organization:read", "organization:manage"
    ]);
    const scopes = (option("scopes") ?? [...allowedScopes].join(","))
      .split(",").map(value => value.trim()).filter(Boolean);
    if (!scopes.length || new Set(scopes).size !== scopes.length ||
        scopes.some(scope => scope !== "*" && !allowedScopes.has(scope)) || (scopes.includes("*") && scopes.length !== 1)) {
      throw new Error(`Invalid scopes list. Allowed scopes: ${[...allowedScopes].join(",")}`);
    }

    const agent = await pool.query("SELECT id FROM agents WHERE id=$1", [agentId]);
    if (!agent.rowCount) throw new Error(`Agent '${agentId}' does not exist. Create/register the agent before issuing a credential.`);

    const token = randomBytes(32).toString("base64url");
    const expiresAt = days === null ? null : new Date(Date.now() + days * 86400000);
    const inserted = await pool.query(
      `INSERT INTO agent_credentials(agent_id,token_hash,scopes,expires_at)
       VALUES($1,$2,$3,$4) RETURNING id,agent_id,scopes,expires_at,created_at`,
      [agentId, hashToken(token), scopes, expiresAt]
    );
    process.stdout.write(JSON.stringify({ credential: inserted.rows[0], token, warning: "Copy this token now. It will not be displayed again." }, null, 2) + "\n");
    return;
  }

  if (command === "list") {
    const agentId = option("agent");
    if (agentId && !/^[a-zA-Z0-9_-]{2,40}$/.test(agentId)) {
      throw new Error("--agent must be a valid agent ID");
    }
    const result = await pool.query(
      `SELECT id,agent_id,scopes,expires_at,revoked_at,last_used_at,created_at
         FROM agent_credentials
        WHERE ($1::text IS NULL OR agent_id=$1)
        ORDER BY created_at DESC LIMIT 200`,
      [agentId ?? null]
    );
    process.stdout.write(JSON.stringify({ credentials: result.rows, count: result.rows.length }, null, 2) + "\\n");
    return;
  }

  if (command === "revoke-agent") {
    const agentId = option("agent");
    if (!agentId || !/^[a-zA-Z0-9_-]{2,40}$/.test(agentId)) {
      throw new Error("Usage: npm run credentials -- revoke-agent --agent=AGENT_ID");
    }
    const result = await pool.query(
      `UPDATE agent_credentials SET revoked_at=NOW()
        WHERE agent_id=$1 AND revoked_at IS NULL
        RETURNING id`,
      [agentId]
    );
    process.stdout.write(JSON.stringify({ agent_id: agentId, revoked_count: result.rowCount ?? 0 }, null, 2) + "\\n");
    return;
  }

  if (command === "revoke") {
    const credentialId = args[0];
    if (!credentialId || !/^[0-9a-f-]{36}$/i.test(credentialId)) {
      throw new Error("Usage: npm run credentials -- revoke CREDENTIAL_UUID");
    }
    const result = await pool.query(
      `UPDATE agent_credentials SET revoked_at=COALESCE(revoked_at,NOW())
       WHERE id=$1 RETURNING id,agent_id,revoked_at`,
      [credentialId]
    );
    if (!result.rowCount) throw new Error("Credential not found");
    process.stdout.write(JSON.stringify({ revoked: result.rows[0] }, null, 2) + "\n");
    return;
  }

  throw new Error("Commands: issue, list, revoke, revoke-agent");
}

try {
  await main();
} finally {
  await pool.end();
}
