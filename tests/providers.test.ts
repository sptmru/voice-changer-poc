import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { AuraAllowance, createTts } from '../server/providers.js';
import { createApp } from '../server/http.js';
import { defaults, packet, providers, rates, unpack, voices } from '../shared/protocol.js';
import type { ServerEvent, Settings } from '../shared/protocol.js';
import { mockProviders } from './mock-providers.js';

async function openSession(mock: Awaited<ReturnType<typeof mockProviders>>, settings: Settings) {
  const server = createApp({ env: mock.env, cartesiaPrice: 65 });
  server.app.listen(0, '127.0.0.1');
  await once(server.app, 'listening');
  const port = (server.app.address() as AddressInfo).port;
  const client = new WebSocket(`ws://127.0.0.1:${port}/stream`, { origin: `http://127.0.0.1:${port}` });
  const events: ServerEvent[] = [];
  const output: ReturnType<typeof unpack>[] = [];
  client.on('message', (raw, binary) => {
    const data = raw as Buffer;
    if (binary) output.push(unpack(data.buffer, data.byteOffset, data.byteLength));
    else events.push(JSON.parse(data.toString()));
  });
  const send = (value: object) => client.send(JSON.stringify(value));
  await once(client, 'open');
  send({ type: 'start', settings });
  const wait = async (check: () => boolean) => {
    for (let i = 0; i < 250; i++) {
      if (check()) return;
      await delay(10);
    }
    throw new Error(JSON.stringify(events.slice(-8)));
  };
  const dispose = () => { client.terminate(); server.dispose(); mock.close(); };
  return { events, output, client, wait, send, dispose };
}

for (const stt of providers) {
  for (const tts of providers) {
    test(`WebSocket pipeline with ${stt} STT and ${tts} TTS`, async t => {
      const mock = await mockProviders();
      const mode = stt === tts ? 'wideband' : 'telephony';
      const settings = { ...defaults, stt, tts, voice: voices[tts][0].id, strategy: 'final-only', flush: 'segment',
        fallback: false, mode } as const;
      const { events, output, client, wait, send, dispose } = await openSession(mock, settings);
      t.after(dispose);
      await wait(() => events.some(event => event.type === 'ready'));
      const { inputRate, outputRate } = rates(settings);
      const frame = Int16Array.from({ length: inputRate / 50 }, (_, i) => i % 2 ? 15000 : -5000);
      for (let seq = 0; seq < 12; seq++) client.send(packet(seq, frame));
      send({ type: 'stop' });
      await wait(() => events.some(event => event.type === 'done'));
      assert.equal(mock.sttFrames.length, 12);
      assert.equal(output.reduce((sum, item) => sum + item.pcm.length, 0), Math.floor(outputRate * 0.035) * 2);
      assert.deepEqual([...new Set(output.map(item => item.id))], [1, 2]);
      assert.equal(events.filter(event => event.type === 'transcript' && event.stage === 'sent').length, 2);
      assert.equal(events.filter(event => event.type === 'error').length, 0);
      const sttRequest = mock.requests.find(item => item.url.pathname.includes('listen') || item.url.pathname.includes('/stt/'))!;
      const ttsRequest = mock.requests.find(item => item !== sttRequest)!;
      assert.equal(sttRequest.url.searchParams.get('sample_rate'), String(inputRate));
      if (stt === 'deepgram') {
        assert.equal(sttRequest.url.searchParams.get('model'), 'nova-3');
        assert.equal(sttRequest.auth, 'Token deepgram-mock');
        assert.equal(sttRequest.url.searchParams.get('interim_results'), 'true');
      } else {
        assert.equal(sttRequest.url.searchParams.get('model'), 'ink-2');
        assert.equal(sttRequest.url.searchParams.get('cartesia_version'), '2026-08-14');
        assert.equal(sttRequest.key, 'cartesia-mock');
      }
      assert.equal(mock.sttFrames[0].readInt16LE(0) === -5000, mode === 'wideband');
      if (tts === 'deepgram') {
        assert.equal(ttsRequest.url.searchParams.get('model'), 'aura-2-theia-en');
        assert.equal(ttsRequest.url.searchParams.get('encoding'), 'linear16');
        assert.equal(mock.controls.filter(item => item.data.type === 'Flush').length, 2);
      } else {
        assert.equal(ttsRequest.key, 'cartesia-mock');
        const continuations = mock.controls.filter(item => item.route === '/tts/websocket' && typeof item.data.transcript === 'string' && item.data.transcript);
        assert.equal(continuations.length, 2);
        assert.equal(continuations[0].data.context_id, continuations[1].data.context_id);
        assert.equal(continuations[1].data.transcript, ' mock phrase.');
        assert.equal(continuations[0].data.model_id, 'sonic-3.6');
        assert.equal(continuations[0].data.language, 'en-AU');
      }
    });
  }
}

