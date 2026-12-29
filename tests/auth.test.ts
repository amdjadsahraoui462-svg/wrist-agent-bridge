import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { createAuthenticate, parseAuthMode } from "../src/auth.js";

const token = "a".repeat(48);
const hash = createHash("sha256").update(token).digest("hex");

function response() {
  const state: { status?: number; body?: unknown } = {};
  const res = {
    locals: {} as Record<string, unknown>,
    status(code: number) { state.status = code; return this; },
    json(body: unknown) { state.body = body; return this; }
  };
  return { res, state };
}

test("rejects requests without a bearer token", async () => {
  const { res, state } = response();
  let nextCalled = false;
  const middleware = createAuthenticate({ query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool, [], "database");
  await middleware({ header: () => undefined } as never, res as never, (() => { nextCalled = true; }) as never);
  assert.equal(state.status, 401);
  assert.equal(nextCalled, false);
});

test("authenticates active database credentials and attaches stored scopes", async () => {
  const calls: string[] = [];
  const pool = {
    query: async (sql: string) => {
      calls.push(sql);
      if (sql.includes("UPDATE agent_credentials")) return { rows: [{ agent_id: "claude", scopes: ["messages:read"] }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }
  } as unknown as Pool;
  const { res, state } = response();
  let nextCalled = false;
  const middleware = createAuthenticate(pool, [], "database");
  await middleware({ header: () => `Bearer ${token}` } as never, res as never, (() => { nextCalled = true; }) as never);
  assert.equal(nextCalled, true);
  assert.equal(res.locals.agent, "claude");
  assert.deepEqual(res.locals.scopes, ["messages:read"]);
  assert.equal(calls.length, 2);
  assert.equal(state.status, undefined);
});

test("rejects revoked or expired credentials when the database returns no active row", async () => {
  const pool = { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Pool;
  const { res, state } = response();
  const middleware = createAuthenticate(pool, [], "database");
  await middleware({ header: () => `Bearer ${token}` } as never, res as never, (() => {}) as never);
  assert.equal(state.status, 401);
});

test("fails closed when database authentication is unavailable", async () => {
  const pool = { query: async () => { throw new Error("database offline"); } } as unknown as Pool;
  const { res, state } = response();
  const middleware = createAuthenticate(pool, [], "database");
  await middleware({ header: () => `Bearer ${token}` } as never, res as never, (() => {}) as never);
  assert.equal(state.status, 503);
});

test("legacy mode grants compatibility wildcard scopes only to a matching token", async () => {
  const pool = { query: async () => ({ rows: [], rowCount: 1 }) } as unknown as Pool;
  const { res } = response();
  let nextCalled = false;
  const middleware = createAuthenticate(pool, [{ id: "claude", token }], "legacy");
  await middleware({ header: () => `Bearer ${token}` } as never, res as never, (() => { nextCalled = true; }) as never);
  assert.equal(nextCalled, true);
  assert.equal(res.locals.agent, "claude");
  assert.deepEqual(res.locals.scopes, ["*"]);
});

test("rejects unknown authentication modes", () => {
  assert.throws(() => parseAuthMode("unsafe"), /AUTH_MODE/);
  assert.equal(parseAuthMode(undefined), "legacy");
});
