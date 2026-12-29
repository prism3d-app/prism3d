-- The digest binds the exact broker registration, issuer and subject.
create table hosted_link_cutoffs (
    identity_digest blob not null primary key check (length(identity_digest) = 32),
    revoked_at text not null
) strict;
create index hosted_link_cutoffs_revoked_at on hosted_link_cutoffs (revoked_at);
