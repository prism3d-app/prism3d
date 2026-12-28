---
id: cad.updating
title: Wait for, undo or stop a CAD update
---

After each change CAD rebuilds the design in your browser, starting with the step that changed. Most changes show at once. When a rebuild takes longer than a second, CAD shows which step it's at. The last built model stays in view, and you can keep working.

## Choose Undo or Stop

| Choose | When | What happens |
| --- | --- | --- |
| **Undo** | You don't want the change | The change is taken back |
| **Stop** | You want the change, but don't want to wait now | The change is kept. The model isn't updated |

After **Stop**, CAD shows **Out of date**. You can make more changes and save, and CAD doesn't rebuild anything. Choose **Update** when you want to see the result. Undoing back to the design in view also removes the message.

CAD finishes the calculation it's on before it handles your next change or **Undo**. With a very detailed part, that can take a moment.

## If CAD runs out of memory

**CAD ran out of memory** means the browser couldn't give it enough for this design. Your design and your changes are kept.

1. Choose **Undo** to take back the last change, or **Try again**.
2. If it happens again, close other tabs and programs, then choose **Try again**.
3. If that doesn't help, make the design simpler, for example with fewer rounded edges or repeated parts.

If CAD says that it stopped because of a problem, choose **Try again**.
