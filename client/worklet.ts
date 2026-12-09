import { PlaybackQueue, Resampler, dbFromPower, pcm16 } from '../shared/audio.js';
import type { WorkletInput, WorkletOptions, WorkletOutput } from './worklet-protocol.js';

declare const sampleRate: number;
declare const currentFrame: number;
declare abstract class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor();
}
declare function registerProcessor(name: string, processor: typeof VoiceProcessor): void;

type GroupPlayback = { prebuffer: number; rendered: number; remaining: number; through?: number };

class VoiceProcessor extends AudioWorkletProcessor {
  private config: WorkletOptions;
  private input: Resampler;
  private output: Resampler;
  private queue: PlaybackQueue;
  private framePcm: Int16Array;
  private frameUsed = 0;
  private frameStart = 0;
  private inputPending = 0;
  private seq = 0;
  private captureStart = Infinity;
  private captureCursor = 0;
  private captureEnd = Infinity;
  private capturing = false;
  private draining = false;
  private running = false;
  private lastId?: number;
  private latestId?: number;
  private queuedGroups = new Map<number, GroupPlayback>();
  private prebuffer = 0;
  private endedThrough = 0;
  private underruns = 0;
  private overflow = 0;
  private rendered = 0;
  private originalPower = 0;
  private renderedPower = 0;
  private meterSamples = 0;
  private recording: boolean;
  private recordStart: number;
  private recordBlock = new Int16Array(Math.round(sampleRate / 10) * 2);
  private recordUsed = 0;
  private recordSent = 0;
  private recordAt = 0;

  constructor(options: { processorOptions: WorkletOptions }) {
    super();
    this.config = options.processorOptions;
    this.input = new Resampler(sampleRate, this.config.inputRate);
    this.output = new Resampler(this.config.outputRate, sampleRate);
    this.queue = new PlaybackQueue(Math.ceil(sampleRate * (this.config.maxQueueMs + 100) / 1000));
    this.framePcm = new Int16Array(this.config.inputRate * this.config.frameMs / 1000);
    this.recording = this.config.record;
    this.recordStart = currentFrame;
    this.port.onmessage = ({ data }: MessageEvent<WorkletInput>) => {
      switch (data.type) {
        case 'capture':
          this.captureStart = Math.max(data.start, currentFrame);
          this.captureEnd = data.end ?? Infinity;
          this.captureCursor = 0;
          this.capturing = true;
          break;
        case 'stopCapture': this.stopCapture(); break;
        case 'inputAck': this.inputPending = Math.max(0, this.inputPending - 1); break;
        case 'audio': {
          const samples = this.output.run(Float32Array.from(data.pcm, value => value / 32768));
          const aheadFrames = this.queue.length;
          if (!this.queue.push(samples, data.pcm.length, data.id)) {
            this.overflow += samples.length;
            break;
          }
          if (data.id > 0) {
            const existing = this.queuedGroups.get(data.id);
            if (existing) existing.remaining += samples.length;
            else {
              this.queuedGroups.set(data.id, { prebuffer: this.prebuffer, rendered: this.rendered, remaining: samples.length });
              this.send({ type: 'queued', id: data.id, frame: currentFrame, aheadFrames });
            }
          }
          this.latestId = data.id;
          break;
        }
        case 'groupEnd': {
          this.endedThrough = data.id;
          const group = this.queuedGroups.get(data.id);
          if (group) this.finishGroup(data.id, group);
          break;
        }
        case 'reset':
          this.queue.clear();
          this.queuedGroups.clear();
          this.running = false;
          this.latestId = this.lastId = undefined;
          this.output = new Resampler(this.config.outputRate, sampleRate);
          this.stats();
          break;
        case 'drain': this.draining = true; break;
      }
    };
  }

  private send(message: WorkletOutput, transfer: Transferable[] = []) { this.port.postMessage(message, transfer); }

  private finishGroup(id: number, group: GroupPlayback) {
    if (group.remaining || group.through === undefined || id > this.endedThrough) return;
    this.send({ type: 'renderEnd', id, frame: group.through });
    this.queuedGroups.delete(id);
  }

  private putInput(input: Float32Array) {
    for (const sample of this.input.run(input)) {
      if (!this.frameUsed) this.frameStart = this.captureStart + Math.round(this.captureCursor * sampleRate / this.config.inputRate);
      this.captureCursor++;
      this.framePcm[this.frameUsed++] = pcm16(sample);
      if (this.frameUsed === this.framePcm.length) this.sendInput();
    }
  }

