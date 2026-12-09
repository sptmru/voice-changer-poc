import { Resampler, dbFromPower, pcm16, phonePcm } from '../shared/audio.js';
import { packet, rates, unpack } from '../shared/protocol.js';
import type { Counters, Group, Segment, ServerEvent, Settings, Transcript } from '../shared/protocol.js';
import { Stabilizer } from '../shared/text.js';
import { ProviderError, TTS_RATE } from './providers.js';
import type { ProviderFactory, SttStream, TtsStream } from './providers.js';

type Frame = { start: number; samples: number; seq: number; receivedAt: number };
type Pending = { segment: Segment; queuedAt: number; source?: Frame; offsetMs?: number };
type Batch = { group: Group; words: number; lastProgress: number };

export class ConversionSession {
  readonly inputRate: number;
  readonly outputRate: number;
  private stt?: SttStream;
  private tts?: TtsStream;
  private stabilizer: Stabilizer;
  private ticker: ReturnType<typeof setInterval>;
  private reconnectTimer?: ReturnType<typeof setTimeout>;
  private opened = false;
  private ready = false;
  private waitingForFreshAudio = false;
  private stopping = false;
  private closed = false;
  private sttDone = false;
  private stoppingAt = 0;
  private attempt = 0;
  private generation = 0;
  private sttOpenedAt?: number;
  private latestInputAt = performance.now();
  private lastVoiceAt = -Infinity;
  private lastTranscriptAt = performance.now();
  private voicedSinceResult = 0;
  private latestSeq = -1;
  private firstTextId?: string;
  private commitments: { window: string; start: number; end: number; groupId: number }[] = [];
  private nextGroup = 1;
  private pending: Pending[] = [];
  private flushRequested = false;
  private active?: Batch;
  private frames: Frame[] = [];
  private streamSamples = 0;
  private sentSamples = 0;
  private releasedSamples = 0;
  private outputResampler: Resampler;
  private passthrough: boolean;
  private lastStatsAt = 0;
  private counters: Counters = {
    inputMs: 0, sttAudioMs: 0, sttConnectionMs: 0, chars: 0, conflicts: 0,
    revisedCommittedWords: 0, abandonedWords: 0, droppedInputMs: 0, droppedOutputMs: 0,
    fallbackCount: 0, reconnects: 0, flushes: 0,
  };

  constructor(readonly settings: Settings, private factory: ProviderFactory, private io: {
    event: (event: ServerEvent) => void; audio: (bytes: ArrayBuffer) => void; buffered: () => number;
  }) {
    ({ inputRate: this.inputRate, outputRate: this.outputRate } = rates(settings));
    this.passthrough = settings.routing === 'passthrough';
    this.outputResampler = new Resampler(this.passthrough ? this.inputRate : TTS_RATE, this.outputRate);
    this.stabilizer = new Stabilizer(settings, {
      segment: segment => this.segment(segment),
      conflict: (id, committed, revised, affected, from, to) => {
        this.counters.conflicts++;
        this.counters.revisedCommittedWords += affected;
        const groupIds = [...new Set(this.commitments.filter(word =>
          word.window === id && word.start < to && word.end > from).map(word => word.groupId))];
        this.io.event({ type: 'conflict', id, committed, revised, affected, groupIds });
      },
    });
    this.ticker = setInterval(() => this.tick(), 25);
  }

  start() {
    if (this.passthrough) this.go();
    else void this.connect();
  }

  private states(state: 'connecting' | 'open' | 'reconnecting' | 'closed' | 'disabled') {
    for (const service of ['stt', 'tts'] as const) this.io.event({ type: 'state', service, state });
  }

  private go() {
    this.ready = true;
    this.latestInputAt = performance.now();
    if (this.passthrough) this.states('disabled');
    if (!this.opened) {
      this.opened = true;
      this.io.event({ type: 'ready', inputRate: this.inputRate, outputRate: this.outputRate, passthrough: this.passthrough });
    }
  }

