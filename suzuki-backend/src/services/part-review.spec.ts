import { describe, expect, it } from '@jest/globals';
import { extractRequestedPositions } from '../chat/part-constraints';
import { decidePart, mergeSpellings, sameWord, withAllSpellings } from './part-decision';
import { FILLER_WORDS, PART_LEXICON } from '../constants/tunisian-car-lexicon';
import { lexiconHints, namedOptions, reviewReading, withFrontSeat, writtenPositions } from './part-review';
import { soundsLike } from './phonetics';

const entry = (label: string, index = 0) => ({ label, partIds: [index], positions: extractRequestedPositions(label) });
const list = (...labels: string[]) => labels.map(entry);
const names = (choices: readonly { label: string }[]) => choices.map(({ label }) => label);
const nowhere = { axes: [], sides: [], levels: [] };

describe('one name written in several ways', () => {
  it.each([
    ['PARE CHOC AR', 'PARE-CHOCS AR'], ['POIGNE DE PORTE AV D', 'POIGNEE DE PORTE AV D'], ['SERRURE DE MALE AR', 'SERRURE MALLE AR'],
    ['CAPTEUR TEMPERATURE', 'CAPTEUR TEMPÉRATURE'], ['AGRAFE', 'AGRAFFES'], ['METTRE CYLINDRE', 'MAITRE CYLINDRE'],
  ])('joins %s and %s', (a, b) => {
    const [first, second] = [entry(a, 1), entry(b, 2)];
    expect(mergeSpellings([first, second])).toHaveLength(1);
    expect(withAllSpellings(second, [first, second]).partIds).toEqual([2, 1]);
  });

  it.each([
    ['PARE CHOC AR', 'PARE-CHOCS AV'], ['OPTIQUE G', 'OPTIQUE D'], ['BOUTON', 'BOULON'], ['CALLE CAPOT', 'CABLE CAPOT'],
    ['CHARNIERE AV D H', 'CHARNIERE AV D B'], ['POIGNEE PORTE AV D', 'POIGNEE EXT PORTE AV D'], ['ADHESIF AR PORTE AV D', 'ADHESIF PORTE AR AV D'],
    ['BOUCHON DE VIDANGE', 'BOUCHON DE VIDANGE BV'],
  ])('keeps %s and %s apart', (a, b) => {
    expect(mergeSpellings([entry(a, 1), entry(b, 2)])).toHaveLength(2);
  });
});

describe('driver and passenger seats', () => {
  it.each([
    ['chauffeur', 'G'], ['السايق', 'G'], ['السائق', 'G'], ['passager', 'D'],
  ])('"%s" is the front seat, side %s', (word, side) => {
    const doors = list('PORTE AV G', 'PORTE AR G', 'PORTE AV D', 'PORTE AR D');
    expect(withFrontSeat(word, writtenPositions(word), doors)).toEqual({ axes: ['AV'], sides: [side], levels: [] });
    // The customer said "rear", or the part exists behind only.
    expect(withFrontSeat(word, { ...nowhere, axes: ['AR'] }, doors).axes).toEqual(['AR']);
    // Only the rear doors exist: the front one is still the one asked for.
    expect(withFrontSeat(word, writtenPositions(word), list('PORTE AR G', 'PORTE AR D')).axes).toEqual(['AV']);
    expect(withFrontSeat(word, writtenPositions(word), list('RETROVISEUR G', 'RETROVISEUR D')).axes).toEqual([]);
  });
});

