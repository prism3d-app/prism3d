---
id: settings.capture
title: Choose which readings to keep
---

Open **Settings → Capture** as an Admin on an installation that supports it.
Recording starts off. Changing what you keep doesn’t change live monitoring,
how often devices report, or the threshold for adding a print to history.
You can prepare a schedule even before any channels are registered.

## Choose a starting point

**Workshop defaults** apply unless a profile, device or individual series
sets a more specific value. An unset workshop value is off.

Choose **New profile**, give it a name and pick a starting schedule.
**Custom** starts with every value inherited. **Monitoring only** turns
every purpose off. **Diagnostics** keeps every graph reading and **Full
archival** selects every archive input; both inherit the other purposes.
Creating a profile doesn’t assign it to any devices. Editing an existing
profile can affect every device using it.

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

## Review before saving

Select **Review changes** and check the values and counts. More specific
overrides stay in place. **Apply change** saves the reviewed settings.
If the settings changed or a save couldn’t be confirmed, reload and check
what was saved before making a new edit. You’ll need a new review.
Losing access or changing profiles clears your draft.

## Change one reading or device

Under **Devices**, choose the device, state and purpose for a reading.
Check the source and generation before editing. A missing reading isn’t
zero, and a new generation doesn’t take over the old one’s settings.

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
automation input** for that reading and state. Compare the required detail
with the proposed setting before you apply it. Graph history isn’t a
substitute. Capture never changes a rule or increases detail on its own.

If evidence was interrupted, wait for a complete new sequence after the
reading returns. Re-enabling capture doesn’t fill older gaps. Check the
binding in Devices and the rule in Automations where those are available.
