import {
  applyCatalogConstraints,
  buildIdentityKeys,
  buildRequestedPartTokens,
  extractColorTokens,
  extractMetricDimensions,
  extractNumericSpecifications,
  extractRequestedPositions,
  getOptionalQueryWords,
  getCatalogPositions,
  keysMatch,
  positionsSatisfy,
} from './part-constraints';

// Designations below are real catalog names (Base_Articles export / Sept-2026 backup).
const part = (designation2: string | null, designation = '', searchDescription = '') => ({
  designation2,
  designation,
  searchDescription,
});

function run(query: string, catalog: any[], variants: Record<string, string[]> = {}) {
  const partTokens = buildRequestedPartTokens(query.split(/\s+/));
  const variantsOf = (phrase: string) => variants[phrase] ?? [];
  const keys = buildIdentityKeys([partTokens], variantsOf);
  const identityAlternatives = [
    partTokens,
    ...variantsOf(partTokens.join(' ')).map((variant) => buildRequestedPartTokens(variant.split(/\s+/))),
  ];
  return applyCatalogConstraints(catalog, {
    requestedPositions: extractRequestedPositions(query),
    requestedPartTokens: partTokens,
    identityKeys: keys,
    identityAlternatives,
  });
}
const names = (r: { kept: any[] }) => r.kept.map((p) => p.designation2 ?? p.designation);

describe('position parsing', () => {
  it('reads AV/AR/G/D and combined tokens from the customer text', () => {
    expect(extractRequestedPositions('aile avant gauche')).toEqual({ axes: ['AV'], sides: ['G'], levels: [] });
    expect(extractRequestedPositions('amortisseur avd')).toEqual({ axes: ['AV'], sides: ['D'], levels: [] });
    expect(extractRequestedPositions('pare choc ar')).toEqual({ axes: ['AR'], sides: [], levels: [] });
    expect(extractRequestedPositions('cote de caisse dr').sides).toEqual(['D']);
  });

  describe('optional catalog-name qualifiers', () => {
    it('treats only context-appropriate words as optional', () => {
      expect(getOptionalQueryWords(['capot', 'moteur'])).toEqual(new Set(['moteur']));
      expect(getOptionalQueryWords(['retroviseur', 'electrique'])).toEqual(new Set(['electrique']));
      expect(getOptionalQueryWords(['kit', 'complet'])).toEqual(new Set(['complet']));
      expect(getOptionalQueryWords(['moteur'])).toEqual(new Set());
      expect(getOptionalQueryWords(['pompe', 'moteur'])).toEqual(new Set());
    });
  });

  it('repairs a uniquely close typo of a long position word', () => {
    expect(extractRequestedPositions('pare choc arir')).toEqual({ axes: ['AR'], sides: [], levels: [] });
    expect(extractRequestedPositions('filtre a air').sides).toEqual([]);
  });

  it('requires catalog level metadata even when SUP and INF are both requested', () => {
    expect(positionsSatisfy(
      { axes: [], sides: [], levels: ['SUP', 'INF'] },
      { axes: [], sides: [], levels: ['INF'] },
    )).toBe(true);
    expect(positionsSatisfy(
      { axes: [], sides: [], levels: ['SUP', 'INF'] },
      { axes: [], sides: [], levels: [] },
    )).toBe(false);
    expect(positionsSatisfy(
      { axes: [], sides: [], levels: ['INF'] },
      { axes: [], sides: [], levels: [] },
    )).toBe(false);
  });

  it('never reads a French elision as "droite"', () => {
    expect(extractRequestedPositions("filtre d'air").sides).toEqual([]);
    expect(extractRequestedPositions("bougie d'allumage").sides).toEqual([]);
    expect(extractRequestedPositions('filtre d air').sides).toEqual([]);
    expect(extractRequestedPositions('pompe d injection').sides).toEqual([]);
    expect(extractRequestedPositions('ligne d echappement').sides).toEqual([]);
    expect(extractRequestedPositions('retroviseur g electrique').sides).toEqual(['G']);
    expect(extractRequestedPositions('porte g interieure').sides).toEqual(['G']);
    expect(extractRequestedPositions('filtre d droite').sides).toEqual(['D']);
    expect(getCatalogPositions(part("BOUGIE D'ALLUMAGE")).sides).toEqual([]);
  });

  it('reads catalog position from the FRENCH name, not from the English OEM name', () => {
    const p = part('DURITE CARBURANT', 'PIPE FUEL FEED (LH)');
    expect(getCatalogPositions(p).sides).toEqual([]);
  });

  it('uses explicit radiator-support level data when the French name omits the level', () => {
    expect(getCatalogPositions(part('SUPPORT RADIATEUR H', 'MOUNTING RDTR SUPPORT UPPER')).levels)
      .toEqual(['SUP']);
    expect(getCatalogPositions(part('SUPPORT RADIATEUR BAR', 'MOUNT,RADIATOR SUPPORT LOWER')).levels)
      .toEqual(['INF']);
    expect(getCatalogPositions(part(
      'SUPPORT RADIATEUR BAR',
      'MOUNT,RADIATOR SUPPORT',
      'MOUNT,RADIATOR SUPPORT LOWER',
    )).levels).toEqual(['INF']);
    expect(getCatalogPositions(part('SUPPORT RADIATEUR BAS', 'MOUNTING RDTR SUPPORT LOWER')).levels)
      .toEqual(['INF']);
    expect(getCatalogPositions(part(
      'SUPPORT RADIATEUR D',
      'BRACKET,RDTR',
      'BRACKET,RDTR SUPPORT UPPER R',
    ))).toMatchObject({ sides: ['D'], levels: ['SUP'], origin: 'mixed' });
    expect(getCatalogPositions(part(
      'SUPPORT RADIATEUR D',
      'BRACKET,RDTR SUPPORT UPPE',
      'SUPPORT RADIATEUR D ; BRACKET,RDTR SUPPORT UPPE',
    )).levels).toEqual(['SUP']);
    expect(getCatalogPositions(part(
      'SUPPORT RADIATEUR BAR',
      'MOUNT, RADIATOR SUPPORT LOWE',
      'SUPPORT RADIATEUR BAR ; MOUNT, RADIATOR SUPPORT LOWE',
    )).levels).toEqual(['INF']);
    expect(getCatalogPositions(part('DURITE CARBURANT', 'PIPE FUEL FEED (LH)')).levels)
      .toEqual([]);
  });

  it('falls back to the English name only when there is no French name', () => {
    expect(getCatalogPositions(part(null, 'LAMP ASSY, REAR COMB, L'))).toMatchObject({ axes: ['AR'], sides: ['G'], origin: 'english' });
    // "REAR VIEW" is a mirror type, not a rear position
    expect(getCatalogPositions(part(null, 'MIRROR ASSY,OUT REAR VIEW,R')).axes).toEqual([]);
  });
});

