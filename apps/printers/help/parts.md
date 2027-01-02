---
id: printers.parts
title: Track printer parts and supplies
---

Open **Printers → Parts & supplies** in Workshop or standalone Printers. Signed-in Users and Admins
can update the shared inventory. You don't need a connected printer, an invoice, or a saved store.

## Find or move a part

**Parts** shows each individual item, even when two parts have the same name. Open a part to see
where it is, where it has been, and any recorded fit, code, or purchase details. **Holding** means
the part isn't assigned to a shelf, bin, or printer.

Choose **Move** to record a different place. If you choose an occupied printer position, check
where the fitted part will go before confirming. It returns to its last recorded shelf or bin, or
to Holding if none is recorded. A move records what you did; it does not operate the printer.
To stop using a part, choose **Retire it**. You can still open the retired part and read its history.

In **Cards**, expand an online printer to see **Fitted**. Nozzles on different toolheads are
listed separately. **Not recorded** means inventory doesn't identify the part there. The row
doesn't appear in **Compact** or while the printer is offline; placements are still available in
**Parts & supplies**.

Open **Fitted** to see what last set each fitting: a person chose it, the printer reported it,
or it came with the printer. Choose the **Plate** row to record which stock plate you put on the bed.
The previous plate returns to its recorded shelf or bin, or to **Holding**. If the plate
isn't listed, add it in Parts & supplies first. The change updates inventory, not the printer.

When you add a printer, Prism3D records the parts listed in the catalog's factory setup for that
model. The history says **Factory setup**, not that the printer confirmed them. Check the list
if you have already replaced anything. Factory records don't include purchase information.

## Read part wear

The **Parts** list shows the recorded print time, or the number of prints for a plate.
Open a part's **Wear** card to see its totals. **Not recorded** means Prism3D doesn't have
evidence for that number; it's not the same as zero.

Nozzle filament weight and abrasive filament length are slicer estimates, not measured extrusion.
Prism3D only counts abrasive length when it can link the material to the nozzle used on the job.
A mixed print may contribute just its known abrasive feeds.

Choose **Mark as worn** to flag a part without moving or retiring it. The part is marked
**Worn** in **Parts** and appears under **Needs attention** until retired. Moving it to a shelf
does not clear that flag.

If the part was used before you tracked it, or a total is wrong, choose **Correct** on the Wear card.
Enter the totals you know and leave unknown values blank. Later completed jobs add to these
totals; Prism3D doesn't rewrite its earlier job records. Both actions are recorded in **History**.

## Add parts from the hardware catalog

Open **Parts → Add part → A part from the catalog**. Search by brand, kind, name, or size.
Use the **Kind** and **Brand** filters with or without search text. The available brands
follow the selected kind. Pick **All** to clear either filter, or **It isn’t listed** to add
a custom part, even when nothing matches.
If the catalog lists several sizes, choose the one you have. A part with one listed size
already has that size selected. Enter how many you have: each gets its own record and code,
with the same per-item purchase details. Leave the shelf or bin blank to put them in **Holding**.
Purchase information is optional.

The catalog works offline. Its fit, limits, and flow are read-only; if a fact isn't in the catalog,
Prism3D doesn't guess. Catalog fit doesn't change where a part is recorded or operate a printer.

To associate an existing custom part with the catalog, open its **Details** and choose **Link to
the catalog**. Linking keeps its name, place, wear, purchase details and earlier history. Use
**Unlink** to show its custom details again. Both actions are recorded in **History**.

## Add a custom part

Choose **Add part → A custom part**, or choose **It isn’t listed** in the catalog search.
Enter a name and choose the kind. The kind describes what counts as wear and suggests a
fitting position when you move the part. Under **Fits**, select exact printer models,
**Any printer**, or **Not recorded**.

Each part gets its own code and history, even when you add several at once. Leave the shelf
or bin blank for **Holding**. For a part you printed or made, leave the purchase fields empty.
If you record an earlier **Added on** date, History shows that date separately from when
Prism3D recorded the entry.

## Add a supply

Choose **Supplies**, then **Add item** and enter a name and how many are on hand. Track countable supplies such as
filters, grease, and fasteners. Choose a unit you can count, such as a tube, pack, or kit.
Don't count both a pack and its contents. Track spools in Filament, not here.

You can choose **Cleaning**, **Lubricants**, **Filters**, **Cables and fasteners**, or **Other**.
Leave **Category** as **Not recorded** if you don't want to classify the supply. You can change
or clear the category later with **Edit item** without changing the count. Supplies aren't
hardware catalog entries.

Add a part number and a shelf or bin if they help someone find the right spare. Under **Fits**, pick
the exact models you know it fits, or leave it **Not recorded**. Use **Any printer** only when it doesn't
depend on a particular model. You can also note the seller and the last paid price.

## Change the count or see what to reorder

Open an item and choose **Change count**. Record what arrived, what you took out of stock, or what
you returned. To reconcile a physical count, choose **Correct** and enter the total you counted.
Counts can't go below zero. **Recent changes** shows who recorded each change and when.

Set a reorder level and use **Needs attention** to see supplies at or below that level. Each is
marked **Needs reorder**. A supply without a reorder level isn't shown there, even at zero stock.
This list does not place orders. Only record a receipt once the item is on hand.

## Add supplies from an invoice

Choose **Add from invoice** and select a supported invoice PDF. Review the proposed matches before
continuing. For a line Prism3D can't match, choose an existing item, create a custom item, or skip
the line. Check the count on a pack: two packs of three tubes can be two packs or six tubes, but
not both. Filament, printers, and fees that Prism3D identifies are excluded.

Prism3D can read the Bambu Lab US invoice layout and Prusa receipts that name Prusa Research as
the merchant. If your PDF isn't recognized, add the items by hand. Prism3D does not keep the PDF
or send it to a store or AI provider.

On confirmation, choose what arrived. Only those units go into **On hand**. Open **On order**
later to record another delivery without entering the invoice again. If the same order has
already been added, review the warning before adding another copy.
