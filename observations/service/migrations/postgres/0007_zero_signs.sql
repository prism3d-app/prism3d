-- Preserve zero signs independently of numeric conversion during export.
-- NULL means the original writer did not record this evidence.
alter table observations add column zero_signs integer
    check (zero_signs between 0 and 3)
    check ((zero_signs & 1) = 0 or (value is not null and value = 0))
    check ((zero_signs & 2) = 0 or (target is not null and target = 0));
