---
id: cad.start-design
title: Start or open a CAD design
---

CAD works on designs in your browser. It comes with every installation that has Library, and needs no saved project, printer, filament or AI provider to start.

On a computer, sign in and choose **Workspace → CAD**. You can also bookmark `/workspace/cad` on your installation. The phone menu doesn't offer a CAD link.

1. Choose **Blank design** to start with nothing in it.
2. Choose **From Library** to continue a design you've saved. Choose its project, then the design. CAD opens the latest revision of that file.
3. Choose **From this device** to open a `.cad`, `.step`, or `.stp` file from your computer.

To open an earlier saved version, find it in the project's [revision history](help:projects.revisions) and choose **Open in CAD** on that row. Browser **Back** returns to the same revision. If another design is open, CAD asks you to close it before opening the selected save.

CAD can open a design, show its saved model, and save it to Library. You can manage its named sizes, draw rectangles, circles, and connected lines, and extrude closed outlines into new bodies.

## Start from a STEP file

Choose a `.step` or `.stp` file under **From this device**. You can cancel while CAD reads the file. Before you continue, review the units declared in the file, the overall size in millimeters and the solids CAD found.

Choose **Edit on top** to make those solids the fixed first step of a new design. The original sizes and feature history aren't editable, but you can add new steps. If the file contains only open surfaces, join them into a solid in the app that made the file and export it again.

**Save** creates a Prism3D `.cad` design in Library. It never writes to the STEP file.

## Use named sizes and formulas

1. In **Sizes**, choose **+ Add**. Enter a **Name**, such as `wall`, and an optional description.
2. Choose **Length**, **Angle**, or **Number**. A Number has no unit. In **Value or formula**, enter `2 mm`, `0.125 in`, `45 deg`, or `3`, as appropriate. A bare length uses the design's units and a bare angle uses degrees. Choose **Add size**.
3. In a size field such as **Depth**, type `wall` or a formula such as `wall * 2 + 1 mm`. You can also use a size in another named size's formula. Match the field's kind: a length field can't use an angle by itself, and a size can't refer to itself, even through another size.
4. Choose **Manage sizes** and select a size to review or edit it. **Apply changes** saves the name, description, and value together. If you rename a size, CAD updates formulas that use it. Changing its value rebuilds the steps that depend on it. **Undo** restores the previous name, formulas, and result together. **Move up** and **Move down** change only the order in the list.

To remove a size, open it and choose **Delete size**. If it's still in use, CAD lists the fields and their saved formulas without deleting anything. Choose **Open depth** to edit a fixed extrusion depth or **Open formula** to edit another named size. Where there is no open button, use the listed step and field to find the formula. Replace all references to the size with another formula or a fixed value, then try deleting it again.

## Rename a step

In **Steps**, open **Step actions** next to the step and choose **Rename…**. Type the new name and press Enter or choose **Save name**. Use Escape or **Cancel** to leave it as it was. Renaming changes only the label, not the model or the references from other steps. **Undo** and **Redo** work the same as for a model edit.

## Draw a rectangle

1. Choose **Sketch**, choose **XY**, **XZ**, or **YZ**, then choose **Start sketch**. The flat grid shows which axes run across and up.
2. Click one corner. Type **Width** or **Height** to fix that size, then click the opposite corner to set the other size. You can also click both corners without typing, or type both sizes and press **Enter** to place the rectangle. With the keyboard alone, tab through the corner coordinates and sizes instead.
3. Drag the rectangle or edit its corner coordinates to move it without resizing it. To keep its lower-left corner at the origin, choose **Anchor to origin**. Landing on the origin doesn't anchor it. When both sizes are fixed and the corner is anchored, the rectangle is **Fully defined**. Choose **Remove anchor** to move it again.
4. Choose **Finish sketch** to add it to **Steps**, or **Cancel** to leave the design unchanged. The rectangle is a closed outline, not a body.

Enter positive sizes. The fields use the design's units unless you include a unit such as `48 mm`.
You can also use a named length or formula, such as `span / 2`. Moving keeps the width and height
formulas. If one corner coordinate uses a formula, use **Move** to change the other coordinate.
Replace both coordinates with numbers to allow direct dragging and anchoring. If the outline is offscreen,
choose **Fit rectangle**.

Choose the sketch's name in **Steps** to reopen it and change its position or size. **Undo** and **Redo** apply to completed changes. Changing the width or height does not move the corner; changing the corner does not resize the rectangle.

## Move a sketch without resizing it

After placing an outline or reopening it in **Steps**, choose **Move**. Drag inside a closed
outline or on a line or curve. From the keyboard, enter **Across** and **Up** offsets from
the original position. A negative offset moves left or down. The labels on the canvas show
which axes you are using.