describe('reviewReading', () => {
  const read = (pairs: Record<string, string>) => Object.entries(pairs).map(([written, french]) => ({ written, french }));
  /** The AI is wrong on purpose about the numbers: the first label of the catalog. */
  const review = (message: string, words: Record<string, string>, catalog: string[], partName = Object.values(words).join(' ')) => {
    const all = list(...catalog);
    const { chosen, certain, useful } = reviewReading({
      message, words: read(words), partName, chosen: all.slice(0, 1), positions: writtenPositions(message), catalog: all,
    });
    return { labels: names(chosen), certain, useful };
  };

  it.each([
    ['kourroi mta3 bomba', { kourroi: 'courroie', bomba: 'pompe' }, ['POMPE A EAU', 'COURROIE POMPE A EAU'], ['COURROIE POMPE A EAU']],
    ['ghtaya radyatour', { ghtaya: 'bouchon', radyatour: 'radiateur' }, ['RADIATEUR', 'BOUCHON RADIATEUR'], ['BOUCHON RADIATEUR']],
    ['vitra', { vitra: 'vitre' }, ['BAGUETTE DE VITRE', 'VITRE'], ['VITRE']],
    ['cache retro', { cache: 'cache', retro: 'rétroviseur' }, ['RETROVISEUR', 'CACHE RETROVISEUR'], ['CACHE RETROVISEUR']],
  ])('"%s": the label must be the part itself', (message, words, catalog, expected) => {
    expect(review(message, words, catalog)).toMatchObject({ labels: expected, certain: true });
  });

  it('is not certain when the AI forgets a word that means something', () => {
    const result = review('ghtaya radyatour', { radyatour: 'radiateur' }, ['RADIATEUR', 'BOUCHON RADIATEUR']);
    expect(result.certain).toBe(false);
    expect(result.labels).toContain('BOUCHON RADIATEUR');
  });

  it('is not certain when the AI takes a word of the lexicon for something else', () => {
    const result = review('far', { far: 'barre stabilisatrice' }, ['BARRE STABILISATRICE', 'OPTIQUE G']);
    expect(result.certain).toBe(false);
    expect(result.labels).toContain('OPTIQUE G');
  });

  it('is not certain when nothing but the AI explains a word', () => {
    expect(review('chlaka', { chlaka: 'malle' }, ['MALLE'])).toMatchObject({ labels: ['MALLE'], certain: false });
  });

  it('does not believe that a word sounding like the catalog means nothing', () => {
    expect(review('coffra brissure', { coffra: 'coffre', brissure: 'cassé' }, ['MALLE', 'BRISURE MALLE']).certain).toBe(false);
  });

  it('is not certain when no label carries every word', () => {
    expect(review('courroie alternateur', { courroie: 'courroie', alternateur: 'alternateur' }, ['ALTERNATEUR', 'COURROIE CLIMATISEUR']))
      .toMatchObject({ labels: ['COURROIE CLIMATISEUR'], certain: false });
  });

  it('is not certain when only an accessory exists', () => {
    expect(review('batterie', { batterie: 'batterie' }, ['CABLE BATTERIE'])).toMatchObject({ labels: ['CABLE BATTERIE'], certain: false });
  });

  it('ignores politeness, price words and negations', () => {
    const result = review('ya khouya capot 9adeh ma yetsakarch', { capot: 'capot' }, ['CAPOT']);
    expect(result.certain).toBe(true);
    expect(result.useful.map(({ written }) => written)).toEqual(['capot']);
  });

  it('takes "miroir" for the whole mirror, not for its glass', () => {
    expect(review('miroir', { miroir: 'miroir' }, ['MIROIRE G', 'RETROVISEUR G']).labels).toEqual(['RETROVISEUR G']);
  });

  // The requested position then sets the third brake light aside (part-decision).
  it.each([
    ['dhaw 9oddem', ['OPTIQUE G']], ['dhaw teli', ['FEU AR G', '3EME FEU STOP']], ['stop lisar', ['FEU AR G', '3EME FEU STOP']],
  ])('"%s" is the right kind of light', (message, expected) => {
    const word = message.split(' ')[0];
    expect(review(message, { [word]: 'feu' }, ['OPTIQUE G', 'FEU AR G', '3EME FEU STOP']).labels).toEqual(expected);
  });

  it('keeps the third brake light possible when "stop" has no side', () => {
    expect(review('stop', { stop: 'feu stop' }, ['FEU AR G', '3EME FEU STOP']).labels).toEqual(['FEU AR G', '3EME FEU STOP']);
  });

  it('takes the driver side for a front one', () => {
    const catalog = list('PORTE AV G', 'PORTE AR G');
    const { positions } = reviewReading({
      message: 'beb chauffeur', words: read({ beb: 'porte' }), partName: 'porte', chosen: [], positions: writtenPositions('beb chauffeur'), catalog,
    });
    expect(positions).toMatchObject({ axes: ['AV'], sides: ['G'] });
  });

  it('accepts misspelt, joined and set labels', () => {
    expect(review('tambour frein', { tambour: 'tambour', frein: 'frein' }, ['TAMBOUR DE FRIEN']).certain).toBe(true);
    expect(review('capuchon pare choc', { capuchon: 'capuchon', 'pare choc': 'pare-chocs' }, ['CAPUCHON PARECHOCS AV'], 'capuchon de pare-chocs'))
      .toMatchObject({ labels: ['CAPUCHON PARECHOCS AV'], certain: true });
    expect(review('plaket', { plaket: 'plaquettes de frein' }, ['JEU DE PLAQUETTES DE FREIN']).certain).toBe(true);
  });

  it('does not take an anagram for the same word', () => {
    expect(review('frein', { frein: 'frein' }, ['ETRIER DE FREIN AV G', 'REINF, REAR FLOOR UNDER']))
      .toMatchObject({ labels: ['ETRIER DE FREIN AV G'], certain: false });
  });

  it('takes the bare name first, unless it covers many kinds of parts', () => {
    expect(review('radiateur', { radiateur: 'radiateur' }, ['RADIATEUR', 'RADIATEUR CHAUFFAGE']).labels).toEqual(['RADIATEUR']);
    const joints = ['JOINT', 'JOINT CAPOT', 'JOINT DE PORTE', 'JOINT DE VITRE', 'JOINT MALLE'];
    expect(review('joint', { joint: 'joint' }, joints).labels).toEqual(joints);
  });

  it('keeps the positioned variants when a position is requested', () => {
    expect(review('rotule limin', { rotule: 'rotule' }, ['ROTULE', 'ROTULE D']).labels).toEqual(['ROTULE', 'ROTULE D']);
  });
});

