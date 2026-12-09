import { percentiles } from '../shared/statistics.js';
import type { Percentiles } from '../shared/statistics.js';
export type { Percentiles } from '../shared/statistics.js';
import type { Counters, Group, Settings } from '../shared/protocol.js';
import { modelIds, rates } from '../shared/protocol.js';
import { normalize, tokenize } from '../shared/text.js';

export const metricLabels = {
  stt: 'STT word frame to first recognition',
  sttTurn: 'STT turn notification to first text',
  stabilization: 'Transcript stabilization',
  dispatch: 'Stable text to TTS dispatch',
  tts: 'TTS time to first audio',
  rtt: 'Browser ↔ backend RTT',
  up: 'Browser to backend transport (est.)',
  down: 'Backend to browser audio (est.)',
  playback: 'Playback buffering',
  e2e: 'Source word to rendered group (est.)',
};
type Metric = keyof typeof metricLabels;
export type BufferPoint = { at: number; playback: number; transport: number; input: number; tts: number };
export type CapturePoint = { frame: number; sentAt: number; observedAt: number };
export type Trace = Group & {
  receivedAt?: number; arrivalFrame?: number; renderedAtFrame?: number; capture?: CapturePoint;
};

export class Latency {
  readonly firstTextEvents: { id: string; at: number; final: boolean; speechNoticeAt?: number }[] = [];
  readonly traces = new Map<number, Trace>();
  readonly captures = new Map<number, CapturePoint>();
  private samples: Partial<Record<Metric, number[]>> = {};
  private clock?: { offset: number; rtt: number; at: number };

  constructor(readonly rate: number) {}

  private add(metric: Metric, value: number) {
    if (!Number.isFinite(value) || value < -15) return;
    const series = this.samples[metric] ??= [];
    series.push(Math.max(0, value));
    if (series.length > 10_000) series.shift();
  }

  sync(clientSent: number, serverReceived: number, serverSent: number, clientReceived: number) {
    const rtt = clientReceived - clientSent - (serverSent - serverReceived);
    if (rtt < 0 || !Number.isFinite(rtt)) return;
    const offset = (serverReceived - clientSent + serverSent - clientReceived) / 2;
    if (!this.clock || rtt <= this.clock.rtt || clientReceived - this.clock.at > 15_000) this.clock = { offset, rtt, at: clientReceived };
    this.add('rtt', rtt);
  }

  firstText(event: { id: string; at: number; final: boolean; speechNoticeAt?: number }) {
    if (this.firstTextEvents.length >= 3000) this.firstTextEvents.shift();
    this.firstTextEvents.push(event);
    if (event.speechNoticeAt !== undefined) this.add('sttTurn', event.at - event.speechNoticeAt);
  }

  capture(id: number, point: CapturePoint) {
    this.captures.set(id, point);
    if (this.captures.size > 4600) this.captures.delete(this.captures.keys().next().value!);
  }

  group(group: Group) {
    const trace = this.traces.get(group.id);
    if (trace) { Object.assign(trace, group); return; }
    const capture = group.inputSeq === undefined ? undefined : this.captures.get(group.inputSeq);
    this.traces.set(group.id, { ...group, capture });
    if (this.traces.size > 3000) this.traces.delete(this.traces.keys().next().value!);
    if (group.backendReceived !== undefined) this.add('stt', group.wordSeenAt - group.backendReceived);
    this.add('stabilization', group.stableAt - group.wordSeenAt);
    this.add('dispatch', group.submittedAt - group.stableAt);
    if (capture && this.clock && group.backendReceived !== undefined) this.add('up', group.backendReceived - this.clock.offset - capture.sentAt);
  }

  receive(id: number, now: number, frame: number) {
    const trace = this.traces.get(id);
    if (!trace || trace.receivedAt !== undefined) return;
    trace.receivedAt = now;
    trace.arrivalFrame = frame;
    if (trace.firstAudioAt !== undefined && trace.flushAt !== undefined) {
      this.add('tts', trace.firstAudioAt - trace.flushAt);
      if (this.clock) this.add('down', now + this.clock.offset - trace.firstAudioAt);
    }
  }

