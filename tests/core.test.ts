import test from 'node:test';
import assert from 'node:assert/strict';
import { Resampler, PlaybackQueue, decodeMulaw, encodeMulaw, phonePcm } from '../shared/audio.js';
import { defaults, packet, unpack } from '../shared/protocol.js';
import type { Settings } from '../shared/protocol.js';
import { Stabilizer, tokenize } from '../shared/text.js';
import { alignTracks } from '../shared/alignment.js';
import { Tape } from '../client/recording.js';
import { bufferTrend, estimateCost, Latency, wordErrors } from '../client/metrics.js';

function setup(settings: Partial<Settings> = {}) {
  const spoken: string[] = [];
  const conflicts: number[] = [];
  const stabilizer = new Stabilizer({ ...defaults, ...settings }, {
    segment: value => spoken.push(value.text),
    conflict: (_id, _from, _to, affected) => conflicts.push(affected),
  });
  const result = (text: string, at: number, final = false, id = 'a', pause = false) =>
    stabilizer.update({ words: tokenize(text), id, final, boundary: final, pause }, at);
  return { spoken, conflicts, stabilizer, result };
}

test('final-only ignores revisions and drains every final, including repeated speech in different windows', () => {
  const { result, spoken } = setup({ strategy: 'final-only' });
  result('please please', 0);
  result('please please call', 100);
  assert.deepEqual(spoken, []);
  result('please please call', 200, true);
  result('please please call', 210, true);
  result('please', 400, true, 'b');
  assert.deepEqual(spoken, ['please please call', 'please']);
});

test('stable-prefix waits for consecutive matching hypotheses and drains the final suffix', () => {
  const { result, spoken } = setup({ strategy: 'stable-prefix', segmentWords: 2, interimMatches: 3 });
  result('I need a', 0);
  result('I need the', 40);
  assert.equal(spoken.length, 0);
  result('I need that appointment', 80);
  result('I need that appointment today.', 120, true);
  assert.deepEqual(spoken, ['I need', 'that appointment today.']);
});

test('adaptive uses punctuation, pauses and its timer without submitting an unstable suffix', () => {
  const { result, stabilizer, spoken } = setup({ strategy: 'adaptive', segmentWords: 8, maxWaitMs: 200 });
  result('yes, please', 0);
  result('yes, please change', 30);
  result('yes, please call', 60);
  assert.deepEqual(spoken, []);
  stabilizer.tick(229);
  assert.deepEqual(spoken, []);
  stabilizer.tick(231);
  result('yes, please call back', 240);
  result('yes, please call back next', 250, false, 'a', true);
  result('yes, please call back tomorrow.', 260, true);
  result('thank you, for', 270, false, 'b');
  result('thank you, too', 280, false, 'b');
  result('thank you, too.', 290, true, 'b');
  assert.deepEqual(spoken, ['yes, please', 'call back', 'tomorrow.', 'thank you,', 'too.']);
});

test('tracks a committed substitution once and continues with subsequent text exactly once', () => {
  const { result, spoken, conflicts } = setup({ segmentWords: 2, stableWords: 1 });
  result('please call Ann', 10);
  result('please call Ann', 20);
  result('please call and confirm it', 30);
  result('please call and confirm it', 40);
  result('please call and confirm it tomorrow', 50, true);
  result('please call me again', 60, true, 'b');
  assert.deepEqual(spoken, ['please call Ann', 'confirm it', 'tomorrow', 'please call me again']);
  assert.deepEqual(conflicts, [1]);
});

test('a deletion in committed prefix preserves the new suffix and reports the deletion', () => {
  const { result, spoken, conflicts } = setup({ segmentWords: 2 });
  result('check on the booking', 10);
  result('check on the booking', 20);
  result('check the booking now please', 30, true);
  assert.deepEqual(spoken, ['check on the booking', 'now please']);
  assert.deepEqual(conflicts, [1]);
});

test('unfinalized words lost at a provider window transition are counted', () => {
  const { result } = setup({ strategy: 'final-only' });
  result('orphan phrase', 1);
  assert.equal(result('next phrase', 2, true, 'new'), 2);
});

test('ultra commits interim prefixes immediately while guarding the revisable Nova tail', () => {
  const { result, spoken, conflicts, stabilizer } = setup({ profile: 'ultra', strategy: 'adaptive' });
  result('please call Ann', 1);
  assert.deepEqual(spoken, ['please call']);
  stabilizer.tick(500, true);
  assert.deepEqual(spoken, ['please call']);
  result('please call Andy', 600);
  result('please call Andy today', 650);
  assert.deepEqual(spoken, ['please call', 'Andy']);
  result('please call Andy today.', 700, true);
  assert.deepEqual(spoken, ['please call', 'Andy', 'today.']);
  assert.deepEqual(conflicts, []);

  const ink = setup({ profile: 'ultra', stt: 'cartesia' });
  ink.result('hello', 1);
  assert.deepEqual(ink.spoken, ['hello']);
});

test('resampling keeps exact long-run sample counts and chunk-independent fractional phase', () => {
  const signal = Float32Array.from({ length: 44100 }, (_, i) => Math.sin(i / 19));
  const run = (from: number, to: number) => {
    const whole = new Resampler(from, to).run(signal);
    const chunked = new Resampler(from, to);
    const output = [...chunked.run(signal.slice(0, 123)), ...chunked.run(signal.slice(123, 10804)), ...chunked.run(signal.slice(10804))];
    assert.equal(whole.length, Math.floor(44100 * to / from));
    assert.deepEqual(output, [...whole]);
  };
  run(44100, 8000);
  run(44100, 16000);
  run(44100, 48000);
  assert.deepEqual([...new Resampler(4, 2).run(Float32Array.of(1, -1, 1, -1))], [0, 0]);
});

