/**
 * Self-check for the coverage -> unit allocation shared by the three portals.
 *
 *   node --experimental-strip-types src/utils/coverageUnits.check.ts
 */

import assert from 'node:assert';
import { buildingInspectionUnits, inspectionBuildingRows } from '../services/unitSamplingService.ts';
import { resolveCoverageUnits, buildUnitList } from './coverageUnits.ts';

// --- labels ---------------------------------------------------------------
assert.deepStrictEqual(buildUnitList(3), ['Unit 001', 'Unit 002', 'Unit 003']);
assert.deepStrictEqual(buildUnitList(0), []);
assert.deepStrictEqual(buildUnitList(-5), [], 'a negative count must not throw');
assert.strictEqual(buildUnitList(12)[11], 'Unit 012', 'padding stays 3 digits');

// --- 100% coverage --------------------------------------------------------
const all = resolveCoverageUnits('100', 24, 'p1');
assert.strictEqual(all.calculatedUnits, 24);
assert.strictEqual(all.selectedUnits.length, 24);

// --- 50% coverage rounds up (13 units -> 7, never 6) ----------------------
const half = resolveCoverageUnits('50', 13, 'p1');
assert.strictEqual(half.calculatedUnits, 7);
assert.strictEqual(half.selectedUnits.length, 7);

// --- random uses the NSPIRE sample and is deterministic per property ------
const r1 = resolveCoverageUnits('random', 100, 'prop-abc');
const r2 = resolveCoverageUnits('random', 100, 'prop-abc');
assert.deepStrictEqual(r1, r2, 'same property must yield the same sample');
assert.ok(r1.calculatedUnits > 0 && r1.calculatedUnits <= 100);
assert.strictEqual(r1.selectedUnits.length, r1.calculatedUnits);

// --- count/list never disagree, whatever the coverage --------------------
for (const coverage of ['100', '50', 'random']) {
  for (const total of [1, 2, 7, 50, 921]) {
    const { calculatedUnits, selectedUnits } = resolveCoverageUnits(coverage, total, 'p');
    assert.strictEqual(
      selectedUnits.length,
      calculatedUnits,
      `${coverage} @ ${total}: list length must match the count sent to BuildingInspection`
    );
    assert.ok(calculatedUnits <= total, `${coverage} @ ${total}: cannot inspect more than exists`);
  }
}

// --- a property with no units has none to inspect, whatever the coverage ---
// It used to be clamped to 1, which handed a unitless property a unit.
for (const coverage of ['100', '50', 'random']) {
  assert.deepStrictEqual(
    resolveCoverageUnits(coverage, 0, 'p'),
    { calculatedUnits: 0, selectedUnits: [] },
    `${coverage} @ 0: nothing to inspect`
  );
}

const draw = buildingInspectionUnits(30, 4, 'random', 'inspection-qa-30', 'B1');
assert.equal(new Set(draw).size, 4);
assert.ok(draw.some(unit => Number(unit.slice(5)) > 4));
assert.deepEqual(draw, buildingInspectionUnits(30, 4, 'random', 'inspection-qa-30', 'B1', draw.slice(0, 2)));
assert.notDeepEqual(draw, buildingInspectionUnits(30, 4, 'random', 'inspection-qa-30', 'B2'));
const resumed = buildingInspectionUnits(30, 4, 'random', 'inspection-qa-30', 'B1', ['Unit 001', 'Unit 002']);
assert.ok(resumed.includes('Unit 001') && resumed.includes('Unit 002'));
assert.equal(resumed.length, 4);
assert.deepEqual(buildingInspectionUnits(30, 0, 'random', 'p', 'B2'), []);
assert.deepEqual(inspectionBuildingRows(30, 3, 6, [{ totalUnits: 0 }, { totalUnits: 10 }, { totalUnits: 20 }])
  .map(b => b.unitsForInspection), [0, 2, 4]);

console.log('coverageUnits.check.ts OK');
