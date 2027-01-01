---
id: cad.inspect
title: Inspect and measure a model
---

Moving the camera, selecting parts and measuring don't change the design. Use a section view to look inside a solid without cutting the actual body.

## Look around a model

- With a mouse, drag to orbit, middle-drag to pan, and scroll to zoom. On a trackpad, drag to orbit, slide two fingers to pan, and pinch to zoom. You can also choose **Pan** and then drag with the primary button.
- With the view focused, use the arrow keys to orbit, hold Shift to pan, and use + or − to zoom.
- **Views** (V) lets you choose a standard view. Keys 1–6 jump to Top, Front, Right, Back, Left and Bottom.
- **Fit** (Z) frames the visible bodies and sketch outlines at the current angle, away from the open panel. **Reset** (0) returns to the default 3D angle and fits the model.

The panel fades while the model moves, so that you can see what's behind it. Press Shift+H to hide or show the panel.

### Hide a body

Open **Bodies** in the panel and choose the eye beside a body to hide it. Choose it again to show the body. This only changes your view: a hidden body is still part of the design and is saved with it. The bar at the bottom reminds you what's hidden.

If **3D preview is unavailable** appears, the browser could not start its 3D renderer. You can still read the design's steps and use the available file actions. Try reloading the page with WebGL enabled.

## Select faces, edges and corners

Move the pointer over the model. A dashed white outline shows the face or edge that a click selects, and a white dot shows a corner. The bar at the bottom says its name, such as **Pointing at Front face, Case**.

- Click to select it. A selected part gets a thick blue outline, a face is tinted too, and the bar at the bottom names it.
- Hold Shift and click to add another part, or to take one out.
- Double-click an edge to select every edge that carries on from it without a bend, such as the whole rim of a lid with round corners.
- Press Escape or click beside the model to clear the selection.

A plain drag turns the model and doesn't select anything. A click in the view picks visible parts. Zoom in when edges are close together. A pen or a finger works too, and doesn't have to be as exact.

Names come from the standard views: **Front face** is the one you see in the Front view. When several faces look the same way, the outermost has the plain name and the others get a number.

If the design changes, the same parts stay selected, and a part that's gone is no longer selected. You can't select anything while CAD shows only the saved model, such as before the first build finishes or when a design is **View only**.

### Pick from Bodies or the menu

Open **Bodies** in the steps panel. Choose a body's name to select the whole body, or use the arrow beside its name to find its faces. Open a face the same way to find its edges. Tab reaches the arrows, names and eyes. When a part's name has keyboard focus, the model previews that part without selecting it. Press Enter or Space to select it. Hold Shift to add or remove it from the selection.

Right-click the model for **Select body**, **Hide** and **Show only this**. **Under the pointer** lists parts from front to back, including ones covered by another surface. Choose one to select it without turning the model. From the keyboard, press Shift+F10 on a part in the list or on the model view. Use the arrow keys to move through the menu, Enter to choose and Escape to close it. Use the eyes in **Bodies** to show hidden bodies again.

### Draw a selection box

Hold Shift and drag in the view to add visible faces to the selection. Drag **left to right** to pick only faces fully inside the box. Drag **right to left** to pick faces the box touches, too. Release to select, or press Escape while dragging to cancel.

When a tool asks for one kind of part, only that kind can be picked, including from the box and the list. Click a part to add or remove it without holding Shift.

## Look inside a model

Choose **Section** beside **Views** to show a cross-section. Choose a standard plane under **Cut at**, click a flat face in the view, or use **Section here** from a flat face's menu. **Distance** moves the cut from that plane in either direction: enter a number in the design's units or a length such as `12 mm`. Drag the arrow on the model, or focus it and use the arrow keys. **Flip** keeps the same cut and shows the opposite side. **Close** or Escape removes the section.

The cut surface shows solid material, with holes left open. Turn on **See-through** to inspect the inside without a section. Both controls respect the eyes in **Bodies** and change only what you see, not the undo history or the saved geometry.

## Measure a model

Choose **Measure**. Pick a whole body in **Bodies** to see its size along the design's X, Y and Z axes and its solid volume. Pick an edge to read its length, or a face to read its area. Circular edges and cylindrical faces also show radius and diameter.

Pick two faces, edges or corners to see the shortest distance between them. Two flat faces or two straight edges also show the smaller angle between their planes or directions. You can pick in the model or from **Bodies**. No Shift is needed for a second pick. Pick a selected part again to remove it, or pick a third part to start another measurement. Picking a whole body starts a measurement of that body alone.

Choose **Copy** to copy the displayed value and its unit. Press Escape to clear the picks, and again to leave Measure. If a step fails and CAD still shows the last good model, the measurement is of that model. A saved mesh alone cannot supply an exact measurement.
