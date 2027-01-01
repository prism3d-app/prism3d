export const productScreens = {
  printers: { alt: "The Printers overview showing one printer printing and one idle.", phone: true },
  detail: { alt: "A printer card showing job progress and temperature readings.", phone: true },
  spools: { alt: "My spools showing filament colors and remaining weights.", phone: true },
  slicer: { alt: "Four mounting plates arranged across the build surface in Slicer.", phone: false },
  cad: { alt: "A mounting plate with two holes and its sketch and extrusion steps in CAD.", phone: false },
  "printer-spool": { alt: "Luna’s external spool shows 920 grams left and an Open spool link.", phone: false },
  maintenance: { alt: "Maintenance overview with due, upcoming, and recently completed work.", phone: false },
  parts: { alt: "Parts inventory with on-hand quantities and a hotend that needs reordering.", phone: false },
  invoice: { alt: "Purchase review matching three red PLA refills and excluding a nozzle.", phone: false },
  places: { alt: "A two-by-two shelf showing three spools and their remaining weights.", phone: false },
  library: {
    alt: "Mounting plate project with CAD revisions and links to the derived 3MF and STEP files.",
    phone: false,
  },
} as const;

export type ProductScreenName = keyof typeof productScreens;
