import { describe, expect, it } from '@jest/globals';
import { extractRequestedPositions } from '../chat/part-constraints';
import type { PositionRequest } from '../chat/part-constraints';
import { agreedChoice, credibleChoices } from './part-agreement';
import type { Opinion } from './part-agreement';
import type { UsefulWord } from './part-review';

const NOWHERE: PositionRequest = { axes: [], sides: [], levels: [] };
const catalog = [
  'AMORTISSEUR MALLE D', 'AMORTISSEUR MALLE G', 'BOOSTER DE FREIN', 'CACHE', 'CACHE BATTERIE', 'CACHE LAMPE', 'CACHE SOUPAPE', 'CACHE VOLANT',
  'DISQUE EMBRAYAGE', 'MALLE AR', 'PARE BRISE', 'PLATEAU EMBRAYAGE', 'RELAIS', 'VITRE AV D', 'VITRE AV G', 'VOLANT',
].map((label, index) => ({ label, partIds: [index + 1], positions: extractRequestedPositions(label) }));
const labels = (...names: string[]) => names.map((name) => catalog.find(({ label }) => label === name)!);

/** "written: meaning" ; "?" after the meaning: the code cannot check it. */
const opinion = (name: string, chosen: string[], words: Record<string, string>, over: Partial<Opinion> = {}): Opinion => ({
  name, chosen: labels(...chosen), others: [], confidence: 0.9,
  useful: Object.entries(words).map(([written, meaning]): UsefulWord => ({
    written, meaning: meaning.replace('?', ''), proof: meaning === '' ? 'unknown' : meaning.endsWith('?') ? 'doubt' : 'sure',
  })),
  ...over,
});
const agreed = (first: Opinion, second = first, positions = NOWHERE) => agreedChoice(first, second, positions, catalog)?.label ?? null;
const offered = (first: Opinion | undefined, second: Opinion, over: { positions?: PositionRequest; found?: string[]; set?: boolean } = {}) =>
  credibleChoices(first, second, over.positions ?? NOWHERE, catalog, labels(...(over.found ?? [])), over.set).map(({ label }) => label);

describe('agreedChoice', () => {
  it('accepts another name than the one of the catalog', () => {
    expect(agreed(opinion('servofrein', ['BOOSTER DE FREIN'], { servo: 'servo', frein: 'frein' }))).toBe('BOOSTER DE FREIN');
    expect(agreed(opinion('vérin de coffre', ['AMORTISSEUR MALLE G'], { verin: 'vérin', malle: 'coffre' }), undefined, { ...NOWHERE, sides: ['G'] })).toBe('AMORTISSEUR MALLE G');
  });

  it('accepts a word that only the AI understands', () => {
    expect(agreed(opinion('volant', ['VOLANT'], { zblak: 'volant?' }))).toBe('VOLANT');
  });

  it('refuses a label that says less than the customer', () => {
    expect(agreed(opinion('relais de démarreur', ['RELAIS'], { relais: 'relais', demarreur: 'démarreur' }))).toBeNull();
  });

  describe('a word that only says where the part works', () => {
    const list = (...names: string[]) => names.map((label, index) => ({ label, partIds: [index + 1], positions: extractRequestedPositions(label) }));
    const both = (name: string, choice: string, words: Record<string, string>, others: string[] = []) => {
      const entries = list(choice, ...others);
      const view: Opinion = { ...opinion(name, [], words), chosen: [entries[0]] };
      return agreedChoice(view, view, entries[0].positions, entries)?.label ?? null;
    };

    it.each([
      ['thermostat de moteur', 'THERMOSTAT', { thermo: 'thermostat', motour: 'moteur' }, ['RADIATEUR']],
      ['biellette de suspension', 'BIELLETTE AV G', { biellette: 'biellette', suspension: 'suspension' }, []],
      ['rampe de carburant', 'RAMPE', { rampe: 'rampe', essence: 'essence' }, []],
      ['bouchon de remplissage huile', 'BOUCHON REMPLISSAGE', { bouchon: 'bouchon', remplissage: 'remplissage', zit: 'huile' }, ['BOUCHON RADIATEUR']],
      ['porte de hayon', 'MALLE AR', { beb: 'porte', hayon: 'hayon' }, ['PORTE AV G', 'JOINT PORTE MALLE']],
    ])('does not block "%s"', (name, choice, words, others) => {
      expect(both(name, choice, words, others)).toBe(choice);
    });

    it.each([
      ['another part of the list carries it', 'support de moteur', 'SUPPORT', { support: 'support', moteur: 'moteur' }, ['SUPPORT MOTEUR D']],
      ['the bare name has many kinds', 'joint de porte', 'JOINT', { joint: 'joint', porte: 'porte' }, ['JOINT CULASSE']],
      ['an oil part is another part', "radiateur d'huile", 'RADIATEUR', { radiateur: 'radiateur', huile: 'huile' }, []],
      ['the flywheel is not the steering wheel', 'volant de moteur', 'VOLANT', { volant: 'volant', moteur: 'moteur' }, []],
      ['the name is vague', 'relais de carburant', 'RELAIS', { relais: 'relais', essence: 'essence' }, []],
      ['only a vague name is common to both', 'relais de carburant', 'RELAIS CLIM', { relais: 'relais', essence: 'essence' }, []],
      ['the word is not a detail', 'support de batterie', 'SUPPORT', { support: 'support', batterie: 'batterie' }, []],
    ])('still asks when %s', (_reason, name, choice, words, others) => {
      expect(both(name, choice, words, others)).toBeNull();
    });
  });

  it('refuses a bare name shared by many parts', () => {
    expect(agreed(opinion('cache', ['CACHE'], { cache: 'cache' }))).toBeNull();
  });

  it('refuses when the catalog has a part with the very words of the customer', () => {
    expect(agreed(opinion('cache de volant', ['VOLANT'], { cache: 'cache', volant: 'volant' }))).toBeNull();
  });

  it('refuses an unknown word, a missing position, a position that the label lacks, and a hesitant second model', () => {
    const volant = opinion('volant', ['VOLANT'], { zblak: 'volant?' });
    expect(agreed(volant, opinion('volant', ['VOLANT'], { zblak: '' }))).toBeNull();
    expect(agreed(opinion('vitre', ['VITRE AV G'], { bellar: 'vitre' }))).toBeNull();
    expect(agreed(volant, volant, { ...NOWHERE, axes: ['AR'] })).toBeNull();
    expect(agreed(volant, { ...volant, confidence: 0.6 })).toBeNull();
  });

  it('refuses when one model sees another part behind the same words', () => {
    const volant = opinion('volant', ['VOLANT'], { zblak: 'volant?' });
    expect(agreed(volant, { ...volant, others: labels('RELAIS') })).toBeNull();
  });
});

