export type ResolverMode = 'off' | 'shadow' | 'suggest';

export interface UnknownWordProposal {
  word: string;
  canonical: string;
  confidence: 'high' | 'low';
}

/** Injected model call: (system, user) => raw text. Use temperature 0 in the implementation. */
export type CompleteFn = (system: string, user: string) => Promise<string>;

const SYSTEM_PROMPT =
  'You map a customer\'s misspelled, dialect or slang word (French / Tunisian car-parts vocabulary) to ONE ' +
  'term from a closed list of catalog part names. Answer with JSON only: ' +
  '{"results":[{"word":"<as asked>","canonical":"<exact item from the list, or null>","confidence":"high|low"}]}. ' +
  'Never invent a term and never return anything that is not in the list. If unsure, canonical must be null.';

export function buildPrompt(words: readonly string[], vocabulary: readonly string[], context: string) {
  return {
    system: SYSTEM_PROMPT,
    user: JSON.stringify({ context, words, list: vocabulary }),
  };
}

/** Keeps only answers about asked words whose canonical term is exactly in the closed list. */
export function parseProposals(
  raw: string,
  words: readonly string[],
  vocabulary: ReadonlySet<string>,
): UnknownWordProposal[] {
  let data: any;
  try {
    data = JSON.parse(String(raw).replace(/```json|```/g, '').trim());
  } catch {
    return [];
  }
  const rows: any[] = Array.isArray(data?.results) ? data.results : [];
  const asked = new Set(words);
  const seen = new Set<string>();
  const proposals: UnknownWordProposal[] = [];
  for (const row of rows) {
    const word = String(row?.word ?? '');
    const canonical = row?.canonical;
    if (!asked.has(word) || seen.has(word)) continue;
    if (typeof canonical !== 'string' || !vocabulary.has(canonical)) continue;
    seen.add(word);
    proposals.push({ word, canonical, confidence: row?.confidence === 'high' ? 'high' : 'low' });
  }
  return proposals;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class UnknownWordResolver {
  private readonly cache = new Map<string, UnknownWordProposal | null>();
  private readonly vocabularySet: ReadonlySet<string>;

  constructor(
    private readonly complete: CompleteFn,
    private readonly vocabulary: readonly string[],
    private readonly timeoutMs = 3000,
  ) {
    this.vocabularySet = new Set(vocabulary);
  }

  /** One model call per distinct unknown word; failures return [] and are never cached. */
  async resolve(words: readonly string[], context: string): Promise<UnknownWordProposal[]> {
    const pending = words.filter((word) => !this.cache.has(word));
    if (pending.length > 0) {
      try {
        const { system, user } = buildPrompt(pending, this.vocabulary, context);
        const raw = await withTimeout(this.complete(system, user), this.timeoutMs);
        const found = parseProposals(raw, pending, this.vocabularySet);
        for (const word of pending) {
          this.cache.set(word, found.find((proposal) => proposal.word === word) ?? null);
        }
      } catch {
        return [];
      }
    }
    return words
      .map((word) => this.cache.get(word))
      .filter((proposal): proposal is UnknownWordProposal => !!proposal);
  }
}