The panel tells you which directions are free. A formula can fix one coordinate. A tangent
can slide while the edges still touch. A fixed position does not necessarily fix the size:
for example, concentric circles can have different diameters. **Fully defined** means there
is no remaining movement. Change a driving dimension or release a constraint first.

Check the preview. **Undo move** resets the offsets. Escape or **Cancel** returns to the
unchanged sketch. **Apply move** keeps the new position in the sketch; **Finish sketch**
saves the edit. If a move conflicts with a constraint, correct the offsets or cancel. A
later sketch can also limit a move, for example when a circle must stay tangent to a short line.
Moving an outline keeps its dimensions and links and leaves construction lines in place.

## Draw a circle

Start a sketch on a base plane, then choose **Circle** in the drawing tools. Pick the center and then a point on the rim, or type the center coordinates and an exact **Diameter**. Choose **Place circle** when entering values, then **Finish sketch** to add the closed outline to **Steps**. Reopen it to change the diameter without moving the center, or change the center without resizing it.

## Draw connected lines

1. Start a sketch and choose **Line**. Click the start point, or focus the canvas, move the start with the arrow keys, and press Enter. The keyboard starts at the origin (or the nearest point on the canvas if the origin is offscreen). Each arrow press moves 1 mm, or 10 mm with Shift.
2. Click the next endpoint, or enter a positive **Length** and an **Angle** and press Enter. Angles are in degrees, measured counterclockwise from the axis running across the canvas. Each placed line starts the next one. Esc clears a pending preview without removing placed lines; **Cancel sketch** discards all unsaved sketch changes.
3. Choose **Finish sketch** to keep an open chain, or pick the marked start point or choose **Close with a line** first. CAD does not snap lines together or close a chain just because its ends are near or coincident. If closing would make overlapping, crossing, or collapsed geometry, the chain stays open.

Choose the sketch in **Steps** to see it again. You can continue an open chain or close it after reopening. **Extrude** and **Cut** require a closed outline with no crossings or overlaps. Use **Dimension** to edit a placed line's length.

### Keep a line horizontal or vertical

With **Suggest constraints** on, a line close to either axis offers **Horizontal** or **Vertical**.
Shift-click the endpoint, or choose **Accept Horizontal and place** or **Accept Vertical and place**
to keep the suggested direction.
**Place line**, Enter in a field, or clicking the endpoint places the line without adding the
suggested constraint. Turning suggestions off keeps any length or angle you typed.

A typed angle already controls the direction. If CAD reports a conflict, clear **Angle** before
accepting the suggestion, or keep your angle and choose **Place line**. A typed length such as
`span` can still drive the line along its axis.

To release a direction, choose **Remove** beside the line's constraint, then **Finish sketch**.
The line stays where it is. You can also do this after reopening the sketch or continuing with an arc.

## Draw a center arc

Choose **Center arc** in the sketch drawing tools. Pick the center and a start point on the rim,
then move to the endpoint to preview the sweep and click to place it. From the keyboard, enter
**Center X** and **Center Y**, or focus the canvas, use the arrows, and press Enter. Enter an exact **Radius**,
**Start angle**, and **Sweep**, then choose **Place arc**. A positive sweep goes counterclockwise
and a negative sweep goes clockwise. For a full turn, use **Circle** instead.

Switch between **Line** and **Center arc** to continue an open chain. The next piece begins at
the previous endpoint. You can finish an open sketch, or choose **Close with a line** to make a
profile for Extrude or Cut. Reopen the sketch in **Steps**, choose **Edit arc**, and update its
values before finishing the sketch again.

## Change a sketch dimension

1. Open a sketch in **Steps**, or draw a rectangle, place a circle or finish placing a line or center arc.
   Choose **Dimension**.
2. Pick an edge or curve on the canvas, or choose it in **Geometry**. A horizontal rectangle edge
   sets the width and a vertical edge sets the height. A line uses its full length before any
   corners are rounded. A circle uses its diameter and a center arc
   uses its radius. Use **Round corner** instead for a rounded corner.
3. Choose **Edit** for that dimension. Type a positive length or formula to preview it. To follow
   an existing parameter, choose **Link named size** and pick its name. Angles, unitless numbers
   and lengths at or below zero cannot drive these dimensions.
4. Press Enter or choose **Set dimension** to return to the sketch. **Finish sketch** saves your
   changes as one step. Escape goes back one screen at a time without applying the preview.

