/** Optimal string alignment distance (insert, delete, substitute, swap). */
export function editDistance(a: string, b: string, max: number): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const rows: number[][] = [];
  for (let i = 0; i <= a.length; i++) {
    rows.push(new Array<number>(b.length + 1).fill(0));
    rows[i][0] = i;
  }
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;

  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let value = Math.min(
        rows[i - 1][j] + 1,
        rows[i][j - 1] + 1,
        rows[i - 1][j - 1] + cost,
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, rows[i - 2][j - 2] + 1);
      }
      rows[i][j] = value;
    }
  }
  return rows[a.length][b.length];
}

/** Short words are never corrected; longer words get a tight radius. */
export function allowedDistance(word: string): number {
  if (word.length < 5) return 0;
  return word.length < 9 ? 1 : 2;
}

/**
 * Returns the single catalog word within the allowed distance, or null when the
 * token is already a catalog word, has no close match, or is ambiguous.
 */
export function correctToken(token: string, vocabulary: ReadonlySet<string>): string | null {
  if (vocabulary.has(token)) return null;
  const max = allowedDistance(token);
  if (max === 0) return null;

  let best: string | null = null;
  let bestDistance = max + 1;
  let ambiguous = false;
  for (const word of vocabulary) {
    if (word[0] !== token[0]) continue;
    const distance = editDistance(token, word, max);
    if (distance > max) continue;
    if (distance < bestDistance) {
      best = word;
      bestDistance = distance;
      ambiguous = false;
    } else if (distance === bestDistance) {
      ambiguous = true;
    }
  }
  return ambiguous ? null : best;
}
