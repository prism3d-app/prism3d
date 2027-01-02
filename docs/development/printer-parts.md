# Individual printer parts

Printers owns individual part records. A part can have an optional hardware catalog
reference, but its place, purchase and history belong to the workshop, not the
[hardware catalog](https://github.com/prism3d-app/prism3d-architecture/blob/main/docs/adr/0004-hardware-catalog.md).

The private `/api/printers/parts` routes create and read individual records.
Counted supplies use `/api/printers/supplies`; their stock adjustments and invoice
receipts never create individual parts. Maintenance's counted stock use also
reads supplies. Existing count records and their purchase history are kept in
the counted store, not converted into individual parts.

Supply list responses include the supported `categories` as `{ id, name }`
choices. Supply records carry a nullable `category` ID. Category edits use the
same revision check as other supply details and do not alter stock or its history.
The `Needs attention` view selects supplies whose on-hand count is at or below
their recorded reorder level; a missing level does not trigger it.

`POST /api/printers/parts` accepts one draft and an optional quantity and returns
`{ ids }`. The records and opening history are saved together. Select a shelf or
Holding when adding several parts; one printer position cannot hold a batch.
Each new part without an explicit code gets its own generated code. A custom
part can omit purchase details, use the `other` kind, and record an optional
`details.added_on` date no later than today's UTC date. That date does not change
the opening history entry's `logged_at` audit timestamp.

`PUT /api/printers/parts/{id}/catalog` takes the revision last read and a catalog
entry and size reference, or `null` for both to unlink. The catalog stores the
published facts, not the workshop record. Printers stores only the association
and reads the facts from the [bundled browser catalog](../adr/0038-bundled-hardware-catalog.md);
it does not save a copy of catalog fit, limits or flow. Size identity uses the
published variant and dimensions rather than its position in a list.
Linking and unlinking leave the part's custom details and location intact and
record a history event without changing when the part arrived at that location.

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

Printer cards share `GET /api/printers/parts/fitted`, a read of current placements with only
printer ID, position, part name, and kind. A committed fitting change invalidates that read on the
printer event stream. It does not change printer status and does not query a printer.
The Fitted screen uses the existing move contract to choose a plate from stock. The chooser
reuses the current plate's exact fitting position and replacement revision, or uses `Bed` when
nothing is recorded there. It asks the person to review inventory if there are several fitted
plates or the unassigned bed position is already occupied by a different part.
The part list projects the source of the latest placement for fitted parts. Catalog and wear
changes do not change it. Fitted uses the same permitted display-name lookup as part history for
placements chosen by a person; without a display name, it still shows that a person chose it.

When adding a saved printer, Machines creates its explicit, unconditional factory fittings in
the same transaction. It only uses the pinned catalog's default setup for that exact model ID;
compatible spares and other models' or variants' fittings are not defaults. Only explicitly
catalogued positions become part records. Opening history identifies the factory setup and catalog
release, not a printer report. These parts have
no purchase details. Editing or reconnecting an existing printer does not create them again.

The job journal retains a printer-reported print duration at opening and at the
matching native terminal report. These are milliseconds of print time, not
wall time, and either can be absent. Do not assign a duration from a similarly
named print or extrapolate missing values from job progress. Existing jobs and
printers that did not report a duration with the native job ID keep unknown
evidence. Moonraker's separate history and timing responses do not prove that
pairing. Bambu's LAN report does not provide a verified job duration.

At job opening, Machines records the fitted parts under the printer's placement
lock. At close it records the difference between valid opening and terminal
durations against each part that stayed fitted. Catalog edits do not change a
fitting. Moving a part away and back is still a move; the job counter cannot
be split across such a change, so that job contributes no measured time to
that part. A successful job counts one print for its single recorded plate
if it stayed fitted. Failed and stopped jobs can contribute measured time,
but do not count as finished prints. The list and detail routes both return
nullable `wear` totals, including `print_ms` and `prints`, from the same
per-part contributions. No evidence is distinct from zero. The list reads
its totals in one grouped query, not by opening each part's detail.

Marks and corrections require the inventory grant and, for a fitted part, the same printer
assignment grant as catalog changes. They advance the part revision and append a history event
without changing the fitting. A correction records the previous and chosen totals and sets a
baseline at that revision. The printer lock orders corrections against job close. Only jobs
whose contribution closed at or after the baseline revision add to it; late evidence for
earlier jobs still updates its journal contribution without changing the owner's corrected total.
Corrections also check the displayed totals, since a completed job can change wear without
changing the part revision.

`wear.planned_filament_mg` is a slicer estimate, not a measured stock deduction.
Machines counts it only for a successful native job observed before printing,
when the complete feed plan was stable and the tracked nozzle stayed fitted.
Bambu H2S and P2S have one fixed nozzle path and need one recorded nozzle.
On H2D and H2D Pro, the two external holders have explicit routes: holder 255
feeds the fitting position `nozzle:bambu:right`, and 254 feeds
`nozzle:bambu:left`. These exact keys opt a tracked nozzle into the corresponding
route. A display name, the active heater, or a dual-head AMS slot does not
identify the nozzle. Partial routing does not establish a nozzle's total
weight. A changed plan cannot establish either estimate.

`wear.planned_abrasive_filament_mm` counts known abrasive filament in
millimeters of input filament, estimated from Bambu's `used_m` slicer data.
It does not require or estimate elapsed time. Each feed contributes only to
its verified nozzle, including on multi-nozzle and mixed-material jobs.
Missing lengths, changed spools, unknown routes, and unknown materials
contribute nothing; an incomplete result is an estimate of the known
abrasive portion only.
Zero requires complete evidence that the nozzle's planned feeds were
non-abrasive (or a positive length small enough to round to zero).

At a verified finish, Machines queues eligible lengths with the exact usage
feed and fact IDs. The optional worker uses the job-scoped Filament
reader outside the Machines write transaction. A successful reread replaces
that job's contribution; a temporarily unavailable owner leaves the last
accepted result in place. Missing answers on recent jobs retry within a
minute. Settled and older answers are rechecked hourly so explicit attribution
corrections can revise totals without replaying or double-counting the job.
It never converts weight to length or replaces a material answer with a
printer label or the currently fitted spool.

Shared stock reads require workshop admission. Changes require the existing
inventory grant and, for each printer a move touches, that printer's assignment
grant. These routes record a person's observation; they send no printer commands.