The field keeps your formula. For example, if you link the width to `span` and change `span`
from `48 mm` to `56 mm`, the width follows it. A height of `28 mm` stays the same. To stop
following `span`, edit the width and replace the name with a number.

## Relate two edges

Choose **Constraints** in a rectangle or a chain with at least two straight lines. Pick the two
edges on the canvas, or use **First edge** and **Second edge**. A line that CAD adds just to
close an outline is not a separate choice.

- **Equal length** makes two lines the same length without changing their directions.
  **Parallel** keeps their directions parallel, and **Perpendicular** keeps them at right angles.
- **Angle** sets the included angle between two lines. At a shared corner, this is the angle
  inside the two arms, not the direction of the second line on the grid.
- **Distance** sets the gap between parallel lines. Connect them with straight lines and
  leave a length between them free to change.
  For a rectangle, choose opposite edges to change the width or height.
- **Make sides equal** links adjacent rectangle sides. When only one size is fixed, the other
  follows it. Editing either size then changes both.

For angle and distance, type a value or choose **Link named size**, then press Enter. If two
fixed sizes or directions conflict, the sketch stays unchanged. Choose **Keep dimensions** to
return to drawing. Reopen **Constraints** to remove a relation. **Finish sketch** saves the
changes together; **Undo** restores the previous sketch.
If a named size changes and the sketch can no longer be drawn, open the failed sketch in
**Steps**. You can remove a saved constraint by line number without picking an edge.

## Link two sketches

1. Draw the fixed geometry first. Start a second sketch on the same base plane. Draw a
   circle or a chain of lines and center arcs. For symmetry, add a **Construction line**
   to this second sketch.
2. Choose **Other constraints** and a **Relation**. Pick the geometry on the canvas or
   choose **Moving geometry** in the current sketch and **Fixed geometry** in an earlier
   sketch. Use the lists if more than one point or edge is under the pointer.
3. Check the dashed preview. Apply the relation or press Escape to cancel. **Finish sketch**
   saves the change. **Undo** restores the previous sketch.

**Tangent** brings a straight edge and a circle or arc into contact, or makes two round
curves touch externally. A line through the center has no clear side: move it off center
first. **Concentric** makes two centers coincide without linking their sizes. **Equal radius**
links their sizes without linking their centers.

**Touching** puts two points together. **Midpoint** puts a point halfway along a straight
edge. **Symmetric** reflects a point across the selected construction line. The moving
outline follows as a whole. The earlier sketch stays editable: changing it updates the link.

Open **Other constraints** to remove a link and restore the original values. You can also
do this if an earlier edge is missing or a changed size makes the relation impossible.

## Draw a Bézier curve

Choose **Bézier curve** for a smooth freeform edge. Pick the start, then the first handle, the
second handle, and the end. The curve leaves the start toward the first handle and arrives at
the end from the second handle; it does not pass through the handles. The canvas shows both
handles while you place the curve. From the keyboard, enter the **Start X** and **Start Y**, then
the exact X and Y of each handle and of the end, and choose **Place curve**. You can mix picked
and typed positions.

A curve continues an open chain from the previous endpoint, like **Line** and **Center arc**, and
**Close with a line** closes the outline for Extrude or Cut. CAD keeps the curve exact. It does
not turn it into short lines. A curve that loops or crosses the rest of the outline can stay in
an open sketch, but CAD will not close it or make a solid from it. Reopen the sketch in **Steps**,
choose **Edit curve**, and move its handles or end before finishing the sketch again.

## Round a sketch corner

With a rectangle or a chain open in the sketch editor, choose **Round corner**. Pick where two
straight edges meet on the canvas, or choose the corner by its coordinates. Enter a positive
**Radius** to preview the trimmed edges and tangent arc. If the radius does not fit, enter a
smaller one. Choose **Apply round**, then **Finish sketch** to save.

Reopen the sketch to change or remove an existing round. Rounding does not add a sketch
constraint, and an open chain must still be closed before you can use it for Extrude or Cut.

## Draw a regular polygon

Choose **Polygon** and enter the number of **Sides** (3 to 64). Pick the center and one corner to
set the radius and orientation, or type the exact coordinates, **Corner radius**, and **Angle**.
For exact inputs, choose **Place polygon** to confirm the preview.

**Finish sketch** saves the closed outline without making a body. Reopen the polygon in **Steps**
to change its dimensions or choose it in **Extrude** or **Cut**.

## Draw a slot

Choose **Slot**, pick the centers of its two rounded ends, then pick a point on either side of the
center line to set the width. Or enter the first center, **Center spacing**, **Width**, and **Angle**,
then choose **Place slot**. **Overall length** is the center spacing plus the width.

