import { describe, expect, it, jest } from '@jest/globals';
import { SearchService } from '../services/search.service';
import { AdvancedSearchService, extractReferenceCandidate } from './advanced-search.service';

/** Real catalog values; the two short ones have fewer than 5 digits. */
const PARTS = ['82202M55R40', 'PCARHYND02'];
const ITEM_REFERENCES = ['990J0MCELKT-ISL'];

function createServices() {
  const lookup = (values: string[], field: string) =>
    jest.fn(async ({ where }: any) =>
      where.OR.some((condition: any) => values.includes(condition[field].equals.toUpperCase())) ? { id: 1 } : null,
    );
  const prisma: any = {
    part: { findFirst: lookup(PARTS, 'reference') },
    itemReference: { findFirst: lookup(ITEM_REFERENCES, 'referenceNo') },
  };
  const advanced = new AdvancedSearchService(prisma, {} as any, {} as any, {} as any);
  return { advanced, prisma, search: new SearchService(advanced, {} as any) };
}

describe('reference detection', () => {
  it.each(['9oddemani', 'masse7at', 'ye5demch', 'reference 9oddemani', 'win masse7at mta3 lkarhba', 'amortisseur 9oddemani ysar'])(
    'keeps Tunisian text as text: %s',
    async (message) => {
      const { advanced, search } = createServices();
      expect(extractReferenceCandidate(message)).toBeNull();
      expect(await advanced.findReference(message)).toBeNull();
      expect(await search.isReferenceQuery(message)).toBe(false);
      expect(await search.extractReference(` ${message} `)).toBe(message);
    },
  );

  it.each([
    ['82202M55R40', '82202M55R40'],
    ['prix 82202-M55R40 svp', '82202-M55R40'],
    ['référence: 09283-35029', '09283-35029'],
    ['99999M99Z99', '99999M99Z99'], // unknown, but enough digits
  ])('recognizes a reference with at least 5 digits without the database: %s', async (message, expected) => {
    const { advanced, prisma } = createServices();
    expect(await advanced.findReference(message)).toBe(expected);
    expect(prisma.part.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['n7eb pcarhynd02', 'pcarhynd02'],
    ['prix 990J0MCELKT-ISL', '990J0MCELKT-ISL'],
  ])('recognizes a short reference that exists in the catalog: %s', async (message, expected) => {
    const { search } = createServices();
    expect(await search.isReferenceQuery(message)).toBe(true);
    expect(await search.extractReference(message)).toBe(expected);
  });

  it('skips the Tunisian word and finds the real reference after it', async () => {
    const { advanced } = createServices();
    expect(await advanced.findReference('ye5demch 82202M55R40')).toBe('82202M55R40');
  });

  it('never takes a VIN for a reference', async () => {
    const { advanced } = createServices();
    expect(await advanced.findReference('MA3FB32S0K0123456')).toBeNull();
  });
});
