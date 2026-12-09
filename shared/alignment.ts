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
  const pairs: { word: string; originalStart: number; originalEnd: number; convertedStart: number; convertedEnd: number; onsetMs: number }[] = [];
  let i = original.length;
  let j = converted.length;
  while (i && j) {
    const direction = directions[i * size + j];
    if (direction === 1) {
      const source = original[i - 1];
      const output = converted[j - 1];
      pairs.push({ word: source.word, originalStart: source.start, originalEnd: source.end,
        convertedStart: output.start, convertedEnd: output.end, onsetMs: (output.start - source.start) * 1000 });
    }
    if (direction !== 4) i--;
    if (direction !== 3) j--;
  }
  pairs.reverse();
  const onset = pairs.map(pair => pair.onsetMs);
  const windowSize = Math.min(20, Math.floor(pairs.length / 2));
  const early = windowSize ? percentiles(onset.slice(0, windowSize)).p50 : undefined;
  const late = windowSize ? percentiles(onset.slice(-windowSize)).p50 : undefined;
  const sumWordMs = (words: TimedWord[]) => words.reduce((sum, word) => sum + (word.end - word.start) * 1000, 0);
  return {
    originalWords: original.length, convertedWords: converted.length, matchedWords: pairs.length,
    coverage: original.length ? pairs.length / original.length : undefined,
    editDistance: previous[converted.length],
    estimatedOnsetDelayMs: percentiles(onset), pairs,
    estimatedOnsetUnder600: onset.filter(value => value >= 0 && value < 600).length,
    onsetDrift: { windowSize, earlyP50: early, lateP50: late, growthMs: early === undefined || late === undefined ? undefined : late - early },
    summedAsrWordMs: { original: sumWordMs(original), converted: sumWordMs(converted) },
  };
}
