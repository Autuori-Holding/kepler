-- Task card keys are numbered inside each project (ZZP-1, ZZP-2, ...), so a key only has to be unique
-- within its project. Until now one sequence numbered every card of every project, which is why the
-- first card of a new board could be ZZP-7, and why a per-project count could not be used: two
-- projects with the same key prefix would have collided on the global UNIQUE constraint.
--
-- Destructive note (decision 0019): this drops the global UNIQUE constraint on project_task_cards.key
-- and replaces it with UNIQUE (project_id, key). No row is rewritten and no existing key changes.
-- A database that already holds rows keeps them as they are: every existing key is globally unique,
-- so it is also unique per project and the new constraint applies without conflict.
DO $$
DECLARE
    old_name text;
BEGIN
    SELECT con.conname INTO old_name
      FROM pg_constraint con
     WHERE con.conrelid = 'project_task_cards'::regclass
       AND con.contype = 'u'
       AND (SELECT array_agg(att.attname::text)
              FROM unnest(con.conkey) AS k(attnum)
              JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum) = ARRAY['key'];
    IF old_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE project_task_cards DROP CONSTRAINT %I', old_name);
    END IF;
END $$;

ALTER TABLE project_task_cards
    ADD CONSTRAINT project_task_cards_project_key_key UNIQUE (project_id, key);
