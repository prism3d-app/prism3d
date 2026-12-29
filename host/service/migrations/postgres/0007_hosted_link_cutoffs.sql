-- The digest binds the exact broker registration, issuer and subject.
create table hosted_link_cutoffs (
    identity_digest bytea primary key check (octet_length(identity_digest) = 32),
    revoked_at timestamptz not null
);
create index hosted_link_cutoffs_revoked_at on hosted_link_cutoffs (revoked_at);