  render(id: number, frame: number) {
    const trace = this.traces.get(id);
    if (!trace || trace.renderedAtFrame !== undefined) return;
    trace.renderedAtFrame = frame;
    if (trace.arrivalFrame !== undefined) this.add('playback', (frame - trace.arrivalFrame) * 1000 / this.rate);
    if (trace.capture) this.add('e2e', (frame - trace.capture.frame) * 1000 / this.rate - (trace.inputOffsetMs ?? 0));
  }

  summary() {
    return Object.fromEntries(Object.keys(metricLabels).map(key => [key, percentiles(this.samples[key as Metric] ?? [])])) as Record<Metric, Percentiles>;
  }
}

function tokens(text: string) { return tokenize(text).map(word => normalize(word.text)).filter(Boolean); }

export function wordErrors(reference: string, hypothesis: string) {
  const expected = tokens(reference);
  const actual = tokens(hypothesis);
  type Edits = { total: number; omissions: number; insertions: number; substitutions: number; duplicates: number; matches: number };
  const blank: Edits = { total: 0, omissions: 0, insertions: 0, substitutions: 0, duplicates: 0, matches: 0 };
  const compare = (a: Edits, b: Edits) => a.total - b.total || b.matches - a.matches;
  let row: Edits[] = Array.from({ length: actual.length + 1 }, (_, i) => ({ ...blank, total: i, insertions: i }));
  for (let i = 1; i <= expected.length; i++) {
    const next: Edits[] = [{ ...blank, total: i, omissions: i }];
    for (let j = 1; j <= actual.length; j++) {
      const match = expected[i - 1] === actual[j - 1];
      const diagonal = row[j - 1];
      const upper = row[j];
      const left = next[j - 1];
      const repeats = actual[j - 1] === actual[j - 2] || actual[j - 1] === actual[j];
      const replacement = { ...diagonal, total: diagonal.total + Number(!match), substitutions: diagonal.substitutions + Number(!match),
        matches: diagonal.matches + Number(match) };
      const deletion = { ...upper, total: upper.total + 1, omissions: upper.omissions + 1 };
      const insertion = { ...left, total: left.total + 1, insertions: left.insertions + 1, duplicates: left.duplicates + Number(repeats) };
      const gap = compare(deletion, insertion) <= 0 ? deletion : insertion;
      next[j] = compare(replacement, gap) <= 0 ? replacement : gap;
    }
    row = next;
  }
  const edits = row[actual.length];
  const counts = (words: string[]) => words.reduce((map, word) => map.set(word, (map.get(word) ?? 0) + 1), new Map<string, number>());
  const expectedCounts = counts(expected);
  const repeatedExtras = [...counts(actual)].reduce((sum, [word, count]) => {
    const allowed = expectedCounts.get(word);
    return sum + (allowed === undefined ? 0 : Math.max(0, count - allowed));
  }, 0);
  return { ...edits, duplicates: Math.min(edits.insertions, Math.max(edits.duplicates, repeatedExtras)),
    referenceWords: expected.length, wer: expected.length ? edits.total / expected.length : undefined };
}

export function estimateCost(settings: Settings, counters: Counters, cartesiaPrice: number, conversationMs = counters.inputMs) {
  const stt = counters.sttAudioMs / 1000;
  const credits = (settings.stt === 'cartesia' ? stt * 3 : 0) + (settings.tts === 'cartesia' ? counters.chars : 0);
  const usd = (settings.stt === 'deepgram' ? stt * 0.0048 / 60 : 0) +
    (settings.tts === 'deepgram' ? counters.chars * 0.03 / 1000 : 0) + credits * cartesiaPrice / 1e6;
  const minutes = conversationMs / 60_000;
  return { usd, credits, usdPerMinute: minutes ? usd / minutes : undefined, usdPerHour: minutes ? 60 * usd / minutes : undefined };
}

