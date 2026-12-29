import { expect, test } from "bun:test";
import { stepLengthUnits } from "../step-units";

test("STEP length inspection distinguishes mixed contexts from conversion factors and part-name text", () => {
  const declared = `
    #1 = (LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.CENTI.,.METRE.));
    #2 = (CONVERSION_BASED_UNIT('INCH',#4) LENGTH_UNIT() NAMED_UNIT(#3));
    #4 = LENGTH_MEASURE_WITH_UNIT(LENGTH_MEASURE(25.4),#5);
    #5 = (LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));
    #6 = (GEOMETRIC_REPRESENTATION_CONTEXT(3)
      GLOBAL_UNIT_ASSIGNED_CONTEXT(/* authored units */ (#1,#2)) REPRESENTATION_CONTEXT('',''));
    #7 = PRODUCT('length', 'part''s name; GLOBAL_UNIT_ASSIGNED_CONTEXT((#5))', '', ());
    /* #8 = (GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNIT_ASSIGNED_CONTEXT((#5)) REPRESENTATION_CONTEXT('','')); */`;
  expect(stepLengthUnits(declared)).toEqual(["cm", "inch"]);
});

test("STEP length inspection does not guess an authored unit from non-context units", () => {
  expect(stepLengthUnits("#1 = (LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.));")).toEqual([]);
});
