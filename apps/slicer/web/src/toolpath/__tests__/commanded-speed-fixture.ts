// Two layers, five occupied bands, plus a modal deposit and a same-layer travel.
export const commandedSpeedPath = `G21
G90
M83
G0 X10 Y10 Z0.2
G1 F1800
;TYPE:Outer wall
G1 X52 E1
G0 Y23
G1 X10 E1 F4200
;TYPE:Top surface
G1 X52 Y31 E1 F6600
G0 X10 Y16 Z0.4
;TYPE:Outer wall
G1 X52 E1 F6660
G0 Y37
G1 X10 E1 F9000
;TYPE:Top surface
G1 X52 E1 F12000
G1 Y42 E1
`;

export const constantSpeedPath = commandedSpeedPath.replace(/ F[0-9]+/g, " F2520");
