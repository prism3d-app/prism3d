---
id: cad.sketches
title: Draw and edit sketches
---

Draw an outline on a base plane, an [offset or tilted plane](help:cad.sketches#draw-on-an-offset-or-tilted-plane), or a [flat face](help:cad.sketches#draw-on-a-flat-face). A closed outline can [make or cut a solid](help:cad.solids); an open chain can be saved and edited later. Use [dimensions, constraints and named sizes](help:cad.dimensions) to control what can move or change size.

## Draw an outline

### Draw a rectangle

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

### Draw a circle

Start a sketch on a base plane, then choose **Circle** in the drawing tools. Pick the center and then a point on the rim, or type the center coordinates and an exact **Diameter**. Choose **Place circle** when entering values, then **Finish sketch** to add the closed outline to **Steps**. Reopen it to change the diameter without moving the center, or change the center without resizing it.

### Draw connected lines

1. Start a sketch and choose **Line**. Click the start point, or focus the canvas, move the start with the arrow keys, and press Enter. The keyboard starts at the origin (or the nearest point on the canvas if the origin is offscreen). Each arrow press moves 1 mm, or 10 mm with Shift.
2. Click the next endpoint, or enter a positive **Length** and an **Angle** and press Enter. Angles are in degrees, measured counterclockwise from the axis running across the canvas. Each placed line starts the next one. Esc clears a pending preview without removing placed lines; **Cancel sketch** discards all unsaved sketch changes.
3. Choose **Finish sketch** to keep an open chain, or pick the marked start point or choose **Close with a line** first. CAD does not snap lines together or close a chain just because its ends are near or coincident. If closing would make overlapping, crossing, or collapsed geometry, the chain stays open.

Choose the sketch in **Steps** to see it again. You can continue an open chain or close it after reopening. **Extrude** and **Cut** require a closed outline with no crossings or overlaps. Use **Dimension** to edit a placed line's length.

To keep a line aligned to an axis, [accept a horizontal or vertical constraint](help:cad.dimensions#keep-a-line-horizontal-or-vertical) when placing it.

### Draw a center arc

Choose **Center arc** in the sketch drawing tools. Pick the center and a start point on the rim,
then move to the endpoint to preview the sweep and click to place it. From the keyboard, enter
**Center X** and **Center Y**, or focus the canvas, use the arrows, and press Enter. Enter an exact **Radius**,
**Start angle**, and **Sweep**, then choose **Place arc**. A positive sweep goes counterclockwise
and a negative sweep goes clockwise. For a full turn, use **Circle** instead.

Switch between **Line** and **Center arc** to continue an open chain. The next piece begins at
the previous endpoint. You can finish an open sketch, or choose **Close with a line** to make a
profile for Extrude or Cut. Reopen the sketch in **Steps**, choose **Edit arc**, and update its
values before finishing the sketch again.

### Draw a Bézier curve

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

### Draw a regular polygon

Choose **Polygon** and enter the number of **Sides** (3 to 64). Pick the center and one corner to
set the radius and orientation, or type the exact coordinates, **Corner radius**, and **Angle**.
For exact inputs, choose **Place polygon** to confirm the preview.

**Finish sketch** saves the closed outline without making a body. Reopen the polygon in **Steps**
to change its dimensions or choose it in **Extrude** or **Cut**.

### Draw a slot

Choose **Slot**, pick the centers of its two rounded ends, then pick a point on either side of the
center line to set the width. Or enter the first center, **Center spacing**, **Width**, and **Angle**,
then choose **Place slot**. **Overall length** is the center spacing plus the width.

Choose **Finish sketch** to save the closed outline. It is ready for Extrude or Cut without a
separate close step. Select the sketch in **Steps** to change its dimensions.

## Edit an outline

### Move a sketch without resizing it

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

### Round a sketch corner

With a rectangle or a chain open in the sketch editor, choose **Round corner**. Pick where two
straight edges meet on the canvas, or choose the corner by its coordinates. Enter a positive
**Radius** to preview the trimmed edges and tangent arc. If the radius does not fit, enter a
smaller one. Choose **Apply round**, then **Finish sketch** to save.

Reopen the sketch to change or remove an existing round. Rounding does not add a sketch
constraint, and an open chain must still be closed before you can use it for Extrude or Cut.

### Trim or extend the ends of a chain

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

### Offset an outline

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

### Mirror an outline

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

## Add guides to a sketch

### Add construction lines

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

### Project model edges into a sketch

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

## Draw somewhere other than a base plane

### Draw on an offset or tilted plane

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

### Draw on a flat face

Select one flat face on a native body or an imported STEP solid, either in the model or from **Bodies**. Choose **Sketch → Use this face**. CAD turns the drawing square to the face and shows its outline as a guide. Draw a rectangle, circle, or line chain using the face-local **U** and **V** coordinates.

If CAD can't uniquely identify a face, it won’t offer it as a sketch plane. A saved sketch stays on the identified face when the body is rebuilt. If CAD can no longer find that face, it leaves the last good result in view instead of moving the sketch. See [choose a replacement face](help:cad.updating#choose-a-replacement-face). You can make a new body outward from the face or cut inward into the body you drew on.

## Hide or show a sketch

Finished sketches appear in the 3D view on the plane or face you drew on. In **Steps**, click the eye beside a sketch to hide or show its outline. From the keyboard, Tab to the eye and press Enter or Space. To change the sketch itself, select its name instead.

Hiding an outline does not disable the sketch, change what **Extrude** or **Cut** can use, or add an undo step. The eye setting lasts while the design is open; reopening the file shows the outlines again. If a rebuild fails, CAD keeps the last good result. A sketch that has never built, or is disabled, has no outline to toggle.