  private sendInput() {
    if (!this.frameUsed) return;
    const seq = this.seq++;
    if (this.inputPending >= Math.ceil(250 / this.config.frameMs)) {
      this.send({ type: 'dropInput', samples: this.frameUsed });
    } else {
      this.inputPending++;
      const pcm = this.framePcm.slice(0, this.frameUsed);
      this.send({ type: 'pcm', seq, frame: this.frameStart, pcm }, [pcm.buffer]);
    }
    this.frameUsed = 0;
  }

  private stopCapture(at = currentFrame) {
    if (!this.capturing) return;
    this.capturing = false;
    this.sendInput();
    this.send({ type: 'captureEnd', frames: Math.max(0, at - this.captureStart) });
  }

  private stats() {
    this.send({
      type: 'stats', inputDb: dbFromPower(this.originalPower / Math.max(1, this.meterSamples)),
      outputDb: dbFromPower(this.renderedPower / Math.max(1, this.meterSamples)),
      queuedMs: this.queue.length * 1000 / sampleRate, released: this.queue.released,
      underruns: this.underruns, overflowMs: this.overflow * 1000 / sampleRate, renderedMs: this.rendered * 1000 / sampleRate,
    });
    this.originalPower = this.renderedPower = this.meterSamples = 0;
  }

  private sendRecord() {
    if (!this.recordUsed) return;
    const pcm = this.recordBlock.slice(0, this.recordUsed * 2);
    this.send({ type: 'record', frame: this.recordAt, pcm }, [pcm.buffer]);
    this.recordSent += this.recordUsed;
    this.recordUsed = 0;
  }

  process(inputs: Float32Array[][], outputs: Float32Array[][]) {
    const output = outputs[0][0];
    const raw = inputs[0][0];
    const size = output.length;
    const from = this.capturing ? Math.max(0, Math.min(size, this.captureStart - currentFrame)) : size;
    const to = this.capturing ? Math.max(0, Math.min(size, this.captureEnd - currentFrame)) : 0;
    if (to > from) this.putInput(raw ? raw.subarray(from, to) : new Float32Array(to - from));
    if (this.capturing && currentFrame + size >= this.captureEnd) this.stopCapture(this.captureEnd);

    const available = this.queue.length;
    const shortFinal = this.latestId !== undefined && this.latestId > 0 && this.latestId <= this.endedThrough;
    if (available && (this.draining || shortFinal || available >= sampleRate * this.config.playbackMs / 1000)) this.running = true;
    if (available && !this.running) this.prebuffer += size;
    if (this.running) {
      const rendered = this.queue.pull(output, (id, offset) => {
        if (id !== this.lastId) {
          const queued = this.queuedGroups.get(id);
          this.send({ type: 'render', id, frame: currentFrame + offset,
            prebufferFrames: queued ? this.prebuffer - queued.prebuffer : 0,
            priorAudioFrames: queued ? this.rendered + offset - queued.rendered : 0 });
        }
        this.lastId = id;
      }, (id, count, through) => {
        const group = this.queuedGroups.get(id);
        if (!group) return;
        group.remaining -= count;
        group.through = currentFrame + through;
        this.finishGroup(id, group);
      });
      this.rendered += rendered;
      if (rendered < size) {
        if (!this.draining && this.lastId !== undefined && (this.lastId === 0 || this.lastId > this.endedThrough)) this.underruns++;
        this.running = false;
      }
    }

    for (let i = 0; i < size; i++) {
      const original = i >= from && i < to ? raw?.[i] ?? 0 : 0;
      this.originalPower += original ** 2;
      this.renderedPower += output[i] ** 2;
      if (this.recording) {
        if (!this.recordUsed) this.recordAt = currentFrame + i - this.recordStart;
        this.recordBlock[this.recordUsed * 2] = pcm16(original);
        this.recordBlock[this.recordUsed++ * 2 + 1] = pcm16(output[i]);
        if (this.recordUsed * 2 === this.recordBlock.length) this.sendRecord();
        if (this.recordSent >= sampleRate * 900) {
          this.recording = false;
          this.send({ type: 'recordLimit' });
        }
      }
    }
    this.meterSamples += size;
    if (this.meterSamples >= sampleRate / 20) this.stats();
    if (this.draining && !this.queue.length) {
      this.sendRecord();
      this.stats();
      this.send({ type: 'drained', frame: currentFrame + size });
      return false;
    }
    return true;
  }
}
registerProcessor('voice-pipeline', VoiceProcessor);
