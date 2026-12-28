-- Document format fence. A v2 reader ignores unknown JSON fields and would
-- send without testing the condition. Its SQLx migrator must reject this
-- database. Existing rules, history and uncertain attempts need no rewrite:
-- absent condition fields mean there was no independent test.
SELECT 1;
