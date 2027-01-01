---
id: settings.capture
title: Choose which readings to keep
---

**Settings → Capture** is for Admins and needs an installed capture service. Current packages don't enable this screen. If the category is missing, that does not mean someone turned off an existing schedule or that live monitoring is unavailable.

On an installation with Capture, **Capture unavailable** with **Try again** means settings couldn't load. Try again before assuming recording is off. **No channels registered yet** means the settings loaded but there are no readings to assign. You can still prepare a schedule.

Recording starts off. Changing what you keep doesn’t change live monitoring,
how often devices report, or the threshold for adding a print to history.

## Choose a starting point

**Workshop defaults** apply unless a profile, device or individual series
sets a more specific value. An unset workshop value is off.

Choose **New profile**, give it a name and pick a starting schedule.
**Custom** starts with every value inherited. **Monitoring only** turns
every purpose off. **Diagnostics** keeps every graph reading and **Full
archival** selects every archive input; both inherit the other purposes.
Creating a profile doesn’t assign it to any devices. Editing an existing
profile can affect every device using it.

## Assign or remove a profile

Choose **Assign** beside a profile. Select individual devices or use
**Select all**. Check the previous profile, readings and linked printer
or place. A device can use only one profile at a time.

If two devices have the same name, compare the identifiers beside them.
Capture also shows identifiers when a name is missing. A replacement
doesn’t inherit an assignment, even if you reuse the name.

Choose **Unassign** to remove the profile from selected devices, including
devices that no longer report readings. They return to workshop defaults
where there isn’t a device or reading override. Explicit **Off** stays off.

Review the selected devices. Check the values and sources for every affected
reading, including states the device isn’t in now. A rule can lose required
detail without being disabled. An archive rule becomes dormant if any of
its devices no longer uses the required profile. Assignment alone doesn’t
guarantee a recording.

Choose **Apply together** to save the selection in one change, or **Cancel**
to go back without saving. If devices or bindings changed, reload the list,
select again and check a fresh review. No past gaps are filled.

## Sampling by state

Choose a state, then a purpose. Graph history, the buffer before an event,
archive input and ordered automation input have independent schedules.
Turning off graph history alone doesn’t turn off automation input. Reducing
the detail an automation receives can make its rule unavailable.

- **Inherit** follows the workshop value, including future changes.
- **Off** stops this purpose even if the workshop enables it.
- **On change** keeps changes, including changes to the target, quality or availability.
- **Interval** keeps readings at the chosen spacing, plus outage and recovery edges.
- **Every received reading** keeps each reading the device sends. No mode fills gaps.

Choose **Keep change** to update your draft. Use **Back** to choose another
state. Switching Settings categories keeps the draft for this visit.

## Keep graph history

Open **Graph history** in Workshop defaults or a profile. Keep captured
resolution or add tiers to group older readings. Set when each tier starts
and the interval it summarizes. Each tier must start later and use a wider
interval than the previous one. Summaries preserve counts and extremes.

Set an expiry later than the last tier or choose **No scheduled expiry**.
Shortening expiry can permanently remove older graph history. Longer
retention cannot bring it back. Expiry doesn't delete archives or ordered
automation inputs. To stop new graph readings, change sampling for that
state to **Off** instead.

## Before an event

Set both a time window and a maximum number of readings per series.
The buffer drops the oldest readings when either limit is reached.
Shortening a limit can discard buffered readings immediately. Raising
it won’t fill a gap. The buffer is temporary and cannot be opened as a
recording on its own. Only an eligible print can include a pre-event
window. Turning sampling off stops additions without erasing earlier evidence.

Graph and buffer limits inherit independently. Reset one to follow the
workshop choice again. Limits never turn sampling on.

## Keep session archives

Open **Session archives** in a profile when the installation offers it.
Choose the printer or drying place, eligible outcomes and readings.
A target can use only one profile for archives. Assign that profile to
all selected devices and enable archive input in the relevant states.
Sampling alone doesn't create a recording.

Choose an approved **Storage policy**. If it changes or becomes unavailable,
reload and select a policy again. No replacement is chosen automatically.
If several targets lost their policies, choose a replacement or turn off
archiving for each affected target. Review them together before saving.
Set how many days to keep new recordings after a session ends, or choose
**No automatic expiry**. Set a maximum reading count for the whole session.
Readings use that budget in selection order, including any pre-event readings.

Review the changes before applying them. Turning off archives stops new
recordings for that target. It doesn't delete existing recordings or change
graph history. A verified recording can have gaps, for example when the
reading limit was reached. An unfinished or failed publication can't be read.

## Review before saving

Select **Review changes** and check the values and counts. More specific
overrides stay in place. **Apply change** saves the reviewed settings.
If the settings changed or a save couldn’t be confirmed, reload and check
what was saved before making a new edit. You’ll need a new review.
Losing access or changing profiles clears your draft.

## Change one reading or device

Under **Devices**, choose the device, state and purpose for a reading.
Check which reading you’ve selected, such as the bed or nozzle. A missing
reading isn’t zero, and a new generation doesn’t take over the old one’s
settings.

Choose **This reading** to override just that channel, or **This device**
to change all its readings that don’t have their own override. For each
state and purpose, the reading takes priority, then the device, then its
assigned profile, then the workshop default.

**Off** blocks that purpose even if the profile turns it on later. Choose
**Inherit**, then **Review changes** to see which value would take over.
**Reset to inherit** removes just that choice. A more specific override
can keep a reading unchanged.

## Recover an automation input

An input can be off or lack the detail a rule needs. Review **Ordered
automation input** for that reading and state. Check the affected rule
and compare its required detail with the proposed setting. Graph history isn’t a
substitute. Capture never changes a rule or increases detail on its own.

If evidence was interrupted, wait for a complete new sequence after the
reading returns. Re-enabling capture doesn’t fill older gaps. Check the
binding in Devices and the rule in Automations where those are available.
