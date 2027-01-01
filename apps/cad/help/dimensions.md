---
id: cad.dimensions
title: Set dimensions, constraints and named sizes
---

Use dimensions to set sizes, constraints to keep geometry related, and named sizes to change several dimensions or steps together.

## Change a sketch dimension

1. Open a sketch in **Steps**, or draw a rectangle, place a circle or finish placing a line or center arc. Choose **Dimension**.
2. Pick an edge or curve on the canvas, or choose it in **Geometry**. A horizontal rectangle edge sets the width and a vertical edge sets the height. A line uses its full length before any corners are rounded. A circle uses its diameter and a center arc uses its radius. Use [Round corner](help:cad.sketches#round-a-sketch-corner) instead for a rounded corner.
3. Choose **Edit** for that dimension. Type a positive length or formula to preview it. To follow an existing parameter, choose **Link named size** and pick its name. Angles, unitless numbers and lengths at or below zero cannot drive these dimensions.
4. Press Enter or choose **Set dimension** to return to the sketch. **Finish sketch** saves your changes as one step. Escape goes back one screen at a time without applying the preview.

The field keeps your formula. For example, if you link the width to `span` and change `span` from `48 mm` to `56 mm`, the width follows it. A height of `28 mm` stays the same. To stop following `span`, edit the width and replace the name with a number.

## Use named sizes and formulas

1. In **Sizes**, choose **+ Add**. Enter a **Name**, such as `wall`, and an optional description.
2. Choose **Length**, **Angle**, or **Number**. A Number has no unit. In **Value or formula**, enter `2 mm`, `0.125 in`, `45 deg`, or `3`, as appropriate. A bare length uses the design's units and a bare angle uses degrees. Choose **Add size**.
3. In a size field such as **Depth**, type `wall` or a formula such as `wall * 2 + 1 mm`. You can also use a size in another named size's formula. Match the field's kind: a length field can't use an angle by itself, and a size can't refer to itself, even through another size.
4. Choose **Manage sizes** and select a size to review or edit it. **Apply changes** saves the name, description, and value together. If you rename a size, CAD updates formulas that use it. Changing its value rebuilds the steps that depend on it. **Undo** restores the previous name, formulas, and result together. **Move up** and **Move down** change only the order in the list.

To remove a size, open it and choose **Delete size**. If it's still in use, CAD lists the fields and their saved formulas without deleting anything. Choose **Open depth** to edit a fixed extrusion depth or **Open formula** to edit another named size. Where there is no open button, use the listed step and field to find the formula. Replace all references to the size with another formula or a fixed value, then try deleting it again.

## Keep a line horizontal or vertical

With **Suggest constraints** on, a line close to either axis offers **Horizontal** or **Vertical**. Shift-click the endpoint, or choose **Accept Horizontal and place** or **Accept Vertical and place** to keep the suggested direction. **Place line**, Enter in a field, or clicking the endpoint places the line without adding the suggested constraint. Turning suggestions off keeps any length or angle you typed.

A typed angle already controls the direction. If CAD reports a conflict, clear **Angle** before accepting the suggestion, or keep your angle and choose **Place line**. A typed length such as `span` can still drive the line along its axis.

To release a direction, choose **Remove** beside the line's constraint, then **Finish sketch**. The line stays where it is. You can also do this after reopening the sketch or continuing with an arc.

## Relate two edges

Choose **Constraints** in a rectangle or a chain with at least two straight lines. Pick the two edges on the canvas, or use **First edge** and **Second edge**. A line that CAD adds just to close an outline is not a separate choice.

- **Equal length** makes two lines the same length without changing their directions. **Parallel** keeps their directions parallel, and **Perpendicular** keeps them at right angles.
- **Angle** sets the included angle between two lines. At a shared corner, this is the angle inside the two arms, not the direction of the second line on the grid.
- **Distance** sets the gap between parallel lines. Connect them with straight lines and leave a length between them free to change. For a rectangle, choose opposite edges to change the width or height.
- **Make sides equal** links adjacent rectangle sides. When only one size is fixed, the other follows it. Editing either size then changes both.

For angle and distance, type a value or choose **Link named size**, then press Enter. If two fixed sizes or directions conflict, the sketch stays unchanged. Choose **Keep dimensions** to return to drawing. Reopen **Constraints** to remove a relation. **Finish sketch** saves the changes together; **Undo** restores the previous sketch.

If a named size changes and the sketch can no longer be drawn, open the failed sketch in **Steps**. You can remove a saved constraint by line number without picking an edge.

## Link two sketches

1. Draw the fixed geometry first. Start a second sketch on the same base plane. Draw a circle or a chain of lines and center arcs. For symmetry, add a [construction line](help:cad.sketches#add-construction-lines) to this second sketch.
2. Choose **Other constraints** and a **Relation**. Pick the geometry on the canvas or choose **Moving geometry** in the current sketch and **Fixed geometry** in an earlier sketch. Use the lists if more than one point or edge is under the pointer.
3. Check the dashed preview. Apply the relation or press Escape to cancel. **Finish sketch** saves the change. **Undo** restores the previous sketch.

**Tangent** brings a straight edge and a circle or arc into contact, or makes two round curves touch externally. A line through the center has no clear side: move it off center first. **Concentric** makes two centers coincide without linking their sizes. **Equal radius** links their sizes without linking their centers.

**Touching** puts two points together. **Midpoint** puts a point halfway along a straight edge. **Symmetric** reflects a point across the selected construction line. The moving outline follows as a whole. The earlier sketch stays editable: changing it updates the link.

Open **Other constraints** to remove a link and restore the original values. You can also do this if an earlier edge is missing or a changed size makes the relation impossible.