  private async connect() {
    const generation = ++this.generation;
    this.states(this.attempt ? 'reconnecting' : 'connecting');
    const current = () => !this.closed && generation === this.generation;
    try {
      this.stt = this.factory.stt(this.settings, this.inputRate, {
        result: value => { if (current()) this.result(value); },
        closed: clean => {
          if (!current() || !this.ready) return;
          if (this.stopping && clean) this.finishStt();
          else this.fail(new ProviderError('STT connection closed before a graceful drain'));
        },
        failure: error => { if (current()) this.fail(error); },
      });
      const sttReady = this.stt.ready.then(() => {
        if (!current()) return;
        this.sttOpenedAt = performance.now();
        this.io.event({ type: 'state', service: 'stt', state: 'open' });
      });
      // Attach rejection handling even if the TTS factory throws synchronously.
      void sttReady.catch(() => {});
      this.tts = this.factory.tts(this.settings, {
        audio: pcm => { if (current()) this.synthAudio(pcm); },
        done: () => { if (current()) this.finishBatch(); },
        failure: error => { if (current()) this.fail(error); },
      });
      const ttsReady = this.tts.ready.then(() => {
        if (current()) this.io.event({ type: 'state', service: 'tts', state: 'open' });
      });
      await Promise.all([sttReady, ttsReady]);
      if (current()) this.go();
    } catch (error) {
      if (current()) this.fail(error instanceof ProviderError ? error : new ProviderError('Could not open provider streams'));
    }
  }

  media(data: Buffer) {
    if (this.closed || this.stopping || !this.opened) return;
    let input: ReturnType<typeof unpack>;
    try { input = unpack(data.buffer, data.byteOffset, data.byteLength); }
    catch { this.endWithError('Invalid browser PCM packet'); return; }
    const { id, pcm } = input;
    if (id <= this.latestSeq || pcm.length > this.inputRate * this.settings.frameMs / 1000) {
      this.endWithError('Invalid browser PCM sequence or frame size');
      return;
    }
    const duration = pcm.length * 1000 / this.inputRate;
    this.latestSeq = id;
    const now = performance.now();
    this.latestInputAt = now;
    this.counters.inputMs += duration;
    if (!this.ready || this.waitingForFreshAudio) {
      this.counters.droppedInputMs += duration;
      return;
    }
    const audio = this.settings.mode === 'telephony' ? phonePcm(pcm) : pcm;
    if (this.passthrough) {
      this.output(0, this.convertRate(audio));
      return;
    }
    if (!this.stt || this.stt.buffered > this.inputRate * 2 * 0.25) {
      this.counters.droppedInputMs += duration;
      this.fail(new ProviderError('STT input exceeded 250 ms of transport buffering'));
      return;
    }
    let power = 0;
    for (const sample of audio) power += (sample / 32768) ** 2;
    if (dbFromPower(power / audio.length) > this.settings.localSilenceDb) {
      this.lastVoiceAt = now;
      this.voicedSinceResult += duration;
    }
    try { this.stt.audio(audio); }
    catch {
      this.counters.droppedInputMs += duration;
      this.fail(new ProviderError('Could not send PCM to STT'));
      return;
    }
    this.frames.push({ start: this.streamSamples, samples: pcm.length, seq: id, receivedAt: now });
    this.streamSamples += pcm.length;
    this.counters.sttAudioMs += duration;
    if (this.frames.length > Math.ceil(45_000 / this.settings.frameMs) + 32) this.frames.shift();
  }

  resume() { this.waitingForFreshAudio = false; }

  played(released: number) {
    this.releasedSamples = Math.min(this.sentSamples, Math.max(released, this.releasedSamples));
  }

  private result(value: Transcript) {
    if (!this.ready || this.closed || this.passthrough) return;
    const now = performance.now();
    const text = value.words.map(word => word.text).join(' ');
    if (text) {
      this.voicedSinceResult = 0;
      this.lastTranscriptAt = now;
      if (this.firstTextId !== value.id) {
        this.firstTextId = value.id;
        this.io.event({ type: 'firstText', id: value.id, at: now, final: value.final, speechNoticeAt: value.speechNoticeAt });
      }
    }
    if (text || value.final) this.io.event({ type: 'transcript', stage: value.final ? 'final' : 'interim', text, at: now });
    this.counters.abandonedWords += this.stabilizer.update(value, now);
    if (value.boundary && this.pending.length) this.flushRequested = true;
    this.pump(now);
  }

  private segment(segment: Segment) {
    const first = segment.words[0]?.start;
    const sample = first === undefined ? undefined : Math.round(first * this.inputRate);
    const source = sample === undefined ? undefined : this.frames.findLast(frame => frame.start <= sample && sample < frame.start + frame.samples);
    this.pending.push({ segment, source, queuedAt: performance.now(), offsetMs: source && sample !== undefined ? (sample - source.start) * 1000 / this.inputRate : undefined });
  }

