import { percentiles } from './statistics.js';
import { normalize } from './text.js';

export type TimedWord = { word: string; start: number; end: number };

/** Monotonic minimum-edit word alignment. Report timing only for matching lexical tokens. */
export function alignTracks(original: TimedWord[], converted: TimedWord[]) {
  const size = converted.length + 1;
  if (original.length > 6000 || converted.length > 6000) throw new Error('Alignment supports up to 6000 words per channel');
  const directions = new Uint8Array((original.length + 1) * size);
  let previous = Uint16Array.from({ length: size }, (_, index) => index);
  let current = new Uint16Array(size);
  const a = original.map(word => normalize(word.word));
  const b = converted.map(word => normalize(word.word));
  for (let i = 1; i <= original.length; i++) {
    current[0] = i;
    for (let j = 1; j < size; j++) {
      const match = a[i - 1] === b[j - 1] && !!a[i - 1];
      const diagonal = previous[j - 1] + Number(!match);
      const deletion = previous[j] + 1;
      const insertion = current[j - 1] + 1;
      const cost = Math.min(diagonal, deletion, insertion);
      const direction = match && diagonal === cost ? 1 : diagonal === cost ? 2 : deletion === cost ? 3 : 4;
      current[j] = cost;
      directions[i * size + j] = direction;
    }
    [current, previous] = [previous, current];
  }
  const pairs: { word: string; originalStart: number; convertedStart: number; onsetMs: number }[] = [];
  let i = original.length;
  let j = converted.length;
  while (i && j) {
    const direction = directions[i * size + j];
    if (direction === 1) {
      const source = original[i - 1];
      const output = converted[j - 1];
      pairs.push({ word: source.word, originalStart: source.start, convertedStart: output.start, onsetMs: (output.start - source.start) * 1000 });
    }
    if (direction !== 4) i--;
    if (direction !== 3) j--;
  }
  pairs.reverse();
  return {
    originalWords: original.length, convertedWords: converted.length, matchedWords: pairs.length,
    coverage: original.length ? pairs.length / original.length : undefined,
    editDistance: previous[converted.length],
    estimatedOnsetDelayMs: percentiles(pairs.map(pair => pair.onsetMs)), pairs,
  };
}
