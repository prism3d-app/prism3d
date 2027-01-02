---
id: slicer.print-settings
title: Compare print settings
---

If a 3MF says **Wall loops: 4** and a profile says **Perimeters: 2**, they
describe the same choice. Which one matters depends on the profile used to
slice and whether the setting applies to the whole plate or just one part.

## Edit without an engine

In **Setup**, choose a printer, nozzle size and generic filament. For example,
choose **Bambu Lab → A1**, **0.4 mm → Diameter only** and **Generic PLA**.
You don't have to own a particular hotend or connect a printer. If there are
separate flow choices, select the one you use. A generic material is not a
branded spool. **Print profile sources** lists credits and source directions.

With a match, **Print settings** shows the profile name and version. Open
**Wall loops** and choose **Apply** to change the value. On this A1 setup,
the profile starts at two. Set **Global** to three, then **Plate 1** to five.
Plate 2 still uses three. **Reset** on Plate 1 restores three. Reset Global
to return to two. Choose a single part by name to make a local exception.
**Undo** and **Redo** include setup changes, edits and resets.

[Save an editable 3MF](help:slicer.save-work) to keep the exact starting
profile and your changes. A newer catalog won't replace them. Reset your
changes before switching material. If the chosen hardware no longer fits
your edits, undo the change or return to the original setup. If there's
no match, you can still arrange and save the model. Prism3D won't guess
missing settings.

An editing profile doesn't install or select a slicing engine. Before using
a compatible browser engine, review the differences and unsupported settings.
Cancel to keep editing without changing the plate. A fixed server profile
can't use these edits. Reset them before using that profile.

## What Prism3D uses