Choose **Finish sketch** to save the closed outline. It is ready for Extrude or Cut without a
separate close step. Select the sketch in **Steps** to change its dimensions.

## Add construction lines

A construction line is a straight guide you draw to line things up, such as a center line or a
diagonal. CAD shows it dash-dotted and keeps it with the sketch, but it is never part of the
outline. It can cross the outline or stop anywhere without stopping Extrude or Cut, and it makes
no edge or face on a body.

While a sketch is open, choose **Construction line**. Pick where the line starts and where it ends,
or enter **Start X**, **Start Y**, **End X** and **End Y** and choose **Place construction line**.
The positions accept formulas and parameters. Add as many as you need, up to 64 in a sketch, then
choose **Done** to go back to drawing. The lines stay when you change the drawing tool.

To change one, choose **Construction line**, then **Edit construction line** with its number. Change
its positions and choose **Update construction line**, or choose **Remove construction line**.
**Finish sketch** saves the lines with the rest of the sketch. A construction line needs a start
and an end that are apart. If a parameter change brings them together, the sketch reports a
problem in **Steps** until you edit or remove that line.

## Trim or extend the ends of a chain

An open chain of lines and arcs has two ends. **Trim or extend** moves one of them to a place
where it meets something else:

- **Trim** cuts an end back to something it crosses.
- **Extend** carries an end on to something ahead of it. A line carries on straight, and an arc
  carries on round its own circle.

An end can stop at another segment of the same chain, a construction line or a projected edge.

While a line or arc chain is open, choose **Trim or extend**. CAD marks every place an end can
stop. Click a mark, or choose a place under **Stop**. Before anything changes, the part that
would be taken off or added is drawn dashed, and the card says where the end would be and which
segment would change. Choose **Trim** or **Extend** to make the change. You can change both ends,
one after the other, then choose **Done**. **Finish sketch** saves the chain.

Only the segment at that end changes. Every other segment keeps its size, and trimming the start
of a chain moves its first point without moving the rest. The new length or angle is saved as a
number, so a formula in that segment is replaced. The end does not follow the thing it stopped at
if that moves later.

CAD never guesses. When an end meets the same thing in two places, such as a line through a
circle, both are listed and you choose one. A place is not offered when the end is already there,
when the two run side by side without crossing, or when the change would leave no room for a
rounded corner. A closed chain has no ends, so it does not have this tool. Neither does a
rectangle, circle, slot or polygon. An end that is a Bézier curve cannot be trimmed or extended
yet, and a Bézier curve is not something to stop at.

## Offset an outline

**Offset** draws a sketch's outline again at a distance from itself: a wall inside a shape, a rim
round it, or a second line beside an open chain. Straight sides stay parallel to the ones they
came from, arcs keep their centres and take a new radius, and corners stay sharp. A circle stays a
circle.

While a sketch with a usable outline is open, choose **Offset**. Then:

1. Enter a **Distance**. A formula works, and the distance must be greater than zero.
2. Choose a **Side**. A closed outline has **Outside** and **Inside**. An open chain has a left
   and a right of the way it was drawn, from its first point to its last.
3. Choose a **Result**.

You can also click a place on the canvas. CAD takes the distance from the outline to that place
and the side the place is on. The offset is drawn dashed before anything changes, and the card
says what **Apply offset** will do. **Cancel offset** or Escape goes back to the sketch and
changes nothing.

The result is one of two:

- **Add as a new sketch** keeps the sketch you offset. CAD saves it as it is, then adds the
  offset as a new sketch on the same plane or face. These are separate steps, so **Undo** takes
  back the new sketch first. This is the choice CAD starts with.
- **Replace this outline** puts the offset in place of the outline in the open sketch, and keeps
  its construction lines and projected edges. Nothing is saved until you choose **Finish sketch**.
  A sketch that is already saved keeps its kind of outline, so a saved rectangle, slot or polygon,
  or a saved line chain with rounded corners, can only be offset into a new sketch.

The offset's sizes are saved as numbers. It does not follow the outline it came from if that
changes later. An offset of a rectangle, slot or polygon is saved as a closed chain of lines and
arcs, and a rounded corner becomes an arc of its own.

CAD does not apply an offset that is not a clean outline, and says why:

- A segment would shrink to nothing, such as a side of a rectangle offset inside by half its
  width, or an arc offset towards its centre by its whole radius.
- Two segments that meet at a corner would no longer reach each other.
- The offset would touch or cross itself.
- The outline has a Bézier curve. The offset of a Bézier curve is not a Bézier curve, so CAD
  cannot draw it exactly.

For the first three, use a smaller distance or the other side.

## Mirror an outline

