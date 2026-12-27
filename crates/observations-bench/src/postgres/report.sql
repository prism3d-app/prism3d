SELECT 'columns', 'pg_inventory', 'stored', 'minutes', 'inputs', 'valid_inputs', 'oldest', 'fingerprint';
SELECT 'pg_inventory', :retained_stored, :retained_minutes, :retained_inputs,
       :retained_valid_inputs, :retained_oldest, :retained_fingerprint;

SELECT 'columns', 'pg_trial', 'workload', 'layout', 'received', 'stored', 'minutes', 'removed',
       'write_ms', 'prune_ms', 'loaded_bytes', 'pruned_bytes', 'peak_relation_plus_wal_bytes',
       'wal_insert_bytes', 'prune_wal_insert_bytes', 'peak_server_pss_kib', 'redo_span_bytes';
SELECT 'pg_trial', :'workload', :'layout', :loaded_inputs, :loaded_stored, :loaded_minutes,
       :loaded_stored - :retained_stored,
       round(extract(epoch FROM sum(finished - started)) * 1000, 3),
       round(extract(epoch FROM :'finished'::timestamptz - :'started'::timestamptz) * 1000, 3),
       :loaded_bytes, graph_bytes(), max(relation_bytes + wal_bytes),
       pg_wal_lsn_diff(:'loaded_lsn', :'initial_lsn'),
       pg_wal_lsn_diff(:'pruned_lsn', :'loaded_lsn'), max(pss_kib),
       pg_wal_lsn_diff(:'pruned_lsn', (pg_control_checkpoint()).redo_lsn)
  FROM writes;

SELECT 'columns', 'pg_probe', 'workload', 'layout', 'end_hour', 'window_hours',
       'points', 'digest', 'elapsed_ms', 'overlapped_write';
SELECT 'pg_probe', :'workload', :'layout', p.boundary / 3600, p.hours, p.points, p.digest,
       round(extract(epoch FROM p.finished - p.started) * 1000, 3),
       (p.started < w.finished AND w.started < p.finished)::int
  FROM probes p JOIN writes w USING (boundary) ORDER BY p.boundary, p.hours;

SELECT 'columns', 'pg_concurrent', 'workload', 'layout', 'window_hours', 'reads', 'p95_ms';
SELECT 'pg_concurrent', :'workload', :'layout', p.hours, count(*),
       round(percentile_disc(0.95) WITHIN GROUP
             (ORDER BY extract(epoch FROM p.finished - p.started) * 1000), 3)
  FROM probes p JOIN writes w USING (boundary)
 WHERE p.started < w.finished AND w.started < p.finished
 GROUP BY p.hours ORDER BY p.hours;

SELECT dblink_disconnect('reader6') AS short, dblink_disconnect('reader168') AS long \gset
