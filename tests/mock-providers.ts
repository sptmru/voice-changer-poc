import { once } from 'node:events';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import type { WebSocket } from 'ws';
import type { ProviderEnv } from '../server/providers.js';

export async function mockProviders(options: {
  intervalMs?: number; synthesisMs?: number; batchText?: string; failTts?: boolean; firstFlushGate?: Promise<void>;
} = {}) {
  const mock = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await once(mock, 'listening');
  const base = `ws://127.0.0.1:${(mock.address() as AddressInfo).port}`;
  const env: ProviderEnv = { keys: { deepgram: 'deepgram-mock', cartesia: 'cartesia-mock' }, deepgramBase: base, cartesiaBase: base };
  const requests: { url: URL; auth?: string | string[]; key?: string | string[] }[] = [];
  const controls: { route: string; data: Record<string, unknown> }[] = [];
  const sttFrames: Buffer[] = [];
  let release: (() => void) | undefined;
  const connected = new Promise<void>(resolve => { release = resolve; });

  const tone = (duration: number) => {
    const pcm = Buffer.alloc(Math.round(24000 * duration / 1000) * 2);
    for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(6500 * Math.sin(i * 2 * Math.PI * 420 / 24000)), i * 2);
    return pcm;
  };

  mock.on('connection', (ws, req) => {
    const url = new URL(req.url!, base);
    requests.push({ url, auth: req.headers.authorization, key: req.headers['x-api-key'] });
    release?.();
    const dgramStt = url.pathname === '/v1/listen';
    const cartStt = url.pathname === '/stt/turns/websocket';
    const isStt = dgramStt || cartStt;
    const rate = Number(url.searchParams.get('sample_rate') ?? 16000);
    const interval = options.intervalMs ?? 120;
    const batch = options.batchText ?? 'mock phrase.';
    let sentSamples = 0;
    let startSamples = 0;
    let turn = 0;
    let offered = false;
    let pending = '';
    let failed = false;
    const flushed = new Map<string, number>();
    const json = (message: object) => ws.send(JSON.stringify(message));
    const transcript = (final: boolean) => {
      const start = startSamples / rate;
      const duration = (sentSamples - startSamples) / rate;
      if (!duration) return;
      if (dgramStt) {
        const words = batch.split(' ').map((word, i) => ({
          word, punctuated_word: word, start: start + duration * i / 3, end: start + duration * (i + 1) / 3,
        }));
        json({ type: 'Results', start, duration, is_final: final, speech_final: final, channel: { alternatives: [{ words, transcript: batch }] } });
      } else {
        const id = 'mock-turn-' + turn;
        if (!offered) json({ type: 'turn.start', request_id: 'mock', turn_id: id });
        json({ type: final ? 'turn.end' : 'turn.update', turn_id: id, request_id: 'mock', transcript: batch });
      }
      offered = !final;
      if (final) { startSamples = sentSamples; turn++; }
    };
    ws.on('message', (raw, binary) => {
      if (binary && isStt) {
        const data = raw as Buffer;
        sttFrames.push(data);
        sentSamples += data.length / 2;
        const elapsed = (sentSamples - startSamples) * 1000 / rate;
        if (!offered && elapsed >= interval / 2) transcript(false);
        if (elapsed >= interval) transcript(true);
        return;
      }
      const data = JSON.parse(raw.toString()) as Record<string, unknown>;
      controls.push({ route: url.pathname, data });
      if (isStt) {
        if (data.type === 'CloseStream' || data.type === 'close') {
          transcript(true);
          if (dgramStt) json({ type: 'Metadata', duration: sentSamples / rate });
          ws.close(1000);
        }
      } else if (url.pathname === '/v1/speak') {
        if (data.type === 'Speak') pending += String(data.text);
        else if (data.type === 'Flush' && pending) {
          pending = '';
          if (options.failTts && !failed) {
            failed = true;
            json({ type: 'Error', code: 'MOCK_FAILURE', status_code: 500 });
            return;
          }
          // Force a partial sample over a binary WebSocket frame boundary.
          const pcm = tone(options.synthesisMs ?? 35);
          ws.send(pcm.subarray(0, 101));
          ws.send(pcm.subarray(101));
          json({ type: 'Flushed', sequence_id: 0 });
        }
      } else if (data.continue === true && (data.flush === true || data.max_buffer_delay_ms === 0)) {
        const context = String(data.context_id);
        const id = flushed.get(context) ?? 0;
        flushed.set(context, id + 1);
        const pcm = tone(options.synthesisMs ?? 35);
        const emit = () => {
          for (let offset = 0; offset < pcm.length; offset += 24000) {
            json({ type: 'chunk', context_id: context, flush_id: id, data: pcm.subarray(offset, offset + 24000).toString('base64'), done: false });
          }
          json({ type: 'flush_done', context_id: context, flush_id: id, flush_done: true, done: false });
        };
        if (id === 0 && options.firstFlushGate) void options.firstFlushGate.then(emit);
        else emit();
      } else if (data.continue === false) {
        json({ type: 'done', context_id: data.context_id, done: true });
      }
    });
  });
  const close = () => {
    for (const ws of mock.clients as Set<WebSocket>) ws.terminate();
    mock.close();
  };
  return { env, requests, controls, sttFrames, connected, close };
}
