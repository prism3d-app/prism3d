# Design mandates

These are rules for how the workshop behaves. The colors, type, spacing, radius and logo are in [tokens.md](tokens.md).

## Which designs to use

Start with the [file for the product area](figma.md#how-the-files-are-organized). Its Start here page lists every workflow. Use the [Prism3D · Library](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=0-1) for shared styles, controls and navigation. For each workflow, follow the approved interactive frames linked by the issue or these mandates. An interactive example alone does not authorize a feature.

Do not implement from the original **Prism3D Design** file, **Prism3D — Design Archive**, reference or superseded pages, or hidden earlier layouts. Proposals and explorations need explicit approval. If an issue links to an old design or the intended frame is unclear, ask which current design to follow.

Each product area has its own file. If an issue still links to the original file, find the same screen in the area's file. If it is not there, ask before building it.

Rebuilding a screen from [Lit elements](../adr/0008-frontend-composition.md#the-element-contract) without changing what people see or do needs no Figma work. Take changes to navigation, appearance or behavior to the dedicated Figma thread first. See [Working in Figma](figma.md) for how to review, edit and hand off a design.

The library's Foundations and Components pages are the source of truth for tokens and shared controls ([ADR 0031](../adr/0031-figma-source-of-truth.md)). A change there reaches the code through the export: a thread with Figma access exports the tokens and the component spec, and the same pull request commits the export and makes the code agree. Checks read the committed export, so a design that is ahead of the code fails nothing. [Exporting from Figma](figma-export.md) gives the steps for tokens and the component spec. The stylesheet and [tokens.md](tokens.md) are generated; [Playwright checks the mapped controls](../development/testing.md#component-mappings).

## The screen

Use the [app link rules](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=62-796).
Use a real, underlined text link (`link`) for a destination inside the app. Use `accent` even after a
visit, and `ink` on hover or focus. In a sentence or note, keep the link where it was written.
Inherit the surrounding type and line height. Let long labels and addresses wrap. Use the same
style for section jumps, breadcrumbs, the phone back link and standalone links such as **Open in Help**.
Leave the current crumb plain. List related links one per line. On a phone, keep a 44 px tap target
when the link is the only target in its row.

External text links (`external-link`) follow the same rule, but add ↗ and turn `muted` after a visit.
In Help, keep the internet notice. Give links and chips a 2 px `accent` keyboard focus ring with
2 px clearance.

Use [chips](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=29-2) for choices:
filters, tags and tabs within a page, including Settings categories. Keep navigation rows and menus
intact. **Learn more** and similar contextual Help actions remain buttons and use the compact
[Chip / Learn more](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=29-7)
(`help-learn`): Secondary type with 2 px by 8 px padding. On a Settings card it ends the title row,
after the scope and any action such as **Reset**, and takes no row of its own. A card whose
title is a bare heading gets a title row for it.

The workshop keeps navigation in view while pages scroll. The [expanded sidebar and icon rail](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=63-143) show the same primary destinations in the same order and keep the mark at the top. The width button stays at the bottom even in a [short window](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=63-301), where the middle can scroll independently. Rail links and the expand button keep their accessible names and show labels on hover or keyboard focus. Below the divider, the [expanded sidebar](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=63-143) shows About Prism3D (About Filament in standalone Filament) with the GitHub icon on its right, then Help, then [Automations](https://www.figma.com/design/MAiRrfrQp2MLPBEcNGhAsO?node-id=3-818) for Admins, then Settings, then [Sign out](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=60-208), then the [theme](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=60-205). The About row is 44px high, with a 2px gap before the 40px Help row. To reach Help, Automations, Settings, Sign out or the theme from the rail, expand it first.

A design that stays open while the person is in another destination has [one link after the main destinations](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=12-293), with its name and state. Compare the active child, not its group: Library shows the link to CAD even with Workspace closed, and CAD itself does not show it. The shortcut is never shown as selected. The [rail](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=12-1980) shows its icon, and its full label on hover or keyboard focus. A [phone-width window](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=12-3204) shows a status pinned under the header instead, without a link. An agent that [stopped on an error](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=12-580) uses the danger colors in all three.

**[Printers](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=63-733)**, **[Filament](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=63-1155)** and **Workspace** are disclosures, not links. Printers lists All printers, Print queue, Maintenance, Parts & supplies and Timelapses. Filament lists My spools, Catalog and Places. Pages do not repeat these links; keep buttons that act, such as Add printer, on the page. In the expanded sidebar and the icon rail, briefly hovering over a group previews its links. Moving to another group keeps the preview, so rows do not move under the pointer. Leaving the groups closes every preview after a short grace period; a focused link stays visible until focus leaves. Clicking or opening with the keyboard keeps a group open without waiting, even when another group opens. On navigation, open the group containing the new page and close the others. In the [rail](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=63-246), only one list is open at a time. Activate the icon to pin it until opening another group, activating the icon again, clicking outside, pressing Escape or choosing a destination. In the [phone menu](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=12-2896), tap the row. Group rows have no chevrons. Only the child links navigate or check for unsaved work. Tab reaches the links; Escape or Left closes the group and returns focus. Use 44px targets and keep the focused link visible in short windows. Mark the current destination, not the disclosure or the session return link. Phone menus omit editors; every layout omits unavailable destinations.

Sign out and the theme belong to the shell, not to Settings. Keep the shell and its sidebar off the sign-in screen. Sign out posts to `/logout`; omit it under Home Assistant ingress. Tab order after Settings is Sign out, the theme, then the width button. The browser remembers the sidebar width, separately from the profile and fleet layout.

Both roles can change the [theme](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=60-205).
In the expanded sidebar and phone menu, use a single row of icon-only native radios labelled
**Theme**. Show each choice's accessible name on hover and keyboard focus: Light (sun), Dark
(moon) and System (monitor). Tab stops once, the arrow keys change the selection and a 2 px
accent ring follows focus. Place the 116 × 28 px group 8 px from the start of a 32 px row.
Use `bg` with a 1 px `line` border. Each segment is 36 × 24 px. Give the selected one a
`surface` background, a 1 px `field` border and an `ink` icon. Use `muted` for the other
icons. In both layouts, draw the Automations bolt with the same stroke as Settings and no fill.

[About Prism3D](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=63-487) is a disclosure in the expanded sidebar, not a dialog. The panel opens above the footer divider and keeps focus on the About button. Tab moves through the links and Close, then to the GitHub icon and the rest of the footer in order. Escape within the disclosure or activating Close returns focus to About. Report an issue opens the GitHub issue chooser without workshop details; License opens the repository's AGPL-3.0-or-later license. Show the installed version or build only when known. A [published build](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=63-605) adds Release notes, linking to its GitHub release or the releases list if the tag is unknown. All About links open in new tabs. There is no update check.

In the expanded sidebar, Help uses the same idle and current styles as Settings. About's label
and icon are muted when closed and use the active text color while the panel is open.
Opening About does not change which page is selected.

On narrow screens, the header stays in view and opens the [Workshop menu](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=63-875). It lists Automations, Settings and then Help after the primary destinations, then Sign out and the theme under the same rules as the sidebar, without About, GitHub or the prototype theme or scenario controls. Give each theme choice a tap area at least 44 px high without enlarging the visible control. Choosing a theme leaves the menu open. Only Admins see Automations. Users and Admins can open Help and Settings. Choosing a destination, tapping outside or pressing Escape closes the menu. If dismissal would hide the focused link, focus returns to the menu button.

Every release includes [Help](../adr/0030-help-and-published-docs.md) at `/help`. A bookmark at `/help/{app}/{page}` uses the two parts of a help ID. With no pages installed, show the empty home on [desktop](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=4-1092) and [phone](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=4-2136), without search, links or an error.

The [Help home](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=4-66) ([phone](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=4-1628)) lists General first, then the installed apps that publish pages, in sidebar order. Show each group's name while [loading](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=4-844) and its page titles as soon as they arrive. If [one index fails](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=4-955), keep that card in place. **Try again** reloads just that group.

On [desktop](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=4-213), keep search and contents beside the [article](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=5-9). On a [phone](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=4-1745), the article links back to its group. Neither layout has previous or next links at the end of an article. [Search](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=4-368) covers installed articles only. Help is the same for every profile. A [missing page](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=5-1779) offers search and the public docs, not a separate explanation for an absent app. Mark links out of Help with ↗ and an internet requirement.

In the desktop Help contents, each group folds independently. Open the current article's
group by default and start the others closed. Searching keeps the reader's choices and
includes pages in closed groups. The cards on Help home always show their page lists.

In Settings, **Learn more** opens a [Help panel](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=5-2465) beside the cards. It stays on its article across categories until explicitly replaced or closed. Where it cannot fit, use a [sheet](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=5-3449). A setting's **?** is a 14 px superscript ([Help / Question mark](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=60-206)) at the end of the label it explains, with a 24 px target. Its [description](https://www.figma.com/design/MMXkQPgyoyGtva2IuSgU4s?node-id=5-2342) opens under the mark, toward the text; only **Learn more** opens the longer entry, never focus. Do not give the mark a column or row of its own.

An Admin can connect a shared printer. Prism3D tries the connection before saving the printer, so a bad address does not leave an empty card. Users and Admins can then watch the printer and the job it is running.

The [Printers fleet view](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=6-353) starts at All printers, in order of Needs attention, Printing, Idle, then Offline, with names breaking ties. A status tile shows the whole-fleet count and filters to that status. Hide offline applies only to All printers. The Printing filter adds sorting by time left or estimated total duration, with unknown times last. Group by Printer model, Brand, or Location to show group headings, then use Only show to narrow to one group.

In the [fleet toolbar](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=6-1041), the search hint sits below its field. On wide screens, grouping and sort share the search row so the result count and cards do not move when controls disappear. On [narrow screens](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=6-2291), the controls sit below the count. Group by hides when zero or one printer is shown, but an active group restriction can still be cleared. Find a printer matches names or models across the full fleet, including offline printers; clearing it restores the previous view.

The fleet always offers **Cards**, **Compact**, and **Cameras** beside the result count. Cards and Compact use the same chevron after Camera and Options to show or hide details for one printer, including last-known readings on offline printers. In [Cards](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=7-6535), collapsing a card shows the same summary as [Compact](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=6-1526), with job progress, warnings, and the available quick actions. The fleet selector still says Cards. The [disclosure](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=7-7363) keeps keyboard focus on the chevron and leaves open camera feeds alone.

Cards remembers which cards were collapsed; Compact separately remembers which tiles were expanded. Search, filters, grouping, sorting, switching layouts, and the fleet's Add/Edit forms preserve those choices for the visit. A fresh visit (opening or reloading Printers) starts with the saved layout, all Cards open and all Compact tiles collapsed. Switching the fleet layout or changing a disclosure does not operate a printer or save a preference.

The [Cameras view](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=6-1939) puts the name, status, progress, file, layer, and light over a 16:9 feed. A chevron collapses one tile to a status row and stops its feed. The card button or red notice pill opens that printer's full card; its chevron returns to the camera. A printer without a camera has a labelled row and can still open its full card. Hiding these rows changes the result count, not the status filters or fleet totals. Collapse, full-card, and play choices last for the visit, even through filters and layout changes. Cameras playback does not turn on lights automatically.

The [floating camera](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=8-7741) is a feed with the same overlays, plus zoom, full screen and Close. It can be moved and resized without leaving the viewport; its position and size reset each time. Floating a second feed returns the previous one to its source. Phone uses Full screen instead of Float, including in Cards and Compact.

The Snapmaker speaks Moonraker: an address, and an API key only when that printer has authorization turned on. The Prusa does not. It speaks PrusaLink on the local network, and Prusa Connect when the cloud account is used. Bambu keeps its own address, serial, and access code. Each protocol arrives with its own connection, and the screen gains that connect form when support for that protocol exists.

The [Bambu setup and control states](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=12-2013) distinguish a reported Developer Mode from a working status connection. If it is off or unverified, offer monitoring-only; only unverified offers a separate confirmation that the person checked LAN Only and Developer Mode on the printer. The check does not operate the printer. Bad credentials or no usable status still stop setup. Edit printer is where a person rechecks or chooses monitoring-only. A connection change or a reliable Off report clears manual confirmation; a reliable On report makes controls verified. Changing to a model with different door-sensor support also requires fresh manual confirmation; editing only the name, location or camera does not.

Show the monitoring or manual state on the card and in Compact, with a way to open Edit printer. Cameras can reach it through the full card. Keep readings and their details visible, disable unavailable printer actions, and do not treat a manually enabled connection as verified or use it for automatic commands. A separately configured Home Assistant outlet has its own controls and confirmation.

The [model picker](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=173-2385) lists the
hardware catalog's printers that answer the chosen connection, under their brands and then by name. Under a
name it states only what the catalog does: the build volume or the number of sizes, and the toolheads or
nozzles when there are several. A list of one brand has no heading, and a long one scrolls. Any other
Moonraker printer comes last.

Each card and the model picker draw the printer by its
[illustration](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=162-9367). Body and accent
colors come from the bundled hardware catalog, with the workshop's own where it states none; an accent
too close to its body is drawn in a grey that shows. A toolhead changer's rack has as many places as the
printer reports, or as its model holds when it reports only one, and leaves one empty. A nozzle changer
adds two small squares to its two nozzle marks. Illustrations carry no maker's mark.

Power is shown with the printer. The spool is not filed here. The screen does not embed or query the service telemetry store. A person debugging the process uses that store separately.

The [printer-card icon design](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=16-13) uses a shared bulb in the card and camera and transport icons for Pause and Resume. Icon-only actions have a spoken name and hover/focus help; Stop and plug power keep visible labels and their confirmations. A plug shows watts only when on and the reading is available; a meter without a plug switch is read-only. Wi-Fi retains its dBm reading, and an open-door warning retains its words. Cooling and Heating stay labeled, with a blue snowflake or an orange flame when selected.

The [Bambu fault workflow](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=18-1371) offers only the server's actions for the displayed fault. Confirm an action in the card after the physical fix, with hands clear. General controls stay separate. If the result isn't confirmed, **Check printer now** reads status only; the same fault continuing to show is not permission to send again. If the server cannot verify the exact fault and action on that model, follow the guidance at the printer.

**Printers** contains **All printers** (`/`), [**Print queue**](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=24-2884) (`/printers/queue`, workflow-enabled Workshop only), [**Maintenance**](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=20-7) (`/printers/maintenance`), [**Parts & supplies**](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=22-6) (`/printers/parts`) and **Timelapses** (`/printers/timelapses`, Admin only). The Production module owns the queue; it owns no printer connection.

[Parts & supplies](https://github.com/prism3d-app/prism3d/issues/1326#issuecomment-8191545756)
uses the same signed-in inventory workflow in Workshop and standalone Printers. Name and on-hand
count are enough to add an item. Distinguish **Unknown**, **Universal**, and exact model
compatibility; count items at or below their threshold under **Needs reorder**. A stock change
records its kind, author, time and counts, separate from editing an item's details. Manual stock
does not require a store.

In [the invoice review](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=22-2140), separate
excluded lines from parts that still need a match or pack count. A repeated order requires an
explicit decision before confirming another copy. In [the arrival step](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=22-2608),
all, some, or none of the units may have arrived. Only received units go into **On hand**;
the rest remain in **On order** for a later receipt.

With [#1536](https://github.com/prism3d-app/prism3d/issues/1536), **Maintenance**
shows **Due**, **Coming up** and **Recently done** across accessible shared printers
on [desktop](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=20-7)
and [phone](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=20-823).
**Coming up** shows all future reminders in date order. **Group by** switches between
**What's due** and [**Printer**](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-1591)
for this visit only. [**Default maintenance view**](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=26-6)
in **Settings → Printers** is personal and starts on **What's due**.

Each printer opens its own Tasks and History (`?printer={id}`), even when it has no
entries. Admins can [add](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-1786),
edit, turn off or remove tasks; removing a task keeps completed work. A task can name
a part in free text. Count from the latest performed date, or show the date the task
was added when there are no completions. Calendar calculations use UTC dates and clamp
month and year intervals to the last day of a short target month.
[**Mark done**](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=20-190)
records work in one click for anyone with access to that printer, with **Undo** and
**Add details** on the resulting row. Allow an earlier date and an optional note.
In [Add details](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=20-500),
**Part used** defaults to **None**. Selecting an item explicitly records one unit used.
At zero stock, explain that the [saved entry](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=20-617)
names the item without deducting or returning a unit. Never infer stock use from the task
name or the free-text part of the printer.
On [Cards](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=8-8485)
and Compact, a quiet link opens that printer’s Maintenance only while a task is due.
Do not use fault colors, change the printer’s status or add a sidebar count. There
are no notifications.

With [#1537](https://github.com/prism3d-app/prism3d/issues/1537), add the
[Print hours card](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-1390)
on a printer's Maintenance page. It explains the source and gaps and counts the
whole printer, including for tasks named for a part. Only an Admin can
[enter starting hours](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-2205)
or [correct a reported total](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-2222).
Use the same task editor for
[Print hours](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-1822)
and [Whichever comes first](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-1855).
Either interval can make a combined task due; Mark done restarts both. If a
backdated completion has no known hours, say so. Only measured print time
advances the hour interval; correcting or resetting the displayed meter is not
printing.

With [#1324](https://github.com/prism3d-app/prism3d/issues/1324), **Recommended tasks**
shows the manufacturer defaults for the exact saved model. New and existing
shared printers start with [verified defaults](../../apps/printers/service/src/printers/maintenance/recommendations/catalog-sources.md) on.
Each task links to its published source, and a range shows both the original
bounds and the midpoint Prism3D uses. The [range editor](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-2139)
preserves halves and uses the same schedule and completion workflow.
An Admin can turn individual recommendations off or pause all of them
without pausing custom tasks. Offer **Enter hours** when a recommended
hour reminder lacks a meter. This is not an onboarding step or printer command.

The [#1321](https://github.com/prism3d-app/prism3d/issues/1321) log remains available
for standalone work, independent of a task’s schedule.
Use the same [Add entry](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-878)
page in Full and standalone,
stacked on phone.
Allow backdating and optional free text for the part and note. Show the author and offer
[correction](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-2243) and
[confirmed removal](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=21-2271)
only for the author and Admins. The [printer removal confirmation](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=15-1973)
says maintenance history is deleted, and removing a printer does not stop an active print.
Manual stock controls stay in Parts & supplies. No maintenance
view or action contacts equipment or blocks, delays or pauses a print.

**Filament** contains **My spools** (`/filament/spools`), **Catalog** (`/filament/catalog`) and **Places** (`/filament/places`). Bare `/filament` opens My spools. Each section stores its own last address and scroll position for the verified visit, like Workspace. Spool labels and stock forms belong to My spools; forms do not become return addresses. The plate check belongs to All printers.

Settings opens at `/settings`. CAD and Slicer are their own apps, in Workspace by Prism3D and the full bundle. Neither is offered at phone screen size. Compose the tools from small elements, not iframe panels. Slicer has one plate editor and preview. Show the chosen engine separately from where it runs. Default to this device; explain what will be uploaded before a person chooses an optional server job ([ADR 0034](../adr/0034-slicing.md)). WebAssembly runs the browser engines, not the pages ([ADR 0008](../adr/0008-frontend-composition.md#one-slicer-interface-two-execution-locations)).

In [Settings](https://www.figma.com/design/Z7MXitaLnrxE3HT156ipxG?node-id=5-1853), `/settings` opens **General** (sign-in, people, Home Assistant, and network). The Sign-in card shows local Admins the configured providers, not a switch. Settings has no Sign out button and no Appearance card: [both are in the sidebar](#the-screen). **Printers** (`/settings?category=printers`) holds [Default view and Cameras view](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=26-343) for the signed-in profile. Cameras starts with all open tiles live and shows printers without cameras. In **A set number**, the default is two live feeds (including any floating feed), allocated in display order; the rest refresh snapshots every ten seconds by default. **Paused until played** opens a feed only after Play or Float. **Filament** (`/settings?category=filament`) holds Filament API clients and Spoolman access. **Library** (`/settings?category=projects`) holds storage, Discover, and **Project configuration** for [revision policy editing](projects.md#revision-policies). Omit a category with no available sections. Mark browser, workshop, and profile settings where they appear; changing the category neither saves nor discards an open editor. Reload and sign-in returns keep the requested category.

**Maximum frame rate** in the Cameras view card limits each live feed for that profile across Cards, Compact, Cameras and floating playback. Original is the default. Lower limits don't change the snapshot interval or anyone else's feed. Explain that limited RTSP and WebRTC playback uses only key frames.

The [Streaming overlays workflow](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=26-1997) is a workshop-level Admin tool under Printers. Use the same artwork in preview and the OBS source, with transparent graphics when camera video is off. Keep the file name off by default. Confirm the scope and expiry before creating the link, show its URL once, and keep revocation available separately under **Overlay tokens**.

**Storage** (`/settings?category=storage`) is the [installation-wide catalog](https://www.figma.com/design/Z7MXitaLnrxE3HT156ipxG?node-id=3-5606)
([phone](https://www.figma.com/design/Z7MXitaLnrxE3HT156ipxG?node-id=5-2909)).
Only Admins can see destinations, check access or edit quotas, warnings and policies.
Keep the [new-content suggestion](https://www.figma.com/design/Z7MXitaLnrxE3HT156ipxG?node-id=3-6536)
distinct from the default for new projects. Show unavailable storage separately from low space.
Review a reusable rule without private content. A writer reviews and approves a
whole project in Library ([desktop](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=9-370)
and [phone](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=9-985)).

All Settings categories, including cards contributed by other apps, use the [same card layout](https://www.figma.com/design/QCN6VVg3RJ1QcVu9jb6LkY?node-id=62-796).
Each card has one surface, a 1 px line border and `radius/xl` corners. On wide pages, use 20 px
insets and place each card below the shorter of two columns. On narrow pages, use 16 px insets
and stack the cards in reading order. Keep the same reading and keyboard order at either width.

Leave 12 px between groups: title and scope, description, optional **Learn more**, fields with
hints, then wrapping actions. As in [Home Assistant](https://www.figma.com/design/Z7MXitaLnrxE3HT156ipxG?node-id=3-940),
keep setup, checking, errors, the saved summary and editing on the same surface. An embedded
form adds no background, border, shadow or second inset. Keep field outlines, focus and feedback visible.

In General, put [Release updates](https://www.figma.com/design/Z7MXitaLnrxE3HT156ipxG?node-id=3-11427) after Network.
Leave About and the installed-version line unchanged. Only a local Admin can turn on manual
checks. Show [consent](https://www.figma.com/design/Z7MXitaLnrxE3HT156ipxG?node-id=3-11444)
inside the card, with the switch still off. Explain that GitHub sees the server's network
address but receives no workshop data, credentials, installed product, channel or version.
Turning on does not check. Only **Check now**, **Check again** or **Try again** may request
public release metadata. A User sees a disabled control, never the result. In a Home
Assistant App, defer to Supervisor.

Show a [newer release](https://www.figma.com/design/Z7MXitaLnrxE3HT156ipxG?node-id=3-11552) only for
the installed product and channel. Link its release notes and show backup, migration and
fresh-install requirements. Treat the Workshop as one unit. Do not offer software downloads,
installation or restart actions. Show the last successful check time and mark results stale
after seven days, without refreshing in the background. A failed check is not evidence of
being up to date. Keep Help usable offline. Turning off removes the stored result.

Home Assistant and Discover search use the [saved connection pattern](https://www.figma.com/design/Z7MXitaLnrxE3HT156ipxG?node-id=3-940). Test and save a new connection before storing it. Show status and actions, never a form, for a saved connection. While connected, leave out the address and secret details; keep the provider name. In Edit, use an explicit Replace action to open a blank secret field. Cancel and failed draft tests leave the saved connection unchanged. A confirmed removal returns the card to setup.

Home Assistant shows Connected, Disconnected, or Not connected in words beside the status icon. Disconnected means Prism3D is trying again; Try now makes an immediate check. Not connected means the saved check was refused or failed and the operator should check the settings. Show the address and that the token was saved (never the token itself) only when they help diagnose a failure.

A finished job keeps the events worth remembering, such as started, paused, failed, finished, and filament used. It does not keep a temperature sample for every second. The printer history API gets sampled readings from [Observations](../adr/0013-sampled-readings.md), which keeps them for a limited time.

## Plate check

Follow the [desktop and phone plate checks](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=25-1446) from the shared printer's action menu. Keep calibration and comparison separate. Show the exact photo being saved, number the four corners, and support both dragging and keyboard adjustment. Never take a photo just because someone opened the page.

Distinguish **Possible obstruction**, **No obvious change** and **Unable to compare** in words, not just color. Show changed areas over the current image, with the original and closest reference available for inspection. No result certifies an empty bed. Never couple this view to **Plate cleared**, queue release, start or pause.

Keep automatic checking off by default. In **Calibration**, put the per-printer choice after the empty references and tell the Admin when it can actually run. A staged Production review precedes confirmation; a Bambu preparation report comes **after** the printer accepts a job. Show that preparation advisory beside the job, not as a printer fault. Do not invite anyone to reach into a running machine.

## Timelapses

Follow the [desktop and phone timelapse workflow](https://www.figma.com/design/ugBMYXIk9L3y9HSLT2YZ9e?node-id=25-2) for the printer gallery, viewer, editor, capture settings, file review and background rendering. Recording is a workshop Admin decision, off on each printer until enabled. Show which source produced each recording. Never imply that importing a Bambu recording turns on the printer's timelapse feature. Keep unconfirmed matches separate from playable clips.

Keep playback speed independent of output speed. Save a copy by default. Replacing a recording or deleting it requires confirmation. While rendering, show progress and cancellation both in the render view and in the gallery.

## Starting a print

A person starts a print from a desktop slicer, which sends the job to the printer. Prism3D shows that print and offers the simple controls, such as lights. The screen is not the thing that has to originate the job.

An in-app slicer may also produce a file. It stores that file through Prism3D. The print workflow asks the printer service to upload it and start. The browser does not send the file straight to the printer.

## Filament

The catalog and the spool are different objects. The catalog is the published filament catalog bundled into the image (ADR 0018), built from the Open Filament Database and the sources merged into it: brand, material, color, temperatures, weights, a barcode when one exists, and a store link. The spool is the physical roll: what was paid, where it was bought, where it sits, and what remains.

A spool code opens that spool in the filament app. A location code files the spool in that place. Scanning does not open another site. The phone can read a QR code, and an Android phone can read an NFC tag. An iPhone tag reader is a native client of the same API.

A dryer is a place. Putting a spool there only changes where it sits. Drying is a separate entry: when, how hot, how long, and which spools were inside. A person can type that entry. An AMS writes the same kind of entry for the spools loaded in it, and a finished print reduces what remains. A live sale price is not part of this screen.

## Projects

Follow the approved [Library and Workspace flow](projects.md#library-and-workspace). The older import and detail frames below still describe those operations, not the top-level navigation or the retired My Designs list.

The [Library guide](https://prism3d.app/docs/projects/import/) covers the Discover dialog and Library's manual import form. Both [show the destination](projects.md#multiple-workshop-storage-locations) before saving.

An optional [filesystem Inbox](projects.md#optional-filesystem-inbox) lets either import use a completed 3MF on the server instead of uploading one from the browser.

[Drop a downloaded 3MF](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=8-5148) keeps the selected listing in a dialog over Discover. Sign in, choose a print profile and download on the original site in a separate window or tab. Drop the completed file into Projects or use **Choose file**. Either starts the import, leaves the local copy alone and opens the saved project on success.

The [Library gallery and compact list](projects.md#one-library) and [project detail](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=5-87) are different views. Library shows one card or row per project. The detail puts the cover and attribution above Files and the description. Use the 3MF's display details when present, honoring title or attribution the person entered. Use the selected Discover result only to fill gaps. Unknown details stay absent; the page doesn't fetch the source listing, display raw embedded HTML, or modify the saved file.

[Settings → Library → Storage locations](https://www.figma.com/design/BpIQNcPHnKLVqNVuayhFCG?node-id=10-2661) keeps bundled RustFS as the initial default. The workshop can add S3-compatible buckets and server filesystem locations even after the first import. Changing the default affects new projects only. **Move project** transfers an existing project and its revisions explicitly.

## Not on the screen yet

Virtual printers and tag placement are not part of this workshop. Direct model-site connectors and in-browser slicing come later.
