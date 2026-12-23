-- Apply to the existing Neon database/branch before deploying the multi-store dashboard.
-- Existing schedules (including deleted definitions with retained historical runs)
-- belong to Hanks. Runs/tasks/Slack outbox retain their IDs and data unchanged.
BEGIN;
ALTER TABLE hanks_audit.schedules ADD COLUMN IF NOT EXISTS site text NOT NULL DEFAULT 'hanks' CHECK (site IN ('hanks','woolx'));
CREATE INDEX IF NOT EXISTS schedules_site ON hanks_audit.schedules(site,deleted);

-- The store is immutable for a schedule; use a separate schedule for each store.
-- Each store has its own six-definition / 30-distinct-path limit.
CREATE OR REPLACE FUNCTION hanks_audit.save_site_schedule(store_id text, sid uuid, rev integer, nm text, en boolean, cad text, wd integer, tm time, pp jsonb)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE current_count integer; path_count integer; affected integer;
BEGIN
  IF store_id IS NULL OR store_id NOT IN ('hanks','woolx') THEN RETURN 'invalid_site'; END IF;
  PERFORM pg_advisory_xact_lock(783215);
  IF sid IS NULL THEN
    SELECT count(*) INTO current_count FROM hanks_audit.schedules WHERE NOT deleted AND site=store_id;
    IF current_count>=6 THEN RETURN 'limit'; END IF;
  END IF;
  SELECT count(DISTINCT p) INTO path_count FROM (
    SELECT jsonb_array_elements_text(paths) AS p FROM hanks_audit.schedules WHERE NOT deleted AND site=store_id AND (sid IS NULL OR id<>sid)
    UNION ALL SELECT jsonb_array_elements_text(pp)
  ) scoped_paths;
  IF path_count>30 THEN RETURN 'paths'; END IF;
  IF sid IS NULL THEN
    INSERT INTO hanks_audit.schedules(site,name,enabled,cadence,weekday,local_time,paths,next_run_at)
    VALUES(store_id,nm,en,cad,wd,tm,pp,CASE WHEN en THEN hanks_audit.next_time(cad,wd,tm,now()) END);
  ELSE
    UPDATE hanks_audit.schedules SET name=nm,enabled=en,cadence=cad,weekday=wd,local_time=tm,paths=pp,
      next_run_at=CASE WHEN en THEN hanks_audit.next_time(cad,wd,tm,now()) END,updated_at=now(),revision=revision+1
      WHERE id=sid AND site=store_id AND revision=rev AND NOT deleted;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected=0 THEN RETURN 'conflict'; END IF;
  END IF;
  RETURN 'ok';
END $$;
COMMIT;
