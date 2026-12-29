-- WRIST MCP Hub: enforce tenant and organization-owner invariants.
-- Apply after migrations 001 and 002. Run on staging first and take a backup.
BEGIN;

DO $preflight$
DECLARE
  duplicate_owner RECORD;
  mismatch_count BIGINT;
BEGIN
  SELECT lower(email) AS normalized_email, COUNT(*) AS email_count
    INTO duplicate_owner
    FROM users
   GROUP BY lower(email)
  HAVING COUNT(*) > 1
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Migration 003 blocked: duplicate case-insensitive user email %', duplicate_owner.normalized_email;
  END IF;

  SELECT organization_id, COUNT(*) AS owner_count
    INTO duplicate_owner
    FROM organization_memberships
   WHERE role = 'owner'
   GROUP BY organization_id
  HAVING COUNT(*) > 1
   LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION 'Migration 003 blocked: organization % has multiple owner memberships',
      duplicate_owner.organization_id;
  END IF;

  SELECT COUNT(*) INTO mismatch_count
    FROM organizations o
   WHERE (o.owner_user_id IS NULL AND EXISTS (
            SELECT 1 FROM organization_memberships m
             WHERE m.organization_id=o.id AND m.role='owner'
         ))
      OR (o.owner_user_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM organization_memberships m
             WHERE m.organization_id=o.id
               AND m.user_id=o.owner_user_id AND m.role='owner'
         ));
  IF mismatch_count > 0 THEN
    RAISE EXCEPTION 'Migration 003 blocked: % organizations have inconsistent owner_user_id and owner membership rows',
      mismatch_count;
  END IF;

  SELECT COUNT(*) INTO mismatch_count
    FROM (
      SELECT project_id, workspace_id FROM messages
      UNION ALL SELECT project_id, workspace_id FROM tasks
      UNION ALL SELECT project_id, workspace_id FROM context_entries
      UNION ALL SELECT project_id, workspace_id FROM review_requests
    ) tenant_rows
    LEFT JOIN projects p
      ON p.id=tenant_rows.project_id AND p.workspace_id=tenant_rows.workspace_id
   WHERE p.id IS NULL;
  IF mismatch_count > 0 THEN
    RAISE EXCEPTION 'Migration 003 blocked: % tenant records have mismatched project/workspace assignments',
      mismatch_count;
  END IF;
END $preflight$;

-- Normalize email uniqueness without permitting cross-organization profile rewrites.
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_unique_idx ON users(lower(email));

-- One owner membership maximum per organization.
CREATE UNIQUE INDEX IF NOT EXISTS organization_memberships_one_owner_idx
  ON organization_memberships(organization_id)
  WHERE role='owner';

-- Prevent a record from claiming a workspace different from its project's workspace.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='messages_project_workspace_fk' AND conrelid='messages'::regclass) THEN
    ALTER TABLE messages ADD CONSTRAINT messages_project_workspace_fk
      FOREIGN KEY (project_id,workspace_id) REFERENCES projects(id,workspace_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='tasks_project_workspace_fk' AND conrelid='tasks'::regclass) THEN
    ALTER TABLE tasks ADD CONSTRAINT tasks_project_workspace_fk
      FOREIGN KEY (project_id,workspace_id) REFERENCES projects(id,workspace_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='context_project_workspace_fk' AND conrelid='context_entries'::regclass) THEN
    ALTER TABLE context_entries ADD CONSTRAINT context_project_workspace_fk
      FOREIGN KEY (project_id,workspace_id) REFERENCES projects(id,workspace_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='reviews_project_workspace_fk' AND conrelid='review_requests'::regclass) THEN
    ALTER TABLE review_requests ADD CONSTRAINT reviews_project_workspace_fk
      FOREIGN KEY (project_id,workspace_id) REFERENCES projects(id,workspace_id);
  END IF;
END $$;

CREATE OR REPLACE FUNCTION wrist_check_organization_owner()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  target_organization UUID;
  declared_owner UUID;
  owner_count INTEGER;
BEGIN
  IF TG_TABLE_NAME = 'organizations' THEN
    IF TG_OP = 'DELETE' THEN target_organization := OLD.id;
    ELSE target_organization := NEW.id; END IF;
  ELSE
    IF TG_OP = 'DELETE' THEN target_organization := OLD.organization_id;
    ELSE target_organization := NEW.organization_id; END IF;
  END IF;

  SELECT owner_user_id INTO declared_owner
    FROM organizations WHERE id=target_organization;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  SELECT COUNT(*) INTO owner_count
    FROM organization_memberships
   WHERE organization_id=target_organization AND role='owner';

  IF declared_owner IS NULL AND owner_count <> 0 THEN
    RAISE EXCEPTION 'Organization % has an owner membership but no owner_user_id', target_organization;
  END IF;
  IF declared_owner IS NOT NULL AND (
       owner_count <> 1 OR NOT EXISTS (
         SELECT 1 FROM organization_memberships
          WHERE organization_id=target_organization
            AND user_id=declared_owner AND role='owner'
       )
     ) THEN
    RAISE EXCEPTION 'Organization % must have exactly one matching owner membership', target_organization;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS wrist_organization_owner_check ON organizations;
CREATE CONSTRAINT TRIGGER wrist_organization_owner_check
AFTER INSERT OR UPDATE OR DELETE ON organizations
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION wrist_check_organization_owner();

DROP TRIGGER IF EXISTS wrist_membership_owner_check ON organization_memberships;
CREATE CONSTRAINT TRIGGER wrist_membership_owner_check
AFTER INSERT OR UPDATE OR DELETE ON organization_memberships
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION wrist_check_organization_owner();

COMMIT;
