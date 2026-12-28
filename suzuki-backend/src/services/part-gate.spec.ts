import { describe, expect, it, jest } from '@jest/globals';
import { extractRequestedPositions } from '../chat/part-constraints';
import { PartGate, mergeAccepted, namesOfOtherTypes } from './part-gate';

const label = (name: string, english: string[] = [''], first = 1) => ({
  label: name, partIds: english.map((_, index) => first + index), positions: extractRequestedPositions(name),
  names: english.map((entry, index) => ({ english: entry, partIds: [first + index] })),
});
const request = { message: 'zblak', name: 'zblak' };
const answer = (...links: [number, string][]) => JSON.stringify({ demande: 'zblak', articles: links.map(([numero, lien]) => ({ numero, objet: '', lien })) });

function gateWith(...replies: (string | Error)[]) {
  const completeJson = jest.fn<(...args: any[]) => Promise<string>>();
  replies.forEach((reply) => (reply instanceof Error ? completeJson.mockRejectedValueOnce(reply) : completeJson.mockResolvedValueOnce(reply)));
  return { gate: new PartGate({ completeJson } as any), completeJson };
}
const check = async (link: string) => {
  const part = label('PIECE A');
  return (await gateWith(answer([1, link])).gate.check(request, [part], [part]))[0].verdict;
};

describe('PartGate', () => {
  it.each([
    ['identique', 'yes'], ['famille', 'member'], ['ailleurs', 'elsewhere'], ['autre', 'other'],
    ['ensemble', 'possible'], ['contradiction', 'possible'], ['imprecis', 'possible'],
    ['partie', 'no'], ['un lien inventé', 'no'],
  ])('reads "%s" as "%s"', async (link, verdict) => {
    expect(await check(link)).toBe(verdict);
  });

  it('compares the French and the manufacturer names of every article with the words of the customer', async () => {
    const { gate, completeJson } = gateWith(answer([1, 'identique'], [2, 'partie']));
    const part = label('PIECE A', ['PART,A', 'BOLT,A']);
    const [{ verdict, choice }] = await gate.check(request, [part], [part]);
    expect(completeJson.mock.calls[0][1]).toContain('« zblak »');
    expect(completeJson.mock.calls[0][1]).toContain('1. français : PIECE A | constructeur : PART,A\n2. français : PIECE A | constructeur : BOLT,A');
    // The refused article does not come along with its namesake.
    expect({ verdict, ids: choice.partIds }).toEqual({ verdict: 'yes', ids: [1] });
  });

  it('never takes silence for a yes', async () => {
    const [first, second] = [label('PIECE A'), label('PIECE B', [''], 2)];
    // An article forgotten by the model, then one with two different answers.
    expect((await gateWith(answer([1, 'identique'])).gate.check(request, [first, second], [first, second])).map(({ verdict }) => verdict)).toEqual(['yes', 'no']);
    expect((await gateWith(answer([1, 'identique'], [1, 'partie'])).gate.check(request, [first], [first]))[0].verdict).toBe('other');
    // Both models down: no verdict at all.
    await expect(gateWith(new Error('timeout'), new Error('timeout')).gate.check(request, [first], [first])).rejects.toThrow('timeout');
    await expect(gateWith('{}', 'not json').gate.check(request, [first], [first])).rejects.toThrow();
  });

  it('asks the other model when the first one fails', async () => {
    const { gate, completeJson } = gateWith(new Error('timeout'), answer([1, 'identique']));
    const part = label('PIECE A');
    expect((await gate.check(request, [part], [part]))[0].verdict).toBe('yes');
    expect(completeJson.mock.calls.map((call) => call[4].secondOpinion)).toEqual([true, false]);
  });

  it('refuses an article that the manufacturer places at the other end of the car, and completes the position', async () => {
    const part = label('PIECE A', ['PART,A FRONT', 'PART,A REAR']);
    const front = { ...request, positions: extractRequestedPositions('avant') };
    const [{ verdict, choice }] = await gateWith(answer([1, 'identique'], [2, 'identique'])).gate.check(front, [part], [part]);
    expect({ verdict, ids: choice.partIds, axes: choice.positions.axes }).toEqual({ verdict: 'yes', ids: [1], axes: ['AV'] });
  });

  it('does not ask anything about an empty list', async () => {
    const { gate, completeJson } = gateWith();
    expect(await gate.check(request, [], [])).toEqual([]);
    expect(completeJson).not.toHaveBeenCalled();
  });

  it('joins two French names of one part only when the manufacturer and the position are the same', () => {
    const names = (...choices: ReturnType<typeof label>[]) => mergeAccepted(choices).map(({ partIds }) => partIds);
    expect(names(label('PIECE A', ['PART A']), label('PIECE B', ['PART,A'], 2))).toEqual([[1, 2]]);
    expect(names(label('PIECE A', ['PART A']), label('PIECE B', ['PART C'], 2))).toEqual([[1], [2]]);
    expect(names(label('PIECE A D', ['PART A']), label('PIECE A G', ['PART A'], 2))).toEqual([[1], [2]]);
    expect(names(label('PIECE A'), label('PIECE B', [''], 2))).toEqual([[1], [2]]);
  });
});

describe('names of the other types of the vehicle', () => {
  const of = (name: string, english: string, first: number, ...onlyTypes: string[]) => ({ ...label(name, [english], first), ...(onlyTypes.length > 0 ? { onlyTypes } : {}) });
  const first = of('PIECE G', 'PART,FR LH', 1, 'T1');

  it('joins one manufacturer name written differently for each type', () => {
    const second = of('PIECE AV G', 'PART, FR LH', 2, 'T2');
    expect(namesOfOtherTypes([first], [first, second])).toEqual([second]);
    expect(mergeAccepted([first, second])).toMatchObject([{ label: 'PIECE G', partIds: [1, 2], onlyTypes: ['T1', 'T2'] }]);
  });

  it('asks for a stricter reading of the manufacturer name, for these articles only', async () => {
    const { gate, completeJson } = gateWith(answer([1, 'identique']), answer([1, 'identique']));
    await gate.check(request, [first], [first]);
    await gate.check(request, [label('PIECE A')], [label('PIECE A')]);
    expect(completeJson.mock.calls.map(([, prompt]) => prompt.includes('PRÉCISION'))).toEqual([true, false]);
  });

  it.each([
    ['another place', of('PIECE AR G', 'PART,FR LH', 2, 'T2')],
    ['another manufacturer name', of('PIECE AV G', 'BOLT', 2, 'T2')],
    ['the same type', of('PIECE AV G', 'PART,FR LH', 2, 'T1')],
    ['a part of every type', of('PIECE AV G', 'PART,FR LH', 2)],
  ])('leaves %s alone', (_reason, other) => {
    expect(namesOfOtherTypes([first], [first, other])).toEqual([]);
  });
});
