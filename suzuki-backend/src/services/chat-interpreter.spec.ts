import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { setVehicleTypeLinks } from '../constants/vehicle-type-aliases';
import { extractRequestedPositions } from '../chat/part-constraints';
import { ChatOrchestratorService } from './chat-orchestrator.service';
import { ContextService } from './context.service';
import { PartInterpreterService } from './part-interpreter.service';
import { ResponseService } from './response.service';

setVehicleTypeLinks(new Map([['AXM310', ['AXM310-TYPE1', 'AXM310-TYPE2']]]));
const PARTS = [
  { reference: 'CAPOT-1', designation2: 'CAPOT' },
  { reference: 'RETRO-D', designation2: 'RETROVISEUR D' },
  { reference: 'RETRO-G', designation2: 'RETROVISEUR G' },
  { reference: 'SONDE-1', designation2: 'SONDE LAMBDA', stock: null },
  { reference: 'JANTE-1', designation2: 'JANTE ACIER' },
  { reference: 'JANTE-2', designation2: 'JANTE ALU' },
  // Several articles of one name, among them two spellings.
  { reference: 'PORTE-OUT', designation2: 'PORTE AV D', prixTtc: '900', stock: { stockConsolide: 1 } },
  { reference: 'PORTE-IN', designation2: 'PORTE AV D', prixTtc: '1000' },
  { reference: 'CHOC-1', designation2: 'PARE CHOC AR', prixTtc: '849' },
  { reference: 'CHOC-2', designation2: 'PARE-CHOCS AR', prixTtc: '942' },
  { reference: 'CHOC-AV', designation2: 'PARE CHOC AV', prixTtc: '777' },
  ...[1, 2, 3, 4, 5, 6].map((rank) => ({ reference: `BIELLE-${rank}`, designation2: 'BIELLE', prixTtc: String(100 + rank), stock: rank === 1 ? null : { stockConsolide: rank === 2 ? 0 : 5 } })),
].map((part, index) => ({
  id: index + 1, designation: part.designation2, source: '01_PROD', prixTtc: '120.5',
  stock: { stockConsolide: 4 }, fitments: [{ typeCode: 'T1' }], ...part,
}));
const id = (label: string) => [...new Set(PARTS.map((part) => part.designation2))].indexOf(label) + 1;
const vehicle = { marque: 'SUZUKI', modele: 'SWIFT', typeCode: 'T1' };
const OLD_CIRCUIT = new Error('previous circuit reached');

const reading = (over: Record<string, unknown> = {}) => JSON.stringify({
  words: [], kind: 'part', part_label_fr: null, positions: { axis: null, side: null, level: null },
  ids: [], wants_price: false, wants_stock: false, confidence: 0.9, ...over,
});

