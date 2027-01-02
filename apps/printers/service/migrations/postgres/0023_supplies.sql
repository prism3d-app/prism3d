-- Keep counted stock and its purchase history together. No rows become individual parts.
ALTER TABLE printer_parts RENAME TO printer_supplies;
ALTER TABLE printer_part_movements RENAME TO printer_supply_movements;
ALTER TABLE printer_supply_movements RENAME COLUMN part_id TO supply_id;
ALTER TABLE printer_supply_movements RENAME COLUMN part_revision TO supply_revision;
ALTER TABLE printer_part_orders RENAME TO printer_supply_orders;
ALTER TABLE printer_part_order_lines RENAME TO printer_supply_order_lines;