export function bufferTrend(points: BufferPoint[], elapsedInputMs: number) {
  const active = points.filter(point => point.at <= elapsedInputMs);
  const peakMs = points.reduce((peak, point) => Math.max(peak, point.transport, point.playback), 0);
  const window = Math.max(0, elapsedInputMs - 5000);
  const tail = active.filter(point => point.at >= window);
  const head = active.filter(point => point.at >= 5000 && point.at < 10000);
  const avg = (values: BufferPoint[]) => values.reduce((sum, point) => sum + point.playback, 0) / values.length;
  return {
    peakMs,
    growthMs: elapsedInputMs >= 20_000 && head.length && tail.length ? avg(tail) - avg(head) : undefined,
    finalInputQueueMs: active.at(-1)?.playback,
  };
}

export type Benchmark = ReturnType<typeof report>;
export function report(data: {
  file: string; settings: Settings; counters: Counters; latency: Latency; points: BufferPoint[];
  reference: string; finalText: string; sentText: string; underruns: number; overflowMs: number;
  elapsedInputMs: number; renderedMs: number; clientDroppedMs: number; postRenderConflicts: number; errors: string[]; cartesiaPrice: number;
}) {
  const { settings, counters } = data;
  return {
    file: data.file, settings, models: modelIds(settings), voice: settings.voice,
    audioRates: { ...rates(settings), browserSampleRate: data.latency.rate },
    latencyMs: data.latency.summary(), counters,
    accuracy: data.reference.trim() ? wordErrors(data.reference, data.finalText) : undefined,
    synthesisEditsVsFinal: wordErrors(data.finalText, data.sentText),
    underruns: data.underruns, overflowMs: data.overflowMs, clientDroppedMs: data.clientDroppedMs,
    buffer: bufferTrend(data.points, data.elapsedInputMs), bufferSeries: data.points,
    elapsedInputMs: data.elapsedInputMs, renderedMs: data.renderedMs, postRenderConflicts: data.postRenderConflicts,
    cost: estimateCost(settings, counters, data.cartesiaPrice, data.elapsedInputMs), cartesiaUsdPerMillion: data.cartesiaPrice,
    errors: data.errors, finalText: data.finalText, sentText: data.sentText,
    traces: [...data.latency.traces.values()], firstTextEvents: data.latency.firstTextEvents,
  };
}

export function benchmarkCsv(rows: Benchmark[]) {
  const table = rows.map(row => {
    const latency = Object.fromEntries(Object.entries(row.latencyMs).flatMap(([metric, values]) =>
      ['n', 'p50', 'p95', 'p99'].map(key => [metric + '_' + key, values[key as keyof Percentiles]]),
    ));
    return {
      file: row.file, ...row.settings, sttModel: row.models.stt, ttsModel: row.models.tts, ...row.audioRates, ...latency,
      wer: row.accuracy?.wer, missingVsReference: row.accuracy?.omissions, duplicatesVsReference: row.accuracy?.duplicates,
      missingInTtsInput: row.synthesisEditsVsFinal.omissions, duplicateInTtsInput: row.synthesisEditsVsFinal.duplicates,
      ...row.counters, postRenderConflicts: row.postRenderConflicts, underruns: row.underruns, overflowMs: row.overflowMs, clientDroppedMs: row.clientDroppedMs,
      elapsedInputMs: row.elapsedInputMs, renderedMs: row.renderedMs, ...row.cost, ...row.buffer,
      bufferSeries: row.bufferSeries, errors: row.errors,
    };
  });
  const keys = Object.keys(table[0] ?? {}) as (keyof typeof table[number])[];
  const cell = (value: unknown) => {
    if (value === undefined) return '';
    if (typeof value !== 'string') return typeof value === 'object' ? `"${JSON.stringify(value).replaceAll('"', '""')}"` : String(value);
    // Prevent spreadsheet formula interpretation for user-controlled file names.
    const string = /^[=+\-@\t\r]/.test(value) ? "'" + value : value;
    return `"${string.replaceAll('"', '""')}"`;
  };
  return [keys.join(','), ...table.map(row => keys.map(key => cell(row[key])).join(','))].join('\r\n') + '\r\n';
}