function setup(typeCodes = ['T1'], secondOpinion = false) {
  const scope = { active: true, typeCodes, primaryTypeCodes: typeCodes, typeCodeSource: 'explicit' };
  const history: any[] = [];
  /** The readings of the messages. The last control and the second look at the list have their own answers below. */
  const completeJson = jest.fn<(...args: any[]) => Promise<string>>();
  const control: { links: Record<string, string>; ids: number[]; down: boolean; gate: any } = { links: {}, ids: [], down: false, gate: jest.fn() };
  const ai = async (...args: any[]) => {
    if ('same_part' in (args[4]?.schema?.properties ?? {})) return JSON.stringify({ same_part: true, ids: control.ids });
    if (!args[0].includes('dernier contrôle')) return completeJson(...args);
    control.gate(args[1]);
    if (control.down) throw new Error('timeout');
    return JSON.stringify({ demande: '', articles: [...args[1].matchAll(/^(\d+)\. français : (.*?) \| constructeur/gm)]
      .map(([, number, label]) => ({ numero: Number(number), objet: '', lien: control.links[label] ?? 'identique' })) });
  };
  const advancedSearch = {
    resolveVehicleScope: jest.fn(async () => scope),
    listCompatibleLabels: jest.fn(async () => [...new Set(PARTS.map((part) => part.designation2))].map((label) => ({
      label, partIds: PARTS.filter((part) => part.designation2 === label).map((part) => part.id), positions: extractRequestedPositions(label),
    }))),
    loadCompatibleParts: jest.fn(async (ids: number[]) => PARTS.filter((part) => ids.includes(part.id))),
  };
  const searchWithDiagnostics = jest.fn<(...args: any[]) => Promise<any>>();
  const orchestrator = Object.create(ChatOrchestratorService.prototype) as any;
  Object.assign(orchestrator, {
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn() },
    openaiService: { completeJson: ai },
    advancedSearch,
    responseService: new ResponseService(),
    contextService: new ContextService(),
    clarificationService: { clearPending: jest.fn() },
    // The first step of the previous circuit: reaching it is what the fallback tests look for.
    aiNormalizer: { repairTypos: jest.fn(async () => { throw OLD_CIRCUIT; }) },
    searchService: {
      isReferenceQuery: jest.fn(async (text: string) => /^[A-Z0-9]+-[A-Z0-9]+$/i.test(text)),
      extractReference: jest.fn(async (text: string) => text),
      searchWithDiagnostics,
    },
    sessionService: {
      getOrCreate: jest.fn(async () => ({ id: 'session' })),
      getHistory: jest.fn(async () => [...history]),
      saveUserMessage: jest.fn(async (_id: string, content: string) => { history.push({ role: 'user', content }); return 'message'; }),
      saveBotResponse: jest.fn(async (_id: string, content: string, metadata: any) => {
        history.push({ role: 'assistant', content, metadata: JSON.parse(JSON.stringify(metadata)) });
      }),
    },
    partInterpreter: new PartInterpreterService(
      { completeJson: ai, hasSecondOpinion: () => secondOpinion } as any, advancedSearch as any, { getTunisianMap: () => ({}), getNormalizedLookup: () => ({}) } as any,
      { getNameTokens: () => new Set(['swift']) } as any,
    ),
  });
  orchestrator.partInterpreter.logger = { log: jest.fn(), warn: jest.fn() };
  const say = (message: string, answer?: string) => {
    if (answer) completeJson.mockResolvedValueOnce(answer);
    return orchestrator.processMessage(message, vehicle, 'session');
  };
  const forgetMemory = () => { orchestrator.contextService = new ContextService(); };
  const findReference = (part: any) => searchWithDiagnostics.mockResolvedValue({ products: part ? [part] : [], scope, constraint: null });
  return { orchestrator, say, completeJson, control, findReference, forgetMemory, searchWithDiagnostics };
}

const references = (result: any) => result.products.map((product: any) => product.reference);

