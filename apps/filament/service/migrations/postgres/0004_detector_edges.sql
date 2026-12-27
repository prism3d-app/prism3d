-- Older rows cannot prove the original sub-microsecond detector boundaries.
alter table dryer_sessions add column detector_edges jsonb;
