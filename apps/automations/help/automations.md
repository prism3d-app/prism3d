---
id: automations.automations
title: Set up and check a workshop automation
---

An Admin can open **Automations** above Settings in the expanded sidebar or phone menu when the release includes it.

> [!NOTE]
> Current packages don't run the automation service. The screen may open, but **The automation service is not connected in this workshop** means you can't create rules there. The steps below apply only where the service is installed. Connecting a sensor or notification destination does not enable it.

On an installation with the service, an unavailable message means Prism3D couldn't read the rules, not that the list is empty. Choose **Try again** before making changes.

## Notify when drying finishes

1. Choose **New automation**, then choose the dryer marked **Drying session completed**. Give the automation a name.
2. Open **Condition**, choose the humidity reading linked to the storage shelf, and enter `30` for **Above (%)**. The shelf and dryer are independent.
3. Open **Notify** and choose a configured destination. An automation can notify, but it cannot operate a dryer, outlet or printer.
4. Review the automation and choose **Validate**. **Preview** asks the server to check recorded evidence. It sends nothing, records no run and changes no timer or input position.
5. **Save disabled**, then open the automation and choose **Enable** when ready. New evidence counts from enablement. Editing saves a disabled revision that you must enable again.

Only a recorded session completion triggers this automation. The server checks the latest reading at or before the recorded end, not the reading now. It must be measured, no more than 60 seconds old at that end and strictly above 30%. A reading of 30%, an estimate, a missing reading or a later rise does not qualify.

**Preview unavailable** means no verified input was available for the simulation. It is not a prediction. You can save a disabled automation without starting any recording. Enabling requires verified recording for this exact automation.

## Check a sustained reading

For a separate automation, choose a power reading. Set **Above (W)** to `50` and **For at least (minutes)** to `5`. The server needs continuous measurements. A gap interrupts the interval. A timer alone cannot prove that power stayed high. Preview checks a bounded sample of recent inputs and may show a wait even when an older interval started earlier.

## Review and stop automations

Enabled automations run on the server even after you close the browser. Open **Run history** to distinguish a skipped trigger from a delivery failure. An uncertain delivery might have reached its destination. Check there before sending anything yourself. Only recent evidence is shown, and only with current access.

If a binding, permission or destination changes, check the selected inputs before enabling again. An automation never substitutes a different sensor or turns on recording. If capture is insufficient, ask the workshop administrator to check it.

**Disable** stops future runs and keeps run history. **Delete automation** permanently deletes the automation and its run history. Neither action can recall notifications already sent.
