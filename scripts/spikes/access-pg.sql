-- Synthetic projections only. Each root has one immutable read boundary.
CREATE TABLE item (
  id int PRIMARY KEY, scope int NOT NULL, updated int NOT NULL, body jsonb NOT NULL
);
INSERT INTO item
SELECT n, (n-1)%100, n, jsonb_build_object('resourceType','Task','id',n::text,'status','requested','intent','order')
FROM generate_series(1,100000) n;
CREATE INDEX ON item (scope,updated DESC);
CREATE INDEX ON item (updated DESC);
-- Version and edge visibility both depend on the owning resource.
CREATE TABLE revision AS SELECT id, body FROM item;
CREATE INDEX ON revision (id);
CREATE TABLE edge AS SELECT id AS src, id+1 AS dst FROM item WHERE id<100000;
CREATE INDEX ON edge(src);
ANALYZE item;
ANALYZE revision;
ANALYZE edge;
SET plpgsql.check_asserts=on;
CREATE ROLE reader;
GRANT SELECT ON item,revision,edge TO reader;
ALTER TABLE item ENABLE ROW LEVEL SECURITY;
CREATE POLICY visibility ON item FOR SELECT TO reader
 USING (scope = ANY(nullif(current_setting('stoke.allowed',true),'')::int[]));
ALTER TABLE revision ENABLE ROW LEVEL SECURITY;
CREATE POLICY versions ON revision FOR SELECT TO reader
 USING (EXISTS (SELECT FROM item WHERE item.id=revision.id));
ALTER TABLE edge ENABLE ROW LEVEL SECURITY;
CREATE POLICY links ON edge FOR SELECT TO reader
 USING (EXISTS (SELECT FROM item WHERE item.id=edge.src)
    AND EXISTS (SELECT FROM item WHERE item.id=edge.dst));

SET ROLE reader;
PREPARE total AS SELECT count(*) FROM item;
BEGIN;
SET LOCAL stoke.allowed='{0,1}';
EXECUTE total \gset
SELECT 1 / (:count = 2000)::int AS checked \gset
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM item)=2000;
  ASSERT (SELECT count(*) FROM revision)=2000;
  ASSERT (SELECT count(*) FROM edge)=1000;
  ASSERT (SELECT count(*) FROM item WHERE id=3)=0;
  ASSERT (SELECT array_agg(id ORDER BY id DESC) FROM
    (SELECT id FROM item ORDER BY updated DESC OFFSET 50 LIMIT 2) p)=ARRAY[97402,97401];
END $$;
COMMIT;
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM item); END $$;
BEGIN;
SET LOCAL stoke.allowed='{0}';
EXECUTE total \gset
SELECT 1 / (:count = 1000)::int AS checked \gset
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM item)=1000;
  ASSERT NOT EXISTS(SELECT FROM revision WHERE id=2);
  ASSERT NOT EXISTS(SELECT FROM edge);
END $$;
ROLLBACK;
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM item); END $$;
RESET ROLE;

-- Compare identical statements with an inline array or trusted transaction scope.
-- Owner executes the inline predicate baseline. Only the scratch harness can change roles.
CREATE FUNCTION sample(mode text, keys int[], statement text)
RETURNS TABLE (strategy text, allowed int, workload text, median_ms numeric, p95_ms numeric)
LANGUAGE plpgsql AS $$
DECLARE q text; t timestamptz; ms float8[] := '{}'; result int; expected int;
BEGIN
  SELECT count(*) INTO expected FROM item WHERE scope=ANY(keys);
  q := 'SELECT count(*) FROM (SELECT id FROM item WHERE ' ||
    CASE WHEN mode='inline' THEN format('scope=ANY(%L::int[])',keys) ELSE 'true' END ||
    CASE WHEN statement='page' THEN ' ORDER BY updated DESC LIMIT 50' ELSE '' END || ') p';
  IF mode='rls' THEN
    SET LOCAL ROLE reader;
    PERFORM set_config('stoke.allowed',keys::text,true);
  END IF;
  FOR i IN 1..33 LOOP
    t:=clock_timestamp();
    EXECUTE q INTO result;
    IF i>3 THEN ms:=array_append(ms,1000*extract(epoch FROM clock_timestamp()-t)); END IF;
    ASSERT result=CASE WHEN statement='page' THEN 50 ELSE expected END;
  END LOOP;
  RESET ROLE;
  RETURN QUERY SELECT mode,cardinality(keys),statement,
    round(percentile_disc(.5) WITHIN GROUP(ORDER BY v)::numeric,3),
    round(percentile_disc(.95) WITHIN GROUP(ORDER BY v)::numeric,3)
    FROM unnest(ms) v;
END $$;
SELECT stats.* FROM (VALUES (1),(10),(80)) k(n)
CROSS JOIN (VALUES ('inline'),('rls')) a(m)
CROSS JOIN (VALUES ('page'),('count')) w(s)
CROSS JOIN LATERAL sample(m,ARRAY(SELECT generate_series(0,n-1)),s) stats
ORDER BY n,s,m;

-- Force a single parameter lookup per statement. Recheck the same prepared
-- statement on the same connection after changing the access set.
ALTER POLICY visibility ON item USING
 (scope = ANY((SELECT nullif(current_setting('stoke.allowed',true),'')::int[])::int[]));
SET ROLE reader;
BEGIN;
SET LOCAL stoke.allowed='{0,1}';
EXECUTE total \gset
SELECT 1 / (:count = 2000)::int AS checked \gset
DO $$ BEGIN ASSERT (SELECT count(*) FROM edge)=1000; END $$;
SET LOCAL stoke.allowed='{0}';
EXECUTE total \gset
SELECT 1 / (:count = 1000)::int AS checked \gset
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM edge); END $$;
COMMIT;
DO $$ BEGIN ASSERT NOT EXISTS(SELECT FROM item); END $$;
RESET ROLE;
SELECT stats.* FROM (VALUES (1),(10),(80)) k(n)
CROSS JOIN (VALUES ('page'),('count')) w(s)
CROSS JOIN LATERAL sample('rls',ARRAY(SELECT generate_series(0,n-1)),s) stats
ORDER BY n,s;

-- A public-heavy distribution. Keep a private-only search as the sparse case.
UPDATE item SET scope=0 WHERE scope<95;
VACUUM ANALYZE item;
SET random_page_cost=1.1;
SET ROLE reader;
BEGIN;
SET LOCAL stoke.allowed='{0}';
DO $$ BEGIN ASSERT (SELECT count(*) FROM item)=95000; END $$;
COMMIT;
BEGIN;
SET LOCAL stoke.allowed='{99}';
DO $$ BEGIN ASSERT (SELECT count(*) FROM item)=1000; END $$;
COMMIT;
RESET ROLE;
SELECT k.keys, w.s, stats.median_ms, stats.p95_ms FROM (VALUES (ARRAY[0]),(ARRAY[99])) k(keys)
CROSS JOIN (VALUES ('page'),('count')) w(s)
CROSS JOIN LATERAL sample('rls',keys,s) stats;
