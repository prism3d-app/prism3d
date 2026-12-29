# Manufacturer maintenance sources

The catalog stores calendar or cumulative print-hour bounds from official
manufacturer documents. It does not turn prints, rolls, weight, material-specific
cycles, usage tiers or alerts into fixed intervals. Grouped rows cover related
parts with the same interval, such as camera lenses. A task's key stays the same
when its label, source or interval changes.

| Exact model IDs | Verified catalog coverage |
| --- | --- |
| `snapmaker-u1` | Six [core-component tasks](https://wiki.snapmaker.com/en/snapmaker_u1/troubleshooting/Core_Components_Maintenance_Guide#maintenance-overview): monthly shafts, carbon rod and belts; quarterly lead screws and steel pins/balls; pogo pins at 4–6 months. |
| `prusa-core-one`, `prusa-core-one-l` | Seven each: 200-hour checks and cleaning, 3–6 month X rail lubrication, and 600–800 hour connector checks. Each has its own guide: [CORE One](https://help.prusa3d.com/article/regular-printer-maintenance-core-one_829710) and [CORE One L](https://help.prusa3d.com/article/regular-printer-maintenance-core-one-l_970074). |
| `prusa-mk4`, `prusa-mk4s` | Five each: 200-hour rod, belt/pulley and drive-gear checks, and 600–800 hour connector checks. [Prusa's MK4/S guide](https://help.prusa3d.com/article/regular-printer-maintenance-mk4-s-mk3-9-s_419000) covers both. |
| `prusa-mini-plus` | One: smooth rod maintenance at approximately 200 print hours. [The MINI/MINI+ guide](https://help.prusa3d.com/article/regular-maintenance-mini-mini_133222) covers MINI+ explicitly. |
| `prusa-xl` | Four: general inspection at approximately 200–300 hours, rail lubrication at 3–6 months, lead screw lubrication at approximately 500 hours, and circuit board inspection at approximately 600–800 hours. [XL guide](https://help.prusa3d.com/article/regular-printer-maintenance-xl_401237). |
| `bambu-x1`, `bambu-x1c`, `bambu-x1e` | Six [X1 Series](https://wiki.bambulab.com/en/x1/maintenance/basic-maintenance) checks and service tasks each for the shared rods, lead screws, fans and gears. [Bambu names all three as members of the series](https://blog.bambulab.com/the-x1-series-is-eol-the-standard-it-set-will-remain-forever). X1 Carbon also has the [1,440 print-hour chamber filter](https://wiki.bambulab.com/en/x1/maintenance/replace-carbon-filter). |
| `bambu-p1p`, `bambu-p1s` | Five shared checks and service tasks each for the rods, lead screws and fans from the [P1 Series guide](https://wiki.bambulab.com/en/p1/maintenance/p1p-maintenance). P1S also has the [1,440 print-hour chamber filter](https://wiki.bambulab.com/en/x1/maintenance/replace-carbon-filter); that guide names P1S, not P1P. |
| `bambu-p2s` | Two: [chamber camera lens](https://wiki.bambulab.com/en/p2s/maintenance/period-maintenance) at six months and the [built-in carbon filter](https://us.store.bambulab.com/products/printer-maintenance-kit) at 1,440 print hours, in the P2S section. |
| `bambu-a1`, `bambu-a1-mini` | Eight each: rails, lead screws, idler pulley(s), cooling fans and heater assembly, with model differences retained. [A1 guideline](https://wiki.bambulab.com/en/a1/maintenance/basic-maintenance) and [A1 mini guideline](https://wiki.bambulab.com/en/a1-mini/maintenance/period-maintenance). |
| `bambu-h2d`, `bambu-h2s`, `bambu-h2c` | 15, 14 and 16 tasks respectively, from the 3D-printing baseline tables in the [H2D](https://wiki.bambulab.com/en/h2/maintenance/period-maintenance), [H2S](https://wiki.bambulab.com/en/h2s/maintenance/period-maintenance) and [H2C](https://wiki.bambulab.com/en/h2c/maintenance/period-maintenance) guides, plus the shared [1,440 print-hour chamber filter](https://wiki.bambulab.com/en/h2/maintenance/replace-air-filter). |
| `bambu-h3c` | One: the [built-in chamber filter](https://wiki.bambulab.com/en/h3c/maintenance/periodic-maintenance) at 1,440 print hours. |
| `bambu-h2d-pro` | No discrete interval verified for this exact model. The [Pro index](https://wiki.bambulab.com/en/h2d-pro) refers generally to H2D content without identifying which intervals carry over. The [Pro specifications](https://bambulab.com/en/h2d-pro/tech-specs) describe a different filtration system. |
| `other-moonraker` | No exact maker/model to which a published schedule can be attributed. |

## Source decisions and gaps

- **U1:** The carbon rod gets cleaning only: the warning and procedure say not
  to lubricate it despite the table's method cell. [PEI sheet cleaning](https://wiki.snapmaker.com/en/snapmaker_u1/PEI_steel_sheet_cleaning)
  is every 5–10 prints, not print hours. Other U1 guide entries such as extruder
  service do not supply a supported interval.
- **Prusa:** The CORE One, CORE One L and MK4/S articles use a heading of “Annual
  maintenance” but specify 600–800 print hours for connectors. The concrete
  instruction controls; there is no separate annual task. The MINI+ and XL
  retain the numeric bounds marked as approximate in the official articles.
  “Few” or “couple of hundred” hours for fans, pre-print checks, and accessory
  guidance such as MMU3 are omitted. The XL general inspection is not used as a
  numeric interval for every individual component.
- **Bambu:** Usage-based rod and camera cleaning and filter changes tied to
  materials or workload are omitted. The chamber filter figures included here
  are published cumulative print hours, not 60 elapsed calendar days. X1E's
  [different filter cartridge](https://wiki.bambulab.com/en/x1/manual/X1E-air-filtration-guide)
  has material-dependent guidance. The X1-series filter article singles out
  X1 Carbon as shipping with that filter; the catalog does not assume a stock
  filter on the base X1 from the family label.
- **P2S/A1/H3C:** The P2S axes article gives different cycles for daily-use
  tiers. A1/A1 mini belt adjustments and H3C axis lubrication depend on machine
  alerts. The H3C guide does not give numeric intervals for its other cleaning
  or lubrication procedures.
- **H2:** The catalog uses Bambu's baseline for printing, not laser work or
  accelerated schedules for particular materials. H2S recommends checking
  extruder gears weekly but qualifies the table's cleaning cadence by use and
  filament type, so only the weekly check is included. Laser modules, exhaust
  accessories and AMS-specific tasks are not printer recommendations.