test('G.711 μ-law performs actual 8-bit companding and PCM packets are little endian', () => {
  assert.deepEqual([encodeMulaw(0), encodeMulaw(1000), encodeMulaw(-1000), encodeMulaw(32767)], [255, 206, 78, 128]);
  assert.deepEqual([decodeMulaw(0), decodeMulaw(255), decodeMulaw(128)], [-32124, 0, 32124]);
  assert.notDeepEqual(phonePcm(Int16Array.of(384, -1211)), Int16Array.of(384, -1211));
  assert.deepEqual([...new Uint8Array(packet(0x1234, Int16Array.of(-257)))], [52, 18, 0, 0, 255, 254]);
  assert.deepEqual(unpack(packet(1, Int16Array.of(294))), { id: 1, pcm: Int16Array.of(294) });
});

test('bounded playback queues respect order, partial consumption and reset credits', () => {
  const queue = new PlaybackQueue(5);
  assert.equal(queue.push(Float32Array.of(1, 2, 3), 3, 5), true);
  assert.equal(queue.push(Float32Array.of(4, 5), 2, 6), true);
  assert.equal(queue.push(Float32Array.of(6), 1, 7), false);
  const buffer = new Float32Array(4);
  const seen: number[][] = [];
  assert.equal(queue.pull(buffer, (id, offset) => seen.push([id, offset])), 4);
  assert.deepEqual([...buffer], [1, 2, 3, 4]);
  assert.deepEqual(seen, [[5, 0], [6, 3]]);
  assert.equal(queue.released, 4);
  assert.equal(queue.clear(), 1);
  assert.equal(queue.released, 6);
  assert.equal(queue.length, 0);
});

test('stereo recording pads genuine sample-clock gaps and leaves the tracks on the same timeline', async () => {
  const tape = new Tape(8000);
  tape.append(2, Int16Array.of(100, 0, 200, 400));
  tape.append(6, Int16Array.of(0, 700));
  const recording = tape.finish();
  const data = new DataView(await recording.stereo.arrayBuffer());
  assert.equal(data.getUint16(22, true), 2);
  assert.equal(data.getUint32(40, true), 28);
  assert.deepEqual(Array.from({ length: 14 }, (_, i) => data.getInt16(44 + i * 2, true)), [0, 0, 0, 0, 100, 0, 200, 400, 0, 0, 0, 0, 0, 700]);
});

test('correlation uses one audio clock for end-to-end and emits no estimate without a source frame', () => {
  const latency = new Latency(48000);
  latency.capture(3, { frame: 4800, sentAt: 300, observedAt: 275 });
  latency.sync(500, 1010, 1010, 520);
  latency.group({ id: 1, text: 'test', inputSeq: 3, inputOffsetMs: 5, backendReceived: 810,
    stableAt: 905, wordSeenAt: 880, submittedAt: 920, flushAt: 920 });
  latency.group({ id: 1, text: 'test', stableAt: 905, wordSeenAt: 880, submittedAt: 920, flushAt: 920, firstAudioAt: 975 });
  latency.receive(1, 490, 13800);
  latency.render(1, 14400);
  latency.group({ id: 2, text: 'untimed', stableAt: 1000, wordSeenAt: 980, submittedAt: 1050, flushAt: 1050 });
  latency.render(2, 17000);
  const values = latency.summary();
  assert.equal(values.e2e.n, 1);
  assert.equal(values.e2e.p50, 195);
  assert.equal(values.rtt.p50, 20);
  assert.equal(values.stt.p50, 70);
  assert.equal(values.tts.p50, 55);
  assert.equal(values.playback.p50, 12.5);
  assert.equal(values.tts.p95, undefined);
});

test('benchmark score handles WER, duplicate estimates, cost and sustained queue growth', () => {
  const edits = wordErrors('one two three', 'one one two');
  assert.equal(edits.omissions, 1);
  assert.equal(edits.duplicates, 1);
  assert.equal(edits.wer, 2 / 3);
  const cost = estimateCost({ ...defaults, stt: 'cartesia' }, {
    inputMs: 60000, sttAudioMs: 60000, sttConnectionMs: 62000, chars: 1000, conflicts: 0,
    revisedCommittedWords: 0, abandonedWords: 0, droppedInputMs: 0, droppedOutputMs: 0, fallbackCount: 0, reconnects: 0, flushes: 1,
  }, 65);
  assert.equal(cost.credits, 180);
  assert.ok(Math.abs((cost.usdPerMinute ?? 0) - 0.0417) < 1e-8);
  const points = [6000, 7000, 26000, 29000].map(at => ({ at, playback: at / 10, input: 0, transport: 0, tts: 0 }));
  assert.equal(bufferTrend(points, 30000).growthMs, 2100);
});

test('offline word alignment only times identical words on the shared recording timeline', () => {
  const words = (content: string, delay: number) => content.split(' ').map((word, i) => ({ word, start: i + delay, end: i + delay + 0.2 }));
  const outcome = alignTracks(words('call me back', 0), words('call us back', 0.4));
  assert.equal(outcome.matchedWords, 2);
  assert.equal(outcome.editDistance, 1);
  assert.ok(Math.abs((outcome.estimatedOnsetDelayMs.p50 ?? 0) - 400) < 1e-8);
});
