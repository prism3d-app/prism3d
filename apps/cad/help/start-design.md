---
id: cad.start-design
title: Start or open a CAD design
---

CAD works in your browser. You don't need a saved project, printer, filament or AI provider to start. On a computer, sign in and choose **Workspace → CAD**.

- **Blank design** starts a new design.
- **From Library** opens the latest revision of the design you choose. To open an earlier save, choose **Open in CAD** on its row in the project's [revision history](help:projects.revisions). Browser **Back** returns to that row. If another design is already open, close it before opening the selected save.
- **From this device** opens a `.cad`, `.step`, or `.stp` file. For STEP, [review the import before editing](help:cad.library#start-from-a-step-file).

## Make your first solid

1. In a **Blank design**, choose **Sketch**, select **XY**, then choose **Start sketch**.
2. Click two opposite corners to draw a rectangle, then choose **Finish sketch**. The rectangle in **Steps** is a closed outline, not yet a body.
3. Choose **Extrude**, then choose the rectangle in the card or click inside it. Leave **New body** selected, enter `10 mm` in **Depth**, and press Enter. The solid appears under **Bodies**.
4. Choose **Save** and [give the design a name and project](help:cad.library#save-a-new-design) to keep an editable `.cad` in Library.

## What to do next

- [Draw and edit sketches](help:cad.sketches), including outlines on planes or faces.
- [Set dimensions and constraints](help:cad.dimensions), or use named sizes in formulas.
- [Make or cut solids](help:cad.solids), or [ask the CAD Agent for a depth change](help:cad.solids#ask-the-cad-agent-to-change-a-depth).
- [Inspect and measure a model](help:cad.inspect) without changing it.
- [Update the model or fix a failed step](help:cad.updating), including a missing face.
- [Save and export through Library](help:cad.library), or [open the saved result in Slicer](help:cad.library#open-a-saved-revision-in-slicer).

## Save a new design

Choose **Save** to [create the first Library revision](help:cad.library#save-a-new-design). This keeps your editable design, not just the shape.

## Save changes as a revision

Choose **Save revision** to [keep your changes alongside the earlier revisions](help:cad.library#save-changes-as-a-revision).

## Go on with unsaved work

On a remembered browser, [resume a local CAD draft](help:cad.library#go-on-with-unsaved-work). On a shared browser, save to Library before you leave; CAD won't offer a draft when you return.

## If CAD doesn't open

- **Use a wider screen** appears in a narrow window or on a phone. Widen the window, or open CAD on a computer. You can still [browse Library](help:projects.find-project).
- **This browser can’t run CAD** means the browser is too old or has WebAssembly turned off. Use a current version of Chrome, Edge, Firefox or Safari.
- **A design can’t be opened** gives the reason. If the file is from Library, you can still download it if you have access, or [download an earlier revision](help:projects.revisions) and open it from your device.
- **View only** means this installation can't rebuild the design. You can see the saved drawing if there is one and download the original from Library if you have access.

If `/workspace/cad` isn't found, check that your installation includes Library. CAD is only included with Library.