  private pump(now: number) {
    if (!this.ready || !this.tts || this.active || !this.pending.length) return;
    const age = now - this.pending[0].queuedAt;
    const count = this.pending.reduce((sum, item) => sum + item.segment.words.length, 0);
    if (!this.flushRequested && !this.sttDone && this.settings.flush !== 'segment') {
      const adaptive = this.settings.flush === 'adaptive';
      if (age < (adaptive ? Math.min(this.settings.maxWaitMs, 220) : this.settings.maxWaitMs) && (!adaptive || count < 10)) return;
    }
    const parts: Pending[] = [];
    let words = 0;
    while (this.pending.length) {
      const item = this.pending[0];
      if (parts.length && words + item.segment.words.length > 16) break;
      parts.push(this.pending.shift()!);
      words += item.segment.words.length;
    }
    if (!this.pending.length) this.flushRequested = false;
    const first = parts[0];
    const group: Group = {
      id: this.nextGroup++, text: parts.map(item => item.segment.text).join(' '),
      inputSeq: first.source?.seq, inputOffsetMs: first.offsetMs, backendReceived: first.source?.receivedAt,
      firstInterim: first.segment.firstInterim, stableAt: first.segment.stableAt, wordSeenAt: first.segment.firstWordSeenAt,
      submittedAt: now, flushAt: now,
    };
    this.active = { group, words, lastProgress: now };
    try {
      this.counters.chars += this.tts.submit(parts.map(item => item.segment.text), now);
      this.counters.flushes++;
      for (const { segment } of parts) {
        this.commitments.push({ window: segment.windowId, start: segment.wordStart,
          end: segment.wordStart + segment.words.length, groupId: group.id });
      }
      if (this.commitments.length > 1024) this.commitments.splice(0, this.commitments.length - 1024);
      this.io.event({ type: 'group', group });
      this.io.event({ type: 'transcript', stage: 'sent', text: group.text, at: now });
    } catch (error) {
      this.fail(error instanceof ProviderError ? error : new ProviderError('Could not submit text to TTS'));
    }
  }

  private convertRate(input: Int16Array) {
    const output = this.outputResampler.run(Float32Array.from(input, value => value / 32768));
    const pcm = Int16Array.from(output, pcm16);
    return this.settings.mode === 'telephony' && !this.passthrough ? phonePcm(pcm) : pcm;
  }

  private synthAudio(pcm: Int16Array) {
    if (!this.active) return;
    const { group } = this.active;
    const now = performance.now();
    this.active.lastProgress = now;
    if (group.firstAudioAt === undefined) {
      group.firstAudioAt = now;
      this.io.event({ type: 'group', group });
    }
    this.output(group.id, this.convertRate(pcm));
  }

  private output(id: number, pcm: Int16Array) {
    const frame = this.outputRate * this.settings.frameMs / 1000;
    for (let offset = 0; offset < pcm.length; offset += frame) {
      const chunk = pcm.subarray(offset, offset + frame);
      if (this.sentSamples - this.releasedSamples + chunk.length > this.outputRate * this.settings.maxQueueMs / 1000 ||
          this.io.buffered() > this.outputRate * 2 * 0.5) {
        this.counters.droppedOutputMs += (pcm.length - offset) * 1000 / this.outputRate;
        if (this.passthrough) this.endWithError('Passthrough playback exceeded its queue limit');
        else this.fail(new ProviderError('Converted audio exceeded the playback queue limit', false));
        return;
      }
      this.sentSamples += chunk.length;
      this.io.audio(packet(id, chunk));
    }
  }

  private finishBatch() {
    const active = this.active;
    if (!active) return;
    if (active.group.firstAudioAt === undefined) {
      this.fail(new ProviderError('TTS finished a non-empty segment without audio'));
      return;
    }
    this.active = undefined;
    this.io.event({ type: 'groupEnd', id: active.group.id });
    this.pump(performance.now());
    if (this.stopping && this.sttDone && !this.active && !this.pending.length) this.complete();
  }

  private finishStt() {
    this.sttDone = true;
    this.closeStt();
    this.io.event({ type: 'state', service: 'stt', state: 'closed' });
    this.counters.abandonedWords += this.stabilizer.clear();
    this.flushRequested = true;
    this.pump(performance.now());
    if (!this.active && !this.pending.length) this.complete();
  }

  stop() {
    if (this.stopping || this.closed) return;
    this.stopping = true;
    this.stoppingAt = performance.now();
    if (!this.ready || this.passthrough || !this.stt) { this.complete(); return; }
    try { this.stt.finish(); }
    catch { this.endWithError('Could not drain STT'); }
  }