**Mirror** draws a sketch's outline again as its mirror image across a straight line. Use it to
make a matching shape on the other side of a part, or to draw half of a symmetrical outline and
let CAD draw the other half.

While a sketch with a usable outline is open, choose **Mirror**. Then choose the **Mirror line**:

- one of the sketch's two axes, which run through its origin;
- a construction line or a straight projected edge;
- a straight segment of the outline itself.

You can also click one of these on the canvas. A line you draw as a mirror is carried on past
its ends. The chosen line is drawn bold and the mirror image is drawn dashed before anything
changes. **Cancel mirror** or Escape goes back to the sketch and changes nothing.

Then choose a **Result**:

- **Add as a new sketch** keeps the sketch you mirrored. CAD saves it as it is, then adds the
  mirror image as a new sketch on the same plane or face. These are separate steps, so **Undo**
  takes back the new sketch first. This is the choice CAD starts with. The image's sizes are
  saved as numbers, except a circle's diameter, which keeps its formula.
- **Join to this chain** adds the mirror image to an open chain that has an end on the mirror
  line, so the two are one chain. When both ends are on the line, the chain is closed and can be
  extruded. Nothing is saved until you choose **Finish sketch**.

Joining never changes what you drew. Your segments keep their names, sizes and formulas. Each new
segment is named after the one it mirrors, such as `mirror_line_2`, so it has the same name every
time the design is rebuilt. The new segments are saved as numbers and do not follow the originals
if those change later.

CAD does not join a chain to its mirror image when:

- the sketch is a closed outline, a rectangle, circle, slot or polygon, which has no ends;
- neither end of the chain is on the mirror line, so the two would not meet;
- the chain and its image would touch or cross somewhere else, for example when the chain
  crosses the mirror line or lies along it;
- the sketch is a saved chain of straight lines with rounded corners. Its image has arcs, and a
  saved chain of lines stays one. Add the image as a new sketch instead.

The card says which of these applies.

## Project model edges into a sketch

A projected edge is an edge of the model, drawn where it lands when dropped straight onto the
sketch plane. Use it as a guide to line a new outline up with a body that is already there. Like
a construction line, it is never part of the outline and makes no edge or face on a body. CAD
shows it dotted.

While a sketch is open, choose **Project edge**. The edges you can project are drawn on the
canvas. Click one, or choose it under **Model edge** and choose **Project edge**. Add as many as
you need, up to 64 in a sketch, then choose **Done**. **Finish sketch** saves them with the rest
of the sketch. To take one out, choose **Project edge** again, then **Remove projected edge** with
its number.

CAD saves which edge you chose, not where it was. When the model changes, the projected edge is
drawn again from the changed model.

Only an edge that has an exact shape on the sketch plane can be projected:

- A straight edge, unless it points straight at the plane, where it would be a single point.
- A circle or part of a circle, when the sketch plane faces the same way as the circle.

Other edges, such as a circle seen at a slant or a free-form curve, are not offered. A sketch can
project only edges made by the steps before it, so a body's own first sketch has none to offer.

If a later change removes a projected edge, splits it in two, or turns it so that it no longer
has an exact shape on the plane, the sketch reports a problem in **Steps**. CAD does not pick a
nearby edge in its place. Reopen the sketch, choose **Project edge**, remove that projected edge
and choose **Finish sketch**. To project a different edge, reopen the sketch once the model has
rebuilt.

## Draw on an offset or tilted plane

When you choose **Sketch**, you can move the base plane before you draw. Choose **XY**, **XZ**, or
**YZ**, then enter an **Offset** to move the plane along its own direction, a **Tilt** angle to turn
it, or both. **Tilt around** chooses which of the plane's two axes it turns about. The plane turns
first, through the design origin, and then moves along its new direction. Leave both at zero to
draw on the base plane itself. Choose **Start sketch**. The grid then names its axes **U** and
**V**, because a tilted plane no longer lines up with the design's X, Y and Z.

Offset and tilt accept formulas and parameters, so a plane can follow a size you change later. To
move a sketch you have already drawn, reopen it from **Steps**, choose **Sketch plane**, change the
offset, tilt or axis, and choose **Use this plane**. What you drew keeps its positions on the plane.
Choose **Finish sketch** to save the change; an extrusion made from the sketch is rebuilt in the new
place. Set both values to zero to put the sketch back on its base plane. **Sketch plane** isn't
offered for a sketch on a face.

## Draw on a flat face

Select one flat face on a native body or an imported STEP solid, either in the model or from **Bodies**. Choose **Sketch → Use this face**. CAD turns the drawing square to the face and shows its outline as a guide. Draw a rectangle, circle, or line chain using the face-local **U** and **V** coordinates.

