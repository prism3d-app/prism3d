# Projects: navigation, personal work and storage

## Library and Workspace

Approved [desktop](https://www.figma.com/proto/E9YEKj0NUFqlP2XJBoXli2/Prism3D-Design?page-id=750-7467&node-id=750-7468&starting-point-node-id=750-7468&scaling=scale-down) and [phone](https://www.figma.com/proto/E9YEKj0NUFqlP2XJBoXli2/Prism3D-Design?page-id=750-7467&node-id=750-7469&starting-point-node-id=750-7469&scaling=scale-down) walkthroughs for [#363](https://github.com/prism3d-app/prism3d/issues/363). Use page 18 for destinations and personal work. The review guide, scenario switches and sample data are not product controls.

Keep the workshop landing on All printers. **Workspace** follows **Printers** and **Filament** in the primary destinations. It reveals **Library**, **Discover** and installed editors without changing the current screen. Keep configuration in Settings. **Print queue** belongs under Printers, not Workspace.

[Workspace by Prism3D](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7580) uses its own brand in the sidebar, phone header, and sign-in but offers the same Workspace group and a Settings link to the [host-provided `/settings`](../development/README.md#projects-service), not a separate settings screen. Omit fleet, physical inventory and dispatch controls rather than offering links that cannot work.

The [workspace access rule](../adr/0023-project-app.md#workspace-library-access-transition)
applies to Library in both releases. Tell people before saving that the workspace can
open and edit the files. Print uploads are still personal; a Library
bookmark neither bypasses sign-in nor grants authority to print.

### Saved links and return paths

| Address | Destination |
| --- | --- |
| `/workspace` | Workspace entry, opens Library |
| `/workspace/library` | Workspace → Library |
| `/workspace/discover` | Workspace → Discover |
| `/workspace/library/import` | Import a project |
| `/workspace/library/projects/{id}` | The requested project, not the list |
| `/workspace/cad` | Workspace → CAD (desktop only) |
| `/workspace/slicer` | Workspace → Slicer (desktop only) |
| `/printers/queue/uploads` | Private uploads reached from Print queue in Workflow-enabled Workshop only |
| `/printers/queue/uploads/{id}` | The requested print upload, only for the profile that uploaded it |

The [approved Workspace addresses](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7554) replace the old Projects and Library page paths without aliases. [#1306](https://github.com/prism3d-app/prism3d/issues/1306) adds the installed editors after Library and Discover in the desktop Workspace menu: CAD, then Slicer. The phone menu omits both. Each editor owns its start screen; opening it from Workspace doesn't require a project or a printer. Do not treat the address review screen as a product page.

Library and [Discover](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=945-12116) ([phone](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=945-14740)) have separate titles and active links under Workspace. Do not duplicate that navigation as tabs in either page. Library search reads saved project metadata only. Discover searches the selected model sites and keeps its provider controls and recovery on its own page.

Use the [Slicer opening card](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=710-138)
with the system file picker. Show [progress and Cancel](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1390-12616)
without an invented percentage. Use the [refusal variants](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1561-175)
for unreadable files, STEP and CAD problems, unsupported types, worker failures and sliced files.
Dismiss [warnings and notes](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1567-417)
separately. Keep the warning marks on the affected parts.
A [phone bookmark](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1564-1269)
offers Library and Help, not the editor or a download for an unsaved device file.

Check [saved links](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7554) with direct loads, reload, Back and Forward. Mark the containing destination active, including on detail pages. Return a signed-out visitor to the requested local destination after sign-in. Never replay a write. Do not turn an unavailable project into an unrelated Discover page. Restore selection, scroll position and focus to the invoking control when returning from a detail or cancelling an action. Test keyboard and phone navigation as well as pointer input.

The sidebar and phone menu remember Library and Discover independently by their published destination paths. Returning to Library restores the exact project address and scroll position, including a revision anchor when one was selected. The linked revision or snapshot takes focus without moving the restored position, even when its files load late. Choosing the current destination opens its start page. Context links and Back/Forward are not sidebar returns. Do not remember import or personal-work forms, and clear addresses and scroll positions when the profile loses access or changes.

For [#1307](https://github.com/prism3d-app/prism3d/issues/1307), put installed editor links on supported revision rows on desktop. The editor address names only the project, logical file and saved revision. Projects resolves all three under current access; the editor reads the exact original using its existing open flow. No fallback to a newer revision, implicit save, slice or print. Back restores the revision anchor, scroll and invoking link. The editor's sidebar destination continues to open its normal start or active session, not to replay a revision request.

### One Library

Use the [desktop gallery](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7470), [two-column gallery](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1470-346260) and [phone gallery](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7471) for the default view. **List** uses compact rows ([desktop](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1470-336073), [phone](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1470-347791)) over the same results. Each item is one link to the saved project and returns keyboard focus to that item. Keep attribution and file counts consistent. Ideas and saved links use dedicated artwork and never request a preview from the saved address.

Start ideas and saved links in Library, and attach files to the same project when ready. Do not make a second personal item, migrate the old list, or use it as a source of access. The [desktop](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7506) and [phone](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7507) revisions and branches frames show experiments in context. Start from an exact earlier revision without rewriting its source. A revision or snapshot bookmark reopens that exact selection, not the latest save; a bookmark is not an access grant.

**Project details** ([desktop](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7516), [phone](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7517)) edits the project's shared Stage, Priority and Status. Both Library views show the same saved values. Starting a project does not require organizing it: the stage is unset, priority is Normal and status is Active. Set aside, Complete, Resume and Reopen change status only. Ready never implies Complete. Organization does not affect access, personal notes, file history, or the print queue.

Use the [desktop](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7526) and [phone](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7527) **Sort & filter** panel. Title, creator, license and source search only saved Library metadata. Combine the search with Stage, Priority and Status. Default to **Recently updated** (creation, latest file save or an organization change), or choose **Title A–Z**. The panel previews the count on its apply button; Cancel discards the draft. In [no matches](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1471-26551), show an action that clears the query and filters, not the empty-Library invitation to add a first project. Restore applied choices, position and focus on return from a project.

### Project notes

Use the [Notes view](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7552)
([phone](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=750-7553)) from
a saved project. **Add note** creates a note marked **Only me**, even if the author
has shared a previous note. **Show this note to workspace** and **Make this note
personal** act on one note and appear only on that author's notes. A different
profile sees the **Workspace** label, not a sharing action. The note API returns
authorship relative to the current profile; it does not provide other authors' names.

The Notes view reads separately from shared details and Library search. Check
for visibility changes while it's open, without keeping notes or drafts when
the person leaves, changes profile, or loses access. Making a note personal
does not change project organization, file history, or anyone's resume position.

### Print uploads

[Printers → Print queue](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1157-3659) opens [Your print uploads](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1140-8916) ([phone](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=1140-8960)) in a workflow-enabled Workshop. The list shows only the current profile's sliced files, how long each stays, and why one can't be discarded. Discarding asks first and can be undone for 7 days. Uploading doesn't schedule or start a print. Standalone Workspace has no upload destination; its existing Library saves and device downloads are unchanged.

## Library intake beyond one 3MF

For [#33](https://github.com/prism3d-app/prism3d/issues/33), iterate on the [Library intake screens](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2/Prism3D?node-id=783-12228) through the Prism3D Figma thread. Dropping or choosing files starts [review, not upload](../development/library-intake.md#transition-from-immediate-3mf-uploads), in both **Projects → Add to Library** and Discover results.

- A locally authored design can start without a community account, a source URL or a printer. **Write an idea** and **Save a link only** create workspace projects without file revisions. A shared link is a reference, not a download. Keep **Open on site** separate from choosing a completed file. When a person opens **Save a link only** from Discover, cancelling the separate form returns to the same result, search and invoking control without asking the provider again. Keep that return state in the current visit, not the URL or browser storage.
- The [desktop](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=783-14643) and [phone](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=783-14692) saved-link frames show the reference and its later file handoff. Follow #1298's shared Library scope, not the older personal-list copy on the reference form. Keep the project ID and supplied credit when files are added; don't apply the reference's credit to the files automatically.
- Before a transfer, show what leaves the device, where it will be stored and who can access it. Distinguish a device-only action from a server folder. Show file sizes as information, not a cutoff. Distinguish unpacking limits from incomplete downloads, malformed archives and storage errors.
- Show the proposed project and model grouping, original filenames, file kinds and exact parents. Make separate print profiles distinguishable from updates. Let people correct one decision without losing the rest. Never merge by name or content alone.
- Show creator, profile author and license per save, with the source of each value. Keep unknowns visible. A project summary must not imply one license covers every file.
- In revision and snapshot rows, keep user claims separate from embedded text. Do not load a link to display credit. License information is optional. Never ask for proof or disable an action because of a license.
- Make review, correction, cancellation and retry work with a keyboard and on a phone. Confirm the saved selection only after a receipt. See the [intake contract](../development/library-intake.md) for examples and failure cases.

## Discover search and model details

For [#426](https://github.com/prism3d-app/prism3d/issues/426), use the [desktop gallery](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=945-12116), [phone gallery](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=945-14740) and [walkthrough notes](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=953-13914).

- **Search with** picks one provider. **Search in** selects community sites. Keep the query, sites and current results when the provider changes; only Search submits the new selection. Label the results with the provider that answered. Load more and retry belong to that search, even after the controls change. Don't automatically spend credits.
- Show each distinct listing once, retaining MakerWorld profile links. Count loaded results, not a guessed total. Leave existing results visible when a later page fails.
- [Model details](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=960-14344) uses only the selected search result. Multiple trusted pictures have Previous, Next and a count; [one](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=962-14416) stands alone; [no picture](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=960-14458) needs neither an empty box nor an error. Preserve the query, scroll and keyboard focus on close.
- [Settings → Library](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=452-339) manages each hosted search key independently. The built-in default needs no key. Link to [Connected accounts](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=966-17978) in Settings → General for personal manufacturer and community sign-ins. When no integration is authorized, offer no sign-in action or credential field. Searching and the existing file handoff do not require a connected community account.

**From a saved revision** starts an independent project or model. Require an exact save, not a filename or the latest revision. Distinguish a missing original from a missing project. Keep the source unchanged. Show inherited credit even when the server no longer provides a source link.

## Review a Discover download

Discover import for [#33](https://github.com/prism3d-app/prism3d/issues/33) and storage locations following [#15](https://github.com/prism3d-app/prism3d/issues/15). For setup, see the [Library guide](https://prism3d.app/docs/projects/storage-locations/).

The [desktop dialog](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=632-6303) works with the existing bucket. It doesn't depend on additional locations, an Inbox, an extension or a desktop app.

1. **Import this model** keeps the result's title, preview, listing URL and excerpt in a dialog over the current search. The same click requests the listing in a separate browser window. A tab is fine. Keep a normal **Open MakerWorld** or **Open Printables** link in the dialog in case the window doesn't open. **Open on site** on the result is still just browsing.
2. The person signs in if necessary and downloads their chosen files **on the original site**. Projects neither embeds the site nor reads its page, session or downloads.
3. Back in the dialog, drop completed files from the browser's Downloads panel **if it supplies files**, or from the file manager. Offer **Choose files** on phones and by keyboard. Never ask for access to the Downloads directory.
4. Show the exact listing on the selected files. Let people edit or clear it per file. Review placement, optional credit and storage before **Save to Library**. The matching initial listing can provide fallback presentation after embedded 3MF details. Open the [saved project](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=632-6297) only after the service confirms the save.

### Recovery and checks

- Distinguish same-title MakerWorld results by the linked profile number when known. Keep it in the dialog and preserve the selected address on retry. Don't infer which file the person downloaded. For Printables, direct the person to the model's files rather than promising a profile or a 3MF.
- **Save a link only** opens a shared Library draft. Pass the address and title in memory, never a gallery or credentials. In revision and snapshot credit, offer a return to that save's supplied listing, never to a guessed address or an embedded URL.
- Don't navigate on a drop. Reject links, folders, empty files and unsupported formats in place. A link is not permission to fetch a URL. Announce the problem and keep **Choose files** available.
- Keep the listing, files and destination after an interrupted transfer. Check the original receipt without replaying bytes. Only offer **Retry import** after a confirmed miss for the original profile. Never silently fall back to another location.
- Keep keyboard focus inside the dialog. Cancelling before upload or dismissing an error restores the search, scroll position and focus on the invoking result. Announce saving and errors. **Discover → Import 3MF** remains the manual listing path.
- Check a file drop and the chooser against the same import path, including a lost response and retry. With a real Firefox download on macOS, check what the Downloads panel actually supplies; a synthetic browser drop alone doesn't prove that handoff. Also check Finder, keyboard-only selection and a phone file picker.

## Downloads on the saved project

Keep both actions under **Files** for one revision, not two separate files. **Download original** returns the imported 3MF, including its ZIP metadata. Show the imported name, size and an expandable, copyable SHA-256. **Download 3MF** rebuilds the revision from its saved parts; explain that the file can differ from the import. For older imports without a retained archive, show only the rebuilt download. Never silently substitute the rebuild if the original is unavailable.

## Additional files and revisions

Keep one Library row per project. Count logical files, not revisions. Preserve the original 3MF and its attribution at the top of **Files**. Show the saved name and file kind for additional files. Make the parent of each edit explicit in the history so two edits from the same revision are distinguishable.

**Add file** creates a separate file even if its name or bytes match an existing file. **Save revision** starts from the chosen revision, never an implicit latest revision. Don't infer a parent from a filename. Let readers download earlier revisions. Only writers see save actions. Keep the selected file and save ID for retry after a lost response. Saving G-code does not start a print.

In those dialogs, keep the listing optional and specific to the selected download. Compare it locally with this project's saves, including older branches. Distinguish a matching name, listing and original bytes. Show the model and revision, distinguish duplicate labels and keep the chosen parent clear even if a different profile matches. Never silently switch actions, copy the parent's listing or transfer bytes to find matches. Keep the listing on an uncertain retry, but clear it if the person changes the selected file.

## Model groups and exact inputs

Show named models with their files, and a **Project files** group for unassigned items. Keep empty models available for new uploads. Let writers create and rename models and change a file's group without duplicating the file or changing history. The original 3MF remains downloadable and the project stays listed even if the file is unassigned.

Keep **From revision** (a previous save of this file) distinct from **Made from** (exact inputs from other files). Let people follow those links in either direction using **Used in**. Show the tool and settings when recorded. Do not silently choose the newest inputs. Let writers record a missing input set once, explaining that changes require another save.

## File browser and previews

Keep the cover and attribution above Files. Pair a searchable file index with model history on wide screens and stack them on small screens. Selection opens the most recent save without making it the parent of every future edit. Keep earlier saves reachable by their real revision numbers and indicate branch tips and pins. The size summary counts the latest files, not physical storage.

Folder grouping reflects the current server publication, not guessed paths or a directory listing. Keep model browsing and downloads available if paths cannot be verified. Never use a working path to fetch a preview.

Offer previews on request only. Show the saved name and revision, keyboard and pointer rotation for geometry, inert text for source and machine instructions, and a download fallback. Do not render untrusted markup or fetch linked resources. **Trace** follows the exact recorded inputs, distinguishes them from edit parents, and lets a reader follow direct outputs. Show unavailable references explicitly. History links must reveal and focus their targets across filtered views.

## Snapshots

Keep checkpoints beside Files. A snapshot covers the whole saved project, regardless of browser filters or the working directory's publication status. Show the name, notes, creator, time and release label. Keep selected files distinct from historical dependencies. Compare by file identity, not filename or content hash, and make the direction clear.

Readers can inspect, compare and download. Only writers can capture, mark a release or restore. Require an explicit choice to restore into a separate project. Explain which location it will use and leave the original open until the writer follows the link to the new project. Never offer in-place rollback or imply that marking a release publishes files.

## Working directory

Show the relative folder or bucket prefix beside the project's location, never server paths or credentials. Offer **Download project.json** for the last published state. Say whether publication is current, pending or unavailable. This status is not an external change scan. Distinguish in-place external edits from browser uploads, which use distinct names.

Only writers may prepare or retry. A blocked working copy is not a failed revision save: don't invite a duplicate upload or offer to overwrite an external file. When moving, discard the previous location's status and load the new binding.

## External changes

When a writer opens a project with a current publication, scan its working copies once. Offer **Scan again** and allow one follow-up for recent writes. Do not expose another person's unpublished paths to readers. Distinguish a successful empty scan from a blocked scan, and withdraw stale actions after a failure.

Show the relative path, size, change and base revision where known. Require a decision for each change unless a revision policy is due for a current, settled edit. A branch requires explicit acknowledgement that the newer revision is retained. Offer to restore missing copies, never to delete their history. A move suggestion must name both paths and preserve identity. Display **External edit**, not the name of the person who accepted the file, in history.

## Revision policies

For [#360](https://github.com/prism3d-app/prism3d/issues/360), use **Settings → Library → Project configuration → Revision policies**. The [desktop](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=452-339) and [phone](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=452-341) frames show the **Library** category; keep `/settings?category=projects` and omit preview-only controls.

In **Policy scope**, only Admins may choose **Workshop** or a named storage location. For **Project**, require a User or Admin to select a writable project. Edit one file kind at a time, and show the target, effective rule and its source before **Save policy**. Project rules override location rules, which override workshop rules. **Reset policy** restores inheritance for that file kind. Never replace someone else's edit silently. Saving or resetting a policy must not start a scan or delete revisions.

Keep policy editing out of the Library list and project detail, including **Files**, on desktop and phone. Keep automatic-capture status, **Scan again**, manual review and manual saves in the project's **External changes** workflow, and keep **Pin** in revision history.

Default to manual capture, keeping everything and individual revisions. Explain automatic capture before saving and while it is active. Grouping history into sessions must preserve revision links and actions. Label retention as a preview, including which revisions fall outside the rule. Nothing disappears.

## Multiple workshop storage locations

In [Storage locations](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=451-422), each destination has a friendly name, type, availability and management action. A new workshop starts with **Workshop Library** (bundled RustFS). On upgrade, keep the existing destination and projects together, including externally configured buckets. Adding a location never requires an empty Library.

- **Add location** offers an S3-compatible bucket or a [server filesystem folder](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=451-424), including a mounted NAS. Choose from operator-configured roots, not a browser filesystem explorer. **Test and save** verifies access before adding the location. Keep the existing S3 credential replacement flow and respect deployment-managed settings.
- **Make default** changes the suggested destination for new projects only. Both imports show the [Save to choice](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=632-6310) before submission. With one location, show the name without a menu. With several, allow an override for this import. Mark unavailable locations and require an explicit available destination; don't silently change a choice already shown.
- Show the project's current location on its detail page. **Move project** [confirms the source and destination](https://www.figma.com/design/E9YEKj0NUFqlP2XJBoXli2?node-id=632-6311). Copy and verify all retained revisions before switching. If verification fails, keep the original active and offer **Retry move**. A move doesn't create a new project or revision.
- A location that is the default or still has data or transfers depending on it cannot be removed. Explain what must change first. Changing a display name or rotating credentials doesn't redirect existing projects.

## Optional filesystem Inbox

An [Inbox](../../deploy/alpha/projects-library.md#set-up-an-optional-inbox) is an **input** for ordinary files, not a storage location. The operator grants access to a named folder to specific profiles or to the whole workshop. Without an accessible Inbox, the local workflows don't change.

**Choose from Inbox** opens a list of completed 3MF candidates. The user can refresh the list and choose a file. Both Discover and **Add to Library** review the selected version before **Save to Library**. A changed file requires a fresh selection.

The server reads only on request and never deletes, moves or edits Inbox files. It doesn't watch browser downloads or require an extension. See [storage rules](../adr/0023-project-app.md#multiple-storage-locations) and [source boundaries](../adr/0024-model-connectors.md#user-initiated-file-handoff).
