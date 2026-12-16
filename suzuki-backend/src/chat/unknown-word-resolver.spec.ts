import { describe, expect, it, jest } from '@jest/globals';
import { parseProposals, UnknownWordResolver } from './unknown-word-resolver';

describe('parseProposals', () => {
  const vocabulary = new Set(['malle', 'pare-brise', 'essuie-glace']);

  it('keeps only terms that are exactly in the closed list', () => {
    const raw = JSON.stringify({
      results: [
        { word: 'hayon', canonical: 'malle', confidence: 'high' },
        { word: 'swiglas', canonical: 'essuie vitre', confidence: 'high' },
      ],
    });
    expect(parseProposals(raw, ['hayon', 'swiglas'], vocabulary)).toEqual([
      { word: 'hayon', canonical: 'malle', confidence: 'high' },
    ]);
  });

  it('ignores words that were not asked, null answers and invalid JSON', () => {
    const raw =
      '```json\n{"results":[{"word":"autre","canonical":"malle"},{"word":"hayon","canonical":null}]}\n```';
    expect(parseProposals(raw, ['hayon'], vocabulary)).toEqual([]);
    expect(parseProposals('not json', ['hayon'], vocabulary)).toEqual([]);
  });
});

describe('UnknownWordResolver', () => {
  const answer = JSON.stringify({
    results: [{ word: 'hayon', canonical: 'malle', confidence: 'high' }],
  });

  it('calls the model once per word and caches the answer', async () => {
    const complete = jest.fn().mockResolvedValue(answer);
    const resolver = new UnknownWordResolver(complete, ['malle', 'pare-brise']);
    await resolver.resolve(['hayon'], '');
    expect(await resolver.resolve(['hayon'], '')).toHaveLength(1);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('returns nothing and does not cache when the model fails', async () => {
    const complete = jest.fn().mockRejectedValue(new Error('boom'));
    const resolver = new UnknownWordResolver(complete, ['malle']);
    expect(await resolver.resolve(['hayon'], '')).toEqual([]);
    expect(await resolver.resolve(['hayon'], '')).toEqual([]);
    expect(complete).toHaveBeenCalledTimes(2);
  });
});
