import type { CommitReason, Segment, Settings, Transcript, Word, WordObservation } from './protocol.js';

export function normalize(word: string) {
  return word.toLocaleLowerCase('en').replace(/’/g, "'").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '');
}

export function tokenize(text: string): Word[] {
  return (text.trim().match(/\S+/g) ?? []).map(word => ({ text: word }));
}

function equal(a: Word, b: Word) {
  return normalize(a.text) === normalize(b.text);
}

function samePrefix(a: Word[], b: Word[]) {
  let index = 0;
  while (index < a.length && index < b.length && equal(a[index], b[index])) index++;
  return index;
}

/** Find which revised prefix represents audio already committed. Exact matches and
 * provider timings break edit-distance ties. Keep new words after that boundary. */
function reconcile(committed: Word[], words: Word[]) {
  const size = committed.length;
  if (!size || samePrefix(committed, words) === size) return { boundary: size, edits: 0 };
  const n = Math.min(words.length, size + 32);
  type Cell = { edits: number; score: number };
  let row: Cell[] = Array.from({ length: n + 1 }, (_, edits) => ({ edits, score: -edits }));
  const better = (a: Cell, b: Cell) => a.edits < b.edits || (a.edits === b.edits && a.score >= b.score) ? a : b;
  for (let i = 1; i <= size; i++) {
    const next = [{ edits: i, score: -i }];
    for (let j = 1; j <= n; j++) {
      const expected = committed[i - 1];
      const word = words[j - 1];
      const matches = equal(expected, word);
      const timeScore = expected.start === undefined || word.start === undefined ? 0
        : Math.max(-2, 1 - 4 * Math.abs(expected.start - word.start));
      const diagonal = { edits: row[j - 1].edits + (matches ? 0 : 1), score: row[j - 1].score + (matches ? 3 : 0) + timeScore };
      const deletion = { edits: row[j].edits + 1, score: row[j].score - 1 };
      const insertion = { edits: next[j - 1].edits + 1, score: next[j - 1].score - 1 };
      next.push(better(diagonal, better(deletion, insertion)));
    }
    row = next;
  }
  let boundary = 0;
  for (let i = 1; i <= n; i++) {
    if (better(row[boundary], row[i]) === row[i]) boundary = i;
  }
  return { boundary, edits: row[boundary].edits };
}

type Callbacks = {
  segment: (segment: Segment) => void;
  conflict: (id: string, committed: string, revised: string, affected: number, from: number, to: number) => void;
};

export class Stabilizer {
  private id = '';
  private history: Word[][] = [];
  private words: Word[] = [];
  private seen: WordObservation[] = [];
  private eligible: (number | undefined)[] = [];
  private firstInterim?: number;
  private committed: Word[] = [];
  private stableSince?: number;
  private stableHead?: number;
  private conflictKey = '';
  private boundary = 0;
  private finalIds = new Set<string>();

  constructor(private settings: Settings, private callbacks: Callbacks) {}

  update(result: Transcript, now: number, submittedThrough?: number) {
    if (this.finalIds.has(result.id)) return 0;
    let abandoned = 0;
    if (this.id !== result.id) {
      abandoned = this.clear();
      this.id = result.id;
    }
    const previous = samePrefix(this.words, result.words);
    this.seen = result.words.map((word, i) => i < previous ? this.seen[i] : {
      at: now, final: result.final, start: word.start, end: word.end, audioThrough: result.audioThrough, submittedThrough,
    });
    this.eligible = this.eligible.slice(0, previous);
    this.words = result.words;
    if (!result.final && result.words.length) this.firstInterim ??= now;

    const alignment = reconcile(this.committed, this.words);
    this.boundary = alignment.boundary;
    if (alignment.edits) {
      const committed = this.committed.map(word => word.text).join(' ');
      const revised = this.words.slice(0, this.boundary).map(word => word.text).join(' ');
      const prefix = this.words.slice(0, this.boundary);
      const common = samePrefix(this.committed, prefix);
      let oldEnd = this.committed.length;
      let newEnd = prefix.length;
      while (oldEnd > common && newEnd > common && equal(this.committed[oldEnd - 1], prefix[newEnd - 1])) {
        oldEnd--;
        newEnd--;
      }
      const key = [this.committed.slice(common, oldEnd), prefix.slice(common, newEnd)]
        .map(items => items.map(word => normalize(word.text)).join(' ')).join('|');
      if (this.conflictKey !== '!' + key) {
        this.callbacks.conflict(result.id, committed, revised, alignment.edits, Math.min(common, oldEnd - 1), Math.max(common + 1, oldEnd));
        this.conflictKey = '!' + key;
      }
    } else {
      this.conflictKey = '';
    }

    if (result.final) {
      this.emit(this.words.length, now, 'final');
      this.finalIds.add(result.id);
      if (this.finalIds.size > 128) this.finalIds.delete(this.finalIds.values().next().value!);
      this.clear();
      return abandoned;
    }
    if (!this.words.length) {
      this.history = [];
      this.stableSince = undefined;
      this.stableHead = undefined;
      return abandoned;
    }
    if (this.settings.profile === 'ultra') {
      const last = this.words.at(-1)!;
      // Earlier interim tokens have right-hand context. For Nova's revisable
      // trailing token require a repeat or a confident word with audio beyond it.
      const tailReady = this.settings.stt === 'cartesia' || previous === this.words.length ||
        (last.confidence !== undefined && last.confidence >= 0.9 && last.end !== undefined &&
         submittedThrough !== undefined && submittedThrough - last.end >= 0.12);
      this.emit(this.words.length - Number(!tailReady), now, 'interim');
      return abandoned;
    }
    this.history.push(this.words);
    if (this.history.length > this.settings.interimMatches) this.history.shift();
    this.tick(now, result.pause || result.boundary);
    return abandoned;
  }

