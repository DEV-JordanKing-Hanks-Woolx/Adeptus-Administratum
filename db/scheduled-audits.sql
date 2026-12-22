-- Run once in the Neon SQL Editor for a dedicated database. Safe to rerun.
-- All tables live in a private schema; the browser never receives DATABASE_URL.
CREATE SCHEMA IF NOT EXISTS hanks_audit;
CREATE TABLE IF NOT EXISTS hanks_audit.schedules (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  enabled boolean NOT NULL DEFAULT false, cadence text NOT NULL CHECK (cadence IN ('daily','weekly')),
  weekday integer NOT NULL CHECK (weekday BETWEEN 0 AND 6), local_time time NOT NULL,
  paths jsonb NOT NULL CHECK (jsonb_typeof(paths)='array' AND jsonb_array_length(paths) BETWEEN 1 AND 30),
  next_run_at timestamptz, updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision integer NOT NULL DEFAULT 1, deleted boolean NOT NULL DEFAULT false
);
CREATE TABLE IF NOT EXISTS hanks_audit.runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), schedule_id uuid NOT NULL REFERENCES hanks_audit.schedules(id),
  schedule_name text NOT NULL, source text NOT NULL CHECK (source IN ('scheduled','on-demand')),
  scheduled_for timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz, UNIQUE(schedule_id,source,scheduled_for)
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_run_per_schedule ON hanks_audit.runs(schedule_id) WHERE completed_at IS NULL;
CREATE TABLE IF NOT EXISTS hanks_audit.tasks (
  run_id uuid NOT NULL REFERENCES hanks_audit.runs(id) ON DELETE CASCADE,
  path text NOT NULL, attempts integer NOT NULL DEFAULT 0,
  result jsonb, summary jsonb, done_at timestamptz, PRIMARY KEY(run_id,path)
);
CREATE INDEX IF NOT EXISTS tasks_path_done ON hanks_audit.tasks(path,done_at DESC);
CREATE TABLE IF NOT EXISTS hanks_audit.worker (
  singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), lease_token uuid, lease_until timestamptz,
  last_tick timestamptz, last_finished timestamptz
);
INSERT INTO hanks_audit.worker(singleton) VALUES(true) ON CONFLICT DO NOTHING;

-- Calculate a future wall-clock occurrence in Eastern time, including DST changes.
CREATE OR REPLACE FUNCTION hanks_audit.next_time(cadence text, weekday integer, local_time time, anchor timestamptz)
RETURNS timestamptz LANGUAGE plpgsql STABLE AS $$
DECLARE d date := (anchor AT TIME ZONE 'America/New_York')::date; candidate timestamptz;
BEGIN
  IF cadence='weekly' THEN d := d + ((weekday - EXTRACT(DOW FROM d)::integer + 7) % 7); END IF;
  candidate := (d + local_time) AT TIME ZONE 'America/New_York';
  IF candidate <= anchor THEN
    d := d + (CASE WHEN cadence='weekly' THEN 7 ELSE 1 END);
    candidate := (d + local_time) AT TIME ZONE 'America/New_York';
  END IF;
  RETURN candidate;
END $$;

-- Lock each due schedule before advancing its clock and creating its work.
-- One outstanding run per schedule prevents duplicate work/bursts after downtime.
CREATE OR REPLACE FUNCTION hanks_audit.enqueue_due(anchor timestamptz)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE s hanks_audit.schedules%ROWTYPE; rid uuid; n integer := 0;
BEGIN
  FOR s IN SELECT * FROM hanks_audit.schedules WHERE enabled AND NOT deleted AND next_run_at <= anchor FOR UPDATE SKIP LOCKED LOOP
    UPDATE hanks_audit.schedules SET next_run_at=hanks_audit.next_time(s.cadence,s.weekday,s.local_time,anchor) WHERE id=s.id;
    rid := NULL;
    INSERT INTO hanks_audit.runs(schedule_id,schedule_name,source,scheduled_for)
      VALUES(s.id,s.name,'scheduled',s.next_run_at) ON CONFLICT DO NOTHING RETURNING id INTO rid;
    IF rid IS NOT NULL THEN
      INSERT INTO hanks_audit.tasks(run_id,path) SELECT rid,value FROM jsonb_array_elements_text(s.paths);
      n := n+1;
    END IF;
  END LOOP;
  RETURN n;
END $$;

CREATE OR REPLACE FUNCTION hanks_audit.enqueue_now(sid uuid, anchor timestamptz)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE s hanks_audit.schedules%ROWTYPE; rid uuid;
BEGIN
  SELECT * INTO s FROM hanks_audit.schedules WHERE id=sid AND NOT deleted FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  INSERT INTO hanks_audit.runs(schedule_id,schedule_name,source,scheduled_for)
    VALUES(s.id,s.name,'on-demand',anchor) ON CONFLICT DO NOTHING RETURNING id INTO rid;
  IF rid IS NOT NULL THEN
    INSERT INTO hanks_audit.tasks(run_id,path) SELECT rid,value FROM jsonb_array_elements_text(s.paths);
  END IF;
  RETURN rid;
END $$;

-- Serialize all edits and cap the shared scheduled watchlist at 30 distinct URLs.
-- A schedule's selected paths are a snapshot, not a browser-local watchlist pointer.
CREATE OR REPLACE FUNCTION hanks_audit.save_schedule(sid uuid, rev integer, nm text, en boolean, cad text, wd integer, tm time, pp jsonb)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE current_count integer; path_count integer; affected integer;
BEGIN
  PERFORM pg_advisory_xact_lock(783215);
  IF sid IS NULL THEN
    SELECT count(*) INTO current_count FROM hanks_audit.schedules WHERE NOT deleted;
    IF current_count>=6 THEN RETURN 'limit'; END IF;
  END IF;
  SELECT count(DISTINCT p) INTO path_count FROM (
    SELECT jsonb_array_elements_text(paths) AS p FROM hanks_audit.schedules WHERE NOT deleted AND (sid IS NULL OR id<>sid)
    UNION ALL SELECT jsonb_array_elements_text(pp)
  ) paths;
  IF path_count>30 THEN RETURN 'paths'; END IF;
  IF sid IS NULL THEN
    INSERT INTO hanks_audit.schedules(name,enabled,cadence,weekday,local_time,paths,next_run_at)
    VALUES(nm,en,cad,wd,tm,pp,CASE WHEN en THEN hanks_audit.next_time(cad,wd,tm,now()) END);
  ELSE
    UPDATE hanks_audit.schedules SET name=nm,enabled=en,cadence=cad,weekday=wd,local_time=tm,paths=pp,
      next_run_at=CASE WHEN en THEN hanks_audit.next_time(cad,wd,tm,now()) END,updated_at=now(),revision=revision+1
      WHERE id=sid AND revision=rev AND NOT deleted;
    GET DIAGNOSTICS affected = ROW_COUNT;
    IF affected=0 THEN RETURN 'conflict'; END IF;
  END IF;
  RETURN 'ok';
END $$;
