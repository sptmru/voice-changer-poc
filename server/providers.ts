import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { RawData } from 'ws';
import type { Provider, Settings, Transcript, Word } from '../shared/protocol.js';
import { ttsSampleRate } from '../shared/protocol.js';
import { normalize, tokenize } from '../shared/text.js';

const CARTESIA_VERSION = '2026-08-14';
export const TTS_RATE = ttsSampleRate;
const regions = {
  global: 'api.deepgram.com', us: 'api.us.deepgram.com', eu: 'api.eu.deepgram.com',
  au: 'api.au.deepgram.com', in: 'api.in.deepgram.com',
};

export type ProviderEnv = {
  keys: Partial<Record<Provider, string>>;
  deepgramBase: string;
  cartesiaBase: string;
};

export function providerEnv(env: NodeJS.ProcessEnv): ProviderEnv {
  const region = env.DEEPGRAM_REGION || 'global';
  if (!(Object.hasOwn(regions, region))) throw new Error('DEEPGRAM_REGION must be global, us, eu, au or in');
  return {
    keys: { deepgram: env.DEEPGRAM_API_KEY?.trim(), cartesia: env.CARTESIA_API_KEY?.trim() },
    deepgramBase: `wss://${regions[region as keyof typeof regions]}`, cartesiaBase: 'wss://api.cartesia.ai',
  };
}

export class ProviderError extends Error {
  constructor(message: string, readonly retryable = true) { super(message); }
}

class Channel {
  readonly socket: WebSocket;
  readonly ready: Promise<void>;
  onMessage: (data: RawData, binary: boolean) => void = () => {};
  onClose: (clean: boolean) => void = () => {};
  onFailure: (error: ProviderError) => void = () => {};
  private opened = false;
  private disposed = false;

  constructor(url: URL, headers: Record<string, string>, readonly label: string) {
    this.socket = new WebSocket(url, { headers, handshakeTimeout: 5000, perMessageDeflate: false, maxPayload: 512 * 1024 });
    this.ready = new Promise((resolve, reject) => {
      this.socket.once('open', () => { this.opened = true; resolve(); });
      this.socket.once('unexpected-response', (request, response) => {
        const status = response.statusCode ?? 0;
        reject(new ProviderError(`${label} handshake returned HTTP ${status}`, status === 429 || status >= 500));
        response.resume();
        request.destroy();
        this.abort();
      });
      this.socket.on('error', () => {
        if (this.disposed) return;
        const error = new ProviderError(`${label} WebSocket transport error`);
        if (this.opened) this.onFailure(error);
        else reject(error);
      });
      this.socket.on('close', code => {
        if (!this.opened) reject(new ProviderError(`${label} connection closed before opening`));
        if (!this.disposed) this.onClose(code === 1000 || code === 1005);
      });
    });
    this.socket.on('message', (message, binary) => {
      if (this.disposed) return;
      try { this.onMessage(message, binary); }
      catch (error) {
        this.onFailure(error instanceof ProviderError ? error : new ProviderError(`${label} sent an invalid response`));
      }
    });
  }

  get buffered() { return this.socket.bufferedAmount; }
  send(data: object | Buffer) {
    if (this.socket.readyState !== WebSocket.OPEN) throw new ProviderError(`${this.label} is closed`);
    this.socket.send(Buffer.isBuffer(data) ? data : JSON.stringify(data));
  }

  abort(control?: object) {
    if (this.disposed) return;
    this.disposed = true;
    if (control && this.socket.readyState === WebSocket.OPEN) {
      this.send(control);
      this.socket.close(1000);
      setTimeout(() => this.socket.terminate(), 300).unref();
    } else this.socket.terminate();
  }
}

function connect(env: ProviderEnv, provider: Provider, path: string, query: Record<string, string>) {
  const key = env.keys[provider];
  if (!key) throw new ProviderError(`${provider === 'deepgram' ? 'DEEPGRAM' : 'CARTESIA'}_API_KEY is missing`, false);
  const url = new URL(path, provider === 'deepgram' ? env.deepgramBase : env.cartesiaBase);
  url.search = new URLSearchParams(provider === 'deepgram' ? query : { ...query, cartesia_version: CARTESIA_VERSION }).toString();
  const headers: Record<string, string> = provider === 'deepgram' ? { Authorization: `Token ${key}` } : { 'X-API-Key': key };
  return new Channel(url, headers, `${provider} ${path.includes('listen') || path.includes('stt') ? 'STT' : 'TTS'}`);
}

function rawBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  return Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data);
}

function json(data: RawData): Record<string, unknown> {
  const message: unknown = JSON.parse(rawBuffer(data).toString());
  if (!message || typeof message !== 'object' || Array.isArray(message)) throw new Error('Expected object');
  return message as Record<string, unknown>;
}

function validateStatus(message: Record<string, unknown>, label: string) {
  const status = typeof message.status_code === 'number' ? message.status_code : undefined;
  if (message.type === 'Error' || message.type === 'error' || (status !== undefined && status >= 400)) {
    const code = String(message.error_code ?? message.code ?? status ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
    throw new ProviderError(`${label} reported an error (${code})`, status === undefined || status === 429 || status >= 500);
  }
}

function wordsWithTimes(value: unknown): Word[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((word: { word?: unknown; punctuated_word?: unknown; start?: unknown; end?: unknown; confidence?: unknown } | null) => {
    const text = word?.punctuated_word ?? word?.word;
    if (typeof text !== 'string' || !text.trim()) return [];
    return [{ text: text.trim(), start: typeof word?.start === 'number' ? word.start : undefined,
      end: typeof word?.end === 'number' ? word.end : undefined,
      confidence: typeof word?.confidence === 'number' ? word.confidence : undefined }];
  });
}

function displayWords(transcript: string | undefined, timings: unknown): Word[] {
  const timed = wordsWithTimes(timings);
  if (!transcript) return timed;
  const tokens = tokenize(transcript);
  if (tokens.length === timed.length && tokens.every((word, i) => normalize(word.text) === normalize(timed[i].text))) {
    return tokens.map((word, i) => ({ ...timed[i], text: word.text }));
  }
  return tokens;
}

export type SttCallbacks = {
  result: (message: Transcript) => void;
  closed: (clean: boolean) => void;
  failure: (error: ProviderError) => void;
};

export interface SttStream {
  ready: Promise<void>;
  readonly buffered: number;
  audio(pcm: Int16Array): void;
  finish(): void;
  dispose(): void;
}

export type TtsCallbacks = {
  audio: (pcm: Int16Array, groupId: number) => void;
  done: (groupId: number) => void;
  failure: (error: ProviderError) => void;
};

export interface TtsStream {
  ready: Promise<void>;
  maxInFlight: number;
  submit(parts: string[], now: number, groupId?: number): {
    chars: number; flushAt: number; providerContext?: string; providerFlush?: number;
  };
  dispose(cancel: boolean): void;
}

export type ProviderFactory = {
  stt: (settings: Settings, rate: number, callbacks: SttCallbacks) => SttStream;
  tts: (settings: Settings, callbacks: TtsCallbacks) => TtsStream;
};

export function createStt(env: ProviderEnv, settings: Settings, rate: number, callbacks: SttCallbacks): SttStream {
  const deepgram = settings.stt === 'deepgram';
  const channel = deepgram
    ? connect(env, 'deepgram', '/v1/listen', {
      model: 'nova-3', language: 'en', encoding: 'linear16', sample_rate: String(rate), channels: '1',
      interim_results: 'true', punctuate: 'true', smart_format: 'false', endpointing: String(settings.endpointMs),
    })
    : connect(env, 'cartesia', '/stt/turns/websocket', {
      model: 'ink-2', encoding: 'pcm_s16le', sample_rate: String(rate),
      turn_end_timeout_ms: String(settings.cartesiaTimeoutMs), turn_end_threshold: String(settings.cartesiaEndThreshold),
    });
  let revision = 0;
  let finalizedThrough = -1;
  let lastMedia = performance.now();
  let ending = false;
  const keepAlive = deepgram ? setInterval(() => {
    if (channel.socket.readyState === WebSocket.OPEN && !ending && performance.now() - lastMedia >= 3000) channel.send({ type: 'KeepAlive' });
  }, 3000) : undefined;
  keepAlive?.unref();
  const completed = new Set<string>();
  let cartesiaEnded = false;
  let speechNoticeAt: number | undefined;
  channel.onFailure = callbacks.failure;
  channel.onClose = clean => { clearInterval(keepAlive); callbacks.closed(clean); };
  channel.onMessage = (data, binary) => {
    if (binary) return;
    const message = json(data);
    validateStatus(message, `${settings.stt} STT`);
    if (deepgram) {
      if (message.type !== 'Results') return;
      const start = Number(message.start);
      const end = start + Number(message.duration);
      const final = message.is_final === true;
      if (Number.isFinite(end) && end <= finalizedThrough + 0.0001) return;
      const alternative = (message.channel as { alternatives?: { transcript?: string; words?: unknown }[] } | undefined)?.alternatives?.[0];
      let words = displayWords(alternative?.transcript, alternative?.words);
      if (start < finalizedThrough) {
        words = words.filter(word => word.start === undefined || word.end === undefined || (word.start + word.end) / 2 >= finalizedThrough - 0.02);
      }
      if (!final && !words.length && message.speech_final !== true) return;
      const id = String(revision);
      if (final) {
        if (Number.isFinite(end)) finalizedThrough = end;
        revision++;
      }
      callbacks.result({ id, words, final, boundary: message.speech_final === true, audioThrough: Number.isFinite(end) ? end : undefined });
      return;
    }
    if (message.type === 'turn.start') { cartesiaEnded = false; speechNoticeAt = performance.now(); return; }
    if (message.type !== 'turn.update' && message.type !== 'turn.eager_end' && message.type !== 'turn.end') return;
    const upstreamId = typeof message.turn_id === 'string' ? message.turn_id : undefined;
    if (upstreamId && completed.has(upstreamId)) return;
    const final = message.type === 'turn.end';
    if (!upstreamId && cartesiaEnded && final) return;
    if (!final) cartesiaEnded = false;
    const id = upstreamId ?? String(revision);
    if (final) {
      if (upstreamId) {
        completed.add(upstreamId);
        if (completed.size > 128) completed.delete(completed.values().next().value!);
      }
      cartesiaEnded = true;
      revision++;
    }
    const words = tokenize(typeof message.transcript === 'string' ? message.transcript : '');
    callbacks.result({ id, words, final, boundary: final, pause: message.type === 'turn.eager_end', speechNoticeAt });
    if (final) speechNoticeAt = undefined;
  };
  return {
    ready: channel.ready,
    get buffered() { return channel.buffered; },
    audio(pcm) {
      const bytes = Buffer.allocUnsafe(pcm.length * 2);
      for (let i = 0; i < pcm.length; i++) bytes.writeInt16LE(pcm[i], i * 2);
      channel.send(bytes);
      lastMedia = performance.now();
    },
    finish() { ending = true; channel.send({ type: deepgram ? 'CloseStream' : 'close' }); },
    dispose() { clearInterval(keepAlive); channel.abort(); },
  };
}

export class AuraAllowance {
  private sent: { at: number; chars: number }[] = [];

  consume(now: number, chars: number) {
    this.sent = this.sent.filter(item => now - item.at < 60_000);
    if (this.sent.length >= 20 || chars + this.sent.reduce((sum, item) => sum + item.chars, 0) > 2400) {
      throw new ProviderError('Aura-2 rolling Flush/character allowance reached', false);
    }
    this.sent.push({ at: now, chars });
  }
}

export function createTts(env: ProviderEnv, settings: Settings, callbacks: TtsCallbacks, allowance = new AuraAllowance()): TtsStream {
  const deepgram = settings.tts === 'deepgram';
  const ultra = settings.profile === 'ultra';
  const maxInFlight = !deepgram && ultra ? 4 : 1;
  const channel = deepgram
    ? connect(env, 'deepgram', '/v1/speak', { model: settings.voice, encoding: 'linear16', sample_rate: String(TTS_RATE) })
    : connect(env, 'cartesia', '/tts/websocket', {});
  let context: string | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const pending = new Map<number, { groupId: number; oddByte?: number }>();
  let nextFlush = 0;
  let lastAudioAt = 0;
  const request = (transcript: string, continuation: boolean, flush = false) => ({
    model_id: 'sonic-3.6', transcript, voice: settings.voice, language: 'en-AU',
    output_format: { container: 'raw', encoding: 'pcm_s16le', sample_rate: TTS_RATE },
    context_id: context, continue: continuation, max_buffer_delay_ms: ultra ? 0 : 100, ...(flush ? { flush: true } : {}),
    ...(settings.sonicSpeed !== 1 ? { generation_config: { speed: settings.sonicSpeed } } : {}),
  });
  const endContext = () => {
    clearTimeout(idle);
    if (context && !pending.size && channel.socket.readyState === WebSocket.OPEN) {
      channel.send(request('', false));
      context = undefined;
    }
  };
  const drain = (id: number) => {
    const item = pending.get(id);
    if (!item) return;
    if (item.oddByte !== undefined) throw new ProviderError('TTS output ended with a partial PCM sample');
    pending.delete(id);
    if (!deepgram && !pending.size) idle = setTimeout(endContext, Math.max(0, lastAudioAt + 650 - performance.now()));
    callbacks.done(item.groupId);
  };
  const pcm = (bytes: Buffer, id: number) => {
    const item = pending.get(id);
    if (!item || !bytes.length) return;
    lastAudioAt = performance.now();
    if (item.oddByte !== undefined) bytes = Buffer.concat([Buffer.of(item.oddByte), bytes]);
    item.oddByte = bytes.length % 2 ? bytes[bytes.length - 1] : undefined;
    const output = new Int16Array(Math.floor(bytes.length / 2));
    for (let i = 0; i < output.length; i++) output[i] = bytes.readInt16LE(i * 2);
    if (output.length) callbacks.audio(output, item.groupId);
  };
  channel.onFailure = callbacks.failure;
  channel.onClose = () => {
    clearTimeout(idle);
    callbacks.failure(new ProviderError(`${settings.tts} TTS connection closed`));
  };
  channel.onMessage = (data, binary) => {
    if (binary && deepgram) { pcm(rawBuffer(data), 0); return; }
    const message = json(data);
    if (!deepgram && typeof message.context_id === 'string' && message.context_id !== context) return;
    validateStatus(message, `${settings.tts} TTS`);
    if (deepgram) {
      if (message.type === 'Flushed') drain(0);
      if (message.type === 'Warning') {
        const code = String(message.code ?? 'unknown').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
        throw new ProviderError(`Deepgram TTS warning (${code})`, false);
      }
    } else if (context && message.context_id === context) {
      if (message.type === 'chunk' && typeof message.data === 'string') {
        const id = typeof message.flush_id === 'number' ? message.flush_id : undefined;
        if (id === undefined || !pending.has(id)) throw new ProviderError('Cartesia PCM could not be matched to a pending flush', false);
        pcm(Buffer.from(message.data, 'base64'), id);
      }
      if (message.type === 'flush_done' && message.flush_done === true && typeof message.flush_id === 'number') drain(message.flush_id);
    }
  };
  return {
    ready: channel.ready,
    maxInFlight,
    submit(parts, now, groupId = 0) {
      if (pending.size >= maxInFlight) throw new Error('TTS submission window is full');
      clearTimeout(idle);
      if (deepgram) {
        const text = parts.join(' ');
        const chars = Array.from(text).length;
        if (chars > 2000) throw new ProviderError('Aura-2 input exceeded 2,000 characters', false);
        allowance.consume(now, chars);
        pending.set(0, { groupId });
        channel.send({ type: 'Speak', text });
        channel.send({ type: 'Flush' });
        return { chars, flushAt: performance.now() };
      }
      const text = (context ? ' ' : '') + parts.join(' ').trimStart();
      if (!context) { context = randomUUID(); nextFlush = 0; }
      // The pinned API emits zero-based IDs. A zero-delay continuation
      // implicitly flushes, so an extra empty flush would consume another ID.
      const providerFlush = nextFlush++;
      pending.set(providerFlush, { groupId });
      channel.send(request(text, true));
      if (!ultra) channel.send(request('', true, true));
      return { chars: Array.from(text).length, flushAt: performance.now(), providerContext: context, providerFlush };
    },
    dispose(cancel) {
      clearTimeout(idle);
      if (cancel) channel.abort(deepgram ? { type: 'Clear' } : context ? { context_id: context, cancel: true } : undefined);
      else {
        endContext();
        channel.abort(deepgram ? { type: 'Close' } : undefined);
      }
    },
  };
}