describe('lexicon', () => {
  it('has no word that is both a part and a filler', () => {
    const parts = new Set(PART_LEXICON.flatMap(({ words }) => words));
    expect(FILLER_WORDS.filter((word) => parts.has(word))).toEqual([]);
  });

  it('hints only words that need a translation', () => {
    expect(lexiconHints('n7eb mreya capot')).toEqual(['mreya = rétroviseur']);
  });
});

describe('sameWord', () => {
  it.each([['retroviseur', 'retrovisseur'], ['frien', 'frein'], ['soufflet', 'souflet'], ['troisieme', 'troisiemes'], ['serrure', 'serrura']])(
    '%s = %s', (a, b) => expect(sameWord(a, b)).toBe(true));

  it.each([['bouton', 'boulon'], ['malle', 'calle']])(
    '%s is not %s: another consonant is another word', (a, b) => expect(sameWord(a, b)).toBe(false));
});

describe('names of the catalog', () => {
  const labels = (message: string, words: Record<string, string>, catalog: string[], partName = Object.values(words).join(' ')) => {
    const all = list(...catalog);
    return names(reviewReading({
      message, words: Object.entries(words).map(([written, french]) => ({ written, french })), partName, chosen: [],
      positions: writtenPositions(message), catalog: all,
    }).chosen);
  };

  it.each([
    ['pompe huile moteur', ['POMPE A HUILE', 'POMPE A EAU'], true],
    ['feu rouge', ['FEU AR G'], true],
    ['relais clim', ['RELAIS'], false],
    ['capteur temperature exterieure', ['CAPTEUR TEMPERATURE', 'CAPTEUR ABS'], false],
  ])('"%s": a word that no label carries is set aside only when it cannot be another part', (message, catalog, certain) => {
    const words = message.split(' ').map((word) => ({ written: word, french: word }));
    const read = (witness?: typeof words) => reviewReading({
      message, words, partName: message, chosen: [], positions: nowhere, catalog: list(...catalog), witness,
    });
    expect(read(words)).toMatchObject({ certain, ...(certain ? { agreement: true } : {}) });
    expect(read().certain).toBe(false);
  });

  it('does not take the mechanism of a door for the door, but does for a window lift', () => {
    expect(labels('beb', { beb: 'porte' }, ['PORTE AV G', 'MECANISME PORTE AV G'])).toEqual(['PORTE AV G']);
    expect(labels('leve vitre', { leve: 'lève-vitre', vitre: 'lève-vitre' }, ['MECANISME LEVE-VITRE', 'VITRE AV G'])).toEqual(['MECANISME LEVE-VITRE']);
  });

  it('reads the ranks and the abbreviations of the catalog', () => {
    expect(labels('troisieme feu stop', { troisieme: 'troisième', feu: 'feu', stop: 'stop' }, ['FEU AR D', '3EME FEU STOP'])).toEqual(['3EME FEU STOP']);
    expect(labels('poignee interieure', { poignee: 'poignée', interieure: 'intérieure' }, ['POIGNEE EXT', 'POIGNEE INT'])).toEqual(['POIGNEE INT']);
  });
});

