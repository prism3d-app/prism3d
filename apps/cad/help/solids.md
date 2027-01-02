---
id: cad.solids
title: Make or cut solids
---

Use **Extrude** to make a new body or cut an existing one, and **Revolve** to make a new body around an axis. Both start with a [closed sketch](help:cad.sketches) without crossings or overlaps.

## Extrude a sketch

1. Choose **Extrude**, then click inside a closed sketch or choose its name in the Extrude card.
2. With **New body** selected, drag the arrow to preview a depth and release to commit. Or type a **Depth** such as `18 mm` or `wall * 2` and press Enter. The depth must be greater than zero. Escape cancels without changing the design.
3. To change a fixed depth later, reopen the **Extrude** step from **Steps**. Press Enter or leave **Depth** to apply a changed value. If it's invalid, CAD keeps the text so you can correct it and leaves the last good model visible. **Undo** restores the previous result in one action.

If the outline isn't usable, choose **Edit sketch** to fix it before extruding.

## Cut a body

1. Choose **Extrude** and select a closed sketch. Under **Result**, choose **Cut**, then select the body to cut in the card or on the model. CAD asks even when there is only one body.
2. For **Depth**, drag the arrow or type a positive depth. Release the arrow or press Enter to cut. Choose **Through all** to go all the way through the selected body, then choose **Cut** or press Enter to commit. **Through all** has no depth to drag and still cuts through if the body gets thicker.
3. Check the red preview before committing. If you sketched on a face and chose that same body, a new cut goes inward from the face. Escape cancels the preview.
4. Reopen the cut to change its end condition or depth. The target and direction stay the same. **Undo** brings the material back in one action.

The cut keeps the body's name. If it misses the body, only touches it, would remove it entirely, or would split it into several bodies, adjust the sketch or depth, or start a cut with a different target.

## Set a distance on each side of the sketch

For a fixed-distance **New body** or **Cut**, choose **Two sides**. **Side 1 distance** goes along the sketch normal; **Side 2 distance** goes the other way. Both distances must be positive. Type a length or formula in either field, or drag its labeled handle. Changing one side does not change the other.

Press Enter or release a handle to apply the preview as one step. Escape cancels and **Undo** reverts the whole change. Reopen the step from **Steps** to review both distances. Choose **One side** to remove the second distance. This keeps the first distance and, for **Cut**, keeps the same target body.

If one distance is invalid or a cut cannot remove material, CAD leaves the saved step and the last good model unchanged. Correct the field or cancel.

## End an extrusion at a face

Choose **Up to face** for **New body** or **Cut**. Pick a flat face on the model or under **Bodies**. It must be parallel to the sketch and ahead of it in the extrusion direction. The face can belong to another body; for **Cut**, it does not replace the body you chose to cut.

CAD shows the calculated depth and previews the solid or removed material. There is no depth handle. Choose **Extrude to face** or **Cut to face**, or press Enter with **Up to face** focused and the preview ready. Escape leaves the model unchanged. Reopen the step and choose **Pick a different face** to replace its end face.

The depth follows the named face when it moves. If the face is missing or unsuitable, CAD keeps the last good model visible and [offers repair](help:cad.updating#choose-a-replacement-face) when a suitable replacement exists.

## Revolve a sketch

1. Choose **Revolve**, then click inside a closed sketch or choose it in the Revolve card.
2. Choose a straight sketch or construction line in the sketch plane. To use a solid's edge instead, choose **Model edge** and pick a straight edge on the model. With the keyboard, expand its body and face under **Bodies**, then choose the edge.
3. Drag the arc and release, or type an **Angle** such as `120 deg` and press Enter. CAD adds one **New body**; it does not change the sketch or the axis. Escape cancels the preview.
4. Reopen the **Revolve** step to change the angle or axis. **Undo** restores the previous result in one action.

The angle must be above 0° and at most 360°. The axis can touch the profile but must not cross it. If a preview cannot make a solid, change the axis or angle, or cancel to keep the last good model.

## Which solid controls are available?

The editor creates one- or two-sided fixed-distance extrusions and cuts, one-sided **Up to face** extrusions and cuts, one-sided **Through all** cuts, and **New body** revolves. It does not combine two sides with another end condition or offer general body union and intersection.

## Ask the CAD Agent to change a depth

If you have access to a connection in [Settings → General → AI providers](help:settings.ai-providers), choose **Show agent**. Select a connection, a model and an existing one-sided **New body** Extrude that uses **Depth** and that no other step references. Ask for one new positive depth, then choose **Send**. The Agent can't change the sketch, named sizes, cut or revolve steps, or add or remove bodies. CAD checks a proposed edit and applies it only if it can rebuild that change and you can still edit the design. A reply without an accepted edit leaves the design unchanged.

Before sending, read **What is sent**. CAD sends your message, the selected Extrude's name and ID, its sketch ID, its current depth and the design units to the selected provider. No other design data, measurements, images, files or earlier messages are included automatically. Anything you put in your message is sent, and the provider has its own data policy.

You can still look around and measure while the request is pending, but editing is held. **Stop** ends a pending request without making the edit. If the edit has already been applied, use **Undo** in the document bar, just as for a manual edit. **Edited by Agent** marks the step while the design is open, and **Review change** shows the before and after depths. Undo doesn't retract anything already sent to the provider. CAD never retries the request or switches models on its own.
