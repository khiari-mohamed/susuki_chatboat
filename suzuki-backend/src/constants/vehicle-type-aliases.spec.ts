import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { AdvancedSearchService } from '../chat/advanced-search.service';
import { verifyProductAgainstCatalog } from '../chat/catalog-verifier';
import { normalizeTypeCode } from '../chat/part-constraints';
import { expandVehicleTypeCode, fitsVehicleTypeCodes, partByVersion, readFitmentCodes, readTypeAliases, setVehicleTypeLinks, vehicleTypeRequirement } from './vehicle-type-aliases';

const TYPE1 = 'AXM310-TYPE1';
const TYPE2 = 'AXM310-TYPE2';

/** What `fitment` contains: some vehicles have a second name in model_name. */
const FITMENT = [
  ['AON312-TYPE1', 'AON312'], ['ARL415-TYPE2', 'ARL415-2-TYPE2'], ['ARL415-TYPE1', 'ARL415-TYPE1'], ['APK414-TYPE3', 'APK414-3-TYPE3'],
  ['APQ415-TYPE2', 'APQ415'], [TYPE1, 'AXM310'], [TYPE2, 'AXM310'], ['A1K414-TYPE1', 'BALENO GLX'], ['AVH310-TYPE2', 'AVH310-TYPE 2'],
  ['A2N412-TYPE1', 'A2N412-TYPE1'], ['A6G415-TYPE1', 'A6G415-TYPE1'], ['A3K415-TYPE1', 'A6N415'],
].map(([typeCode, modelName]) => ({ typeCode, modelName }));
beforeAll(() => setVehicleTypeLinks(readFitmentCodes(FITMENT).links));
afterAll(() => setVehicleTypeLinks(new Map()));

function createSearch(vehicleRow: any = null, modelMapRows: { typeCode: string }[] = [], directCodes: string[] = []) {
  const prisma: any = {
    vehicle: { findMany: jest.fn(async () => (vehicleRow ? [vehicleRow] : [])), findFirst: jest.fn(async () => vehicleRow) },
    vehicleModelMap: { findMany: jest.fn(async () => modelMapRows) },
    vehicleTypeMaster: { findMany: jest.fn(async () => []) },
    part: { findMany: jest.fn(async () => []) },
    fitment: { groupBy: jest.fn(async () => [...FITMENT, ...directCodes.map((typeCode) => ({ typeCode, modelName: typeCode }))]) },
    $queryRawUnsafe: jest.fn(async () => []),
  };
  const service = new AdvancedSearchService(prisma, {} as any, { normalize: () => null } as any, {} as any) as any;
  return { service, prisma };
}

const verifyVehicle = (typeCodes: string[], vehicleCodes: string[]) =>
  verifyProductAgainstCatalog(
    { reference: 'R', designation2: 'CAPOT', fitments: typeCodes.map((typeCode) => ({ typeCode })) },
    { catalogPart: null, positions: { axes: [], sides: [], levels: [] }, qualifiers: [] },
    { scoped: true, compatibleTypeCodes: vehicleCodes },
  ).vehicle;

describe('one writing for a type code', () => {
  it.each([
    ['AVH310-TYPE2', ['AVH310-TYPE-2', 'avh310 type 2', 'AVH310TYPE2', ' AVH 310 - Type 2 ', 'AVH310\u00a0TYPE\u20112']],
    ['ARL415-2-TYPE2', ['ARL415 2 TYPE 2', 'arl415-2type2', 'ARL-415-2-TYPE-2']],
    ['AON312', ['AON-312', 'aon312 ', 'AON 312']],
  ])('%s', (code, spellings) => {
    expect(normalizeTypeCode(code)).toBe(code);
    for (const spelling of spellings) expect(normalizeTypeCode(spelling)).toBe(code);
  });

  it('never merges two codes', () => {
    const codes = ['ARL415-2-TYPE2', 'ARL4152-TYPE2', 'ARL415-TYPE2', 'ARL415-22-TYPE2', 'AVH310-TYPE1', 'AVH310-TYPE12', 'AVH310-TYPE1-2', 'AVH310', 'AXM310-TYPE1', 'APK416', 'APK416D'];
    expect(new Set(codes.map(normalizeTypeCode)).size).toBe(codes.length);
  });

  it('does not link two different vehicles, even when the base says so', () => {
    expect(readFitmentCodes([{ typeCode: 'A3K415-TYPE1', modelName: 'A6N415' }, { typeCode: 'A1K414-TYPE1', modelName: 'BALENO GLX' }]).links.size).toBe(0);
  });
});