describe('identity + position gate', () => {
  const bumpers = [
    part('SUPPORT PARE CHOC AV G'),
    part('SABOT PARE CHOC AR D'),
    part('GRILLE DE PARE CHOC'),
    part('SOUS PARE CHOC AV'),
    part('PARE CHOC AV'),
    part('PARE CHOC AR'),
    part('PARA CHOC AV'),
  ];
  const v = { 'pare choc': ['pare choc'] };

  it('"pare choc" returns bumpers only, never their brackets/plates/grilles', () => {
    const r = run('pare choc', bumpers, v);
    expect(names(r)).toEqual(['PARE CHOC AV', 'PARE CHOC AR', 'PARA CHOC AV']);
    expect(r.outcome.identityMode).toBe('strict-head');
  });

  it('"parachoc" (spelling variant) still finds the bumper family', () => {
    expect(keysMatch('parachoc', 'parechoc')).toBe(true);
    expect(names(run('parachoc', bumpers, v))).toContain('PARE CHOC AV');
  });

  it('a requested position is a HARD constraint', () => {
    expect(names(run('pare choc avant', bumpers, v))).toEqual(['PARE CHOC AV', 'PARA CHOC AV']);
  });

  it('"pare choc gauche": no bumper has a side → no exact match, never the support', () => {
    const r = run('pare choc gauche', bumpers, v);
    expect(r.kept).toHaveLength(0);
    expect(r.outcome.noExactMatch).toBe(true);
    expect(r.outcome.availablePositions).toEqual(['AV', 'AR']);
  });

  it('requires French identity words when the catalog has no standalone head', () => {
    const wipers = [part('BRAS ESSUIE GLACE'), part('BALAI ESSUIE GLACE AV'), part('MOTEUR ESSUIE GLACE')];
    const r = run('essuie glace', [
      ...wipers,
      Object.assign(part('TRAVERSE AV'), { searchDescription: 'ESSUIE GLACE' }),
    ]);
    expect(r.outcome.identityMode).toBe('word-containment');
    expect(names(r)).toEqual(['BRAS ESSUIE GLACE', 'BALAI ESSUIE GLACE AV', 'MOTEUR ESSUIE GLACE']);
    expect(r.outcome.rejectedByIdentity).toBe(1);
  });

  it('accepts an exact OEM designation while retaining the French identity gate otherwise', () => {
    const oemPart = part('PLATO CARTER BAFFLE', 'PLATE OIL PAN BAFFLE');
    const requestedPartTokens = ['plate', 'oil', 'pan', 'baffle'];
    const identityKeys = buildIdentityKeys([requestedPartTokens], () => []);
    const spec = {
      requestedPositions: { axes: [], sides: [], levels: [] },
      requestedPartTokens,
      identityKeys,
      identityAlternatives: [requestedPartTokens],
    };

    expect(applyCatalogConstraints([oemPart], spec).kept).toEqual([]);
    expect(applyCatalogConstraints([oemPart], {
      ...spec,
      exactOemDesignation: 'PLATE OIL PAN BAFFLE',
    }).kept).toEqual([oemPart]);
  });

  it('matches fallback identity words in any order and accepts supplied synonyms', () => {
    const catalog = [part('SUPPORT CAPOT'), part('TRAVERSE AV')];
    expect(names(run('capot support', catalog))).toEqual(['SUPPORT CAPOT']);
    expect(names(run('phare gauche', [part('OPTIQUE G')], { phare: ['optique'] }))).toEqual(['OPTIQUE G']);
  });

  it('does not let a matching head bypass another requested word', () => {
    const result = applyCatalogConstraints([part('TOIT')], {
      requestedPositions: { axes: [], sides: [], levels: [] },
      requestedPartTokens: ['ciel', 'toit'],
      identityKeys: ['toit'],
      identityAlternatives: [['ciel', 'toit']],
    });

    expect(result.outcome.identityMode).toBe('strict-head');
    expect(result.kept).toEqual([]);
    expect(result.outcome.rejectedByIdentity).toBe(1);
  });

  it('a part without the requested position is rejected ("bougie droite")', () => {
    const r = run('bougie droite', [part("BOUGIE D'ALLUMAGE")]);
    expect(r.kept).toHaveLength(0);
    expect(r.outcome.noExactMatch).toBe(true);
  });

  it('does not treat vehicle/VIN context words as part identity tokens', () => {
    expect(
      buildRequestedPartTokens('Pour le véhicule associé à ce VIN, cherche un amortisseur avant'.split(/\s+/)),
    ).toEqual(['amortisseur']);
  });

  it('ignores color variants as identity while preserving meaningful part terms', () => {
    expect(buildRequestedPartTokens('coussinet palier vilebrequin rouge violet'.split(/\s+/)))
      .toEqual(['coussinet', 'palier', 'vilebrequin']);
    expect(buildRequestedPartTokens('filtre a air noir'.split(/\s+/))).toEqual(['filtre', 'air']);
  });

  it('extracts normalized color variants for soft ranking', () => {
    expect(extractColorTokens('ROUGE/VIOLET')).toEqual(['rouge', 'violet']);
    expect(extractColorTokens('ROUGES/VIOLETS')).toEqual(['rouge', 'violet']);
  });

  it('extracts exact decimal specifications independent of comma or dot notation', () => {
    expect(extractNumericSpecifications('Coussinet 0,25 rouge')).toEqual(['0.25']);
    expect(extractNumericSpecifications('Coussinet 0.250')).toEqual(['0.25']);
  });

  it('extracts exact metric screw dimensions without confusing different diameters', () => {
    const requested = extractMetricDimensions('VIS DE FIXATION M6 × 16 MM');

    expect(requested).toEqual(['6x16']);
    expect(extractMetricDimensions('SCREW(6X16)')).toEqual(requested);
    expect(extractMetricDimensions('VIS M5 X 16 MM')).not.toEqual(requested);
  });

  it('door: keeps the door in the requested position, drops lock/seal/handle', () => {
    const doors = [part('PORTE AV G'), part('PORTE AV D'), part('SERRURE PORTE AV G'), part('JOINT PORTE AV G')];
    expect(names(run('porte avant gauche', doors))).toEqual(['PORTE AV G']);
  });

  it('synonym variants: "phare" finds rows whose head is "OPTIQUE"', () => {
    const lamps = [part('OPTIQUE G'), part('SUPPORT OPTIQUE G'), part('OPTIQUE D')];
    expect(names(run('phare gauche', lamps, { phare: ['optique'] }))).toEqual(['OPTIQUE G']);
  });

  it('rows without a French name keep the legacy identity behaviour', () => {
    const rows = [part('PARE CHOC AV'), part(null, 'BUMPER,FR')];
    expect(run('pare choc', rows, { 'pare choc': ['pare choc'] }).kept).toHaveLength(2);
  });

  it('nothing typed → gate is a no-op', () => {
    const r = applyCatalogConstraints(bumpers, {
      requestedPositions: { axes: [], sides: [], levels: [] },
      requestedPartTokens: [],
      identityKeys: [],
    });
    expect(r.outcome.applied).toBe(false);
    expect(r.kept).toHaveLength(bumpers.length);
  });
});