  private closeStt() {
    if (this.sttOpenedAt !== undefined) this.counters.sttConnectionMs += performance.now() - this.sttOpenedAt;
    this.sttOpenedAt = undefined;
    this.stt?.dispose();
    this.stt = undefined;
  }

  private discard() {
    this.counters.abandonedWords += this.stabilizer.clear() +
      this.pending.reduce((sum, item) => sum + item.segment.words.length, 0) + (this.active?.words ?? 0);
    this.pending = [];
    this.active = undefined;
    this.flushRequested = false;
    this.frames = [];
    this.streamSamples = 0;
    this.voicedSinceResult = 0;
    this.firstTextId = undefined;
    this.commitments = [];
    this.lastVoiceAt = -Infinity;
    this.lastTranscriptAt = performance.now();
  }

  private fail(error: ProviderError) {
    if (this.closed) return;
    this.ready = false;
    this.generation++;
    this.closeStt();
    this.tts?.dispose(true);
    this.tts = undefined;
    this.discard();
    this.outputResampler = new Resampler(TTS_RATE, this.outputRate);
    const retry = error.retryable && this.attempt < 2 && !this.stopping && (!this.opened || !this.settings.fallback);
    const fallback = this.settings.fallback && !this.stopping;
    if (retry || fallback) {
      this.io.event({ type: 'error', message: error.message, fatal: false });
      if (this.opened) {
        this.waitingForFreshAudio = true;
        this.counters.droppedOutputMs += this.outputQueueMs();
        this.io.event({ type: 'resetAudio', passthrough: !retry });
      }
      if (retry) {
        this.attempt++;
        this.counters.reconnects++;
        this.states('reconnecting');
        this.reconnectTimer = setTimeout(() => { if (!this.closed) void this.connect(); }, this.attempt * 350);
      } else {
        this.counters.fallbackCount++;
        this.passthrough = true;
        this.outputResampler = new Resampler(this.inputRate, this.outputRate);
        this.go();
      }
      return;
    }
    this.endWithError(error.message);
  }

  private endWithError(message: string) {
    this.io.event({ type: 'error', message, fatal: true });
    this.complete(true);
  }

  private tick() {
    const now = performance.now();
    if (this.ready && !this.sttDone && !this.passthrough) {
      this.stabilizer.tick(now, now - this.lastVoiceAt >= this.settings.endpointMs);
    }
    if (this.closed) return;
    if (this.pending.length > 24 || (this.pending.length > 0 && now - this.pending[0].queuedAt > 8000)) {
      this.fail(new ProviderError('TTS text queue exceeded its time or length limit', false));
    } else if (this.active && now - this.active.lastProgress > 8000) {
      this.fail(new ProviderError('TTS stream stopped producing audio'));
    } else if (this.stopping && !this.sttDone && now - this.stoppingAt > 6500) {
      this.endWithError('STT did not finish its graceful drain');
    } else if (this.ready && !this.stopping && now - this.latestInputAt > 8000) {
      this.endWithError('Browser input stopped');
    } else if (this.ready && !this.stopping && this.voicedSinceResult > 6500 && now - this.lastTranscriptAt > 8000) {
      this.fail(new ProviderError('STT produced no transcript during sustained audio activity'));
    } else {
      this.pump(now);
    }
    if (!this.closed && now - this.lastStatsAt >= 250) {
      this.lastStatsAt = now;
      this.stats();
    }
  }

  private outputQueueMs() { return (this.sentSamples - this.releasedSamples) * 1000 / this.outputRate; }

  private stats() {
    this.io.event({
      type: 'stats',
      counters: { ...this.counters, sttConnectionMs: this.counters.sttConnectionMs +
        (this.sttOpenedAt === undefined ? 0 : performance.now() - this.sttOpenedAt) },
      inputQueueMs: (this.stt?.buffered ?? 0) * 500 / this.inputRate,
      outputQueueMs: this.outputQueueMs(), ttsQueue: this.pending.length,
    });
  }

  private complete(cancel = false) {
    if (this.closed) return;
    this.close(cancel);
    this.states('closed');
    this.stats();
    this.io.event({ type: 'done' });
  }

  close(cancel = true) {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.generation++;
    clearInterval(this.ticker);
    clearTimeout(this.reconnectTimer);
    this.closeStt();
    this.tts?.dispose(cancel);
    this.tts = undefined;
    if (cancel) this.discard();
  }
}
