-- Older rows cannot prove the original sub-microsecond detector boundaries.
alter table dryer_sessions add column detector_edges text
    check (detector_edges is null or json_valid(detector_edges));
