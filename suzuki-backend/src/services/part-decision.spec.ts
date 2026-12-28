import { describe, expect, it } from '@jest/globals';
import { extractRequestedPositions } from '../chat/part-constraints';
import { placeIsClear, wherePlaced } from './part-decision';

const labels = (...names: string[]) => names.map((label, index) => ({ label, partIds: [index + 1], positions: extractRequestedPositions(label) }));

describe('placeIsClear', () => {
  const asked = extractRequestedPositions('avant droite');

  it('needs no warning when one label has the requested side and nothing opposes front and rear', () => {
    const catalog = labels('OPTIQUE D', 'OPTIQUE G', 'FEU AR D');
    expect(placeIsClear(catalog[0], asked, catalog)).toBe(true);
  });

  it('keeps the warning when the catalog has a front or a rear one, or when the side is not written', () => {
    const catalog = labels('OPTIQUE D', 'OPTIQUE AR D', 'CAPOT');
    expect(placeIsClear(catalog[0], asked, catalog)).toBe(false);
    expect(placeIsClear(catalog[2], asked, catalog)).toBe(false);
  });
});

describe('wherePlaced', () => {
  const lamps = labels('FEU AR G', 'OPTIQUE G');
  const names = (request: string, choices = lamps) => wherePlaced(choices, extractRequestedPositions(request)).map(({ label }) => label);

  it('keeps the labels marked rear when the rear part is requested', () => {
    expect(names('arrière gauche')).toEqual(['FEU AR G']);
    // Nothing is marked: nothing is dropped.
    expect(names('arrière gauche', labels('OPTIQUE G'))).toEqual(['OPTIQUE G']);
  });

  it('keeps an unmarked label for the front: the windscreen has no other place', () => {
    expect(names('avant', labels('VITRE AV D', 'PARE BRISE'))).toEqual(['VITRE AV D', 'PARE BRISE']);
  });
});
