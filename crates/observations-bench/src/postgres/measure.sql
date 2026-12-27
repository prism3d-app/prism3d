-- Only aligned windows are used: a query always includes a whole minute or none of it.
CREATE VIEW inventory AS
  SELECT count(*) AS stored, count(*) FILTER (WHERE received > 1) AS minutes,
         sum(received) AS inputs, sum(valid) AS valid_inputs, min(t) AS oldest,
         bit_xor(hash_record_extended(h, 0)) AS fingerprint
    FROM history h;

CREATE FUNCTION graph_bytes() RETURNS bigint LANGUAGE sql AS $$
  SELECT pg_total_relation_size('samples') +
         coalesce(pg_total_relation_size(to_regclass('minutes')), 0)
$$;

CREATE FUNCTION wal_bytes() RETURNS bigint LANGUAGE sql AS $$
  SELECT sum(size) FROM pg_ls_waldir()
$$;

-- Linux proportional set size apportions shared mappings across processes.
-- Include the postmaster (absent from pg_stat_activity), not psql or Docker.
CREATE FUNCTION server_kib() RETURNS bigint LANGUAGE sql AS $$
  WITH processes AS (
    SELECT pid FROM pg_stat_activity
    UNION SELECT split_part(pg_read_file('postmaster.pid'), E'\n', 1)::int
  )
  SELECT sum(substring(pg_read_file('/proc/' || pid || '/smaps_rollup', 0, 4096)
                       FROM E'\nPss:\\s+(\\d+)')::bigint)
    FROM processes
$$;

CREATE UNLOGGED TABLE writes(
  boundary bigint, started timestamptz, finished timestamptz,
  relation_bytes bigint NOT NULL DEFAULT graph_bytes(),
  wal_bytes bigint NOT NULL DEFAULT wal_bytes(),
  pss_kib bigint NOT NULL DEFAULT server_kib()
);

-- Each reader takes one snapshot, including both tiers. Finish materializing
-- the ordered chart before stopping its timer, but don't time dblink transfer.
CREATE FUNCTION probe(width bigint, channels integer, low bigint, high bigint)
RETURNS TABLE(started timestamptz, finished timestamptz, points bigint, digest text)
LANGUAGE plpgsql AS $$
BEGIN
  started := clock_timestamp();
  SELECT count(*), md5(string_agg(c::text, ',' ORDER BY series, bin))
    INTO points, digest FROM chart(width, channels, low, high) c;
  finished := clock_timestamp();
  RETURN NEXT;
END $$;

CREATE UNLOGGED TABLE probes(
  boundary bigint, hours int, started timestamptz, finished timestamptz,
  points bigint, digest text NOT NULL, PRIMARY KEY(boundary, hours)
);
CREATE PROCEDURE collect(bound bigint, hours int) LANGUAGE plpgsql AS $$
DECLARE reader text := 'reader' || hours;
BEGIN
  INSERT INTO probes SELECT bound, hours, result.*
    FROM dblink_get_result(reader) AS result(a timestamptz, b timestamptz, n bigint, d text);
  IF NOT FOUND THEN RAISE EXCEPTION 'missing reader result'; END IF;
  -- libpq needs the trailing empty result before accepting the next query.
  PERFORM * FROM dblink_get_result(reader) AS result(a text);
END $$;

SELECT dblink_connect('reader6', 'host=/tmp dbname=postgres options=-csearch_path=trial,public') AS short,
       dblink_connect('reader168', 'host=/tmp dbname=postgres options=-csearch_path=trial,public') AS long
\gset
CHECKPOINT;
