import { correctToken } from './vocabulary-correction';

describe('correctToken', () => {
  const vocabulary = new Set(['clignotant', 'embrayage', 'amortisseur', 'plaquette', 'plaquettes']);

  it('fixes a slip of one or two letters', () => {
    expect(correctToken('clignotan', vocabulary)).toBe('clignotant');
    expect(correctToken('embrayge', vocabulary)).toBe('embrayage');
    expect(correctToken('amortiseur', vocabulary)).toBe('amortisseur');
  });

  it('leaves catalog words, short words and far words alone', () => {
    expect(correctToken('embrayage', vocabulary)).toBeNull();
    expect(correctToken('feu', vocabulary)).toBeNull();
    expect(correctToken('swiglas', vocabulary)).toBeNull();
  });

  it('never guesses between two equally close words', () => {
    expect(correctToken('plaquettz', new Set(['plaquettf', 'plaquettg']))).toBeNull();
  });
});
