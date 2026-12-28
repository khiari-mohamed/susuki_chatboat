import { describe, expect, it } from '@jest/globals';
import { clausesOf, splitMessage, withoutRefused } from './message-split';

describe('splitMessage', () => {
  const texts = (message: string, ...passages: string[]) => splitMessage(message, passages).map(({ text }) => text);
  const joined = (message: string, ...passages: string[]) =>
    splitMessage(message, passages).filter(({ request }) => request !== null).map((part) => part.joined);

  it('gives every word of a single request to it, whatever the AI quoted', () => {
    expect(texts('n7eb ghtaya radyatour', 'radyatour')).toEqual(['n7eb ghtaya radyatour']);
    expect(texts('n7eb radyatour', 'autre chose')).toEqual(['n7eb radyatour']);
  });

  it('shares the message between separated requests, with their own positions', () => {
    expect(texts('n7eb capot, retro limin w beb teli', 'capot', 'retro', 'beb')).toEqual(['n7eb capot', 'retro limin', 'beb teli']);
    expect(joined('n7eb capot, retro limin w beb teli', 'capot', 'retro', 'beb')).toEqual([false, false, false]);
  });

  it('returns the words that no request claims', () => {
    expect(texts('capot w zblak', 'capot')).toEqual(['capot', 'zblak']);
    expect(texts('zblak zid capot', 'capot')).toEqual(['capot', 'zblak']);
  });

  it('does not separate a part from its complement', () => {
    expect(joined('courroie alternateur', 'courroie', 'alternateur')).toEqual([true, true]);
    expect(joined('courroie mta3 alternateur', 'courroie', 'alternateur')).toEqual([true, true]);
  });

  it.each([
    'capot w batterie', 'capot, batterie', 'capot\nbatterie', 'capot wbatterie', 'capot n7eb batterie', 'capot + batterie', 'capot zid batterie',
  ])('separates two parts in "%s"', (message) => {
    expect(joined(message, 'capot', message.includes('wbatterie') ? 'wbatterie' : 'batterie')).toEqual([false, false]);
  });

  it('separates two passages joined by "with"', () => {
    expect(joined('capot m3a batterie', 'capot', 'batterie')).toEqual([false, false]);
  });

  it('separates two parts of the same family written without a link', () => {
    expect(joined('filtre air filtre huile', 'filtre air', 'filtre huile')).toEqual([false, false]);
  });

  it('keeps together a passage written over a separator', () => {
    expect(texts('kit courroie w galet', 'kit courroie w galet')).toEqual(['kit courroie w galet']);
  });

  it('reads Arabic separators', () => {
    expect(texts('كبوت و بطارية', 'كبوت', 'بطارية')).toEqual(['كبوت', 'بطارية']);
  });
});

describe('withoutRefused', () => {
  it.each([
    ['mouch el capot, el batterie', ', el batterie'],
    ['batterie mouch el capot', 'batterie'],
    ['batterie pas le capot n7eb limin', 'batterie n7eb limin'],
    ['بطارية موش كبوت', 'بطارية'],
    ['batterie sans cache', 'batterie'],
    ['ma n7ebch el capot, n7eb batterie', ', n7eb batterie'],
    ['mouch el capot', ''],
  ])('"%s"', (message, rest) => expect(withoutRefused(message)).toBe(rest));

  it.each(['mouch mawjoud el capot ?', 'mouch 3andkom capot', 'capot mouch'])('leaves "%s" alone', (message) => {
    expect(withoutRefused(message)).toBe(message);
  });
});

describe('clausesOf', () => {
  it('cuts at separators only', () => {
    expect(clausesOf('2, w zid capot')).toEqual(['2', 'capot']);
    expect(clausesOf('courroie mta3 bomba')).toEqual(['courroie mta3 bomba']);
  });
});
