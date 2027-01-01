# Individual printer parts

Printers owns individual part records. A part can have an optional hardware catalog
reference, but its place, purchase and history belong to the workshop, not the
[hardware catalog](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/adr/0004-hardware-catalog.md).

The private `/api/printers/parts` routes create and read individual records.
Counted supplies use `/api/printers/supplies`; their stock adjustments and invoice
receipts never create individual parts. Maintenance's counted stock use also
reads supplies. Existing count records and their purchase history are kept in
the counted store, not converted into individual parts.

`POST /api/printers/parts/{id}/moves` takes the revision last read and a
destination: Holding, a named shelf or bin, a named position on a saved printer,
or retirement. Positions are identified by the printer ID and the exact
position name after trimming. Describe a different fitting point with a
different name. Shelves and Holding can hold any number of parts.

A move and its history entry commit together. The list returns a nullable
`return_shelf` alongside each part and revision for the replacement preview.
To move to an occupied position, include `replacement: { id, revision }` for
the fitted part shown in the preview. The server matches that part and revision
against the position, then returns it to its last shelf or bin, or Holding if
there is none. Both relocations and history entries commit or roll back together.
A stale revision returns `part_changed`; an unconfirmed or different occupant
returns `part_position_occupied` without moving either part.

Retirement frees the position, but the record and its history remain readable.
Before removing a printer, move any parts still fitted to it. Previous printer
positions remain in move history even after removal.

Shared stock reads require workshop admission. Changes require the existing
inventory grant and, for each printer a move touches, that printer's assignment
grant. These routes record a person's observation; they send no printer commands.