describe('vehicle type aliases', () => {
  it.each([
    ['AON312', ['AON312', 'AON312-TYPE1']],
    ['ARL415-2-TYPE2', ['ARL415-2-TYPE2', 'ARL415-TYPE2']],
    ['APK414-3-TYPE3', ['APK414-3-TYPE3', 'APK414-TYPE3']],
    ['APQ415', ['APQ415', 'APQ415-TYPE2']],
    ['AXM310', ['AXM310', TYPE1, TYPE2]],
    ['apk414-3 type 3', ['APK414-3-TYPE3', 'APK414-TYPE3']],
  ])('expands %s', (code, expected) => {
    expect(expandVehicleTypeCode(code)).toEqual(expected);
  });

  it.each(['A2N412-2-TYPE2', 'A6G415', 'A3K415', 'A6N415', 'A1M414', 'AVH310-TYPE2', 'AON312P', TYPE1])(
    'leaves %s untouched',
    (code) => expect(expandVehicleTypeCode(code)).toEqual([code]),
  );

  it('returns nothing for a missing code', () => {
    expect(expandVehicleTypeCode(null)).toEqual([]);
    expect(expandVehicleTypeCode('  ')).toEqual([]);
  });

  it('requires both AXM310 types when the vehicle may be either', () => {
    const vehicle = expandVehicleTypeCode('AXM310');
    expect(vehicleTypeRequirement(vehicle)).toEqual({ anyOf: ['AXM310'], allOf: [[TYPE1, TYPE2]] });
    expect(fitsVehicleTypeCodes([TYPE1, TYPE2], vehicle)).toBe(true);
    expect(fitsVehicleTypeCodes(['AXM310 TYPE 1', 'AXM310 TYPE 2'], vehicle)).toBe(true);
    expect(fitsVehicleTypeCodes([TYPE1], vehicle)).toBe(false);
    expect(fitsVehicleTypeCodes([TYPE2, 'AVH310-TYPE2'], vehicle)).toBe(false);
  });

  it('accepts a single AXM310 type when the vehicle states it', () => {
    expect(fitsVehicleTypeCodes([TYPE1], [TYPE1])).toBe(true);
    expect(fitsVehicleTypeCodes([TYPE2], [TYPE1])).toBe(false);
  });
});

