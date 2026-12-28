import { normalizeTypeCode } from '../chat/part-constraints';

/**
 * Vehicle type codes that `vehicles` spells differently from `fitment`.
 *
 * Nothing here is guessed and nothing is copied from one database: each pair is
 * written by CarPro in `fitment` (model_name "AON312", type_code "AON312-TYPE1")
 * and read again with the catalog. A pair is used only while the vehicle's own
 * code has no part in `fitment` (see AdvancedSearchService).
 *
 * Codes without such a line stay without any part until CarPro confirms them in
 * writing: do NOT add one here. Once confirmed, the pair goes in VEHICLE_TYPE_ALIASES (.env).
 * On our copy: A2N412-2-TYPE2 (4 848 vehicles),
 * A6G415, A3K415, A6N415, A1M414, ABU310-TYPE2.
 */
export interface FitmentCodes {
  /** Canonical code → every spelling used in `fitment`. */
  spellings: ReadonlyMap<string, readonly string[]>;
  /** Other name of a vehicle type → the codes that carry its parts. */
  links: ReadonlyMap<string, readonly string[]>;
}

/** "ARL415" in ARL415-2-TYPE2: a pair between two different vehicles is a data error, not another name. */
const chassisOf = (code: string) => /^[A-Z0-9]*?\d{3}(?!\d)/.exec(code)?.[0];

/** VEHICLE_TYPE_ALIASES="CODE_VEHICULE:CODE_CATALOGUE,…". A pair badly written, or a vehicle given two catalog codes, is left out. */
export function readTypeAliases(setting: string | undefined): Map<string, string> {
  const pairs = (setting ?? '').split(',').map((pair) => pair.split(':').map((code) => normalizeTypeCode(code)));
  const valid = pairs.filter((pair) => pair.length === 2 && pair.every(Boolean));
  return new Map(valid.filter(([vehicle, catalog]) => valid.every((other) => other[0] !== vehicle || other[1] === catalog)) as [string, string][]);
}

export function readFitmentCodes(
  rows: readonly { typeCode: string; modelName?: string | null }[], aliases: string | undefined = process.env.VEHICLE_TYPE_ALIASES,
): FitmentCodes {
  const spellings = new Map<string, string[]>();
  const links = new Map<string, string[]>();
  const add = (map: Map<string, string[]>, key: string, value: string) => {
    const known = map.get(key) ?? [];
    if (!known.includes(value)) map.set(key, [...known, value]);
  };
  for (const { typeCode, modelName } of rows) {
    const code = normalizeTypeCode(typeCode);
    if (!code) continue;
    add(spellings, code, typeCode);
    const name = normalizeTypeCode(modelName);
    if (name !== code && chassisOf(name) !== undefined && chassisOf(name) === chassisOf(code)) add(links, name, code);
  }
  for (const codes of links.values()) codes.sort();
  // Only for a vehicle code without any part, and only towards a code that the catalog knows.
  for (const [vehicle, catalog] of readTypeAliases(aliases)) {
    if (!spellings.has(vehicle) && !links.has(vehicle) && spellings.has(catalog)) links.set(vehicle, [catalog]);
  }
  return { spellings, links };
}

let links: FitmentCodes['links'] = new Map();

/** The pairs of the database in use, shared by the search and the final verification. */
export function setVehicleTypeLinks(read: FitmentCodes['links']): void {
  links = read;
}

/** The code itself, followed by the codes `fitment` uses for the same vehicle. */
export function expandVehicleTypeCode(code: unknown): string[] {
  const normalized = normalizeTypeCode(code);
  if (!normalized) return [];
  return [normalized, ...(links.get(normalized) ?? [])];
}

/**
 * Compatibility rule shared by the search and the final verification: a part fits
 * when it has one of the `anyOf` codes, or every code of one of the `allOf` groups.
 * A group = one name for several types (AXM310: TYPE1 and TYPE2): nothing tells which
 * one the vehicle is, so the part must fit ALL of them.
 */
export function vehicleTypeRequirement(vehicleCodes: readonly unknown[]): { anyOf: string[]; allOf: string[][] } {
  const codes = [...new Set(vehicleCodes.map(normalizeTypeCode).filter(Boolean))];
  const allOf = [...links.values()]
    .filter((group) => group.length > 1 && group.every((code) => codes.includes(code)))
    .map((group) => [...group]);
  const grouped = new Set(allOf.flat());
  return { anyOf: codes.filter((code) => !grouped.has(code)), allOf };
}

export function fitsVehicleTypeCodes(fitmentCodes: readonly unknown[], vehicleCodes: readonly unknown[]): boolean {
  const fitted = new Set(fitmentCodes.map(normalizeTypeCode));
  const { anyOf, allOf } = vehicleTypeRequirement(vehicleCodes);
  return anyOf.some((code) => fitted.has(code)) || allOf.some((group) => group.every((code) => fitted.has(code)));
}

/** The codes of the vehicle that one article fits, among those its exact type may be. */
export function fittedVersions(fitmentCodes: readonly unknown[], vehicleCodes: readonly unknown[]): string[] {
  const fitted = new Set(fitmentCodes.map(normalizeTypeCode));
  const { anyOf, allOf } = vehicleTypeRequirement(vehicleCodes);
  return [...new Set([...anyOf, ...allOf.flat()])].filter((code) => fitted.has(code));
}

/**
 * The articles of one part, for a vehicle whose exact type is unknown.
 * "same": every type has the same articles. "versions": every type has this part, not the same articles
 * (`byType`: those of each type). "some": a type does not have this part. "none": nothing fits.
 */
export function partByVersion<T>(
  articles: readonly T[], codesOf: (article: T) => readonly unknown[], vehicleCodes: readonly unknown[],
): { presence: 'same' | 'some' | 'none'; articles: T[] } | { presence: 'versions'; articles: T[]; byType: T[][] } {
  const fits = articles.filter((article) => fitsVehicleTypeCodes(codesOf(article), vehicleCodes));
  const partly = articles.filter((article) => fittedVersions(codesOf(article), vehicleCodes).length > 0);
  if (partly.length === fits.length) return { presence: fits.length > 0 ? 'same' : 'none', articles: fits };
  for (const group of vehicleTypeRequirement(vehicleCodes).allOf) {
    const byType = group.map((code) => partly.filter((article) => fittedVersions(codesOf(article), vehicleCodes).includes(code)));
    if (byType.every((list) => list.length > 0)) return { presence: 'versions', articles: partly, byType };
  }
  return fits.length > 0 ? { presence: 'same', articles: fits } : { presence: 'some', articles: partly };
}
