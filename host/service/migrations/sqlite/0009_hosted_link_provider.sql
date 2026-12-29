-- Existing links have no attested label until the next verified sign-in.
alter table hosted_identity_links
    add column provider text check (provider in ('google', 'github'));