describe('soundsLike', () => {
  it.each([
    ['radyatour', 'radiateur'], ['batriyet', 'batterie'], ['zamortisseur', 'amortisseur'], ['avon', 'avant'], ['aryer', 'arrière'], ['o', 'eau'], ['امورتيسور', 'amortisseur'],
  ])('%s = %s', (written, french) => expect(soundsLike(written, french)).toBe(true));

  it.each([
    ['far', 'barre'], ['durite', 'droite'], ['balet', 'bras'], ['kabbout', 'câble'], ['amorto', 'rétroviseur'], ['volant', 'vilebrequin'],
  ])('%s is not %s', (written, french) => expect(soundsLike(written, french)).toBe(false));
});

describe('writtenPositions', () => {
  it.each([
    ['retro lisar', { ...nowhere, sides: ['G'] }],
    ['9oddem ymin', { ...nowhere, axes: ['AV'], sides: ['D'] }],
    ['تالي يسار', { ...nowhere, axes: ['AR'], sides: ['G'] }],
    ['yssar', { ...nowhere, sides: ['G'] }],
    ['louta', { ...nowhere, levels: ['INF'] }],
    ['capot celerio', nowhere],
    ['durite radiateur', nowhere],
    ['خلفي أيمن', { ...nowhere, axes: ['AR'], sides: ['D'] }],
  ])('reads "%s"', (message, expected) => {
    expect(writtenPositions(message)).toEqual(expected);
  });
});

describe('decidePart', () => {
  it('never keeps a label of the opposite position', () => {
    const catalog = list('RETROVISEUR G', 'RETROVISEUR D');
    const decision = decidePart({ chosen: catalog, catalog, positions: { ...nowhere, sides: ['D'] }, confidence: 0.9 });
    expect(decision).toMatchObject({ action: 'answer', choice: { label: 'RETROVISEUR D' } });
  });

  it('finds nothing when only the opposite position exists', () => {
    const catalog = list('MOYEU AR');
    expect(decidePart({ chosen: catalog, catalog, positions: { ...nowhere, axes: ['AV'] }, confidence: 0.9 }).action).toBe('none');
  });

  it('merges two spellings of a label and limits a question to five', () => {
    const spellings = [entry('POIGNE DE PORTE AV G', 1), entry('POIGNEE DE PORTE AV G', 2)];
    expect(decidePart({ chosen: spellings, catalog: spellings, positions: nowhere, confidence: 0.9 }))
      .toMatchObject({ action: 'answer', choice: { partIds: [1, 2] } });
    const many = list('JOINT A', 'JOINT CAPOT', 'JOINT MALLE', 'JOINT VITRE', 'JOINT PORTE', 'JOINT CULASSE');
    const decision = decidePart({ chosen: many, catalog: many, positions: nowhere, confidence: 0.9 });
    expect(decision.action === 'ask' && decision.choices).toHaveLength(5);
  });
});

describe('a yes to a single proposal', () => {
  const terminal = [{ label: 'JOINT CAPOT', partIds: [1], positions: extractRequestedPositions('') }];

  it('needs the whole name of the proposed part, not a word that it shares with the request', () => {
    expect(namedOptions('joint capot', terminal)).toEqual(terminal);
    expect(namedOptions('el joint mta3 capot', terminal)).toEqual(terminal);
    expect(namedOptions('capot', terminal)).toBeNull();
    expect(namedOptions('el capot', terminal)).toBeNull();
  });
});