  private stableEnd() {
    if (this.history.length < this.settings.interimMatches) return 0;
    return this.history.reduce((end, previous) => Math.min(end, samePrefix(previous, this.words)), this.words.length);
  }

  tick(now: number, pause = false) {
    if (this.settings.profile === 'ultra' || this.settings.strategy === 'final-only') return;
    const stableEnd = this.stableEnd();
    for (let i = this.boundary; i < stableEnd; i++) this.eligible[i] ??= now;
    const available = stableEnd - this.boundary;
    const minimum = Math.max(this.settings.stableWords, this.settings.minSegmentWords);
    if (available < minimum) {
      this.stableSince = undefined;
      this.stableHead = undefined;
      return;
    }
    const seenAt = this.seen[this.boundary]?.at;
    if (this.stableHead !== seenAt) {
      this.stableHead = seenAt;
      this.stableSince = now;
    }
    const adaptive = this.settings.strategy === 'adaptive';
    const punctuation = adaptive ? this.words.slice(this.boundary, stableEnd)
      .findIndex((word, index) => index + 1 >= minimum && /[,.!?;:][\p{Pe}"']*$/u.test(word.text)) : -1;
    const elapsed = now - (this.stableSince ?? now);
    if (punctuation >= 0) this.emit(this.boundary + punctuation + 1, now, 'punctuation');
    else if (available >= this.settings.segmentWords) this.emit(stableEnd, now, 'target');
    else if (elapsed >= this.settings.maxWaitMs) this.emit(stableEnd, now, 'timeout');
    else if (adaptive && pause) this.emit(stableEnd, now, 'pause');
  }

  private emit(end: number, now: number, reason: CommitReason) {
    if (end <= this.boundary) return;
    const stableAt = this.stableSince ?? now;
    let wordStart = this.committed.length;
    while (this.boundary < end) {
      const limit = Math.min(this.boundary + 24, end);
      const words = this.words.slice(this.boundary, limit);
      this.callbacks.segment({
        text: words.map(word => word.text).join(' '), words, windowId: this.id, wordStart, stableAt,
        firstInterim: this.firstInterim, firstWordSeenAt: this.seen[this.boundary]?.at ?? now,
        committedAt: now, reason, observations: this.seen.slice(this.boundary, limit),
        eligibleAt: words.map((_, i) => this.eligible[this.boundary + i] ?? now),
      });
      this.boundary += words.length;
      wordStart += words.length;
    }
    // Preserve the original anchor when it disagrees so later revisions remain comparable.
    const { boundary, edits } = reconcile(this.committed, this.words);
    if (edits === 0) this.committed = this.words.slice(0, this.boundary);
    else this.committed.push(...this.words.slice(boundary, this.boundary));
    this.stableSince = undefined;
    this.stableHead = undefined;
  }

  clear() {
    const abandoned = Math.max(0, this.words.length - this.boundary);
    this.id = '';
    this.history = [];
    this.words = [];
    this.seen = [];
    this.eligible = [];
    this.committed = [];
    this.firstInterim = undefined;
    this.stableSince = undefined;
    this.stableHead = undefined;
    this.conflictKey = '';
    this.boundary = 0;
    return abandoned;
  }

  resetWindows() { this.finalIds.clear(); }
}