If CAD can't uniquely identify a face, it won’t offer it as a sketch plane. A saved sketch stays on the identified face when the body is rebuilt. If CAD can no longer find that face, it leaves the last good result in view instead of moving the sketch. You can make a new body outward from the face or cut inward into the body you drew on.

## Hide or show a sketch

Finished sketches appear in the 3D view on the plane or face you drew on. In **Steps**, click the eye beside a sketch to hide or show its outline. From the keyboard, Tab to the eye and press Enter or Space. To change the sketch itself, select its name instead.

Hiding an outline does not disable the sketch, change what **Extrude** or **Cut** can use, or add an undo step. The eye setting lasts while the design is open; reopening the file shows the outlines again. If a rebuild fails, CAD keeps the last good result. A sketch that has never built, or is disabled, has no outline to toggle.

## Extrude a sketch

1. Choose **Extrude**, then click inside a closed sketch or choose its name in the Extrude card.
2. Drag the arrow to preview a depth and release to create a **New body**. Or type a **Depth** such as `18 mm` or `wall * 2` and press Enter. Esc cancels without changing the design.
3. To change a fixed depth later, reopen the **Extrude** step from **Steps**. Press Enter or leave **Depth** to apply a changed value. If it's invalid, CAD keeps the text so you can correct it and leaves the last good model visible. **Undo** restores the previous result in one action.

This tool makes a new body in one direction from the sketch plane. A depth must be greater than zero. If the sketch can't make a closed outline, edit the sketch before extruding it.

### Ask the CAD Agent to change a depth

If you already have a connection in **Settings → General → AI providers**, choose
**Show agent**. Select a connection and model and an existing one-sided **New
body** Extrude that no other step uses. Ask for one new depth, then choose **Send**.
CAD shows what will go to that provider before you send. It does not send the
rest of the design, files, images, measurements or any earlier chat.

You can still look around and measure while the agent works. **Stop** ends a
pending request without changing the step. If the edit was already applied, use
**Undo** in the document bar. An accepted edit appears in **Steps** as **Edited
by Agent** while this design is open. **Review change** shows the before and after
depths. CAD never retries the request or changes models on its own.

### Cut a body

1. Choose **Extrude** and select a closed sketch. Under **Result**, choose **Cut**, then select the body to cut in the card or on the model. CAD asks even when there is only one body.
2. Choose **Depth** to drag the arrow or type a positive depth. Release the arrow or press Enter to cut. Choose **Through all** to go all the way through the selected body, then choose **Cut** or press Enter to commit. Through all has no depth to drag and still cuts through if the body gets thicker.
3. Check the red preview before committing. If you sketched on a face and chose that same body, a new cut goes inward from the face. Esc leaves the model unchanged.
4. Reopen the cut step to change its end condition or depth. The target and direction stay the same. Older saved cuts offer depth changes only. **Undo** brings the material back in one action.

The cut keeps the body's name. If it misses the body, only touches it, would remove it entirely, or would split it into several bodies, change the sketch, depth, or target and try again.

### End an extrusion at a face

Choose **Up to face** for **New body** or **Cut**. Pick a flat face on the model or under **Bodies**. It must be parallel to the sketch and ahead of it in the direction of the extrusion. The face can belong to another body; for **Cut**, it does not replace the body you chose to cut.

CAD shows the calculated depth and previews the solid or removed material. There is no depth handle in this mode. Press Enter when the preview is ready to keep the change, or Escape to leave the model unchanged. Reopen the step to see or replace its end face. The depth follows the named face when it moves; if the face is missing or no longer suitable, the last good model stays visible and CAD offers repair when a suitable replacement exists.

## Revolve a sketch

1. Choose **Revolve**, then click inside a closed sketch or choose it in the Revolve card.
2. Choose a straight sketch or construction line in the sketch plane. To use a solid's edge instead, choose **Model edge** and pick a straight edge on the model. With the keyboard, expand its body and face under **Bodies**, then choose the edge.
3. Drag the arc and release, or type an **Angle** such as `120 deg` and press Enter. CAD adds one **New body**; it does not change the sketch or the axis. Esc cancels the preview.
4. Reopen the **Revolve** step to change the angle or axis. **Undo** restores the previous result in one action.

The angle must be above 0° and at most 360°. The axis can touch the profile but must not cross it. If a preview cannot make a solid, change the axis or angle, or cancel to keep the last good model. This tool creates a new body only.

## Look around a model

Moving the camera never changes a body or the design.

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
- Press Esc or click beside the model to clear the selection.

