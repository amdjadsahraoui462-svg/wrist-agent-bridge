-- WRIST MCP Hub: make context-key uniqueness tenant-aware.
-- Apply after 001_multitenant_foundation.sql.
BEGIN;

DO $$
DECLARE
  constraint_row RECORD;
BEGIN
  FOR constraint_row IN
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = current_schema()
       AND t.relname = 'context_entries'
       AND c.contype = 'u'
       AND (
         SELECT array_agg(a.attname::text ORDER BY a.attname::text)
           FROM unnest(c.conkey) AS key(attnum)
           JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = key.attnum
       ) = ARRAY['context_key','project']::text[]
  LOOP
    EXECUTE format('ALTER TABLE context_entries DROP CONSTRAINT %I', constraint_row.conname);
  END LOOP;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS context_entries_tenant_project_key_unique
  ON context_entries(project_id, project, context_key);

COMMIT;
