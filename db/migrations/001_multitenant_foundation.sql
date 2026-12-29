-- WRIST MCP Hub: additive multi-tenant foundation.
-- Apply once to an existing database after taking a backup.
-- Existing records are retained and assigned to a clearly labelled legacy project.
BEGIN;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  auth_provider TEXT,
  provider_subject TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (auth_provider, provider_subject)
);

CREATE TABLE IF NOT EXISTS organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  is_legacy_bootstrap BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS organization_memberships (
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member'
    CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (organization_id, user_id)
);

CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (organization_id, slug),
  UNIQUE (id, organization_id)
);

CREATE TABLE IF NOT EXISTS projects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, slug),
  UNIQUE (id, workspace_id)
);

-- Backwards-compatible tenant assignment for data created before multi-tenancy.
ALTER TABLE agents ADD COLUMN IF NOT EXISTS project_id UUID;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS project_id UUID;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS workspace_id UUID;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS project_id UUID;
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS workspace_id UUID;
ALTER TABLE context_entries ADD COLUMN IF NOT EXISTS project_id UUID;
ALTER TABLE context_entries ADD COLUMN IF NOT EXISTS workspace_id UUID;
ALTER TABLE review_requests ADD COLUMN IF NOT EXISTS project_id UUID;
ALTER TABLE review_requests ADD COLUMN IF NOT EXISTS workspace_id UUID;

DO $$
DECLARE
  legacy_org_id UUID;
  legacy_workspace_id UUID;
  legacy_project_id UUID;
BEGIN
  INSERT INTO organizations (name, slug, is_legacy_bootstrap)
  VALUES ('WRIST Legacy Workspace', 'wrist-legacy', TRUE)
  ON CONFLICT (slug) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO legacy_org_id;

  INSERT INTO workspaces (organization_id, name, slug)
  VALUES (legacy_org_id, 'Legacy Workspace', 'legacy')
  ON CONFLICT (organization_id, slug) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO legacy_workspace_id;

  INSERT INTO projects (workspace_id, name, slug, description)
  VALUES (legacy_workspace_id, 'Imported Legacy Project', 'legacy-import',
          'Contains records created before WRIST multi-tenancy.')
  ON CONFLICT (workspace_id, slug) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO legacy_project_id;

  UPDATE agents SET project_id = legacy_project_id WHERE project_id IS NULL;
  UPDATE messages m
     SET project_id = COALESCE(m.project_id, a.project_id),
         workspace_id = COALESCE(m.workspace_id, legacy_workspace_id)
    FROM agents a
   WHERE a.id = m.sender_id
     AND (m.project_id IS NULL OR m.workspace_id IS NULL);
  UPDATE tasks t
     SET project_id = COALESCE(t.project_id, a.project_id),
         workspace_id = COALESCE(t.workspace_id, legacy_workspace_id)
    FROM agents a
   WHERE a.id = t.created_by
     AND (t.project_id IS NULL OR t.workspace_id IS NULL);
  UPDATE context_entries
     SET project_id = COALESCE(project_id, legacy_project_id),
         workspace_id = COALESCE(workspace_id, legacy_workspace_id)
   WHERE project_id IS NULL OR workspace_id IS NULL;
  UPDATE review_requests r
     SET project_id = COALESCE(r.project_id, a.project_id),
         workspace_id = COALESCE(r.workspace_id, legacy_workspace_id)
    FROM agents a
   WHERE a.id = r.requested_by
     AND (r.project_id IS NULL OR r.workspace_id IS NULL);
END $$;

ALTER TABLE agents
  ALTER COLUMN project_id SET NOT NULL;
ALTER TABLE messages
  ALTER COLUMN project_id SET NOT NULL,
  ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE tasks
  ALTER COLUMN project_id SET NOT NULL,
  ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE context_entries
  ALTER COLUMN project_id SET NOT NULL,
  ALTER COLUMN workspace_id SET NOT NULL;
ALTER TABLE review_requests
  ALTER COLUMN project_id SET NOT NULL,
  ALTER COLUMN workspace_id SET NOT NULL;

ALTER TABLE agents
  ADD CONSTRAINT agents_project_fk FOREIGN KEY (project_id) REFERENCES projects(id);
ALTER TABLE messages
  ADD CONSTRAINT messages_project_fk FOREIGN KEY (project_id) REFERENCES projects(id),
  ADD CONSTRAINT messages_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
ALTER TABLE tasks
  ADD CONSTRAINT tasks_project_fk FOREIGN KEY (project_id) REFERENCES projects(id),
  ADD CONSTRAINT tasks_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
ALTER TABLE context_entries
  ADD CONSTRAINT context_project_fk FOREIGN KEY (project_id) REFERENCES projects(id),
  ADD CONSTRAINT context_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);
ALTER TABLE review_requests
  ADD CONSTRAINT reviews_project_fk FOREIGN KEY (project_id) REFERENCES projects(id),
  ADD CONSTRAINT reviews_workspace_fk FOREIGN KEY (workspace_id) REFERENCES workspaces(id);

CREATE TABLE IF NOT EXISTS agent_credentials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT[] NOT NULL DEFAULT ARRAY['messages:read', 'messages:write', 'tasks:read', 'tasks:write'],
  expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ,
  last_used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID REFERENCES organizations(id) ON DELETE SET NULL,
  workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_agent_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  resource_type TEXT NOT NULL,
  resource_id TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS projects_workspace_idx ON projects(workspace_id);
CREATE INDEX IF NOT EXISTS agents_project_idx ON agents(project_id);
CREATE INDEX IF NOT EXISTS messages_project_created_idx ON messages(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tasks_project_updated_idx ON tasks(project_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS context_project_key_idx ON context_entries(project_id, context_key);
CREATE INDEX IF NOT EXISTS reviews_project_created_idx ON review_requests(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS credentials_agent_active_idx ON agent_credentials(agent_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS audit_org_created_idx ON audit_logs(organization_id, created_at DESC);

COMMIT;
