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

There's no limit on how detailed a part can be, but each step takes time. A part with about 50 steps usually rebuilds in a second or two. One with hundreds of holes or rounded edges can take 10 seconds or more, depending on your computer.

- A change to a late step is much quicker than one to an early step, because CAD only redoes the steps from there on. Put details that you change often near the end.
- To make several changes, choose **Stop** first and **Update** once at the end.

## If a step fails

A change can make a later step impossible. CAD then shows which step failed and why, and marks it **Failed** in the list. The last good model stays in view. When several steps fail, start with the one in the message. The others may only need that one.

| CAD says | What happened |
| --- | --- |
| **is gone** | An earlier change removed the face, edge, body or step that this one needs |
| **can’t tell which** | An earlier change split it, and CAD doesn't guess which piece you meant |
| **can’t be made with these sizes** | The sizes don't fit together, such as a rounding that is larger than the part |

Choose **Undo** to take back the change. A design with a failed step can still be saved.

### Choose a replacement face

If the failed step needs a different face, choose **Choose face**. CAD shows the model just before that step, so you can see the faces the step can use. Click a flat face in the view, or expand its body in **Bodies** and choose the face with the keyboard. CAD replaces the reference and rebuilds. Curved faces can't be used.

Before picking, press Esc or choose **Cancel** to return to the last good view without editing the design. After picking, **Undo** takes back the replacement in one step.

## If CAD runs out of memory

**CAD ran out of memory** means the browser couldn't give it enough for this design. Your design and your changes are kept.

1. Choose **Undo** to take back the last change, or **Try again**.
2. If it happens again, close other tabs and programs, then choose **Try again**.
3. If that doesn't help, make the design simpler, for example with fewer rounded edges or repeated parts.

If CAD says that it stopped because of a problem, choose **Try again**.
