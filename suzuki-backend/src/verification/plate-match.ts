/** Digit groups of a plate, whatever its alphabet and format: "123 تونس 4567" → ["123", "4567"]. */
function digitGroups(plate: unknown): string[] {
  const latin = String(plate ?? '')
    .replace(/[٠-٩]/g, (digit) => String(digit.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (digit) => String(digit.charCodeAt(0) - 0x06f0));
  return (latin.match(/\d+/g) ?? []).map((group) => group.replace(/^0+(?=\d)/, '')).sort();
}

/**
 * Same numbers on both plates, in any order and any format. False when one of
 * them is missing: nothing then proves that the VIN was read correctly.
 */
export function samePlate(read: unknown, registered: unknown): boolean {
  const a = digitGroups(read);
  const b = digitGroups(registered);
  if (a.length === 0 || b.length === 0) return false;
  if (a.length === b.length) return a.join('-') === b.join('-');
  // One side is written without any separator ("1234567"): try both orders of the other one.
  const [single, groups] = a.length === 1 ? [a[0], b] : [b[0], a];
  return Math.min(a.length, b.length) === 1 && groups.length === 2 && [groups.join(''), [...groups].reverse().join('')].includes(single);
}
