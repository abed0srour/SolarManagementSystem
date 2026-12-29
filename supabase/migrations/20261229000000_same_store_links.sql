-- A record may only link to records of its own store.
--
-- The application stamps "tenantId" on every row it writes, but the ids of linked
-- rows (client, product, order, ...) come from the request, and a plain foreign key
-- accepts any existing id. This refuses a link that crosses stores, whoever writes
-- the row: the API, a restore, or desktop sync.
--
-- Links to "User" are left out: those ids come from the signed-in session, and a
-- platform super admin has no store.
--
-- Triggers are built from the foreign keys that exist now. A later migration that
-- adds a link between store tables must run the DO block again;
-- same-store-links.integration.spec.ts fails until it does.
--
-- To remove: DROP FUNCTION public.enforce_same_store() CASCADE;

CREATE OR REPLACE FUNCTION public.enforce_same_store() RETURNS trigger
LANGUAGE plpgsql
-- Must see the linked row even where row level security would hide another store's.
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  rec jsonb := to_jsonb(NEW);
  i int := 0;
  linked text;
  crosses boolean;
BEGIN
  -- Arguments come in pairs: column, linked table.
  WHILE i < TG_NARGS LOOP
    linked := rec ->> TG_ARGV[i];
    IF linked IS NOT NULL THEN
      EXECUTE format('SELECT EXISTS (SELECT 1 FROM public.%I WHERE "id" = $1 AND "tenantId" IS DISTINCT FROM $2)', TG_ARGV[i + 1])
        INTO crosses USING linked, rec ->> 'tenantId';
      IF crosses THEN
        RAISE EXCEPTION 'cross_store_link: %.%', TG_TABLE_NAME, TG_ARGV[i] USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    i := i + 2;
  END LOOP;
  RETURN NULL;
END $$;

-- AFTER, not BEFORE: a multi-row insert may list a child ahead of its parent.
DO $$
DECLARE t record;
BEGIN
  FOR t IN
    SELECT c.conrelid::regclass AS child,
           string_agg(format('%I', a.attname), ', ' ORDER BY a.attname) AS cols,
           string_agg(format('%L, %L', a.attname, p.relname), ', ' ORDER BY a.attname) AS args
      FROM pg_constraint c
      JOIN pg_class p ON p.oid = c.confrelid
      JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
     WHERE c.contype = 'f'
       AND c.connamespace = 'public'::regnamespace
       AND p.relname <> 'User'
       AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = c.conrelid AND x.attname = 'tenantId' AND NOT x.attisdropped)
       AND EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid = c.confrelid AND x.attname = 'tenantId' AND NOT x.attisdropped)
     GROUP BY c.conrelid
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS same_store ON %s', t.child);
    EXECUTE format(
      'CREATE TRIGGER same_store AFTER INSERT OR UPDATE OF %s, "tenantId" ON %s FOR EACH ROW EXECUTE FUNCTION public.enforce_same_store(%s)',
      t.cols, t.child, t.args);
  END LOOP;
END $$;
