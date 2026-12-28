import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { extractRequestedPositions } from '../chat/part-constraints';
import { PartInterpreterService } from './part-interpreter.service';

const LABELS = [
  'BOUCHON RADIATEUR', 'CACHE RETROVISEUR G', 'CAPOT', 'FEU AR D', 'FEU AR G', 'JANTE ACIER', 'JANTE ALU',
  'OPTIQUE D', 'OPTIQUE G', 'RADIATEUR', 'RETROVISEUR D', 'RETROVISEUR G', 'SONDE LAMBDA', 'TAMBOUR DE FRIEN',
];
const id = (label: string) => LABELS.indexOf(label) + 1;
const catalog = LABELS.map((label, index) => ({ label, partIds: [index + 1], positions: extractRequestedPositions(label) }));
const scope = { active: true, typeCodes: ['T1'], primaryTypeCodes: ['T1'] } as any;
const nowhere = { axis: null, side: null, level: null };

const reading = (over: Record<string, unknown> = {}) => JSON.stringify({
  request_fr: '', words: [], kind: 'part', part_label_fr: null, positions: nowhere, ids: [],
  wants_price: false, wants_stock: false, confidence: 0.9, ...over,
});

/** The last control: "identique" unless the test says otherwise, by label. The second look at the list finds nothing by default. */
const isGate = (args: any[]) => args[0].includes('dernier contrôle');
const isSearch = (args: any[]) => 'same_part' in (args[4]?.schema?.properties ?? {});
const verdicts = (user: string, links: Record<string, string>) => JSON.stringify({
  demande: '', articles: [...user.matchAll(/^(\d+)\. français : (.*?) \| constructeur/gm)].map(([, number, label]) => ({ numero: Number(number), objet: '', lien: links[label] ?? 'identique' })),
});

/** `second` is the answer of the stronger model; without it, there is no second opinion. */
function setup(answer: string | Error = reading(), dictionary: Record<string, string> = {}, second?: string | Error, links: Record<string, string> = {}, search: string | Error = JSON.stringify({ same_part: true, ids: [] })) {
  const reader = jest.fn<(...args: any[]) => Promise<string>>();
  const gate = jest.fn<(...args: any[]) => Promise<string>>(async (...args: any[]) => verdicts(args[1], links));
  const completeJson = jest.fn<(...args: any[]) => Promise<string>>(async (...args: any[]) => {
    if (isGate(args)) return gate(...args);
    if (!isSearch(args) || (answer instanceof Error && second === undefined)) return reader(...args);
    if (search instanceof Error) throw search;
    return search;
  });
  if (answer instanceof Error) reader.mockRejectedValue(answer);
  else reader.mockResolvedValue(answer);
  if (second !== undefined) {
    reader.mockImplementation(async (...args: any[]) => {
      const reply = args[4].secondOpinion ? second : answer;
      if (reply instanceof Error) throw reply;
      return reply;
    });
  }
  const listCompatibleLabels = jest.fn(async () => catalog);
  const service = new PartInterpreterService(
    { completeJson, hasSecondOpinion: () => second !== undefined } as any, { listCompatibleLabels } as any, { getTunisianMap: () => dictionary, getNormalizedLookup: () => ({ jenvu: 'jante' }) } as any,
    { getNameTokens: () => new Set(['swift']) } as any,
  );
  (service as any).logger = { log: jest.fn(), warn: jest.fn() };
  const askAll = (message: string, over: Record<string, unknown> = {}) =>
    service.interpret({ message, history: [], scope, ...over });
  /** A message about one part: its outcome. */
  const ask = async (message: string, over: Record<string, unknown> = {}) => {
    const result = await askAll(message, over);
    if (result) expect(result.requests).toHaveLength(1);
    return result && result.requests[0].outcome;
  };
  return { service, ask, askAll, completeJson, reader, gate, listCompatibleLabels };
}

const labelsOf = (outcome: any) => (outcome.type === 'ask' ? outcome.choices : [outcome.choice]).map((c: any) => c.label);

