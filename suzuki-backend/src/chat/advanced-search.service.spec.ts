import { jest } from '@jest/globals';
import { PrismaService } from '../prisma/prisma.service';
import { SynonymsService } from '../synonyms/synonyms.service';
import { VehicleModelsService } from '../constants/vehicle-models.service';
import { OpenAIService } from './openai.service';
import { AdvancedSearchService } from './advanced-search.service';
import { ClarificationService } from '../services/clarification.service';

describe('AdvancedSearchService retrieval and ranking', () => {
  const normalizedLookup: Record<string, string> = {
    coussinet: 'coussinet',
    palier: 'palier',
    vilebrequin: 'vilebrequin',
    embrayage: 'embrayage',
  };
  const createService = (openai: Partial<OpenAIService> = {}) => new AdvancedSearchService(
    {} as PrismaService,
    {
      getCategoryVariants: () => ({}),
      getNormalizedLookup: () => normalizedLookup,
      getStopWords: () => new Set<string>(),
      getTunisianMap: () => ({}),
      isKnownAutomotiveTerm: (text: string) => text.split(/\s+/).some((word) => normalizedLookup[word]),
      findClosestVocabularyWord: () => null,
    } as unknown as SynonymsService,
    { getNameTokens: () => new Set(['baleno']) } as unknown as VehicleModelsService,
    openai as OpenAIService,
  );

  it('ignores conversational, vehicle, and color words while keeping requested catalog terms', () => {
    const service = createService();

    const groups = (service as any).buildTermGroups([
      'bonjour', 'vous', 'avez', 'coussinet', 'palier', 'vilebrequin', 'sup',
      'rouge', 'violet', 'pour', 'baleno',
    ], (service as any).buildIdentityIgnoreSet());

    expect(groups).toEqual([
      ['coussinet'], ['palier'], ['vilebrequin'],
    ]);
  });

  it('does not require optional words to match a vehicle-scoped part name', async () => {
    const vehicleScope = {
      active: false,
      vin: null,
      vehicleNo: null,
      model: null,
      modelDescription: null,
      typeCodes: [],
      primaryTypeCodes: [],
      typeCodeSource: 'none' as const,
    };
    const cases = [
      {
        query: 'capot moteur',
        tokens: ['capot', 'moteur'],
        expectedGroups: [['capot']],
        partName: 'CAPOT',
      },
      {
        query: 'retroviseur g electrique',
        tokens: ['retroviseur', 'g', 'electrique'],
        expectedGroups: [['retroviseur']],
        partName: 'RETROVISEUR EXTERIEUR G',
      },
    ];

    for (const testCase of cases) {
      const part = {
        id: 1,
        reference: testCase.partName,
        designation: testCase.partName,
        designation2: testCase.partName,
        searchDescription: testCase.partName,
        stock: null,
        source: '01_PROD',
        fitments: [],
      };
      const service = createService() as any;
      service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
      service.resolveVehicleScope = jest.fn().mockResolvedValue(vehicleScope);
      service.tokenize = jest.fn().mockResolvedValue(testCase.tokens);
      service.fetchCandidates = jest.fn(async (groups: string[][]) => {
        expect(groups).toEqual(testCase.expectedGroups);
        return { parts: [part], mode: 'and' as const, truncated: false, droppedGroups: [] };
      });
      service.resolveUnknownWords = jest.fn().mockResolvedValue([]);
      service.rank = jest.fn().mockReturnValue(1);
      service.formatPartResult = (candidate: any) => ({
        ...candidate,
        displayName: candidate.designation2,
      });

      const result = await service.searchPartsDetailed(testCase.query);
      expect(result.results.map((candidate: any) => candidate.displayName)).toEqual([testCase.partName]);
      expect(result.retrievalMode).toBe('and');
    }
  });

  it('does not translate a dialect token that is an exact catalog word', async () => {
    const service = new AdvancedSearchService(
      {} as PrismaService,
      {
        getCategoryVariants: () => ({}),
        getNormalizedLookup: () => ({}),
        getStopWords: () => new Set<string>(),
        getTunisianMap: () => ({ tableau: 'tableau de bord' }),
        isKnownAutomotiveTerm: () => false,
        hasCatalogWord: async (word: string) => word === 'tableau',
      } as unknown as SynonymsService,
      { getNameTokens: () => new Set<string>() } as unknown as VehicleModelsService,
      {} as OpenAIService,
    );

    await expect((service as any).applyDialect('TABLEAU INF')).resolves.toEqual({
      text: 'tableau inf',
      applied: false,
    });
  });

  it('does not silently replace a cabinet-filter phrase with only one catalog family', async () => {
    const service = createService() as any;
    await expect((service as any).applyDialect('filtre climatiseur')).resolves.toEqual({
      text: 'filtre climatiseur',
      applied: false,
    });
  });

  it('retrieves a roof lining whose catalog spelling doubles the t in revetement', async () => {
    const part = {
      id: 1,
      reference: '78110M76M10-6GS',
      designation: 'LINING COMPROOF',
      designation2: 'REVETTEMENT DE TOIT',
      searchDescription: 'REVETTEMENT DE TOIT ; LINING COMPROOF',
      stock: null,
      source: '01_PROD',
      fitments: [],
    };
    const service = new AdvancedSearchService(
      {} as PrismaService,
      {
        getCategoryVariants: () => ({ 'revetement de toit': ['ciel de toit'] }),
        getNormalizedLookup: () => ({
          ciel: 'revetement de toit',
          'revetement de toit': 'revetement de toit',
        }),
        getStopWords: () => new Set(['de']),
        getTunisianMap: () => ({}),
        isKnownAutomotiveTerm: () => true,
        findClosestVocabularyWord: () => null,
      } as unknown as SynonymsService,
      { getNameTokens: () => new Set<string>() } as unknown as VehicleModelsService,
      {} as OpenAIService,
    ) as any;
    service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
    service.resolveVehicleScope = jest.fn().mockResolvedValue({
      active: false,
      vin: null,
      vehicleNo: null,
      model: null,
      modelDescription: null,
      typeCodes: [],
      primaryTypeCodes: [],
      typeCodeSource: 'none',
    });
    service.tokenize = jest.fn().mockResolvedValue(['ciel', 'de', 'toit']);
    service.fetchCandidates = jest.fn(async (groups: string[][]) => {
      expect(groups[0]).toContain('revettement de toit');
      return { parts: [part], mode: 'and' as const, truncated: false, droppedGroups: [] };
    });
    service.resolveUnknownWords = jest.fn().mockResolvedValue([]);
    service.rank = jest.fn().mockReturnValue(1);
    service.formatPartResult = (candidate: any) => ({
      ...candidate,
      displayName: candidate.designation2,
    });

    const result = await service.searchPartsDetailed('ciel de toit');

    expect(result.results.map((candidate: any) => candidate.displayName)).toEqual([
      'REVETTEMENT DE TOIT',
    ]);
  });

  it('strips a leading l-article only when remainder is catalog vocabulary', async () => {
    const service = createService() as any;
    service.synonymsService.normalizedLookup = undefined;
    await expect((service as any).applyDialect('lembrayage')).resolves.toEqual({
      text: 'embrayage',
      applied: true,
    });
  });

  it('derives identity terms from compatible catalog evidence instead of unknown chat filler', () => {
    const service = createService() as any;
    const query = 'Salem n7eb coussinet palier vilebrequin sup rouge marron lel baleno mawjoud ch7al';

    expect(service.requestedPartTokensForCandidates(
      query.split(/\s+/),
      new Set(['baleno', 'salem', 'n7eb', 'lel', 'mawjoud', 'ch7al']),
    )).toEqual(['coussinet', 'palier', 'vilebrequin']);
  });

  it('keeps short and dropped query words, using the French designation rather than descriptions', async () => {
    const service = createService() as any;
    const candidate = {
      id: 1,
      reference: 'CLUTCH',
      designation2: 'EMBRAYAGE',
      designation: 'CLUTCH',
      searchDescription: 'RX',
      source: '01_PROD',
    };
    const originalDroppedPolicy = process.env.SEARCH_DROPPED_WORD_POLICY;
    process.env.SEARCH_DROPPED_WORD_POLICY = 'log';
    try {
      service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
      service.resolveVehicleScope = jest.fn().mockResolvedValue({
        active: false, vin: null, vehicleNo: null, model: null, modelDescription: null,
        typeCodes: [], primaryTypeCodes: [], typeCodeSource: 'none',
      });
      service.applyDialect = jest.fn(async (text: string) => ({ text, applied: false }));
      service.tokenize = jest.fn().mockResolvedValue(['rx', 'embrayage']);
      service.buildTermGroups = jest.fn().mockReturnValue([['embrayage']]);
      service.fetchCandidates = jest.fn().mockResolvedValue({
        parts: [candidate], mode: 'relaxed', truncated: false, droppedGroups: [['embrayage']],
      });
      service.resolveUnknownWords = jest.fn().mockResolvedValue([]);
      service.rank = jest.fn().mockReturnValue(1);
      service.formatPartResult = (part: any) => part;

      const result = await service.searchPartsDetailed('rx embrayage');
      expect(result.results).toEqual([]);
      expect(result.constraint).toMatchObject({
        identityMode: 'word-containment',
        rejectedByIdentity: 1,
        kept: 0,
      });
    } finally {
      if (originalDroppedPolicy === undefined) delete process.env.SEARCH_DROPPED_WORD_POLICY;
      else process.env.SEARCH_DROPPED_WORD_POLICY = originalDroppedPolicy;
    }
  });

  it('ranks a partial lexical match without rejecting it before catalog verification', () => {
    const service = createService();
    const context = {
      groups: [['retroviseur'], ['droite'], ['bleu']],
      positionInfo: { avant: false, arriere: false, gauche: false, droite: true },
      compactQuery: '',
    };
    const part = {
      designation2: 'RETROVISEUR EXTERIEUR D',
      designation: 'MIRROR OUTER RH',
    };

    expect((service as any).rankRelevance(part, context)).toBeGreaterThan(0);
  });

  it('requires explicitly requested colors but keeps all variants when color is omitted', () => {
    const service = createService() as any;
    const violet = {
      reference: '12341M74L00-0BA',
      designation2: 'COUSSINET PALIER VILEBREQUIN SUP 0,25 ROUGE/VIOLET',
    };
    const rose = {
      reference: '12341M74L00-0AA',
      designation2: 'COUSSINET PALIER VILEBREQUIN SUP 0,25 ROUGE/ROSE',
    };

    expect(service.filterByRequestedColors([rose, violet], ['rouge', 'violet']))
      .toEqual([violet]);
    expect(service.filterByRequestedColors([rose, violet], [])).toEqual([rose, violet]);
    expect(service.filterByNumericSpecifications([violet, rose], ['0.25'])).toEqual([violet, rose]);
  });

  it('filters a standard sibling when the customer specifies an oversize value', () => {
    const service = createService() as any;
    const standard = {
      reference: '12341M74L00-0A0',
      designation2: 'COUSSINET PALIER VILEBREQUIN SUP STD ROUGE/VIOLET',
    };
    const oversize = {
      reference: '12341M74L00-0BA',
      designation2: 'COUSSINET PALIER VILEBREQUIN SUP 0,25 ROUGE/MARRON',
    };

    expect(service.filterByNumericSpecifications([standard, oversize], ['0.25']))
      .toEqual([oversize]);
  });

  it('uses the shared JSON OpenAI client only when vocabulary segmentation cannot split a token', async () => {
    const completeJson = jest.fn(async () => JSON.stringify({ segments: ['abc', 'defghi'] }));
    const service = createService({ completeJson } as unknown as OpenAIService);

    await expect((service as any).tokenize('abcdefghi')).resolves.toEqual(['abc', 'defghi']);
    expect(completeJson).toHaveBeenCalledTimes(1);
  });

  it('queries spaced, hyphenated, and compact forms of a multiword term', () => {
    const conditions = (createService() as any).termConditions(['pare brise']);
    const serialized = JSON.stringify(conditions);

    expect(serialized).toContain('pare brise');
    expect(serialized).toContain('pare-brise');
    expect(serialized).toContain('parebrise');
  });

  it('unions compact SQL matches so split spellings expose both sides for clarification', async () => {
    const left = { id: 1, designation2: 'CACHE ANTIBROUILLARD G CHROME' };
    const right = { id: 2, designation2: 'CACHE ANTI BROUILLARD D CHROME' };
    const findMany = jest.fn()
      .mockResolvedValueOnce([left])
      .mockResolvedValueOnce([right]);
    const queryRaw = jest.fn().mockResolvedValue([{ id: right.id }]);
    const service = createService() as any;
    service.prisma = { part: { findMany }, $queryRawUnsafe: queryRaw };
    const scope = {
      active: false,
      vin: null,
      vehicleNo: null,
      model: null,
      modelDescription: null,
      typeCodes: [],
      primaryTypeCodes: [],
      typeCodeSource: 'none',
    };

    const result = await service.fetchCandidates([['cache'], ['antibrouillard']], scope);

    expect(result.parts.map((part: any) => part.id)).toEqual([1, 2]);
    expect(queryRaw.mock.calls[0][0]).toContain("replace(replace(replace");
    expect(queryRaw.mock.calls[0]).toContain('%antibrouillard%');
    expect(new ClarificationService().checkNeeded(result.parts, 'cache antibrouillard')).toEqual({
      needed: true,
      dimension: 'side',
      variants: ['gauche', 'droite'],
    });
  });

  it('matches hyphenated and space-separated TYPE-n fitment spellings', () => {
    const where = (createService() as any).buildCompatibilityWhere({
      active: true,
      typeCodes: ['AVH310-TYPE-2'],
    });

    expect(where.fitments.some.typeCode.in).toEqual(expect.arrayContaining([
      'AVH310-TYPE2',
      'AVH310-TYPE-2',
      'AVH310 TYPE2',
      'AVH310 TYPE 2',
    ]));
  });

  it('exposes TTC only for the confirmed public-price source', () => {
    const service = createService();
    const part = {
      id: 1,
      reference: 'REF-1',
      designation: 'MIRROR',
      designation2: 'RETROVISEUR',
      prixTtc: '45.5',
      source: '02_CARPRO',
    };

    expect(service.formatPartResult(part, 100).prixTtc).toBeNull();
    expect(service.formatPartResult({ ...part, source: '01_PROD' }, 100).prixTtc).toBe('45.5');
  });

  describe('cabin-filter expansion', () => {
    const originalPartialPolicy = process.env.SEARCH_PARTIAL_POLICY;
    const originalDroppedPolicy = process.env.SEARCH_DROPPED_WORD_POLICY;

    afterEach(() => {
      if (originalPartialPolicy === undefined) delete process.env.SEARCH_PARTIAL_POLICY;
      else process.env.SEARCH_PARTIAL_POLICY = originalPartialPolicy;
      if (originalDroppedPolicy === undefined) delete process.env.SEARCH_DROPPED_WORD_POLICY;
      else process.env.SEARCH_DROPPED_WORD_POLICY = originalDroppedPolicy;
    });

    it('keeps vehicle-compatible cabin filters under block policies after partial retrieval', async () => {
      process.env.SEARCH_PARTIAL_POLICY = 'block';
      process.env.SEARCH_DROPPED_WORD_POLICY = 'block';

      const vehicleScope = {
        active: true,
        vin: null,
        vehicleNo: null,
        model: 'CIAZ',
        modelDescription: null,
        typeCodes: ['AVB415-TYPE2'],
        primaryTypeCodes: ['AVB415-TYPE2'],
        typeCodeSource: 'explicit' as const,
      };
      const cabinPart = {
        id: 1,
        reference: 'CABIN-1',
        designation: 'CABIN AIR FILTER',
        designation2: 'FILTRE HABITACLE',
        searchDescription: 'FILTRE HABITACLE',
        fitments: [{ modelName: 'CIAZ', typeCode: 'AVB415-TYPE2' }],
        stock: null,
        source: '01_PROD',
      };
      const unrelatedFallbackPart = {
        ...cabinPart,
        reference: 'OIL-1',
        designation: 'OIL FILTER',
        designation2: 'FILTRE A HUILE',
        searchDescription: 'FILTRE A HUILE',
      };
      const run = async (query: string, mode: 'or' | 'relaxed') => {
        const service = createService() as any;
        const warnings: string[] = [];
        service.logger = { log: jest.fn(), warn: (line: string) => warnings.push(line) };
        service.resolveVehicleScope = jest.fn().mockResolvedValue(vehicleScope);
        service.tokenize = jest.fn().mockImplementation(async (text: string) =>
          text.split(/\s+/).filter((word) => word !== 'de'));
        service.buildTermGroups = jest.fn().mockImplementation((tokens: string[]) => tokens.map((token) => [token]));
        service.fetchCandidates = jest.fn().mockImplementation(async (groups: string[][]) => ({
          parts: [unrelatedFallbackPart],
          mode,
          truncated: false,
          droppedGroups: mode === 'relaxed' ? [groups[groups.length - 1]] : [],
        }));
        service.resolveUnknownWords = jest.fn().mockResolvedValue([]);
        service.requestedPartTokensForCandidates = jest.fn().mockReturnValue([]);
        service.rank = jest.fn().mockReturnValue(1);
        service.formatPartResult = (part: any) => part;
        service.prisma = {
          part: { findMany: jest.fn().mockResolvedValue([cabinPart]) },
        };

        const result = await service.searchPartsDetailed(query, { typeCode: 'AVB415-TYPE2' });
        const expansion = service.prisma.part.findMany.mock.calls[0][0];

        expect(result.results.map((part: any) => part.reference)).toEqual(['CABIN-1']);
        expect(expansion.where.AND[0].OR.map((condition: any) => condition.designation2.contains)).toEqual([
          'FILTRE HABITACLE',
          'FILTRE CLIMATISATION',
          'FILTRE CLIMATISEUR',
          'FILTRE CLIMATISSEUR',
        ]);
        expect(expansion.where.AND[1]).toEqual(service.buildCompatibilityWhere(vehicleScope));
        expect(expansion.include.stock.select.statut).toBe(true);
        expect(expansion.include.fitments.select.typeCode).toBe(true);
        expect(warnings).toEqual([]);
      };

      await run('filtre climatiseur', 'or');
      await run('filtre climatiseur', 'relaxed');
      await run('filtre cabine', 'or');
      await run('filtre interieur', 'or');
      await run('filtre pollen', 'or');
    });
  });

  describe('partial retrieval policy', () => {
    const originalPolicy = process.env.SEARCH_PARTIAL_POLICY;

    afterEach(() => {
      if (originalPolicy === undefined) delete process.env.SEARCH_PARTIAL_POLICY;
      else process.env.SEARCH_PARTIAL_POLICY = originalPolicy;
    });

    const searchWithOrCandidates = async (designations: string[]) => {
      const candidates = designations.map((designation2, index) => ({
        id: index + 1,
        reference: `REF-${index + 1}`,
        designation: designation2,
        designation2,
        searchDescription: designation2,
        source: '01_PROD',
      }));
      const service = createService() as any;
      service.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
      service.resolveVehicleScope = jest.fn().mockResolvedValue({
        active: false,
        vin: null,
        vehicleNo: null,
        model: null,
        modelDescription: null,
        typeCodes: [],
        primaryTypeCodes: [],
        typeCodeSource: 'none',
      });
      service.tokenize = jest.fn().mockResolvedValue(['cache', 'antibrouillard']);
      service.buildTermGroups = jest.fn().mockReturnValue([['cache'], ['antibrouillard']]);
      service.fetchCandidates = jest.fn().mockResolvedValue({
        parts: candidates,
        mode: 'or',
        truncated: false,
        droppedGroups: [],
      });
      service.resolveUnknownWords = jest.fn().mockResolvedValue([]);
      service.requestedPartTokensForCandidates = jest.fn().mockReturnValue([]);
      service.rank = jest.fn().mockReturnValue(1);
      service.formatPartResult = (part: any) => part;
      return service.searchPartsDetailed('cache antibrouillard');
    };

    it('keeps fully covered fog-lamp rows from OR retrieval under block policy', async () => {
      process.env.SEARCH_PARTIAL_POLICY = 'block';

      const result = await searchWithOrCandidates([
        'CACHE ANTIBROUILLARD G CHROME',
        'CACHE RADIATEUR D',
      ]);

      expect(result.results.map((part: any) => part.designation2)).toEqual([
        'CACHE ANTIBROUILLARD G CHROME',
      ]);
    });

    it('blocks OR candidates when none covers every requested word', async () => {
      delete process.env.SEARCH_PARTIAL_POLICY;

      const result = await searchWithOrCandidates(['CACHE RADIATEUR D']);

      expect(result.results).toEqual([]);
    });

    it('retains partial OR candidates when log mode is explicitly enabled', async () => {
      process.env.SEARCH_PARTIAL_POLICY = 'log';

      const result = await searchWithOrCandidates(['CACHE RADIATEUR D']);

      expect(result.results.map((part: any) => part.designation2)).toEqual(['CACHE RADIATEUR D']);
    });
  });

  describe('relaxed dropped-word policy', () => {
    const originalPolicy = process.env.SEARCH_DROPPED_WORD_POLICY;

    afterEach(() => {
      if (originalPolicy === undefined) delete process.env.SEARCH_DROPPED_WORD_POLICY;
      else process.env.SEARCH_DROPPED_WORD_POLICY = originalPolicy;
    });

    it('blocks relaxed results by default when a meaningful word was dropped', () => {
      delete process.env.SEARCH_DROPPED_WORD_POLICY;
      const service = createService() as any;
      const warn = jest.fn();
      service.logger = { warn };
      service.synonymsService.getTunisianMap = () => ({ ch7al: 'prix' });
      const results = [{ designation2: 'TOIT' }];

      expect(service.applyDroppedWordPolicy(
        'relaxed',
        [['ciel'], ['svp'], ['ch7al']],
        'ciel toit svp ch7al',
        results,
      )).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        '[SEARCH] Dropped word(s) [ciel] in relaxed mode for "ciel toit svp ch7al", policy=block',
      );
    });

    it('retains relaxed results when log mode is explicitly enabled', () => {
      process.env.SEARCH_DROPPED_WORD_POLICY = 'log';
      const service = createService() as any;
      const warn = jest.fn();
      service.logger = { warn };
      service.synonymsService.getTunisianMap = () => ({});
      const results = [{ designation2: 'TOIT' }];

      expect(service.applyDroppedWordPolicy(
        'relaxed',
        [['ciel']],
        'ciel toit',
        results,
      )).toBe(results);
      expect(warn).toHaveBeenCalledWith(
        '[SEARCH] Dropped word(s) [ciel] in relaxed mode for "ciel toit", policy=log',
      );
    });

    it('blocks relaxed results when a meaningful dropped word is present', () => {
      process.env.SEARCH_DROPPED_WORD_POLICY = 'block';
      const service = createService() as any;
      const warn = jest.fn();
      service.logger = { warn };
      service.synonymsService.getTunisianMap = () => ({});

      expect(service.applyDroppedWordPolicy(
        'relaxed',
        [['ciel']],
        'ciel toit',
        [{ designation2: 'TOIT' }],
      )).toEqual([]);
      expect(warn).toHaveBeenCalledWith(
        '[SEARCH] Dropped word(s) [ciel] in relaxed mode for "ciel toit", policy=block',
      );
    });

    it('does not block relaxed matches when only optional words were dropped', () => {
      process.env.SEARCH_DROPPED_WORD_POLICY = 'block';
      const service = createService() as any;
      service.logger = { warn: jest.fn() };
      service.synonymsService.getTunisianMap = () => ({});
      const results = [{ designation2: 'RETROVISEUR EXTERIEUR G' }];

      for (const word of ['electrique', 'complet', 'moteur', 'voiture', 'original']) {
        expect(service.applyDroppedWordPolicy(
          'relaxed',
          [[word]],
          `retroviseur g ${word}`,
          results,
        )).toBe(results);
      }
      expect(service.logger.warn).not.toHaveBeenCalled();
    });
  });

  it('returns the resolved scope with reference results without resolving it twice', async () => {
    const service = createService() as any;
    const scope = {
      active: true,
      vin: 'VIN-1',
      vehicleNo: null,
      model: 'CELERIO',
      modelDescription: null,
      typeCodes: ['T1'],
      primaryTypeCodes: ['T1'],
      typeCodeSource: 'vehicle-row',
    };
    service.resolveVehicleScope = jest.fn(async () => scope);
    service.searchByReference = jest.fn(async (_reference: string, receivedScope: unknown) => {
      expect(receivedScope).toBe(scope);
      return [];
    });
    service.logger = { log: jest.fn() };

    const result = await service.searchPartsDetailed('09482-30010', { vin: 'VIN-1' });

    expect(service.resolveVehicleScope).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ results: [], constraint: null, scope, truncated: false });
  });

  it('uses accent-folded database retrieval when the indexed AND query misses', async () => {
    const row = {
      id: 7,
      reference: 'REF-7',
      designation: 'CHROME',
      designation2: 'CHROMÉ',
      source: '02_CARPRO',
      stock: null,
      fitments: [],
      itemReferences: [],
    };
    const findMany = jest.fn<() => Promise<typeof row[]>>()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([row]);
    const queryRaw = jest.fn<(query: string, ...parameters: unknown[]) => Promise<{ id: number }[]>>()
      .mockResolvedValue([{ id: 7 }]);
    const service = new AdvancedSearchService(
      { part: { findMany }, $queryRawUnsafe: queryRaw } as unknown as PrismaService,
      {
        getCategoryVariants: () => ({}),
        getNormalizedLookup: () => ({}),
        getStopWords: () => new Set<string>(),
        getTunisianMap: () => ({}),
        isKnownAutomotiveTerm: () => false,
        findClosestVocabularyWord: () => null,
      } as unknown as SynonymsService,
      { getNameTokens: () => new Set<string>() } as unknown as VehicleModelsService,
      {} as OpenAIService,
    );

    const result = await (service as any).fetchCandidates([['chrome']], {
      active: false,
      typeCodes: [],
    });

    expect(result.parts).toEqual([row]);
    expect(queryRaw.mock.calls[0][0]).toContain('translate(lower(COALESCE(p.designation_2');
  });

  it('ranks an exact requested designation ahead of a more specific sibling', () => {
    const service = createService() as any;
    const scope = {
      active: true,
      typeCodes: ['T1'],
      primaryTypeCodes: ['T1'],
    };
    const pairs = [
      ['SUPPORT PLANCHIER AR', 'SUPPORT PLANCHIER AR D'],
      ['VITRE DE TOIT OUVRANT', 'VITRE TOIT OUVRANTE'],
      ['JOINT POIGNEE EXT PORTE', 'JOINT POIGNEE EXT PORTE AV'],
    ];

    for (const [requested, sibling] of pairs) {
      const context = {
        groups: requested.toLowerCase().split(' ').map((word) => [word]),
        positionInfo: { avant: false, arriere: false, gauche: false, droite: false },
        compactQuery: '',
        phraseQuery: requested.toLowerCase(),
      };
      const candidate = (designation2: string, typeCodes: string[]) => ({
        reference: designation2,
        designation2,
        designation: designation2,
        searchDescription: designation2,
        stock: null,
        fitments: typeCodes.map((typeCode) => ({ typeCode })),
      });

      expect(service.rank(candidate(requested, ['T1', 'T2']), context, scope))
        .toBeGreaterThan(service.rank(candidate(sibling, ['T1']), context, scope));
    }
  });

  it('filters metric screw dimensions before ranking candidates', () => {
    const service = createService() as any;
    const m5 = { designation2: 'VIS DE FIXATION M5 X 16 MM' };
    const m6 = { designation2: 'VIS DE FIXATION M6 X 16 MM' };

    expect(service.filterByMetricDimensions([m5, m6], ['6x16'])).toEqual([m6]);
  });

  it('preserves an exact OEM designation through dialect handling and identity filtering', async () => {
    const candidate = {
      id: 1,
      reference: 'OEM-1',
      designation2: 'PLATO CARTER BAFFLE',
      designation: 'PLATE OIL PAN BAFFLE',
      searchDescription: 'PLATO CARTER BAFFLE ; PLATE OIL PAN BAFFLE',
      stock: null,
      fitments: [],
    };
    const service = createService() as any;
    service.synonymsService.findCatalogDesignationInText = jest.fn(async () => 'plate oil pan baffle');
    service.resolveVehicleScope = jest.fn().mockResolvedValue({
      active: false,
      vin: null,
      vehicleNo: null,
      model: null,
      modelDescription: null,
      typeCodes: [],
      primaryTypeCodes: [],
      typeCodeSource: 'none',
    });
    service.applyDialect = jest.fn(async (text: string) => ({ text, applied: false }));
    service.tokenize = jest.fn().mockResolvedValue(['plate', 'oil', 'pan', 'baffle']);
    service.buildTermGroups = jest.fn().mockReturnValue([['plate'], ['oil'], ['pan'], ['baffle']]);
    service.fetchCandidates = jest.fn().mockResolvedValue({
      parts: [candidate],
      mode: 'and',
      truncated: false,
      droppedGroups: [],
    });
    service.requestedPartTokensForCandidates = jest.fn().mockReturnValue(['plate', 'oil', 'pan', 'baffle']);
    service.resolveUnknownWords = jest.fn().mockResolvedValue([]);
    service.rank = jest.fn().mockReturnValue(1);
    service.formatPartResult = (part: any) => part;

    const result = await service.searchPartsDetailed('PLATE OIL PAN BAFFLE');

    expect(result.results.map((part: any) => part.reference)).toEqual(['OEM-1']);
    expect(result.constraint).toMatchObject({ rejectedByIdentity: 0, kept: 1 });
    expect(service.applyDialect).not.toHaveBeenCalled();
  });

  it('finds a mistaken reference embedded in a vehicle-compatible designation', async () => {
    const expected = {
      reference: '82202M55R40',
      designation2: 'SERRURE DE PORTE AV G R82202M55R42',
      designation: 'LATCH ASSY, FRONT DOOR, LH',
      searchDescription: 'SERRURE DE PORTE AV G R82202M55R42 ; LATCH ASSY, FRONT DOOR, LH',
    };
    const findMany = jest.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([expected]);
    const service = createService() as any;
    service.prisma = {
      part: { findMany },
      itemReference: { findMany: jest.fn().mockResolvedValue([]) },
    };
    service.buildCompatibilityWhere = jest.fn(() => ({ fitments: { some: { typeCode: 'T1' } } }));
    service.formatPartResult = (part: any) => part;
    service.tablesFor = jest.fn(() => []);
    service.computeBreakdowns = jest.fn(() => ({}));
    service.logger = { log: jest.fn() };

    const results = await service.searchByReference('R82202M55R42', {
      active: true,
      typeCodes: ['T1'],
      primaryTypeCodes: ['T1'],
    });

    expect(results.map((part: any) => part.reference)).toEqual(['82202M55R40']);
    expect(findMany.mock.calls[2][0].where.AND[0].OR).toEqual(expect.arrayContaining([
      { designation2: { contains: 'R82202M55R42', mode: 'insensitive' } },
    ]));
  });
});