describe('vehicle type aliases in the search scope', () => {
  it('applies the alias to the code supplied by the client', async () => {
    const { service } = createSearch();
    const scope = await service.resolveVehicleScope({ typeCode: 'AON312' });
    expect(scope).toMatchObject({
      active: true,
      typeCodes: ['AON312', 'AON312-TYPE1'],
      primaryTypeCodes: ['AON312', 'AON312-TYPE1'],
      typeCodeSource: 'explicit',
    });
  });

  it('applies the alias to the code stored on the vehicle row', async () => {
    const { service } = createSearch({ id: 1, vin: 'V', vehicleNo: 'N', modele: null, modeleDescription: null, typeCode: 'APQ415' });
    const scope = await service.resolveVehicleScope({ vin: 'V' });
    expect(scope).toMatchObject({ typeCodes: ['APQ415', 'APQ415-TYPE2'], typeCodeSource: 'vehicle-row' });
  });

  it.each(['APQ415', 'AXM310'])('ignores the alias as soon as %s has its own parts', async (code) => {
    const direct = createSearch(null, [], [code]).service;
    expect((await direct.resolveVehicleScope({ typeCode: code })).typeCodes).toEqual([code]);
    const fromModel = createSearch(null, [{ typeCode: code }], [code]).service;
    expect((await fromModel.resolveVehicleScope({ modele: 'CIAZ' })).typeCodes).toEqual([code]);
  });

  it('filters with the spellings that this database uses, whatever the one of the vehicle', async () => {
    const { service, prisma } = createSearch(null, [], ['avh310  - Type-2', 'AVH3102-TYPE2']);
    for (const typeCode of ['AVH310-TYPE2', 'avh310 type 2', ' AVH310 TYPE-2 ']) {
      const scope = await service.resolveVehicleScope({ typeCode });
      expect(scope.typeCodes).toEqual(['AVH310-TYPE2']);
      const { in: codes } = service.buildCompatibilityWhere(scope).fitments.some.typeCode;
      expect(codes).toEqual(expect.arrayContaining(['AVH310-TYPE2', 'avh310  - Type-2']));
      expect(codes).not.toContain('AVH3102-TYPE2');
    }
    expect(prisma.fitment.groupBy).toHaveBeenCalledTimes(1);
  });

  it('keeps an unconfirmed code without any alias', async () => {
    const { service } = createSearch();
    expect((await service.resolveVehicleScope({ typeCode: 'A6G415' })).typeCodes).toEqual(['A6G415']);
  });

  it('searches AXM310 parts that fit both types', async () => {
    const { service, prisma } = createSearch();
    const scope = await service.resolveVehicleScope({ typeCode: 'AXM310' });
    const [any, both] = service.buildCompatibilityWhere(scope).OR;
    expect(any.fitments.some.typeCode.in).toContain('AXM310');
    expect(any.fitments.some.typeCode.in).not.toContain(TYPE1);
    expect(both.AND.map((where: any) => where.fitments.some.typeCode.in[0])).toEqual([TYPE1, TYPE2]);

    await service.fetchAccentInsensitiveCandidates([['capot']], scope);
    const [sql, ...parameters] = prisma.$queryRawUnsafe.mock.calls[0];
    expect(sql.match(/EXISTS \(SELECT 1 FROM fitment/g)).toHaveLength(3);
    expect(sql).toMatch(/\(EXISTS \([^()]*ANY\(\$\d+::text\[\]\)\) AND EXISTS \([^()]*ANY\(\$\d+::text\[\]\)\)\)/);
    expect(parameters.filter(Array.isArray).map((codes: string[]) => codes[0])).toEqual(['AXM310', TYPE1, TYPE2]);
  });

  it('also requires both types when AXM310 comes from the model name', async () => {
    const { service } = createSearch(null, [{ typeCode: TYPE1 }, { typeCode: TYPE2 }]);
    const scope = await service.resolveVehicleScope({ modele: 'NEW CELERIO' });
    expect(service.buildCompatibilityWhere(scope).OR).toHaveLength(1);
    expect(service.buildCompatibilityWhere(scope).OR[0].AND).toHaveLength(2);
  });

  it('keeps the simple filter for every other vehicle', async () => {
    const { service } = createSearch();
    const scope = await service.resolveVehicleScope({ typeCode: 'AON312' });
    expect(service.buildCompatibilityWhere(scope).fitments.some.typeCode.in).toEqual(
      expect.arrayContaining(['AON312', 'AON312-TYPE1']),
    );
  });
});

describe('vehicle type aliases in the final verification', () => {
  it('confirms an aliased vehicle and rejects an unrelated part', () => {
    const vehicle = expandVehicleTypeCode('ARL415-2-TYPE2');
    expect(verifyVehicle(['ARL415-TYPE2'], vehicle)).toBe('confirmed');
    expect(verifyVehicle(['ARL415-TYPE1'], vehicle)).toBe('failed');
  });

  it('confirms an AXM310 part only when it fits both types', () => {
    const vehicle = expandVehicleTypeCode('AXM310');
    expect(verifyVehicle([TYPE1, TYPE2], vehicle)).toBe('confirmed');
    expect(verifyVehicle([TYPE1], vehicle)).toBe('failed');
    expect(verifyVehicle([TYPE2], vehicle)).toBe('failed');
  });
});

describe('VEHICLE_TYPE_ALIASES', () => {
  const linksWith = (setting?: string) => readFitmentCodes(FITMENT, setting ?? '').links;

  it('is empty by default', () => {
    expect(process.env.VEHICLE_TYPE_ALIASES ?? '').toBe('');
    expect(linksWith().has('A2N412-2-TYPE2')).toBe(false);
    expect(readTypeAliases(undefined).size).toBe(0);
  });

  it('reads the pairs, whatever the spelling, and leaves out a badly written or contradictory one', () => {
    expect([...readTypeAliases(' a2n412-2 type 2 : A2N412-TYPE1 , X1:Y1')]).toEqual([['A2N412-2-TYPE2', 'A2N412-TYPE1'], ['X1', 'Y1']]);
    expect(readTypeAliases('X1, X2:, :Y3, X4:Y4:Z4, X5:Y5, X5:Y6').size).toBe(0);
  });

  it('gives the parts of the catalog code to a vehicle code that has none', () => {
    expect(linksWith('A2N412-2-TYPE1:A2N412-TYPE1').get('A2N412-2-TYPE1')).toEqual(['A2N412-TYPE1']);
  });

  it('is ignored for a vehicle that has parts, by its code or by its name in the base, and for an unknown catalog code', () => {
    const before = linksWith();
    expect(linksWith('A2N412-TYPE1:A6G415-TYPE1,AXM310:A2N412-TYPE1,A2N412-2-TYPE1:A2N412-TYPE9')).toEqual(before);
  });
});

describe('parts of a vehicle whose exact type is unknown', () => {
  const vehicle = () => expandVehicleTypeCode('AXM310');
  const versions = (...articles: string[][]) => partByVersion(articles, (codes) => codes, vehicle());

  it('compares what each type has', () => {
    expect(versions([TYPE1, TYPE2])).toMatchObject({ presence: 'same', articles: [[TYPE1, TYPE2]] });
    expect(versions([TYPE1], [TYPE2])).toMatchObject({ presence: 'versions', byType: [[[TYPE1]], [[TYPE2]]] });
    expect(versions([TYPE1, TYPE2], [TYPE2])).toMatchObject({ presence: 'versions', byType: [[[TYPE1, TYPE2]], [[TYPE1, TYPE2], [TYPE2]]] });
    expect(versions([TYPE1])).toMatchObject({ presence: 'some', articles: [[TYPE1]] });
    expect(versions(['AVH310-TYPE2'])).toMatchObject({ presence: 'none', articles: [] });
  });

  it('changes nothing for a vehicle whose type is known', () => {
    expect(partByVersion([[TYPE1], [TYPE2]], (codes) => codes, [TYPE1])).toMatchObject({ presence: 'same', articles: [[TYPE1]] });
    expect(partByVersion([[TYPE2]], (codes) => codes, [TYPE1]).presence).toBe('none');
  });

  it('lists the names of every type, and says which types have them', async () => {
    const { service, prisma } = createSearch();
    const row = (id: number, designation2: string, ...codes: string[]) => ({ id, designation: '', designation2, fitments: codes.map((typeCode) => ({ typeCode })) });
    prisma.part.findMany.mockResolvedValue([row(1, 'CAPOT', TYPE1), row(2, 'CAPOT', TYPE2), row(3, 'AILE', TYPE2), row(4, 'TOIT', TYPE1, TYPE2)]);
    const labels = await service.listCompatibleLabels(await service.resolveVehicleScope({ typeCode: 'AXM310' }));
    expect(labels.map(({ label, onlyTypes }: any) => [label, onlyTypes])).toEqual([['AILE', [TYPE2]], ['CAPOT', undefined], ['TOIT', undefined]]);
    const asked = prisma.part.findMany.mock.calls.at(-1)[0].where.fitments.some.typeCode.in;
    expect(asked).toEqual(expect.arrayContaining([TYPE1, TYPE2]));
  });
});