describe('PartInterpreterService', () => {
  const previous = process.env.PART_INTERPRETER;
  beforeEach(() => { delete process.env.PART_INTERPRETER; });
  afterEach(() => {
    if (previous === undefined) delete process.env.PART_INTERPRETER;
    else process.env.PART_INTERPRETER = previous;
    jest.useRealTimers();
  });

  it('is on by default and can be switched off', () => {
    const { service } = setup();
    expect(service.isEnabled()).toBe(true);
    process.env.PART_INTERPRETER = 'off';
    expect(service.isEnabled()).toBe(false);
  });

  it('puts the numbered list first in the system message and sends the raw message apart', async () => {
    const { ask, completeJson } = setup();
    await ask('nheb capo');
    const [system, user] = completeJson.mock.calls[0];
    expect(system.indexOf('1. BOUCHON RADIATEUR')).toBeLessThan(60);
    expect(system).toContain('14. TAMBOUR DE FRIEN');
    expect(user).toContain('« nheb capo »');
    expect(user).not.toContain('BOUCHON RADIATEUR');
  });

  it('loads the list once per set of type codes', async () => {
    const { ask, listCompatibleLabels } = setup();
    await ask('capot');
    await ask('radiateur');
    expect(listCompatibleLabels).toHaveBeenCalledTimes(1);
  });

  it('never sends the VIN to the AI', async () => {
    const { ask, completeJson } = setup();
    await ask('capot pour MA3AVC71S00000000');
    expect(completeJson.mock.calls[0][1]).not.toContain('MA3AVC71S00000000');
  });

  it('answers when one sure label is chosen', async () => {
    const { ask } = setup(reading({ part_label_fr: 'capot', ids: [id('CAPOT')], wants_price: true }));
    expect(await ask('capo 9adeh')).toMatchObject({ type: 'answer', choice: { label: 'CAPOT' }, wantsPrice: true });
  });

  it('rejects every number that is not in the list', async () => {
    const { ask } = setup(reading({ part_label_fr: 'turbo', ids: [0, -1, 999, 2.5, '3', null] }));
    expect(await ask('turbo')).toEqual({ type: 'absent', part: 'turbo' });
  });

  it('keeps the valid numbers of a partly invalid answer', async () => {
    const { ask } = setup(reading({ part_label_fr: 'capot', ids: [999, id('CAPOT')] }));
    expect(await ask('capot')).toMatchObject({ type: 'answer', choice: { label: 'CAPOT' } });
  });

  it('finds nothing when the list of numbers is empty', async () => {
    const { ask } = setup(reading({ part_label_fr: 'turbo' }));
    expect(await ask('turbo')).toEqual({ type: 'absent', part: 'turbo' });
  });

  it('asks with the real labels when several parts are possible', async () => {
    const { ask } = setup(reading({ part_label_fr: 'jante', ids: [id('JANTE ACIER'), id('JANTE ALU')] }));
    const outcome = await ask('jante');
    expect(outcome?.type).toBe('ask');
    expect(labelsOf(outcome)).toEqual(['JANTE ACIER', 'JANTE ALU']);
  });

  it('asks for the side when the AI picked one that the customer did not write', async () => {
    const { ask } = setup(reading({
      part_label_fr: 'rétroviseur', ids: [id('RETROVISEUR G')],
      positions: { ...nowhere, side: { value: 'G', word: 'gauche' } },
    }));
    const outcome = await ask('n7eb retro');
    expect(outcome?.type).toBe('ask');
    expect(labelsOf(outcome).sort()).toEqual(['RETROVISEUR D', 'RETROVISEUR G']);
  });

  it('applies a side written by the customer even when the AI chose the other one', async () => {
    const { ask } = setup(reading({ part_label_fr: 'rétroviseur', ids: [id('RETROVISEUR G')] }));
    expect(await ask('retro limin')).toMatchObject({ type: 'answer', choice: { label: 'RETROVISEUR D' } });
  });

  it('says so when the catalog label carries no position', async () => {
    const { ask } = setup(reading({
      part_label_fr: 'sonde lambda', ids: [id('SONDE LAMBDA')],
      positions: { ...nowhere, axis: { value: 'AV', word: '9oddem' } },
    }), {}, undefined, { 'SONDE LAMBDA': 'famille' });
    expect(await ask('sonde lambda 9oddem')).toMatchObject({ type: 'answer', positionUnspecified: true });
    // The label says more than the customer: two unknowns, so a question.
    expect((await ask('sonde 9oddem'))?.type).toBe('ask');
  });

  it.each(['stop lisar', 'dhaw teli lisar'])('answers the rear lamp for "%s"', async (message) => {
    const { ask } = setup(reading({ part_label_fr: 'feu arrière', ids: [id('FEU AR G')] }));
    expect(await ask(message)).toMatchObject({ type: 'answer', choice: { label: 'FEU AR G' } });
  });

  it('understands an Arabic message', async () => {
    const { ask } = setup(reading({
      part_label_fr: 'feu arrière', ids: [id('FEU AR D'), id('FEU AR G')],
      positions: { ...nowhere, side: { value: 'G', word: 'يسار' } },
    }));
    expect(await ask('فنار تالي يسار')).toMatchObject({ type: 'answer', choice: { label: 'FEU AR G' } });
  });

  it('asks when the code finds a part that the AI did not choose, without its accessories', async () => {
    const { ask } = setup(reading({ part_label_fr: 'radiateur', ids: [id('BOUCHON RADIATEUR')] }));
    const outcome = await ask('radiateur');
    expect(outcome?.type).toBe('ask');
    expect(labelsOf(outcome)).toEqual(['RADIATEUR']);
  });

  it('never shows a label unrelated to the part understood, whatever the confidence', async () => {
    const { ask } = setup(reading({ part_label_fr: 'turbo', ids: [id('CAPOT')], confidence: 1 }));
    expect(await ask('turbo')).toEqual({ type: 'absent', part: 'turbo' });
  });

  it('does not take the confidence of the AI for a proof', async () => {
    const at = (confidence: number) => setup(reading({ part_label_fr: 'capot', ids: [id('CAPOT')], confidence }));
    expect((await at(0.3).ask('kabbout'))?.type).toBe('answer');
    // Nothing links this word to the part: a certain AI is not enough.
    expect((await at(1).ask('chlaka'))?.type).toBe('ask');
  });

  it('asks when the AI does not know a word of the request', async () => {
    const { ask } = setup(reading({
      part_label_fr: 'capot', ids: [id('CAPOT')],
      words: [{ written: 'capot', arabic: '', french: 'capot' }, { written: 'chlaka', arabic: '', french: 'inconnu' }],
    }));
    const outcome = await ask('capot chlaka');
    expect(outcome).toMatchObject({ type: 'ask', understood: false });
    expect(labelsOf(outcome)).toEqual(['CAPOT']);
  });

  it('gives the AI the lexicon, and the entries found in the message', async () => {
    const { ask, completeJson } = setup();
    await ask('mreya');
    expect(completeJson.mock.calls[0][0]).toContain('LEXIQUE TUNISIEN');
    expect(completeJson.mock.calls[0][1]).toContain('mreya = rétroviseur');
  });

  it.each(['greeting', 'not_a_part'])('asks to rephrase instead of answering beside the point when a part is named in a "%s" message', async (kind) => {
    const { ask } = setup(reading({ kind }));
    expect(await ask('kabbout')).toEqual({ type: 'none' });
  });

  it('answers a plain question about the shop, even next to a word that sounds like a part', async () => {
    expect(await setup(reading({ kind: 'service' })).ask('kabbout')).toEqual({ type: 'text', kind: 'service' });
  });

  it.each(['service', 'diagnostic', 'other_brand', 'not_a_part'])('shows no part for a "%s" message', async (kind) => {
    const { ask } = setup(reading({ kind, part_label_fr: 'capot', ids: [id('CAPOT')] }));
    expect(await ask('message')).toEqual({ type: 'text', kind });
  });

  it('passes dictionary entries to the AI only when they lead to the vehicle list', async () => {
    const { ask, completeJson } = setup(reading(), { kapo: 'capot', nhar: 'jour' });
    await ask('elkapo nhar jennvu radiateur');
    expect(completeJson.mock.calls[0][1]).toContain('jennvu = jante');
    expect(completeJson.mock.calls[0][1]).not.toContain('radiateur =');
    expect(completeJson.mock.calls[0][1]).toContain('elkapo = capot');
    expect(completeJson.mock.calls[0][1]).not.toContain('jour');
  });

  describe('answer to a pending question', () => {
    const pending = { labels: ['RETROVISEUR D', 'RETROVISEUR G'], wantsPrice: true, wantsStock: false };

    it.each(['2', 'le 2', 'n°2', '٢'])('reads "%s" without the AI', async (message) => {
      const { ask, completeJson } = setup();
      expect(await ask(message, { pending })).toMatchObject({
        type: 'answer', choice: { label: 'RETROVISEUR G' }, wantsPrice: true,
      });
      expect(completeJson).not.toHaveBeenCalled();
    });

    it('reads "oui" to a single proposal without the AI', async () => {
      const { ask, completeJson } = setup();
      const single = { labels: ['CAPOT'], wantsPrice: false, wantsStock: false };
      expect(await ask('oui', { pending: single })).toMatchObject({ type: 'answer', choice: { label: 'CAPOT' } });
      expect(completeJson).not.toHaveBeenCalled();
    });

    it('reads a side ("lisar") even when the AI returns no number', async () => {
      const { ask } = setup(reading({ kind: 'follow_up' }));
      expect(await ask('lisar', { pending })).toMatchObject({
        type: 'answer', choice: { label: 'RETROVISEUR G' }, wantsPrice: true,
      });
    });

    it('does not take a number outside the question for an answer', async () => {
      const { ask, completeJson } = setup(reading({ kind: 'unclear' }));
      expect(await ask('7', { pending })).toEqual({ type: 'none' });
      expect(completeJson).toHaveBeenCalled();
    });

    it('accepts another request instead of an answer', async () => {
      const { ask } = setup(reading({ part_label_fr: 'capot', ids: [id('CAPOT')] }));
      expect(await ask('capot', { pending })).toMatchObject({ type: 'answer', choice: { label: 'CAPOT' }, wantsPrice: false });
    });
  });

  describe('a reply that designates one option', () => {
    const lamps = { labels: ['FEU AR D', 'FEU AR G', 'OPTIQUE D', 'OPTIQUE G'], wantsPrice: false, wantsStock: false };
    const jantes = { labels: ['JANTE ACIER', 'JANTE ALU'], wantsPrice: false, wantsStock: false };
    const label = (outcome: any) => outcome.choice?.label ?? outcome.choices.map((choice: any) => choice.label);

    it('answers a position misspelt by ear when the AI and the sound agree', async () => {
      const { ask } = setup(reading({
        kind: 'follow_up', ids: [id('FEU AR D')], positions: { axis: { value: 'AR', word: 'wrany' }, side: { value: 'D', word: 'limin' }, level: null },
        words: [{ written: 'wrany', arabic: '', french: 'arrière', role: 'position' }, { written: 'limin', arabic: '', french: 'droite', role: 'position' }],
      }));
      expect(label(await ask('wrany limin', { pending: lamps }))).toBe('FEU AR D');
    });

    it('answers a word of the label', async () => {
      const { ask } = setup(reading({ kind: 'follow_up', ids: [id('JANTE ALU')] }));
      expect(await ask('alu', { pending: jantes })).toMatchObject({ type: 'answer', choice: { label: 'JANTE ALU' } });
    });

    it('keeps the question when the AI chooses alone', async () => {
      const guess = reading({ kind: 'follow_up', ids: [id('JANTE ALU')], words: [{ written: 'zblak', arabic: '', french: 'aluminium', role: 'piece' }] });
      expect((await setup(guess).ask('zblak', { pending: jantes }))?.type).toBe('ask');
      const vague = reading({ kind: 'follow_up', part_label_fr: 'jante', ids: [id('JANTE ALU')] });
      expect((await setup(vague).ask('jante', { pending: jantes }))?.type).toBe('ask');
    });

    it('narrows the question when several options remain', async () => {
      const { ask } = setup(reading({ kind: 'follow_up' }));
      expect(label(await ask('teli', { pending: { ...lamps, labels: ['FEU AR D', 'FEU AR G', 'RETROVISEUR D'] } }))).toEqual(['FEU AR D', 'FEU AR G']);
    });

    it.each([
      ['1 w 2', ['JANTE ACIER', 'JANTE ALU'], jantes], ['les deux', ['JANTE ACIER', 'JANTE ALU'], jantes],
      ['zouz', ['JANTE ACIER', 'JANTE ALU'], jantes], ['ethenya', ['JANTE ALU'], jantes], ['el loula', ['JANTE ACIER'], jantes],
      ['limin w lisar', ['RETROVISEUR D', 'RETROVISEUR G'], { ...jantes, labels: ['RETROVISEUR D', 'RETROVISEUR G'] }],
    ])('reads "%s" without the AI', async (message, expected, pending) => {
      const { askAll, completeJson } = setup();
      const result = await askAll(message, { pending });
      expect(result?.requests.map(({ outcome }: any) => outcome.choice.label)).toEqual(expected);
      expect(result?.answered).toBe(true);
      expect(completeJson).not.toHaveBeenCalled();
    });

    it('keeps both halves of a double reply', async () => {
      const half = (text: string, ...labels: string[]) => ({ text, kind: 'follow_up', part_label_fr: null, positions: nowhere, ids: labels.map(id) });
      const { askAll } = setup(reading({ requests: [half('retro', 'RETROVISEUR D', 'RETROVISEUR G'), half('feu', 'FEU AR D', 'FEU AR G')] }));
      const result = await askAll('retro w feu', { pending: { ...lamps, labels: ['FEU AR D', 'FEU AR G', 'RETROVISEUR D', 'RETROVISEUR G'] } });
      expect(result?.requests.map(({ outcome }) => label(outcome))).toEqual([['RETROVISEUR D', 'RETROVISEUR G'], ['FEU AR D', 'FEU AR G']]);
    });

    it('takes an answer and a new request in the same message', async () => {
      const { askAll } = setup(reading({ part_label_fr: 'capot', ids: [id('CAPOT')] }));
      const result = await askAll('2, w zid capot', { pending: jantes });
      expect(result?.requests.map(({ outcome }: any) => outcome.choice.label)).toEqual(['JANTE ALU', 'CAPOT']);
    });

    it.each(['louta', '16', 'mouch hedhi'])('does not take "%s" for a yes to a single proposal', async (message) => {
      const { ask } = setup(reading({ kind: 'follow_up', ids: [id('SONDE LAMBDA')] }));
      const single = { labels: ['SONDE LAMBDA'], wantsPrice: false, wantsStock: false };
      expect((await ask(message, { pending: single }))?.type).toBe('ask');
    });

    it('takes "non" for a refusal', async () => {
      const { askAll, completeJson } = setup();
      expect(await askAll('non', { pending: jantes })).toMatchObject({ requests: [], declined: true });
      expect(completeJson).not.toHaveBeenCalled();
    });
  });

  describe('follow-up on the part just shown', () => {
    const lastShown = { label: 'RETROVISEUR G', reference: 'REF-G' };

    it('keeps the same article for "w b9adeh ?"', async () => {
      const { ask } = setup(reading({ kind: 'follow_up', wants_price: true }));
      expect(await ask('w b9adeh ?', { lastShown })).toMatchObject({
        type: 'answer', choice: { label: 'RETROVISEUR G' }, reference: 'REF-G', followUp: true, wantsPrice: true,
      });
    });

    it('moves to the other side when the customer names it', async () => {
      const { ask } = setup(reading({ kind: 'follow_up' }));
      expect(await ask('w limin ?', { lastShown })).toMatchObject({ type: 'answer', choice: { label: 'RETROVISEUR D' } });
    });
  });

  describe('several parts in one message', () => {
    const entry = (text: string, part: string, ...labels: string[]) =>
      ({ text, kind: 'part', part_label_fr: part, positions: nowhere, ids: labels.map(id) });
    const several = (words: Record<string, string>, ...requests: unknown[]) => reading({
      words: Object.entries(words).map(([written, french]) => ({ written, arabic: '', french, role: french === 'inconnu' ? 'inconnu' : 'piece' })), requests,
    });
    const summary = (result: any) => result.requests.map(({ outcome }: any) =>
      `${outcome.type}:${(outcome.choices ?? (outcome.choice ? [outcome.choice] : [])).map(({ label }: any) => label).join('|')}`);

    it('checks each request with its own words and position', async () => {
      const { askAll } = setup(several({}, entry('capot', 'capot', 'CAPOT'), entry('retro limin', 'rétroviseur', 'RETROVISEUR D'), entry('jante', 'jante', 'JANTE ACIER', 'JANTE ALU')));
      const result = await askAll('n7eb capot, retro limin w jante');
      expect(summary(result)).toEqual(['answer:CAPOT', 'answer:RETROVISEUR D', 'ask:JANTE ACIER|JANTE ALU']);
      expect(result).toMatchObject({ unknown: [], postponed: [], answered: false });
    });

    it('refuses a wrong number in one request without harm to the others', async () => {
      const { askAll } = setup(several({}, entry('capot', 'capot', 'CAPOT'), entry('radiateur', 'radiateur', 'BOUCHON RADIATEUR')));
      expect(summary(await askAll('capot w radiateur'))).toEqual(['answer:CAPOT', 'ask:RADIATEUR']);
    });

    it('asks when two parts are not separated: the second may be a complement', async () => {
      const { askAll } = setup(several({}, entry('capot', 'capot', 'CAPOT'), entry('radiateur', 'radiateur', 'RADIATEUR')));
      expect(summary(await askAll('capot radiateur'))).toEqual(['ask:CAPOT', 'ask:RADIATEUR']);
    });

    it('puts together a name that the AI cut in two', async () => {
      const { askAll } = setup(several({}, entry('bouchon', 'bouchon', 'BOUCHON RADIATEUR'), entry('radiateur', 'radiateur', 'RADIATEUR')));
      expect(summary(await askAll('bouchon radiateur'))).toEqual(['answer:BOUCHON RADIATEUR']);
    });

    it('reports an unknown word that stands apart, and still answers the rest', async () => {
      const { askAll } = setup(several({ zblak: 'inconnu' }, entry('capot', 'capot', 'CAPOT')));
      const result = await askAll('capot w zblak');
      expect(summary(result)).toEqual(['answer:CAPOT']);
      expect(result?.unknown).toEqual(['zblak']);
    });

    it('does not answer when the unknown word touches the part', async () => {
      const { askAll } = setup(several({ zblak: 'inconnu' }, entry('radiateur', 'radiateur', 'RADIATEUR')));
      const result = await askAll('zblak radiateur');
      expect(result?.requests[0]).toMatchObject({ outcome: { type: 'ask' }, unknown: ['zblak'] });
    });

    it('asks about a part that the AI understood but left out', async () => {
      const { askAll } = setup(several({ radyatour: 'radiateur' }, entry('capot', 'capot', 'CAPOT')));
      expect(summary(await askAll('capot w radyatour'))).toEqual(['answer:CAPOT', 'ask:RADIATEUR']);
    });

    it('gives the same part to a second position', async () => {
      const { askAll } = setup(several({}, entry('retro limin', 'rétroviseur', 'RETROVISEUR D'), entry('lisar', 'rétroviseur', 'RETROVISEUR G')));
      expect(summary(await askAll('retro limin w lisar'))).toEqual(['answer:RETROVISEUR D', 'answer:RETROVISEUR G']);
    });

    it('handles five requests and names the others', async () => {
      const { askAll } = setup(several({}, ...['capot', 'radiateur', 'jante', 'tambour', 'retro', 'sonde'].map((part) => entry(part, part))));
      const result = await askAll('capot, radiateur, jante, tambour, retro, sonde');
      expect(result?.requests).toHaveLength(5);
      expect(result?.postponed).toEqual(['sonde']);
    });
  });

  it('does not show again a part without position for "w louta ?"', async () => {
    const { ask } = setup(reading({ kind: 'follow_up' }));
    expect((await ask('w louta ?', { lastShown: { label: 'SONDE LAMBDA' } }))?.type).toBe('ask');
  });

  describe('small talk and unknown words', () => {
    const word = (written: string, french: string, role: string) => ({ written, arabic: '', french, role });
    const capot = (...words: unknown[]) => reading({ part_label_fr: 'capot', ids: [id('CAPOT')], words });

    it('ignores a word that the AI reads as small talk', async () => {
      const { ask } = setup(capot(word('n7adhrek', 'préviens', 'phrase')));
      expect((await ask('n7adhrek capot'))?.type).toBe('answer');
    });

    it('does not ignore it when it names an object or sounds like the catalog', async () => {
      expect((await setup(capot(word('chlaka', 'savate', 'piece'))).ask('chlaka capot'))?.type).toBe('ask');
      expect((await setup(capot(word('bouchoun', 'donne', 'phrase'))).ask('bouchoun capot'))?.type).toBe('ask');
      expect((await setup(capot(word('zblak', 'radiateur', 'phrase'))).ask('zblak capot'))?.type).toBe('ask');
    });

    it('recognises an everyday word with one letter missing', async () => {
      expect((await setup(capot(word('coufli', 'inconnu', 'inconnu'))).ask('coufli capot'))?.type).toBe('answer');
    });
  });

  describe('missing position', () => {
    it('asks for the position when the part is clear, even next to an unknown word', async () => {
      const sides = [id('RETROVISEUR D'), id('RETROVISEUR G')];
      expect(await setup(reading({ part_label_fr: 'rétroviseur', ids: sides })).ask('retro')).toMatchObject({ type: 'ask', understood: true, position: true });
      const result = await setup(reading({
        part_label_fr: 'rétroviseur', ids: sides, words: [{ written: 'zblak', arabic: '', french: 'inconnu', role: 'inconnu' }],
      })).askAll('zblak retro');
      expect(result?.requests[0]).toMatchObject({ unknown: ['zblak'], outcome: { type: 'ask', understood: true, position: true } });
    });

    it('does not call it a position when the parts differ', async () => {
      expect(await setup(reading({ part_label_fr: 'jante', ids: [id('JANTE ACIER'), id('JANTE ALU')] })).ask('jante')).toMatchObject({ understood: true, position: false });
    });

    it('asks before showing a part more specific than the request', async () => {
      expect((await setup(reading({ part_label_fr: 'tambour', ids: [id('TAMBOUR DE FRIEN')] }), {}, undefined, { 'TAMBOUR DE FRIEN': 'famille' }).ask('tambour'))?.type).toBe('ask');
      expect((await setup(reading({ part_label_fr: 'tambour de frein', ids: [id('TAMBOUR DE FRIEN')] })).ask('tambour'))?.type).toBe('answer');
    });
  });

  describe('second opinion', () => {
    const word = (written: string, french: string, role = 'piece') => ({ written, arabic: '', french, role });
    const read = (part: string, labels: string[], ...words: ReturnType<typeof word>[]) =>
      reading({ part_label_fr: part, ids: labels.map(id), words });
    const label = (outcome: any) => `${outcome.type}:${labelsOf(outcome).join('|')}`;

    it('is not asked when the first model leaves no doubt', async () => {
      const clear = setup(read('capot', ['CAPOT']), {}, read('radiateur', ['RADIATEUR']));
      expect(label(await clear.ask('capot'))).toBe('answer:CAPOT');
      expect(clear.reader).toHaveBeenCalledTimes(1);
    });

    it('is asked when only the position seems to be missing: the words may describe another part', async () => {
      const sides = read('rétroviseur', ['RETROVISEUR G', 'RETROVISEUR D']);
      const same = setup(sides, {}, sides);
      expect(await same.ask('retro')).toMatchObject({ type: 'ask', position: true });
      expect(same.reader).toHaveBeenCalledTimes(2);

      const more = JSON.stringify({ ...JSON.parse(sides), other_ids: [id('OPTIQUE G')] });
      const outcome = await setup(sides, {}, more).ask('retro');
      expect(outcome).toMatchObject({ type: 'ask', position: false });
      expect(labelsOf(outcome)).toEqual(['RETROVISEUR G', 'RETROVISEUR D', 'OPTIQUE G']);
    });

    it('asks the stronger model for the other parts that the words may describe', async () => {
      const { ask, completeJson } = setup(read('jante', []), {}, read('jante', []));
      await ask('jante');
      const [first, second] = completeJson.mock.calls;
      expect([first, second].map((call) => call[0].includes('other_ids'))).toEqual([false, true]);
      // The answer of the first model is not shown to the second one.
      expect(second[1]).toBe(first[1]);
    });

    it('solves what the first model did not choose, when the code proves it', async () => {
      const { ask, reader } = setup(read('radiateur', ['BOUCHON RADIATEUR']), {}, read('radiateur', ['RADIATEUR']));
      expect(label(await ask('radiateur'))).toBe('answer:RADIATEUR');
      expect(reader.mock.calls.map((call) => call[4].secondOpinion)).toEqual([false, true]);
    });

    it('goes through the same checks: a choice that the code cannot prove is a question', async () => {
      const { ask } = setup(read('', [], word('zblak', 'inconnu', 'inconnu')), {}, read('capot', ['CAPOT'], word('zblak', 'capot')));
      expect((await ask('zblak'))?.type).toBe('ask');
    });

    it('answers when both models choose the same part on their own, and says what was understood', async () => {
      const both = read('capot', ['CAPOT'], word('zblak', 'capot'));
      expect(await setup(both, {}, both).ask('zblak')).toMatchObject({ type: 'answer', choice: { label: 'CAPOT' }, understoodByAi: true });
      expect((await setup(read('capot', ['CAPOT'])).ask('capot') as any).understoodByAi).toBeUndefined();
    });

    it.each([
      ['they choose different parts', read('capot', ['CAPOT'], word('zblak', 'capot')), read('radiateur', ['RADIATEUR'], word('zblak', 'radiateur')), 'ask:RADIATEUR|CAPOT'],
      ['one of them sees two parts', read('capot', ['CAPOT'], word('zblak', 'capot')), read('capot', ['CAPOT', 'RADIATEUR'], word('zblak', 'capot')), 'ask:CAPOT|RADIATEUR'],
      ['the first one does not know the word', read('', [], word('zblak', 'inconnu', 'inconnu')), read('capot', ['CAPOT'], word('zblak', 'capot')), 'ask:CAPOT'],
      ['the part exists on two sides', read('phare', ['OPTIQUE G'], word('zblak', 'phare')), read('phare', ['OPTIQUE G'], word('zblak', 'phare')), 'ask:OPTIQUE G|OPTIQUE D'],
    ])('asks when %s', async (_case, first, second, expected) => {
      expect(label(await setup(first, {}, second).ask('zblak'))).toBe(expected);
    });

    it('offers nothing when no reading is credible: "1" or "oui" would give a part that nobody asked for', async () => {
      const guess = (text: string) => JSON.stringify({ ...JSON.parse(text), confidence: 0.6 });
      const first = guess(read('tambour', ['TAMBOUR DE FRIEN'], word('zblak', 'tambour')));
      // Two hesitant models, two different guesses.
      expect(await setup(first, {}, guess(read('capot', ['CAPOT'], word('zblak', 'capot'))), { CAPOT: 'autre' }).ask('zblak')).toEqual({ type: 'none' });
      // The stronger one recognises no part of the list.
      expect(await setup(first, {}, read('turbo', [], word('zblak', 'turbo'))).ask('zblak')).toEqual({ type: 'none' });
    });

    it('never offers a part that both models left out, however close the words are', async () => {
      const none = read('bouchon de capot', []);
      expect(await setup(none, {}, none).ask('bouchon capot')).toEqual({ type: 'absent', part: 'bouchon de capot' });
    });

    describe('absence', () => {
      const absent = (first: string, second: string, check: string | Error, message = 'turbo', links: Record<string, string> = {}) => {
        return setup(first, {}, second, links, check).ask(message);
      };
      const turbo = read('turbo', [], word('turbo', 'turbo'));

      it('is announced when both models read the same part and nobody finds it', async () => {
        expect(await absent(turbo, read('turbocompresseur', [], word('turbo', 'turbocompresseur')), '{"same_part":true,"ids":[]}')).toEqual({ type: 'absent', part: 'turbocompresseur' });
      });
      it('is announced when the first model gives up its own choice, or when two names mean the same part', async () => {
        const none = '{"same_part":true,"ids":[]}';
        expect(await absent(read('turbo', ['CAPOT'], word('turbo', 'turbo')), turbo, none)).toEqual({ type: 'absent', part: 'turbo' });
        expect(await absent(turbo, read('compresseur suralimentation', [], word('turbo', 'compresseur suralimentation')), none)).toMatchObject({ type: 'absent' });
      });
      it('is announced when the first model hesitates, but not when the stronger one does', async () => {
        const unsure = (text: string) => JSON.stringify({ ...JSON.parse(text), confidence: 0.4 });
        expect(await absent(unsure(turbo), turbo, '{"same_part":true,"ids":[]}')).toEqual({ type: 'absent', part: 'turbo' });
        expect((await absent(turbo, unsure(turbo), '{"same_part":true,"ids":[]}'))?.type).toBe('none');
      });
      it.each([
        ['the models read two parts', turbo, read('radio', [], word('turbo', 'radio')), '{"same_part":false,"ids":[]}', 'none'],
        ['the last check fails', turbo, turbo, new Error('timeout'), 'unverified'],
        ['the last check finds it under another name', turbo, turbo, `{"same_part":true,"ids":[${id('CAPOT')}]}`, 'ask'],
        ['a set is asked for', read('turbo complet', [], word('turbo', 'turbo complet')), read('turbo complet', [], word('turbo', 'turbo complet')), '{"same_part":true,"ids":[]}', 'none'],
        ['the first model chose a part, and finds it again', read('turbo', ['CAPOT'], word('turbo', 'turbo')), turbo, `{"same_part":true,"ids":[${id('CAPOT')}]}`, 'ask'],
      ])('is not announced when %s', async (_case, first, second, check, type) => {
        expect((await absent(first, second, check))?.type).toBe(type);
      });
      it('does not propose the accessory of a missing part, unless it is asked for', async () => {
        const lid = read('rétroviseur', ['CACHE RETROVISEUR G'], word('retro', 'rétroviseur'));
        expect(labelsOf(await setup(lid, {}, lid).ask('retro'))).toEqual(['RETROVISEUR D', 'RETROVISEUR G']);
        const cover = read('cache rétroviseur', ['CACHE RETROVISEUR G'], word('cache retro', 'cache rétroviseur'));
        expect(labelsOf(await setup(cover, {}, cover).ask('cache retro'))).toEqual(['CACHE RETROVISEUR G']);
      });
    });

    it('answers a plain question that only sounds like a part', async () => {
      const service = reading({ kind: 'service', words: [word('kabbout', 'commander', 'phrase')] });
      expect(await setup(service, {}, service).ask('kabbout')).toEqual({ type: 'text', kind: 'service' });
    });

    it('accepts their agreement on a word that changes nothing to the choice', async () => {
      const both = read('capot de moteur', ['CAPOT'], word('zblak', 'moteur'));
      expect(label(await setup(both, {}, both).ask('capot zblak'))).toBe('answer:CAPOT');
      const alone = read('capot de moteur', [], word('zblak', 'moteur'));
      expect((await setup(alone, {}, both).ask('capot zblak'))?.type).toBe('ask');
    });

    it('keeps the question of the first model when the second one does not answer', async () => {
      const { ask, service } = setup(read('radiateur', ['BOUCHON RADIATEUR']), {}, new Error('timeout'));
      expect((await ask('radiateur'))?.type).toBe('ask');
      expect((service as any).consecutiveFailures).toBe(0);
    });

    it('proposes the part seen by the stronger model, even under another name', async () => {
      const { ask } = setup(read('phare', []), {}, read('verre du feu', ['OPTIQUE G'], word('zblak', 'verre')));
      expect(labelsOf(await ask('zblak'))).toContain('OPTIQUE G');
    });
  });

  it('asks when the rear part is requested and the label carries no position', async () => {
    const { ask } = setup(reading({ part_label_fr: 'capot', ids: [id('CAPOT')] }));
    expect((await ask('capot teli'))?.type).toBe('ask');
    expect((await ask('capot 9oddem'))?.type).toBe('answer');
  });

  it('does not read what the customer refuses', async () => {
    const { ask } = setup(reading({ part_label_fr: 'cache de rétroviseur', ids: [id('CACHE RETROVISEUR G')] }));
    expect(await ask('cache retro, mouch capot')).toMatchObject({ type: 'answer', choice: { label: 'CACHE RETROVISEUR G' } });
    // Nothing else is asked: the refused part must not come back in a question.
    expect(await setup(reading({ part_label_fr: 'capot', ids: [id('CAPOT')] })).ask('mouch capot')).toEqual({ type: 'none' });
  });

  describe('AI unavailable', () => {
    it.each([['network error', new Error('timeout')], ['unreadable answer', 'not json'], ['not an object', '[1]']])(
      'shows nothing and says that it is unavailable: %s', async (_name, answer) => {
        expect(await setup(answer as any).askAll('capot')).toMatchObject({ requests: [], unavailable: true });
      });

    it('stops calling the AI for a minute after three failures', async () => {
      jest.useFakeTimers();
      const { askAll, completeJson } = setup(new Error('down'));
      // Each message is read twice before giving up.
      for (let turn = 0; turn < 5; turn++) expect(await askAll('capot')).toMatchObject({ requests: [], unavailable: true });
      expect(completeJson).toHaveBeenCalledTimes(3);
      jest.advanceTimersByTime(60_001);
      await askAll('capot');
      expect(completeJson).toHaveBeenCalledTimes(5);
    });
  });
});

describe('an article of some types only, refused by the last control', () => {
  const withArticle = (label: string) => {
    const chat = setup(reading({ part_label_fr: 'zorglub avant', ids: [LABELS.length + 1] }), {}, undefined, { [label]: 'autre' }, JSON.stringify({ same_part: true, ids: [LABELS.length + 1] }));
    chat.listCompatibleLabels.mockResolvedValue([...catalog, { label, partIds: [LABELS.length + 1], positions: extractRequestedPositions(label), onlyTypes: ['T1'] }] as any);
    return chat.ask('zorglub');
  };

  it('is not quoted when its French name has no word of the request', async () => {
    expect(await withArticle('BIDULE')).toMatchObject({ type: 'absent' });
  });

  it('stays a question when both names share a word', async () => {
    expect(labelsOf(await withArticle('PETIT ZORG'))).toEqual(['PETIT ZORG']);
  });
});