test('fallback drops pre-switch capture and streams only fresh passthrough frames after the barrier', async t => {
  const mock = await mockProviders({ failTts: true });
  const settings = { ...defaults, strategy: 'final-only', flush: 'segment' } as const;
  const { events, output, client, wait, send, dispose } = await openSession(mock, settings);
  t.after(dispose);
  await wait(() => events.some(event => event.type === 'ready'));
  for (let seq = 0; seq < 6; seq++) client.send(packet(seq, new Int16Array(320).fill(1000)));
  await wait(() => events.some(event => event.type === 'resetAudio'));
  client.send(packet(6, new Int16Array(320).fill(2000)));
  send({ type: 'resume' });
  client.send(packet(7, new Int16Array(320).fill(3000)));
  await wait(() => output.length > 0);
  assert.equal(output[0].id, 0);
  assert.ok(output[0].pcm.every(sample => Math.abs(sample - 3000) <= 1));
  assert.equal(mock.sttFrames.length, 6);
  send({ type: 'stop' });
  await wait(() => events.some(event => event.type === 'done'));
});

test('Cartesia cancellation sends the documented context cancellation', async t => {
  const mock = await mockProviders();
  t.after(mock.close);
  const tts = createTts(mock.env, { ...defaults, tts: 'cartesia', voice: voices.cartesia[0].id },
    { audio: () => {}, done: () => {}, failure: () => {} });
  await tts.ready;
  tts.submit(['hello', 'world'], performance.now());
  tts.dispose(true);
  for (let i = 0; i < 100 && !mock.controls.some(item => item.data.cancel); i++) await delay(10);
  const birth = mock.controls.find(item => item.data.transcript === 'hello world')?.data.context_id;
  assert.ok(birth);
  assert.equal(mock.controls.find(item => item.data.cancel)?.data.context_id, birth);
});

test('ultra submits another Sonic continuation before the first completes and sends PCM in text order', async t => {
  let release!: () => void;
  const firstFlushGate = new Promise<void>(resolve => { release = resolve; });
  const mock = await mockProviders({ firstFlushGate });
  const settings = { ...defaults, profile: 'ultra', tts: 'cartesia', voice: voices.cartesia[0].id, fallback: false } as const;
  const { events, output, client, wait, send, dispose } = await openSession(mock, settings);
  t.after(() => { dispose(); release(); });
  await wait(() => events.some(event => event.type === 'ready'));
  for (let id = 0; id < 12; id++) client.send(packet(id, new Int16Array(160)));
  const submissions = () => mock.controls.filter(item => item.route === '/tts/websocket' && item.data.continue === true);
  await wait(() => submissions().length === 2);
  assert.equal(submissions()[0].data.context_id, submissions()[1].data.context_id);
  assert.ok(submissions().every(item => item.data.max_buffer_delay_ms === 0 && item.data.flush === undefined));
  assert.equal(output.length, 0);
  send({ type: 'stop' });
  release();
  await wait(() => events.some(event => event.type === 'done'));
  assert.deepEqual([...new Set(output.map(item => item.id))], [1, 2]);
  const first = events.findLast(event => event.type === 'group' && event.group.id === 1);
  const second = events.findLast(event => event.type === 'group' && event.group.id === 2);
  assert.ok(first?.type === 'group' && second?.type === 'group');
  assert.equal(first.group.providerFlush, 0);
  assert.equal(second.group.providerFlush, 1);
  assert.ok(second.group.firstAudioAt! < first.group.firstAudioAt!);
  assert.ok(second.group.firstSentAt! >= first.group.outputDoneAt!);
  assert.equal(events.filter(event => event.type === 'error').length, 0);
});

test('Aura rolling quota rejects excess flushes and character throughput', () => {
  const quota = new AuraAllowance();
  for (let i = 0; i < 20; i++) quota.consume(i, 100);
  assert.throws(() => quota.consume(20, 1), /allowance/);
  quota.consume(60021, 2400);
  assert.throws(() => quota.consume(60022, 1), /allowance/);
});

test('transient failures reconnect without replaying captured frames', async t => {
  const mock = await mockProviders({ failTts: true });
  const settings = { ...defaults, strategy: 'final-only', flush: 'segment', fallback: false } as const;
  const { events, output, client, wait, send, dispose } = await openSession(mock, settings);
  t.after(dispose);
  await wait(() => events.some(event => event.type === 'ready'));
  for (let seq = 0; seq < 6; seq++) client.send(packet(seq, new Int16Array(320).fill(1000)));
  await wait(() => events.some(event => event.type === 'resetAudio' && !event.passthrough));
  client.send(packet(6, new Int16Array(320).fill(2000)));
  send({ type: 'resume' });
  await wait(() => events.filter(event => event.type === 'state' && event.state === 'open').length === 4);
  client.send(packet(7, new Int16Array(320).fill(3000)));
  await wait(() => mock.sttFrames.length === 7);
  assert.equal(mock.sttFrames.at(-1)?.readInt16LE(0), 3000);
  assert.equal(output.length, 0);
});

test('missing provider key fails over at startup without contacting a provider', async t => {
  const mock = await mockProviders();
  mock.env.keys.deepgram = undefined;
  const { events, output, client, wait, send, dispose } = await openSession(mock, defaults);
  t.after(dispose);
  await wait(() => events.some(event => event.type === 'ready' && event.passthrough));
  client.send(packet(0, new Int16Array(320).fill(1000)));
  send({ type: 'stop' });
  await wait(() => events.some(event => event.type === 'done'));
  assert.equal(mock.requests.length, 0);
  assert.ok(output.length);
  assert.ok(events.some(event => event.type === 'error' && !event.fatal && event.message.includes('DEEPGRAM_API_KEY')));
});