describe('processMessage with the closed-list interpreter', () => {
  const previous = process.env.PART_INTERPRETER;
  beforeEach(() => { delete process.env.PART_INTERPRETER; });
  afterEach(() => {
    if (previous === undefined) delete process.env.PART_INTERPRETER;
    else process.env.PART_INTERPRETER = previous;
  });

  it('interprets the raw message before any correction or dialect translation', async () => {
    const { orchestrator, say, completeJson } = setup();
    const result = await say('nheb KABBOU', reading({ part_label_fr: 'capot', ids: [id('CAPOT')] }));
    expect(completeJson.mock.calls[0][1]).toContain('« nheb KABBOU »');
    expect(orchestrator.aiNormalizer.repairTypos).not.toHaveBeenCalled();
    expect(result).toMatchObject({ intent: 'PARTS_SEARCH', sessionId: 'session' });
    expect(references(result)).toEqual(['CAPOT-1']);
  });

  it('uses the previous circuit with PART_INTERPRETER=off', async () => {
    process.env.PART_INTERPRETER = 'off';
    await expect(setup().say('capot')).rejects.toBe(OLD_CIRCUIT);
  });

  it('sends to the Comptoir, without any part, when the AI or the last control is down', async () => {
    const silent = setup();
    silent.completeJson.mockRejectedValue(new Error('timeout'));
    const { say, control } = setup();
    control.down = true;
    for (const result of [await silent.say('capot'), await say('capot', reading({ part_label_fr: 'capot', ids: [id('CAPOT')] }))]) {
      expect(result).toMatchObject({ intent: 'SECURISATION', products: [] });
      expect(result.response).toContain('70 603 518');
      expect(result.response).not.toContain('CAPOT');
    }
    // The failure is not kept: the same request is answered as soon as the control is back.
    control.down = false;
    expect(references(await say('capot', reading({ part_label_fr: 'capot', ids: [id('CAPOT')] })))).toEqual(['CAPOT-1']);
  });

  it('always asks to rephrase in the same words, with the phones of the Comptoir', async () => {
    const { say } = setup();
    const first = await say('truc machin', reading({ kind: 'unclear', confidence: 0.2 }));
    expect(first.intent).toBe('CLARIFICATION_NEEDED');
    expect(first.response).toContain('Pouvez-vous préciser');
    const second = await say('bidule', reading({ kind: 'unclear', confidence: 0.2 }));
    expect(second.response.replace('« bidule »', '')).toBe(first.response.replace('« truc », « machin »', ''));
    expect(second.intent).toBe(first.intent);
    expect(second.response).toContain('70 603 518');
    expect([...first.products, ...second.products]).toEqual([]);
  });

  describe('with a second model', () => {
    const read = (written: string, french: string, over: Record<string, unknown> = {}) =>
      reading({ part_label_fr: french, words: [{ written, arabic: '', french, role: 'piece' }], ...over });
    /** Both models read the first message; what follows is read without the AI. */
    const talk = async (message: string, first: string, second: string, reply: string, links?: Record<string, string>) => {
      const { say, completeJson, control } = setup(['T1'], true);
      if (links) control.links = links;
      completeJson.mockImplementation(async (...args: any[]) => (args[4].secondOpinion ? second : first));
      const question = await say(message);
      return { question, answer: await say(reply) };
    };

    it('starts with what was understood when only the two models know the word', async () => {
      const { say, completeJson } = setup(['T1'], true);
      completeJson.mockResolvedValue(read('zblak', 'capot', { ids: [id('CAPOT')] }));
      const result = await say('zblak');
      expect(result.response.startsWith("J'ai compris : CAPOT\n\n")).toBe(true);
      expect(references(result)).toEqual(['CAPOT-1']);
      expect((await say('capot')).response).not.toContain("J'ai compris");
    });

    it.each(['oui', '1'])('gives nothing for "%s" after a request that no model could place', async (reply) => {
      const { question, answer } = await talk(
        'zblak', read('zblak', 'capot', { ids: [id('CAPOT')], confidence: 0.5 }), read('zblak', 'jante', { ids: [id('JANTE ALU')], confidence: 0.5 }), reply, { 'JANTE ALU': 'autre', CAPOT: 'autre' },
      );
      expect(question.response).toContain('Pouvez-vous préciser');
      expect(question.response).not.toMatch(/CAPOT|JANTE/);
      expect(answer.products).toEqual([]);
    });

    it('gives nothing for "1" after a part that the catalog does not have, however close its name', async () => {
      const none = reading({ part_label_fr: 'jante de secours' });
      const { question, answer } = await talk('jante mta3 capot', none, none, '1');
      expect(question.response).not.toMatch(/JANTE|CAPOT/);
      expect(answer.products).toEqual([]);
    });

    it('offers both readings, and "1" gives the one of the stronger model', async () => {
      const { question, answer } = await talk('zblak', read('zblak', 'capot', { ids: [id('CAPOT')] }), read('zblak', 'jante alu', { ids: [id('JANTE ALU')] }), '1');
      expect(question.response).toContain('Quelle pièce cherchez-vous pour votre SUZUKI SWIFT : « JANTE ALU » ou « CAPOT » ?');
      expect(references(answer)).toEqual(['JANTE-2']);
    });
  });

  it('sends an article of unknown stock to the Comptoir', async () => {
    const { say } = setup();
    const result = await say('sonde lambda', reading({ part_label_fr: 'sonde lambda', ids: [id('SONDE LAMBDA')] }));
    expect(result.intent).toBe('SECURISATION');
    expect(result.products).toEqual([]);
  });

  describe('follow-up', () => {
    const retro = reading({ part_label_fr: 'rétroviseur', ids: [id('RETROVISEUR D'), id('RETROVISEUR G')], wants_price: true });

    it.each([
      ['lisar', reading({ kind: 'follow_up' })],
      ['2', undefined],
    ])('answers "%s" after a question about the side, with the price first asked for', async (message, answer) => {
      const { say } = setup();
      const question = await say('retro 9adech', retro);
      expect(question.intent).toBe('CLARIFICATION_NEEDED');
      expect(question.response).toBe('Quelle position cherchez-vous pour « RETROVISEUR » : droite ou gauche ?');
      expect(question.products).toEqual([]);

      const result = await say(message, answer);
      expect(references(result)).toEqual(['RETRO-G']);
      expect(result.response).toContain('120.5');
    });

    it.each([['same process', false], ['after a restart', true]])('answers "w b9adeh ?" with the part just shown (%s)', async (_name, restart) => {
      const { say, forgetMemory } = setup();
      await say('retro lisar', retro);
      if (restart) forgetMemory();
      const result = await say('w b9adeh ?', reading({ kind: 'follow_up', wants_price: true }));
      expect(references(result)).toEqual(['RETRO-G']);
      expect(result.response).toContain('120.5');
    });
  });

  describe('several articles of one name', () => {
    const PHONES = '70 603 518 – 70 603 519';
    const door = reading({ part_label_fr: 'porte', ids: [id('PORTE AV D')] });
    const bumper = (...labels: string[]) => reading({ part_label_fr: 'pare-chocs', ids: labels.map(id) });

    it('shows the only available one, alone, and hides the others', async () => {
      const { say } = setup();
      const result = await say('porte avant limin', door);
      expect(references(result)).toEqual(['PORTE-IN']);
      expect(result.response).toContain('• PORTE AV D — 1000.000 TND');
      expect(result.response).not.toContain('900');
      expect(result.response).not.toContain('Indisponible');
    });

    it.each([['same process', false], ['after a restart', true]])('gives the price of the same card for "w b9adeh ?" (%s)', async (_name, restart) => {
      const { say, forgetMemory } = setup();
      await say('porte avant limin', door);
      if (restart) forgetMemory();
      const result = await say('w b9adeh ?', reading({ kind: 'follow_up', wants_price: true }));
      expect(references(result)).toEqual(['PORTE-IN']);
      expect(result.response).toContain('1000.000 TND');
      expect(result.response).toContain(PHONES);
    });

    it.each(['1', 'teli'])('gives one card without reference after the reply "%s" to a question', async (reply) => {
      const { say } = setup();
      const question = await say('parchoc', bumper('PARE CHOC AR', 'PARE-CHOCS AR', 'PARE CHOC AV'));
      expect(question.response).toBe('Quelle position cherchez-vous pour « PARE CHOC » : arrière ou avant ?');
      const result = await say(reply, reading({ kind: 'follow_up' }));
      expect(references(result)).toEqual([null]);
      expect(result.response).toContain('de 849.000 à 942.000 TND');
    });

    it('joins the two spellings of one name, even when the AI chose one, and never another position', async () => {
      const { say } = setup();
      const result = await say('parchoc teli', bumper('PARE-CHOCS AR'));
      expect(references(result)).toEqual([null]);
      expect(result.response).toBe(
        'Pièce disponible pour votre SUZUKI SWIFT :\n\n• PARE CHOC AR — de 849.000 à 942.000 TND\n\nStatut: Disponible\n\n'
        + `💡 Le Comptoir confirme la référence exacte avec votre numéro de châssis : ☎️ ${PHONES}`,
      );
      expect(result.products[0].price).toBe('de 849.000 à 942.000 TND');
    });

    it('gives one price range for the available ones only', async () => {
      const { say } = setup();
      const result = await say('bielle', reading({ part_label_fr: 'bielle', ids: [id('BIELLE')] }));
      expect(references(result)).toEqual([null]);
      expect(result.response).toContain('• BIELLE — de 103.000 à 106.000 TND');
    });

    it('applies the same rule inside a message with several parts, and to the price asked next', async () => {
      const { say } = setup();
      const none = { axis: null, side: null, level: null };
      const result = await say('capot w porte avant limin', reading({ requests: [
        { text: 'capot', kind: 'part', part_label_fr: 'capot', positions: none, ids: [id('CAPOT')] },
        { text: 'porte avant limin', kind: 'part', part_label_fr: 'porte', positions: none, ids: [id('PORTE AV D')] },
      ] }));
      expect(references(result)).toEqual(['CAPOT-1', 'PORTE-IN']);
      expect(result.response).toContain('• PORTE AV D — 1000.000 TND — Disponible');
      expect(references(await say('w b9adeh ?', reading({ kind: 'follow_up', wants_price: true })))).toEqual(['CAPOT-1', 'PORTE-IN']);
    });

    it('keeps the single article of a reference typed by the customer', async () => {
      const { say, findReference } = setup();
      findReference(PARTS.find(({ reference }) => reference === 'PORTE-IN'));
      await say('PORTE-IN');
      expect(references(await say('w b9adeh ?', reading({ kind: 'follow_up', wants_price: true })))).toEqual(['PORTE-IN']);
    });
  });

  describe('a part that the vehicle does not have', () => {
    const both = (first: string, ids: number[] = []) => {
      const test = setup(['T1'], true);
      test.control.ids = ids;
      test.completeJson.mockResolvedValue(first);
      return test;
    };
    const turbo = reading({ part_label_fr: 'turbo', words: [{ written: 'turbo', arabic: '', french: 'turbo', role: 'piece' }] });

    it('says so, with the phones and no other part, and says it again for "w b9adeh ?"', async () => {
      const { say, completeJson } = both(turbo);
      const text = "La pièce « turbo » n'est pas référencée au catalogue pour votre SUZUKI SWIFT. Le Comptoir peut vérifier : ☎️ 70 603 518 – 70 603 519";
      const result = await say('turbo');
      expect(result).toMatchObject({ response: text, products: [], intent: 'NO_RESULTS' });
      completeJson.mockResolvedValue(reading({ kind: 'follow_up', wants_price: true }));
      expect((await say('w b9adeh ?')).response).toBe(text);
    });

    it('asks about the part that the last look at the list finds', async () => {
      const { say } = both(turbo, [id('CAPOT')]);
      const result = await say('turbo');
      expect(result.response).toBe('Cherchez-vous « CAPOT » pour votre SUZUKI SWIFT ?');
      expect(result.products).toEqual([]);
    });
  });

  describe('the last control', () => {
    const turbo = reading({ part_label_fr: 'turbo', ids: [id('CAPOT')], words: [{ written: 'tirbou', arabic: '', french: 'turbo', role: 'piece' }] });

    it('neither shows nor quotes an element of the part, however the request is written or repeated', async () => {
      const { say, completeJson, control } = setup();
      control.links = { CAPOT: 'partie' };
      const answers = [];
      for (const message of ['tirbou', 'el tirbou', 'tirbou']) {
        completeJson.mockResolvedValue(turbo);
        answers.push(await say(message));
      }
      for (const result of answers) {
        expect(result).toMatchObject({ intent: 'NO_RESULTS', products: [], response: answers[0].response });
        expect(result.response).toContain("La pièce « turbo » n'est pas référencée");
        expect(result.response).not.toContain('CAPOT');
      }
    });

    it('gives the same answer to the same request without asking the models again', async () => {
      const { say, completeJson, control } = setup();
      const first = await say('capot', reading({ part_label_fr: 'capot', ids: [id('CAPOT')] }));
      // Another opinion of the models a moment later changes nothing.
      completeJson.mockResolvedValue(turbo);
      control.links = { CAPOT: 'partie' };
      expect((await say('Capot ')).response).toBe(first.response);
      expect(completeJson).toHaveBeenCalledTimes(1);
      expect(control.gate).toHaveBeenCalledTimes(1);
    });

    it('does not take the request written again for a yes', async () => {
      const { say, completeJson, control } = setup();
      control.links = { 'JANTE ALU': 'contradiction', 'JANTE ACIER': 'partie' };
      const jante = reading({ part_label_fr: 'jante', ids: [id('JANTE ALU')] });
      const question = await say('jante', jante);
      expect(question.response).toBe('Cherchez-vous « JANTE ALU » pour votre SUZUKI SWIFT ?');
      completeJson.mockResolvedValue(jante);
      expect((await say('el jante')).products).toEqual([]);
      expect(references(await say('jante alu', reading({ kind: 'follow_up', ids: [id('JANTE ALU')] })))).toEqual(['JANTE-2']);
      const { say: talk, control: other } = setup();
      other.links = { CAPOT: 'contradiction' };
      await talk('kabbout', reading({ part_label_fr: 'capot', ids: [id('CAPOT')] }));
      expect(references(await talk('ey'))).toEqual(['CAPOT-1']);
    });
  });

  it('closes the question when the customer talks about the same part again', async () => {
    const { say } = setup();
    const retro = (...labels: string[]) => reading({ part_label_fr: 'rétroviseur', ids: labels.map(id) });
    await say('retro', retro('RETROVISEUR D', 'RETROVISEUR G'));
    const result = await say('rétroviseur gauche', retro('RETROVISEUR G'));
    expect(references(result)).toEqual(['RETRO-G']);
    expect(result.response).not.toMatch(/\?|ensuite/);
  });

  describe('several parts in one message', () => {
    const none = { axis: null, side: null, level: null };
    const entry = (text: string, part: string, ...labels: string[]) => ({ text, kind: 'part', part_label_fr: part, positions: none, ids: labels.map(id) });
    const several = (...requests: unknown[]) => reading({ requests });
    const retro = entry('retro', 'rétroviseur', 'RETROVISEUR D', 'RETROVISEUR G');
    const capot = entry('capot', 'capot', 'CAPOT');
    const unknown = (written: string) => [{ written, arabic: '', french: 'inconnu', role: 'inconnu' }];

    it('shows the sure parts together', async () => {
      const { say } = setup();
      const result = await say('capot w retro limin', several(capot, { ...retro, text: 'retro limin' }));
      expect(result.intent).toBe('PARTS_SEARCH');
      expect(references(result)).toEqual(['CAPOT-1', 'RETRO-D']);
      expect(result.response).toContain('• CAPOT — 120.500 TND');
      expect(result.response).toContain('• RETROVISEUR D — 120.500 TND');
      // "how much?" is then about both.
      expect(references(await say('w b9adeh ?', reading({ kind: 'follow_up', wants_price: true })))).toEqual(['CAPOT-1', 'RETRO-D']);
    });

    it('gives neither price nor product for an unknown stock among them', async () => {
      const { say } = setup();
      const result = await say('capot w sonde lambda', several(capot, entry('sonde lambda', 'sonde lambda', 'SONDE LAMBDA')));
      expect(references(result)).toEqual(['CAPOT-1']);
      expect(result.response).toMatch(/SONDE LAMBDA — information à confirmer avec le Comptoir/);
    });

    it('asks the questions one by one, without losing any, even after a restart', async () => {
      const { say, forgetMemory } = setup();
      const first = await say('capot w retro w jante', several(capot, retro, entry('jante', 'jante', 'JANTE ACIER', 'JANTE ALU')));
      expect(references(first)).toEqual(['CAPOT-1']);
      expect(first.response).toContain('« RETROVISEUR » : droite ou gauche ?');
      expect(first.response).toContain('Nous verrons ensuite : « jante »');
      expect(first.response).not.toContain('JANTE ALU');

      forgetMemory();
      const second = await say('2');
      expect(references(second)).toEqual(['RETRO-G']);
      expect(second.response).toContain('« JANTE ACIER » ou « JANTE ALU » ?');
      const third = await say('2');
      expect(references(third)).toEqual(['JANTE-2']);
      expect(third.response).not.toContain('Nous verrons');
    });

    it('drops the question as soon as the customer asks for something else', async () => {
      const { say } = setup();
      await say('retro', several(retro));
      const other = await say('capot', several(capot));
      expect(references(other)).toEqual(['CAPOT-1']);
      expect(other.response).not.toMatch(/RETROVISEUR|\?/i);
      // "1" answers no question any more.
      expect(references(await say('1', reading({ kind: 'unclear' })))).not.toContain('RETRO-D');
    });

    it('goes to the next question after a refusal', async () => {
      const { say } = setup();
      await say('retro w jante', several(retro, entry('jante', 'jante', 'JANTE ACIER', 'JANTE ALU')));
      const next = await say('non');
      expect(next.response).toContain('« rétroviseur »');
      expect(next.response).toContain('« JANTE ACIER » ou « JANTE ALU » ?');
    });

    it('quotes the word not understood and answers the rest', async () => {
      const { say } = setup();
      const result = await say('capot w zblak', reading({ words: unknown('zblak'), requests: [capot] }));
      expect(references(result)).toEqual(['CAPOT-1']);
      expect(result.response).toContain("Je n'ai pas compris « zblak ». Pouvez-vous préciser");
    });

    it('comes back to the word not understood after the questions', async () => {
      const { say } = setup();
      const first = await say('retro w zblak', reading({ words: unknown('zblak'), requests: [retro] }));
      expect(first.response).toContain('« zblak » : je vous demanderai de le préciser juste après');
      const second = await say('1');
      expect(references(second)).toEqual(['RETRO-D']);
      expect(second.response).toContain("Je n'ai pas compris « zblak ». Pouvez-vous préciser");
    });

    it('names a part missing from the catalog', async () => {
      const { say } = setup();
      const result = await say('capot w turbo', several(capot, entry('turbo', 'turbo')));
      expect(references(result)).toEqual(['CAPOT-1']);
      expect(result.response).toMatch(/turbo ».*n'est pas référencée/);
    });
  });

  it('asks for the position of a clear part instead of doubting it', async () => {
    const { say } = setup();
    const result = await say('retro', reading({ part_label_fr: 'rétroviseur', ids: [id('RETROVISEUR D'), id('RETROVISEUR G')] }));
    expect(result.response).toContain('Quelle position cherchez-vous pour « RETROVISEUR »');
    expect(result.response).not.toContain('pas certain');
  });

  it('keeps the question once when the reply is not clear', async () => {
    const { say } = setup();
    await say('retro', reading({ part_label_fr: 'rétroviseur', ids: [id('RETROVISEUR D'), id('RETROVISEUR G')] }));
    const again = await say('zblak', reading({ kind: 'unclear', words: [{ written: 'zblak', arabic: '', french: 'inconnu', role: 'inconnu' }] }));
    expect(again.response).toContain("Je n'ai pas compris « zblak »");
    expect(again.response).toContain('droite ou gauche ?');
  });

  describe('reference typed by the customer', () => {
    it.each(['CAPOT-1', 'capot-1', 'Capot-1'])('shows "%s" without any AI opinion', async (reference) => {
      const { say, findReference, completeJson } = setup();
      completeJson.mockRejectedValue(new Error('the AI must not be asked'));
      findReference(PARTS[0]);
      const result = await say(reference);
      expect(references(result)).toEqual(['CAPOT-1']);
      expect(completeJson).not.toHaveBeenCalled();
    });

    it('gives neither price nor compatibility for a reference not linked to the vehicle, whatever the model', async () => {
      const { say, findReference, completeJson } = setup();
      findReference({ ...PARTS[0], fitments: [{ typeCode: 'OTHER' }] });
      const result = await say('CAPOT-1');
      expect(result.intent).toBe('SECURISATION');
      expect(result.products).toEqual([]);
      expect(result.response).toContain('CAPOT-1');
      expect(result.response).toContain("n'est pas confirmée");
      expect(result.response).toContain('Comptoir');
      expect(result.response).not.toContain('120.5');
      expect(completeJson).not.toHaveBeenCalled();
    });

    it.each([
      ['both types', ['AXM310-TYPE1', 'AXM310-TYPE2'], ['CAPOT-1']],
      ['one type only', ['AXM310-TYPE1'], []],
    ])('AXM310, reference fitting %s', async (_name, fitted, shown) => {
      const { say, findReference } = setup(['AXM310', 'AXM310-TYPE1', 'AXM310-TYPE2']);
      findReference({ ...PARTS[0], fitments: fitted.map((typeCode) => ({ typeCode })) });
      const result = await say('CAPOT-1');
      expect(references(result)).toEqual(shown);
      if (shown.length === 0) expect(result.response).toContain('Comptoir');
    });

    it('says when the reference does not exist', async () => {
      const { say, findReference } = setup();
      findReference(null);
      const result = await say('ZZZZ-9');
      expect(result.intent).toBe('NO_RESULTS');
      expect(result.products).toEqual([]);
    });
  });
});

describe('a vehicle whose exact type is unknown (AXM310)', () => {
  const [TYPE1, TYPE2] = ['AXM310-TYPE1', 'AXM310-TYPE2'];
  const part = (offset: number, name: string, price: string, stock: number, ...codes: string[]) => ({
    id: 900 + offset, reference: `REF-${offset}`, designation: name, designation2: name, source: '01_PROD', prixTtc: price,
    stock: { stockConsolide: stock }, fitments: codes.map((typeCode) => ({ typeCode })),
  });
  const added = [
    part(1, 'CARTER', '100', 5, TYPE1), part(2, 'CARTER', '250.5', 3, TYPE2),
    part(3, 'VOLET', '80', 1, TYPE1), part(4, 'VOLET', '90', 9, TYPE2),
    part(5, 'TRAVERSE', '70', 9, TYPE1),
    part(6, 'PLAFOND', '60', 9, TYPE1, TYPE2),
  ];
  beforeEach(() => { PARTS.push(...added as any[]); });
  afterEach(() => { PARTS.splice(PARTS.length - added.length); });
  const ask = (chat: ReturnType<typeof setup>, name: string) => chat.say(name.toLowerCase(), reading({ part_label_fr: name.toLowerCase(), ids: [id(name)] }));
  const start = () => setup(['AXM310', TYPE1, TYPE2]);

  it('shows one card, without reference, when each type has its own article', async () => {
    const result = await ask(start(), 'CARTER');
    expect(result.products).toMatchObject([{ reference: null, price: 'de 100.000 à 250.500 TND' }]);
    expect(result.response).toContain('Statut: Disponible');
    expect(result.response).toContain('Le Comptoir confirme la référence exacte avec votre numéro de châssis');
    expect(result.response).not.toContain('REF-');
  });

  it('leaves the availability to the Comptoir when one type has no available article', async () => {
    const result = await ask(start(), 'VOLET');
    expect(result.products).toMatchObject([{ reference: null, price: 'de 80.000 à 90.000 TND', availability: 'Disponibilité à confirmer avec le Comptoir' }]);
    expect(result.response).toContain('Statut: Disponibilité à confirmer avec le Comptoir');
    expect(result.response).not.toContain('Statut: Disponible');
  });

  it('gives neither card nor price for a part of one type only, even when the price is asked next', async () => {
    const chat = start();
    const next = reading({ kind: 'followup', wants_price: true });
    for (const result of [await ask(chat, 'TRAVERSE'), await chat.say('combien ?', next)]) {
      expect(result.products).toEqual([]);
      expect(result.response).toContain('La pièce « TRAVERSE » existe pour certaines versions de votre SUZUKI SWIFT. Le Comptoir confirme avec votre numéro de châssis : ☎️');
      expect(result.response).not.toMatch(/TND|référencée/);
    }
  });

  it('keeps the usual answer when every type has the same article', async () => {
    expect((await ask(start(), 'PLAFOND')).products).toMatchObject([{ reference: 'REF-6', price: '60.000 TND' }]);
  });
});