describe('CarPro anomalies (2nd test session, 18/09/2026): identity gate', () => {
  const v = { 'pare choc': ['pare choc'] };

  it('anomaly 2: "pare choc avant" never returns a bumper grille', () => {
    const catalog = [part('GRILLE PARE CHOC AV'), part('GRILLE DE PARE CHOC AV'), part('PARE CHOC AV')];
    const r = run('pare choc avant', catalog, v);
    expect(names(r)).toEqual(['PARE CHOC AV']);
    expect(r.outcome.identityMode).toBe('strict-head');
  });

  it('anomaly 3: "filtre a air" never returns a cabin filter or an oil filter', () => {
    const catalog = [part('FILTRE A AIR'), part("FILTRE D'AIR"), part('FILTRE HABITACLE'), part("FILTRE A HUILE")];
    const r = run('filtre a air', catalog);
    expect(names(r)).toEqual(['FILTRE A AIR', "FILTRE D'AIR"]);
    expect(r.outcome.identityMode).toBe('strict-head');
  });

  it('anomaly 4: "vitre" never returns a window seal or a wiper-strip', () => {
    const catalog = [
      part('JOINT LECHE VITRE AV G'),
      part('LECHEUR DE VITRE AV G'),
      part('VITRE AV G'),
      part('VITRE AR D'),
    ];
    expect(names(run('vitre', catalog))).toEqual(['VITRE AV G', 'VITRE AR D']);
    expect(names(run('vitre avant gauche', catalog))).toEqual(['VITRE AV G']);
  });
});

describe('position rule (CarPro 11/09): positions come from the catalog, never generated', () => {
  it('hood: no position exists, so none is offered', () => {
    const catalog = [part('CAPOT'), part('CHARNIERE CAPOT G'), part('SERRURE CAPOT')];
    const r = run('capot', catalog);
    expect(names(r)).toEqual(['CAPOT']);
    expect(r.outcome.availablePositions).toEqual([]);
    expect(r.outcome.noExactMatch).toBe(false);
  });

  it('hood hinge: only left/right exist', () => {
    const catalog = [part('CHARNIERE CAPOT G'), part('CHARNIERE CAPOT D'), part('CAPOT')];
    const r = run('charniere capot', catalog);
    expect(names(r)).toEqual(['CHARNIERE CAPOT G', 'CHARNIERE CAPOT D']);
    expect(r.outcome.availablePositions).toEqual(['G', 'D']);
  });

  it('hood with an invented position: no exact match, nothing proposed', () => {
    const r = run('capot gauche', [part('CAPOT')]);
    expect(r.kept).toHaveLength(0);
    expect(r.outcome.noExactMatch).toBe(true);
    expect(r.outcome.availablePositions).toEqual([]);
  });
});