A plain drag turns the model and doesn't select anything. A click in the view picks visible parts. Zoom in when edges are close together. A pen or a finger works too, and doesn't have to be as exact.

Names come from the standard views: **Front face** is the one you see in the Front view. When several faces look the same way, the outermost has the plain name and the others get a number.

Selecting never changes the design. If the design changes, the same parts stay selected, and a part that's gone is no longer selected. You can't select anything while CAD shows only the saved model, such as before the first build finishes or when a design is **View only**.

### Pick from Bodies or the menu

Open **Bodies** in the steps panel. Choose a body's name to select the whole body, or use the arrow beside its name to find its faces. Open a face the same way to find its edges. Tab reaches the arrows, names and eyes. When a part's name has keyboard focus, the model previews that part without selecting it. Press Enter or Space to select it. Hold Shift to add or remove it from the selection.

Right-click the model for **Select body**, **Hide** and **Show only this**. **Under the pointer** lists parts from front to back, including ones covered by another surface. Choose one to select it without turning the model. From the keyboard, press Shift+F10 on a part in the list or on the model view. Use the arrow keys to move through the menu, Enter to choose and Esc to close it. Use the eyes in **Bodies** to show hidden bodies again.

### Draw a selection box

Hold Shift and drag in the view to add visible faces to the selection. Drag **left to right** to pick only faces fully inside the box. Drag **right to left** to pick faces the box touches, too. Release to select, or press Esc while dragging to cancel.

When a tool asks for one kind of part, only that kind can be picked, including from the box and the list. Click a part to add or remove it without holding Shift.

## Look inside a model

Choose **Section** beside **Views** to cut the model open. Choose a standard plane under **Cut at**, click a flat face in the view, or use **Section here** from a flat face's menu. **Distance** moves the cut from that plane in either direction: you can enter a number in the design's units or a length such as `12 mm`. Drag the arrow on the model, or focus it and use the arrow keys. **Flip** keeps the same cut and shows the opposite side. **Close** or Esc takes away the cut.

The cut surface shows solid material, with holes left open. Turn on **See-through** to inspect the inside without cutting it open. Both controls respect the eyes in **Bodies** and change only what you see, not the design, its undo history, or the geometry that is saved.

## Measure a model

Choose **Measure**. Pick a whole body in **Bodies** to see its size along the design's X, Y and Z axes and its solid volume. Pick an edge to read its length, or a face to read its area. Circular edges and cylindrical faces also show radius and diameter.

Pick two faces, edges or corners to see the shortest distance between them. Two flat faces or two straight edges also show the smaller angle between their planes or directions. You can pick in the model or from **Bodies**. No Shift is needed for a second pick. Pick a selected part again to remove it, or pick a third part to start another measurement. Picking a whole body starts a measurement of that body alone.

Choose **Copy** to copy the displayed value and its unit. Press Esc to clear the picks, and again to leave Measure. CAD measures the solid geometry of the model you see. If a step fails and CAD still shows the last good model, the measurement is of that model. A saved mesh alone cannot supply an exact measurement. Measuring does not edit or save the design.

## Save a new design

1. Choose **Save**.
2. Name the design. This also becomes its filename.
3. Choose **Existing project** and a project you can edit, or **New project** and name it.
4. Confirm. A new project isn't created before that.

The whole design becomes revision 1 in Library, and CAD shows its project and **Saved to Library**. The project's history says **Created here**, unless the design began as a file from your device.

If CAD says **Could not save**, nothing in your design is lost. Choose **Try again**, or **Keep editing** and save later. Library never saves the design twice when the connection drops.

## Save changes as a revision

When a design from Library has changed, CAD shows **Unsaved changes**.

Choose **Save revision**. CAD saves straight away, in the same project and under the same filename. The revision you changed stays in the project's history, and the new one shows which revision it came from.

If someone else already saved a newer revision, CAD asks **Start a new branch?**

- **Save branch** keeps both. Yours becomes a new revision, and CAD shows which one it branched from. The other person's revision isn't changed.
- **Cancel** saves nothing. Your changes stay in this browser.

If CAD says **Could not save**, the revision in Library hasn't changed and your design still has all your changes. This also happens when someone else has started editing the file, or when you can no longer change the project.

## Export a design

Export writes the bodies of a design as a file other programs can open. The design itself stays a `.cad` file.

1. Choose **More**, then **Export…**.
2. Choose the **Format**. CAD starts on 3MF, and after that on the format you downloaded last in this browser.
3. Under **Bodies**, choose **All bodies** or only the ones you want. The file needs at least one.
4. For 3MF and STL, choose the **Units** and the **Mesh detail**. **Fine** follows round surfaces most closely and makes the largest file. **Coarse** makes the smallest. STEP needs neither, because it isn't made of triangles.
5. Choose **Download**, or **Save to project** to keep the file in Library. Either way the file takes the design's name.

