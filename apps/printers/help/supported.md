---
id: printers.supported
title: Supported printers
---

Choose the connection your printer offers. The controls and sensors you see depend on what the printer reports.

| Connection | What to choose in Add printer |
| --- | --- |
| Bambu Lab | X2D, X1 Carbon, X1, X1E, P2S, P1S, P1P, A2L, A1, A1 mini, H2D, H2D Pro, H2S, H2C, H3C |
| Klipper through [Moonraker](help:printers.connect#klipper-moonraker) | Qidi Q1 Pro and Q2; Snapmaker U1; Sovol SV08 and SV08 Max; Voron 0, 2.4, Legacy, Switchwire and Trident; or **Other Moonraker printer**. Prism3D must be able to reach Moonraker on your network. |
| PrusaLink | CORE One+ (Gen 2), CORE One+ (Gen 2) INDX, CORE One L+, MK4S, MK4, MINI+, XL+ |
| [Prusa Connect](help:printers.connect#use-prusa-connect) | Sign in to your Prusa account and select a printer for your profile. A printer connected only through Prusa Connect shows status snapshots, not controls. |

In **Add printer**, choose **Prusa**, then **PrusaLink** for a shared printer on your network or **Prusa Connect** for your profile. You can also add a shared PrusaLink connection while setting up Prusa Connect.

For any other Klipper printer with Moonraker, choose **Other Moonraker printer**. A model in the list has not necessarily been tested with Prism3D; see below.

Once you know which connection to use, [connect the printer](help:printers.connect).

## What has been tested

Automated tests use simulated printers, not physical machines. They check that the [fleet](help:printers.fleet) can show a running job and temperatures for a Bambu Lab X1 Carbon, a Snapmaker U1 and a Prusa CORE One.

A successful connection doesn’t always mean you can control a printer. For example, a Bambu Lab printer can allow monitoring only.
