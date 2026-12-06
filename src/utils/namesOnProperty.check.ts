/**
 * Self-check: the names an inspector gives a building and its units are kept
 * on the property (buildingDetails[].name / .unitNames), where the website,
 * the other devices and the report read them, not only in the screen that
 * took them. Until 6 Dec 2026 both screens kept the names to themselves, so
 * the report printed "B1" and "Unit 001" whatever the inspector had typed.
 *
 *   node --experimental-strip-types src/utils/namesOnProperty.check.ts
 */

import assert from 'node:assert';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../..', import.meta.url);
// Normalised: git's autocrlf leaves the working tree CRLF.
const read = (url: URL) => readFileSync(url, 'utf8').replace(/\r\n/g, '\n');
const handler = (source: string, name: string) =>
  source.match(new RegExp(`const ${name} = \\(\\) => \\{[\\s\\S]*?\\n  \\};\\n`))?.[0];

// --- the building's name, from the categories screen -------------------------
const categories = read(new URL('src/screens/InspectionCategoriesScreen.tsx', root));
const saveBuilding = handler(categories, 'handleSaveBuildingName');
assert.ok(saveBuilding, 'InspectionCategoriesScreen: handleSaveBuildingName not found');
assert.ok(
  /updateProperty\([\s\S]*?\{ buildingDetails: details \}\)/.test(saveBuilding),
  'InspectionCategoriesScreen: the building name must be saved on the property',
);
assert.ok(
  saveBuilding.includes('{ ...details[index], name }'),
  "InspectionCategoriesScreen: the name goes on the building's own buildingDetails entry",
);

// --- the units' names, from the unit screen ----------------------------------
const units = read(new URL('src/screens/PropertyInfoScreen.tsx', root));
const saveUnits = handler(units, 'handleSaveUnitNames');
assert.ok(saveUnits, 'PropertyInfoScreen: handleSaveUnitNames not found');
assert.ok(
  /updateProperty\([\s\S]*?\{ buildingDetails: details \}\)/.test(saveUnits),
  'PropertyInfoScreen: the unit names must be saved on the property',
);
assert.ok(saveUnits.includes('unitNames: given'), "PropertyInfoScreen: the names go on the building's buildingDetails.unitNames");
// Keyed by the unit as it was drawn, so renaming an already renamed unit does
// not chain one name off another.
assert.ok(saveUnits.includes('given[drawnUnit(unit)]'), 'PropertyInfoScreen: names are keyed by the drawn unit');
assert.ok(
  /givenUnitNames\[unit\] \|\| unit/.test(units),
  'PropertyInfoScreen: the names already given must be read back from the property',
);

// --- the report reads them from the same place -------------------------------
const rules = read(new URL('src/services/web/reportRules.ts', root));
assert.ok(rules.includes('export function propertyUnitNames('), 'reportRules: propertyUnitNames missing');
for (const screen of ['InspectionSummaryScreen', 'NSPIREReportScreen']) {
  const source = read(new URL(`src/screens/${screen}.tsx`, root));
  assert.ok(source.includes('unitNames: propertyUnitNames(property)'), `${screen}: the report must carry the units' names`);
}

// --- the website does the same, when it is checked out beside the app --------
const webPage = new URL('../inspire-web/app/dashboard/inspection-category/[id]/page.tsx', root);
if (existsSync(fileURLToPath(webPage))) {
  const web = read(webPage);
  assert.ok(
    web.includes('const renameUnit = ') && web.includes('persistBuildingDetail({ unitNames: next })'),
    'inspire-web unit page: a rename in the unit picker must be saved on the property',
  );
  assert.ok(!web.includes('popupUnitCustomNames'), 'inspire-web unit page: the picker must not keep names of its own');
  assert.ok(web.includes("persistBuildingDetail({ name })"), 'inspire-web unit page: the building name must be saved on the property');
}

console.log('namesOnProperty.check: ok');
