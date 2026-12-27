-- SQLite REAL can persist -0.0 as integer zero. Bit 0 records the value
-- sign, bit 1 the target sign. NULL means the original signs are unknown.
alter table observations add column zero_signs integer
    check (zero_signs between 0 and 3)
    check ((zero_signs & 1) = 0 or (value is not null and value = 0))
    check ((zero_signs & 2) = 0 or (target is not null and target = 0));