The formats differ in what they keep:

- **3MF** keeps each body separate, with its name and the unit you chose. Use it for a slicer.
- **STL** holds all chosen bodies as one list of triangles. It has no names and no unit, so the program that opens it must be told the unit you chose.
- **STEP** holds the exact solids in millimeters. Use it for another CAD program.

CAD makes the file as soon as you choose, so **Download** can take a moment to become available for a large design.

If CAD says a mesh **isn’t watertight**, the triangles of that body don't close completely. You can still download the file, but a slicer may leave gaps or refuse it. Try another **Mesh detail** first.

**Save to project** puts the file in the same project as the design, and the dialog says which revision it became. The first export in a format starts a new file beside the design. After that, a file of the same name gets a new revision, so `Sensor case.3mf` keeps one history however often you export it. In Library, each of those revisions says which revision of the design it was made from, and with which mesh detail, units and bodies. The dialog stays open, so you can save another format or download the same file.

**Save to project** is there only for a design that is saved to a project. For a design that is only in this browser, choose **Save** first.

A design that has **Unsaved changes** exports its last saved revision, not what you see. The dialog says **Last saved result** and the revision number, and CAD opens that revision from Library first. Choose **Save revision** before you export if you want your changes in the file. A design that was never saved exports what you see.

**Export…** isn't available while the design is building, when it has no bodies, or when CAD can only show it because a step needs a newer version.

## When someone else is editing

One person can edit a saved design at a time, in one tab. While you have it open, others can only view it.

If someone else has it open, CAD shows **Read only** and who is editing. You see the last saved revision, not their unsaved changes. You can look around and choose **Download**.

When they've finished, CAD tells you and says which revision is the newest. Choose **Start editing** to open that revision and make changes. Nothing changes on your screen until you do.

- Closing a design, or not touching it for 30 minutes, lets others edit it. There's no way to take it over sooner.
- If you've been away for longer, you can go on unless someone else has started. Then your unsaved changes stay in this browser, and you can save them once they've finished.
- If you see your own design as **Read only**, it's still open in another tab or on another device. Close it there first.

## Keep a design open

The design stays open while you use other sections. Choose its name in the sidebar to go back to it. Choose **Open…** to close it and return to the start screen.

Reloading or closing the tab, signing out or switching profile closes the design. A file you opened from Library or your device isn't changed until you save.

## Go on with unsaved work

CAD keeps your changes in this browser as you make them. That includes changes to a design from Library. A design you haven't changed isn't kept.

1. Open CAD. **Not saved yet** lists your unsaved designs, the last edited first. For a design from Library it also shows the project and revision you changed.
2. Choose **Open** to go on with one, or **Discard** to delete it. You can't undo discarding.

If a reload or a closed tab interrupted changes to a design from Library, CAD asks **Resume your changes?** when you come back. It also asks when you open that same revision from Library. **Not now** keeps the changes in the list.

- Only you can open them, and only in this browser. Nothing is sent to Library until you save.
- Discarding changes to a design from Library leaves its revisions there.
- A design leaves this list once it's saved. If another tab has changed it too, that version stays.
- Prism3D never deletes them. Clearing the browser's data does, and so does closing a private window. Safari can also delete them after seven days of use without a visit to this site.
- If two tabs change the same unsaved design, CAD keeps both versions.
- **This browser can’t keep your changes** means its storage is full or turned off. Keep the tab open until you've made room, then make another change.
- If the connection drops while saving to Library, choose **Try again**. CAD checks whether Library already received that save. An imported STEP original stays with the design, including when CAD has to rebuild the drawing.

## If CAD doesn't open

- **Use a wider screen** appears in a narrow window or on a phone. Widen the window, or open the same address on a computer. You can still [browse your projects in Library](help:projects.find-project).
- **This browser can’t run CAD** means the browser is too old or has WebAssembly turned off. Use a current version of Chrome, Edge, Firefox or Safari.
- **A design can’t be opened** gives the reason. If the file is from Library, you can still download it. You can also [download an earlier revision](help:projects.revisions) and open that from your device.
- **View only** means this installation can’t rebuild the design. It might need a newer version of Prism3D or a specific geometry build. You can see the saved drawing if there is one, and you can still download the original file from Library. Prism3D doesn’t switch to a different build or grant access from the file.

If `/workspace/cad` isn't found, this installation doesn't include Library, so it has no CAD either.