describe('credibleChoices', () => {
  it('offers both parts when two confident models disagree', () => {
    expect(offered(opinion('volant', ['VOLANT'], { zblak: 'volant?' }), opinion('relais', ['RELAIS'], { zblak: 'relais?' }))).toEqual(['RELAIS', 'VOLANT']);
  });

  it('adds the other part that a description may mean', () => {
    const glass = opinion('vitre', ['VITRE AV D', 'VITRE AV G'], { bellar: 'vitre' });
    expect(offered(glass, { ...glass, others: labels('PARE BRISE') }, { positions: { ...NOWHERE, axes: ['AV'] } })).toEqual(['VITRE AV D', 'VITRE AV G', 'PARE BRISE']);
  });

  it('drops a part at another position than the requested one', () => {
    const boot = opinion('coffre', ['MALLE AR', 'PARE BRISE'], { malle: 'coffre' });
    expect(offered(boot, boot, { positions: { ...NOWHERE, axes: ['AV'] } })).toEqual(['PARE BRISE']);
  });

  it('shows both sides when a model picked one at random', () => {
    const strut = opinion('vérin de coffre', ['AMORTISSEUR MALLE G'], { verin: 'vérin', malle: 'coffre' });
    expect(offered(strut, strut)).toEqual(['AMORTISSEUR MALLE G', 'AMORTISSEUR MALLE D']);
  });

  it('offers nothing when the models guess, or when the stronger one rejects the choice of the first', () => {
    const guess = opinion('volant', ['VOLANT'], { zblak: 'volant?' }, { confidence: 0.6 });
    expect(offered(guess, { ...guess, chosen: labels('RELAIS') })).toEqual([]);
    expect(offered(opinion('volant', ['VOLANT'], { zblak: 'volant?' }), opinion('turbo', [], { zblak: 'turbo?' }))).toEqual([]);
  });

  it('believes a hesitant model when the code recognises every word', () => {
    const strut = opinion('vérin de coffre', ['AMORTISSEUR MALLE G'], { verin: 'vérin', malle: 'coffre' }, { confidence: 0.6 });
    expect(offered(opinion('vérin de coffre', [], { verin: 'vérin', malle: 'coffre' }), strut, { positions: { ...NOWHERE, sides: ['G'] } })).toEqual(['AMORTISSEUR MALLE G']);
  });

  it('keeps a label found by the code only when it carries the whole request and is the part itself', () => {
    const none = (name: string, words: Record<string, string>) => opinion(name, [], words);
    expect(offered(undefined, none('volant', { volant: 'volant' }), { found: ['VOLANT', 'CACHE VOLANT'] })).toEqual(['VOLANT']);
    expect(offered(undefined, none('cache de moteur', { cache: 'cache', motour: 'moteur' }), { found: ['CACHE'] })).toEqual([]);
  });

  it('offers the pieces of a set', () => {
    const kit = opinion("kit d'embrayage", [], { kit: 'kit', embrayage: 'embrayage' });
    expect(offered(kit, kit, { found: ['DISQUE EMBRAYAGE', 'PLATEAU EMBRAYAGE'], set: true })).toEqual(['DISQUE EMBRAYAGE', 'PLATEAU EMBRAYAGE']);
    expect(offered(kit, kit, { found: ['DISQUE EMBRAYAGE'] })).toEqual([]);
  });

  it('follows a model alone only on a label that takes up a word of the request', () => {
    expect(offered(undefined, opinion('turbo', ['VOLANT'], { turbo: 'turbo' }))).toEqual([]);
  });
});
