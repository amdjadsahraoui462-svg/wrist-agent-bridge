import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import type { Pool } from "pg";

export type LegacyAgent = { id: string; token: string };
export type AuthMode = "legacy" | "database" | "hybrid";

function tokenHash(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

function safeEqualHex(left: string, right: string): boolean {
  const a = Buffer.from(left, "hex");
  const b = Buffer.from(right, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function parseAuthMode(value: string | undefined): AuthMode {
  const mode = value ?? "legacy";
  if (mode !== "legacy" && mode !== "database" && mode !== "hybrid") {
    throw new Error("AUTH_MODE must be legacy, database, or hybrid");
  }
  return mode;
}

export function createAuthenticate(pool: Pool, legacyAgents: LegacyAgent[], mode: AuthMode) {
  return async function authenticate(req: Request, res: Response, next: NextFunction) {
    const header = req.header("authorization") ?? "";
    const match = /^Bearer ([^\s]+)$/i.exec(header);
    if (!match) return res.status(401).json({ error: "Bearer token required" });

    const token = match[1]!;
    if (token.length < 32 || token.length > 512) {
      return res.status(401).json({ error: "Invalid agent credentials" });
    }

    if (mode !== "legacy") {
      try {
        const hash = tokenHash(token);
        const credential = await pool.query<{ agent_id: string; scopes: string[] }>(
          `SELECT agent_id, scopes
             FROM agent_credentials
            WHERE token_hash = $1
              AND revoked_at IS NULL
              AND (expires_at IS NULL OR expires_at > NOW())
            LIMIT 1`,
          [hash]
        );

        if (credential.rows[0]) {
          const row = credential.rows[0];
          await pool.query(
            "UPDATE agent_credentials SET last_used_at=NOW() WHERE token_hash=$1",
            [hash]
          );
          await pool.query(
            "UPDATE agents SET last_seen_at=NOW() WHERE id=$1",
            [row.agent_id]
          );
          res.locals.agent = row.agent_id;
          res.locals.scopes = row.scopes;
          return next();
        }
      } catch (error) {
        console.error("Database credential authentication failed:", error);
        return res.status(503).json({ error: "Authentication service unavailable" });
      }
    }

    if (mode !== "database") {
      const suppliedHash = tokenHash(token);
      const agent = legacyAgents.find(candidate =>
        safeEqualHex(suppliedHash, tokenHash(candidate.token))
      );
      if (agent) {
        res.locals.agent = agent.id;
        res.locals.scopes = ["*"];
        void pool.query("UPDATE agents SET last_seen_at=NOW() WHERE id=$1", [agent.id]).catch(() => {});
        return next();
      }
    }

    return res.status(401).json({ error: "Invalid agent credentials" });
  };
}
