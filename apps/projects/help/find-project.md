---
id: projects.find-project
title: Find a saved project
---

Open **Workspace → Library**. On a phone, open **Menu** first. Each project has one entry, even if it contains several files or many revisions.

Library opens in **Gallery**. Choose **List** for compact rows of the same projects. Either view includes ideas and saved links, even when they have no files. Switching views keeps your search.

1. Enter part of the title, creator, source address or initial file license in **Search projects**. If the license is shown as an address, you can search for part of it.
2. Open the project from its card or row. When you go back to Library, focus returns to the item you opened. To search by filename instead, use **Find files** inside the project.
3. Under **Files**, select a file to [open a preview or download an earlier revision](help:projects.revisions).

## Sort and filter saved projects

Open **Sort & filter** to switch between **Recently updated** and **Title A–Z** or narrow the results by Stage, Priority, and Status. **Recently updated** puts the latest file saves and organization changes first. All selected filters and the search text must match the same project. Select **Not set** under Stage to find projects without a stage.

**Show projects** applies your choices. The button previews the match count before you apply them. **Cancel** keeps the current results; **Clear filters** resets the panel's Stage, Priority, and Status without changing the sort or search. Both Gallery and List use the same choices, and they stay in place when you open a project and come back.

## Organize a project

On a saved project, **Project details** lets you choose a **Stage** and **Priority**. These settings are optional: a new project is **Active** with **Normal** priority and no stage, even if you import a file. Gallery and List show the same settings to everyone signed into the workspace.

Choose **Set aside** to pause work or **Complete** when you're done. **Resume** and **Reopen** make the project active again without changing its stage or priority. **Ready** is a stage, not the same as completing the project. None of these actions starts, stops, or schedules a print.

## Keep a note or share it with the workspace

Open a project and choose **Notes → Add note**. When you choose **Save note**, the new note is marked **Only me**.

To share one note with everyone signed into this workspace, choose **Show this note to workspace** on that note. Choose **Make this note personal** to stop sharing it. Neither action changes your other notes or your place in the project. You can read notes others have shared, but only the person who wrote a note can change who sees it.

## Where did I save it?

- **Library** keeps the projects you [start from an idea, link or file](help:projects.import), along with their saved files and history. To search model sites instead, open **Discover** from the **Workspace** menu. A Library search never sends your query to a model site.
- [Print uploads](help:projects.print-uploads) are private and separate from Library, even if an uploaded file has the same name as a Library file.
- A server slice isn't a Library save. Only you can open your temporary results. They expire 24 hours after the job ends. Saving a result to Library makes that copy shared.

## Do I need a printer to slice?

No. Standalone Projects uses a printer model and nozzle. Full Prism3D can also check a shared printer, even when it's offline. If the check fails, confirm that the printer is still listed and the maker and model match, or choose the model alone. A printer listed only through your personal Prusa Connect account needs the model-only option.

A different nozzle size doesn't prevent slicing. Check the nozzle before printing. Slicing never starts a print or gives you permission to print. This alpha doesn't include a server slicer program yet.

## If a project is missing

**Clear search** removes just the search text. If there are no matches, **Show all projects** clears both the search and the applied filters. If the Library failed to load or refresh, choose **Try again** before importing a second copy.

Library and Workspace need a signed-in profile even when the workshop allows guests. Anyone signed into this installation can open and edit a Library project, including its files, earlier saves and snapshots. Bookmark an open project to return to it after signing in. Use the address under `/workspace/library/projects/`; old Library addresses no longer open the project. A bookmark does not share a project outside the workshop.

Shared project access doesn't make your personal notes or where you left off visible to other people. Library search doesn't search notes.

If you see **Project not found**, check that the link points to the installation where the project was saved. Signing in to a different installation won't make that Library available.

## Before moving to the shared Library

This alpha change needs a fresh installation. Don't attach a previous Library or
its file destinations, and don't expect My Designs items to carry over. If you want
to retain data from an older evaluation, keep a [protected backup](help:help.backups).
Import only files you intend to share. Private print uploads and connected
accounts are not shared with the Library.

## Using Projects on its own

In **Projects by Prism3D**, sign in through the host that provides Projects. Workspace still contains Library and Discover, alongside Help and Settings in the menu. You can import files and download revisions without Printers, Filament or Print queue. If you're using a different installation, check which one you saved the project in.
