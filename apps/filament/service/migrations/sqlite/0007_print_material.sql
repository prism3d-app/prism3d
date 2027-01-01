alter table spool_prints add column wear_material text
    check (wear_material is null or json_valid(wear_material));
