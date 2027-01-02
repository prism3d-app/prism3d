---
id: cad.updating
title: Update a CAD design and fix a failed step
---

After each change CAD rebuilds the design in your browser, starting with the step that changed. Most changes show at once. When a rebuild takes longer than a second, CAD shows which step it's at. The last built model stays in view, and you can keep working.

## Choose Undo or Stop

| Choose | When | What happens |
| --- | --- | --- |
| **Undo** | You don't want the change | The change is taken back |
| **Stop** | You want the change, but don't want to wait now | The change is kept. The model isn't updated |

After **Stop**, CAD shows **Out of date**. You can make more changes and save, and CAD doesn't rebuild anything. Choose **Update** when you want to see the result. Undoing back to the design in view also removes the message.

A saved edit and a rebuilt model are separate. Saving keeps your editable steps;
an **Out of date** model still shows the last finished rebuild, not those edits.

CAD finishes the calculation it's on before it handles your next change or **Undo**. With a very detailed part, that can take a moment.

## Make a slow design quicker

Rebuild time depends on the part and your computer.

- A change to a late step is much quicker than one to an early step, because CAD only redoes the steps from there on. Put details that you change often near the end.
- To make several changes, choose **Stop** first and **Update** once at the end.

## Turn a step off without deleting it

Open **Step actions** next to the step and choose **Turn off…**. Check which later steps would break, then choose **Turn off step** or **Cancel**. The step stays in **Steps** with its settings intact, but CAD does not run it.

Choose **Turn back on** from the same menu to run it again. **Undo** reverts either change. If a later step fails, CAD keeps the last good model visible. A fixed imported original cannot be turned off. The eye button only hides a sketch; it does not change what CAD builds.

## Delete a step

Open **Step actions** beside the step and choose **Delete…**. Check the list of later steps that would break, then choose **Delete step** or **Cancel**. CAD removes only the selected step. It keeps later steps in the list and shows the last good model if rebuilding fails.

Choose **Undo delete** or the ordinary **Undo** button to put the step back. If you only want to skip the step while keeping its settings, choose **Turn off…** instead.

## Move a step

Open **Step actions** beside the step, choose **Move…**, and choose a **New position**. CAD shows which steps would break at that position. You can only confirm a move that doesn't break steps. The imported original, if there is one, stays first.

Choose **Cancel** to leave the order unchanged, or **Undo** to reverse a completed move.

## See the model after an earlier step

Open **Step actions** beside an earlier step and choose **View after this step**. CAD shows the model at that point. Later steps stay in the list, marked **Later**. This is a view, not an edit: it doesn't change the saved model or the Undo history.

Choose **Return to latest** or press Escape to leave this view. If the current rebuild isn't complete, CAD doesn't use an older drawing to show the selected step.

While viewing an earlier step, choose **Sketch** to insert an outline on an XY, XZ, or YZ plane before the next step. To sketch on that model instead, select one flat face on the model or under **Bodies**, then choose **Sketch → Use this face**. **Project edge** uses edges from the earlier model, not the latest one.

**Finish sketch** inserts it and returns to the latest rebuild. **Cancel sketch** leaves you at the earlier step without adding anything. **Undo** removes just the inserted sketch. Return to latest to use the other modeling tools.

## If a step fails

A change can make a later step impossible. CAD then shows which step failed and why, and marks it **Failed** in the list. The last good model stays in view. When several steps fail, start with the one in the message. The others may only need that one.

| CAD says | What happened |
| --- | --- |
| **is gone** | An earlier change removed the face, edge, body or step that this one needs |
| **can’t tell which** | An earlier change split it, and CAD doesn't guess which piece you meant |
| **can’t be made with these sizes** | The sizes don't fit together, such as a rounding that is larger than the part |

Choose **Undo** to take back the change, or edit the size or earlier step that caused the failure. A design with a failed step can still be saved, but [Slicer needs a current saved shape](help:cad.library#open-a-saved-revision-in-slicer), not just the editable steps.

### Choose a replacement face

**Choose face** is available while editing if the first failed step has a repairable face reference and CAD can find a valid replacement. For example, a [sketch drawn on a face](help:cad.sketches#draw-on-a-flat-face) may lose its support after an earlier edit. A saved extrusion or cut that already ends at a face can also lose that reference.

1. Choose **Choose face**. CAD shows the model just before the failed step, not the last good result.
2. Click a flat face in the view, or expand its body in **Bodies** and choose the face with the keyboard. The replacement must be identifiable on its own. For an extrusion or cut end face it must also be parallel to the sketch plane and ahead of the sketch in the step's direction. The cut target doesn't change.
3. CAD replaces the reference and rebuilds. If CAD refuses a face, try another or cancel. If the preview can't be shown, cancel and check the earlier steps.

To leave without changing the design, press Escape or choose **Cancel** instead of picking a face. Once CAD applies a replacement, **Undo** takes it back in one step. **Choose face** cannot swap a missing edge or body, or fix an invalid size. If it isn't offered, use **Undo** or edit the affected steps. For example, [remove a missing projected edge](help:cad.sketches#project-model-edges-into-a-sketch) in the sketch.

### Rename a step to make it easier to find

In **Steps**, open **Step actions** next to the step and choose **Rename…**. Type the new name and press Enter or choose **Save name**. Escape or **Cancel** leaves it as it was. Renaming changes only the label, not the model or the references from other steps. **Undo** and **Redo** work the same as for a model edit.

## If CAD runs out of memory

**CAD ran out of memory** means the browser couldn't give it enough for this design. Your design and your changes are kept.

1. Choose **Undo** to take back the last change, or **Try again**.
2. If it happens again, close other tabs and programs, then choose **Try again**.
3. If that doesn't help, make the design simpler, for example with fewer rounded edges or repeated parts.

If CAD says that it stopped because of a problem, choose **Try again**.
