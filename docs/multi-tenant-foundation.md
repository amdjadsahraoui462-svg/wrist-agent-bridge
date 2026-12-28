# Multi-tenant foundation (migration 001)

This change introduces the first database foundation for WRIST MCP Hub.

## What it adds
- Users, organizations, organization memberships, workspaces, and projects.
- Project ownership for existing agents and workspace/project scope columns for messages, tasks, context entries, and reviews.
- Hashed agent credentials with scopes, expiry, revocation, and last-use tracking.
- Audit log storage.

## Legacy-data handling
The migration does not drop or rewrite existing records. It creates a clearly named `wrist-legacy` organization, workspace, and project, then assigns existing records to that project so the new scope columns can be made non-null. The bootstrap organization has no owner until an authenticated account-claim flow is implemented.

## Apply
1. Take a database backup.
2. Run `db/migrations/001_multitenant_foundation.sql` once against the existing PostgreSQL database.
3. Verify counts in the original tables and verify that every existing agent has a project.
4. Do not expose the new tables through API tools until authorization checks are implemented.

## Important security boundary
This is a schema foundation, not a completed SaaS security implementation. Existing MCP queries still need to be changed to derive project/workspace scope from the authenticated agent and enforce membership/credential scopes. RLS is intentionally not enabled in this migration: enabling it before the application reliably sets tenant context inside every transaction could break service behavior or create a false sense of isolation.

## Follow-up work
- Replace environment-wide agent token lookup with credential-hash authentication and revocation.
- Enforce project/workspace scope in every message, task, context, and review query.
- Add account registration/login and legacy-workspace claim flow.
- Add cross-tenant integration tests before production rollout.


## Follow-up integrity migration (003)

Migration `003_tenant_integrity_and_owner_invariants.sql` must run after migrations 001 and 002. It performs preflight checks and aborts if it finds duplicate case-insensitive user emails, multiple owner memberships, inconsistent organization owner pointers, or tenant rows whose project and workspace do not match. It then adds normalized email uniqueness, one-owner-per-organization uniqueness, deferred owner consistency checks, and composite project/workspace foreign keys.

Run migrations against a disposable PostgreSQL database or a restored staging backup first. Do not apply them directly to production without reviewing the preflight results and retaining a restorable backup. The CI workflow runs the migration sequence against an ephemeral PostgreSQL 16 service.

Organization, workspace, project, and agent administration is available only through trusted service-agent credentials. The membership role values are metadata; they are not a human login/session system or complete end-user RBAC.
