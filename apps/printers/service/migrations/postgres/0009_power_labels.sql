-- Display only. Never identify an outlet by this label or a legacy entity name.
alter table printer_power_assignments add column device_name text;
