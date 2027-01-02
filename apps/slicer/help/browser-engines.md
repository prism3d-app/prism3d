---
id: slicer.browser-engines
title: Choose browser slicing engines
---

Open **Settings → Slicer → Browser engines**. The switches control which engines appear in your browser slice picker. They apply only to your profile. Turning a switch on doesn’t install or load the engine, change server slicing, or change another person’s choices.

Current packages don't provide a browser slicing engine. **No browser engines are available here** is expected in those packages; you can still open and edit plates. **Browser engine settings are unavailable** means Settings couldn't load your choices. Choose **Try again** rather than treating that as an empty list.

When an installation offers engines, Slicer lists the supported printer and nozzle combinations. **No browser engines enabled** means you haven't turned one on. If a listed engine is restricted or can't run in this browser, Settings explains why. A preference doesn't grant access to a restricted or unapproved build.

Turning off an engine doesn’t replace the engine saved on a plate or change its settings. When you explicitly start a browser slice, Slicer checks availability again and loads only the selected build and the profiles it needs.

## Choose a profile for a plate

When your installation provides compatible browser profiles, select the
plate and open **Setup → Engine**. **Use preferred** offers the printer’s
preferred profile on a plate without a saved selection. Review the machine,
nozzle, process and numbered filaments before choosing **Use printer profile**.
You don’t need a connected printer or a server slicer.

- **Machine** selects a printer profile, not a physical printer. If there’s
  no match, check the printer and nozzle in Setup. A missing or disabled
  build doesn’t replace a saved choice. Check **Settings → Slicer** or choose
  another compatible engine explicitly.
- Choose **Filament 1**, **Filament 2**, and so on to change a numbered
  filament’s profile. A profile choice doesn’t change the assigned tool,
  identify a spool or set its color.
- If **Review source engine** appears, the file names another available
  slicer. Review its profiles or cancel. Opening a file doesn’t install
  that engine, run its instructions or change your preferences.

Changing an engine keeps its previous settings in the project for switching
back. See [changing a process and saving a personal copy](help:slicer.print-settings#switch-or-save-a-process).

## Reopen a saved plate

A Prism3D 3MF remembers the exact build and profiles for each plate.
Changing your preferred engine doesn’t replace them. Two builds can use
the same profile name without having the same settings.

In **Setup**, choose **Recheck saved profile**. This checks the original
choice without editing the file or starting a slice. If you’re offline,
reconnect and choose **Retry**. **Cancel** leaves the plate editable.
If the build is missing, withdrawn or disabled, check **Settings → Slicer**
or explicitly choose a compatible alternative. Slicer won’t install a build
from a file or send your model to the server to get around a missing engine.

An **Out of date** result belongs to the previous settings. Slice that plate
again before using its output. See [review settings from a 3MF](help:slicer.print-settings#review-settings-from-a-3mf).

## First use on this device

Looking through the list or turning on an engine doesn’t download it.
Confirming a profile or reviewing settings can read that profile’s data.
When the selected plate is ready, choose **Slice on this device**. Slicer
checks the engine and your access again before it loads the selected build.
The model stays in your browser.

- **Cancel** stops the current attempt, even if you’ve switched to another
  plate. It doesn’t undo your edits or clear another plate’s result.
- If loading fails while you’re offline, reconnect and choose **Retry on
  this device**. Slicer won’t try another engine or upload the model instead.
- If a saved engine is off, open **Settings → Slicer** to turn it back on
  where allowed. Return to the plate and start again. If your access has
  changed, reopen the model under the correct account.