Open **Setup** on the left in Slicer. When present, **Printer from file** and
**Build plate from file** describe the original project.
[Choosing your hardware](help:slicer.open-model#choose-a-printer-build-plate-and-nozzle)
doesn’t connect to a printer or select a slicing profile.

**Print settings** opens below the model in **Standard** at **Global**.
**Collapse** leaves the profile bar visible. **Full** fills the editor.
Choose **Return to model** or press **Escape** to restore the previous height.
Changing height keeps your plate, selection and tool. Selecting parts for a
move doesn’t switch to editing their print settings.

For a [server slice](help:slicer.open-model#slice-a-plate-on-your-server),
choose **Server profile** in **Print settings** and check **Server profile target**,
**Filament** and **Process**. The selected
server profile supplies the print settings, not the presets inside the 3MF.
If the server can’t use a model feature, it refuses the slice.
[Browser engine preferences](help:slicer.browser-engines) don’t change that profile.
Server profiles are fixed. **Full** shows the selected profile and any
recognized file values for comparison, not as editable overrides.

> [!NOTE]
> This reference explains settings you may find in profiles and files from
> other slicers. Not all are editable in Prism3D. If a warning lists a setting you
> need, [review the file warnings](help:slicer.open-model#check-the-plates-and-parts)
> and check the original project in the slicer that created it.

## Review settings from a 3MF

With a compatible browser engine, **Settings from** shows how the selected
profile will use the file’s settings. Open **Inspect settings and overrides**.
Exact matches apply when you confirm the profile. **Cancel** leaves the
plate unchanged. If the file names another available engine, you can review
that choice instead. Opening the file doesn’t run instructions from it.

- A fixed **0.42 mm** outer wall width stays fixed. A width of **100%**
  of the nozzle diameter can’t become **100%** of the layer height.
- Global, plate, part and region settings stay separate. A part with four
  walls keeps four even if its plate has five and Global has three.
- If a setting has no equivalent, check the explanation before accepting
  the profile. The original stays in the source file. A region that can’t
  be represented prevents slicing with that profile. You can keep editing
  or review another engine. Slicer doesn’t apply that region to the whole part.

In **Setup → Engine**, choose **Review effective settings** to see where
the current values came from. The first switch to another engine carries
matching edits for this plate. Switching back restores that engine’s own
values, including resets. Other plates and your preferred engine stay unchanged.

## Switch or save a process

After [choosing a browser profile](help:slicer.browser-engines#choose-a-profile-for-a-plate),
choose the process name in **Print settings**. If you’ve changed Global,
choose **Keep edits** to carry the changes to a compatible process, **Use
profile values** to use its defaults, or **Cancel**. Plate and part overrides
stay in the project. If the other profile already has different exceptions,
**Restore saved settings** uses that profile’s own settings instead of
overwriting them. You can undo a confirmed switch.

On a remembered personal browser, **Save as…** makes a named copy of the
current process and its Global changes. It doesn’t include plate or part
exceptions, filament assignments or purge settings. It never overwrites a
shared default. To use the copy, open the process list with the same base
profile selected and look under **Personal · This browser**.

Personal copies are stored only in this browser for your signed-in profile.
They don’t sync to other devices. Clearing the site’s data removes them.

## Edit a supported browser profile

**Review print settings** appears only when the open plate already has a
browser profile with verified controls. The standard installation doesn’t
include a browser engine. If the saved engine is unavailable, you can still
arrange the model. Prism3D keeps your settings and won’t send the plate to
the server instead.

1. Choose **Review print settings**, then **Global** for plates using this
   profile, or the plate number for just that plate. Selecting a part doesn’t
   change the scope.
2. In **Standard**, choose a group on smaller screens. **Search settings**
   also finds settings outside Standard. For example, search for *external
   perimeter width* to find **Outer wall width** in Full. If a setting needs
   another one enabled first, follow the requirement to that setting.
3. Choose a value to see its source and limits. **Apply** confirms the change.
   If the value isn’t valid, correct it or choose **Cancel** to keep the
   previous value. **Automatic** asks the engine to choose a value. **Reset**
   removes your change and follows the parent again.

For example, if the profile starts at two wall loops, changing Global to three
changes every plate that follows it. Set one plate to five and it keeps five
even when Global changes. Reset **Wall loops** on that plate to follow Global
again. **Undo** and **Redo** work for both edits and resets. Save an editable
revision to keep these changes; previously saved G-code won’t change.

## Change one part

With a matching editing profile or a supported browser profile,
select **one** part on the model or in **Plates & parts**. In **Print settings**
choose the part’s name next to **Global** and the plate number. Selecting the
part alone doesn’t start a settings edit. With the keyboard, focus its name
in the **Edit** row and press **Enter**.

Choose **Wall loops**, check the plate value shown alongside the part’s
value, then enter a count and choose **Apply**. For example, if one collar
has four loops and the plate has five, a second collar without its own
setting prints with five. **Reset** on the first collar removes its exception.
Both collars now follow the plate, including later changes.

Changing the selection ends part editing. Choose the new part’s name before
making another part edit. A region with its own setting keeps it when you
change or reset the whole part. **Undo** and **Redo** work for both actions.

Only settings verified for individual parts appear in this scope. If your
profile can’t apply them, Prism3D keeps saved overrides rather than applying
them to the whole plate. Fixed server profiles don’t offer part editing.

## Five choices to check first

Start with a profile that matches the printer, nozzle and material. You don’t
need to tune these five settings just to use a matching profile. The values
below are examples, not recommended defaults.

| If you care about… | Look for | Example |
| --- | --- | --- |
| Fine steps on a sloping surface | Layer height. Thinner layers usually take longer to print. | 0.20 mm |
| The sides of a part | Wall loops. More loops add material around the outline where there’s room. | 2 loops |
| Material inside the shell | Infill density. More infill fills more of the interior. | 15% |
| Overhangs with nothing underneath | Supports. Check where temporary supports will touch the part. | Automatic |
| Corners lifting from the bed | Brim. It adds a removable border to the first layer. | Outer brim, 5 mm wide |

## Match names across slicers

Bambu Studio, OrcaSlicer, Snapmaker Orca and ELEGOO Slicer share many
names. Look for those names in the first column and their PrusaSlicer
counterparts in the second.
Available choices still depend on the slicer version and printer profile.

| Shared name | PrusaSlicer | Compare |
| --- | --- | --- |
| Wall loops | Perimeters | Count, not wall thickness |
| Top and bottom shell layers | Top and bottom solid layers | Counts and any separate minimum thickness |
| Sparse infill density | Fill density | Percentage, separate from the pattern |
| Outer wall line width | External perimeter extrusion width | Fixed width or percentage |
| Outer wall speed | External perimeter speed | Speed in mm/s or a relative value |
| Flow ratio | Extrusion multiplier | Factor for the same filament |
| Skirt loops | Loops (minimum) under Skirt | Number of outlines, not brim width |
| Prime tower | Wipe tower | Space on the bed and purpose during tool changes |

**Compare directly** when the units and the part of the print match.
For example, a fixed outer wall width of **0.42 mm** in Bambu Studio
describes a **0.42 mm** external perimeter width in PrusaSlicer. It doesn’t
set the width of every line.

**Check what a relative value follows.** For outer wall width, OrcaSlicer,
Snapmaker Orca and ELEGOO Slicer use a percentage of nozzle diameter.
PrusaSlicer uses a percentage of layer height. With a 0.40 mm nozzle and
0.20 mm layers, **100%** means **0.40 mm** in the first case and **0.20 mm**
in the second. A fixed width won’t follow later changes to either dimension.

**Keep printer-specific instructions with their original setup.** Matching
setting names don’t make firmware commands, custom G-code or external
programs interchangeable.

## Process settings

| Group | What to compare |
| --- | --- |
| Layers | Regular layer height and any different first-layer height. A thicker first layer doesn’t mean the whole print uses thicker layers. |
| Line widths | Width of each deposited line, such as the outer wall. An automatic width lets the slicer choose; a fixed width specifies millimetres. |
| Surface finish | Seam placement controls where loops start and end. Ironing smooths flat surfaces. Elephant foot compensation adjusts the first-layer outline to counter spreading. |
| Shell | Wall count, solid top and bottom layers, and the wall generator. A generator that varies line width can fit thin features differently. |
| Infill | Density and pattern inside the shell. Equal percentages with different patterns can give different results. |
| Motion | Outer wall, bridge and travel speeds in mm/s, and acceleration in mm/s². Travel moves don’t lay down material. Machine and flow limits can reduce actual speed. |
| Supports | Whether to generate supports, the style, overhang angle and gap to the model. If supports are off, changing the gap won’t turn them on. Tree and organic styles can produce different shapes. |
| Adhesion | Brim type and width in mm, or skirt loop count. A brim helps hold the part down. A skirt usually runs clear of the part to prime the nozzle. |

## Filament, tools and color changes

### Assign a filament

With a browser engine and printer profile that support material routing,
open **Setup → Material routing**. The numbers are the plate’s filament
identities, not colors or positions in a feeder. Two filaments can have the
same name or swatch. Choose a compatible **Tool** for each filament you
use. Filaments on the same tool share a nozzle. You don’t need a connected
printer or loaded spool.

1. Choose **Support body** and **Support interface** separately when
   offered. The interface touches the model. **Automatic** leaves the
   choice to the profile. These choices are kept when supports are off.
2. Choose **Done** to apply all routing changes together, or **Back** to
   cancel. To clear a route, choose **Unassigned** and review its uses.
   **Keep filament** leaves the route alone. **Unassign tool** does not
   delete or renumber the filament.
3. Open **Plates & parts** and choose the numbered filament beside one
   part. Or select one part and choose **Paint · Color**. Choose a filament
   to change that copy’s default. Painted faces keep their own assignments.
   **Cancel** leaves the part alone.

Use **Undo** or **Redo** to reverse or restore a change. Save an editable
3MF to keep these choices. If a required route is missing, choose a
compatible tool or reassign its uses before slicing. Switching to an
unavailable build won’t convert those assignments to a different material.
The stock installation doesn’t include a qualified multicolor engine.

### Compare material settings

| Group | What to compare |
| --- | --- |
| Filament identity | Material type, filament diameter and color. A color swatch doesn’t identify a loaded spool or a nozzle. |
| Temperatures | Nozzle and bed temperatures in °C. Compare the same filament, bed surface and layer: the first layer can have its own values. |
| Flow | Flow ratio adjusts how much material comes out. Maximum volumetric speed limits how much can flow per second (mm³/s). Pressure advance compensates for changes in speed and depends on the printer. |
| Cooling | Minimum and maximum fan speeds (%) and how many initial layers print with the fan off. |
| Tool behavior | Retraction pulls filament back, wiping moves the nozzle along a printed path, and Z-hop lifts it for travel. Check whether a filament overrides the tool’s retraction distance. |
| Material routing | Which filament and tool print each part, the supports and the support interface that touches the part. Match materials by role, not just slot number. |
| Color changes | Prime or wipe tower placement and purge volume in mm³ for each change. Purging clears the previous material from the nozzle. |

Read a purge table **from** the outgoing filament **to** the incoming one.
For example, if rows mean **From** and columns mean **To**, changing from
dark to light uses 70 mm³ here, not 45 mm³. Check the direction before
comparing tables.

| From / To | Light | Dark |
| --- | --- | --- |
| Light | No change | 45 mm³ |
| Dark | 70 mm³ | No change |

## Printer and output

| Group | What to compare |
| --- | --- |
| Hardware | Nozzle diameter, printable outline, excluded areas and maximum height. A matching bed size alone doesn’t identify a printer. |
| Machine limits | Maximum speed and acceleration for each axis. These are limits, not the speeds requested for individual moves. |
| Firmware and output | G-code flavor, start, end and tool-change commands, post-processing programs and local files such as bed models. Opening a project doesn’t run its scripts. |

## Part and region settings

A part **inherits** the plate setting unless it has its own **override**.
For example, a plate might specify two walls, but a bracket on it might
have an override of four walls.
A clip without an override uses two. If the plate changes to three, the
clip follows it and the bracket stays at four. Removing the bracket’s
override makes it follow the plate again. Don’t assume zero means reset:
for example, zero infill means no sparse infill.

| Group | Where the change applies |
| --- | --- |
| Part overrides | One part, such as the bracket. Applying its wall count to the plate would also change the clip. |
| Modifier regions | The portion of a part inside a shape. Check whether the shape changes a setting, removes material, blocks supports or requests them. |
| Layer ranges | A band of heights. Compare the start and end heights in mm, since layer numbers can shift when layer height changes. |
| Paint | Marked faces. A mark can assign filament, request or block support, guide a seam or add fuzzy skin. A single filament for the whole part won’t reproduce a painted pattern. |
