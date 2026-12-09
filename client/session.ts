import { packet, rates, unpack } from '../shared/protocol.js';
import type { ConnectionState, Counters, ServerEvent, Settings } from '../shared/protocol.js';
import { Latency } from './metrics.js';
import type { BufferPoint } from './metrics.js';
import { Tape } from './recording.js';
import type { Recording } from './recording.js';
import type { WorkletInput, WorkletOutput } from './worklet-protocol.js';
import workletUrl from './worklet.ts?worker&url';

export type Snapshot = {
  status: 'opening' | 'running' | 'draining' | 'finished' | 'cancelled';
  states: { stt: ConnectionState; tts: ConnectionState };
  passthrough: boolean;
  interim: string; finalText: string; sentText: string;
  inputDb: number; outputDb: number; playbackMs: number; browserUploadMs: number;
  inputQueueMs: number; outputQueueMs: number; ttsQueue: number;
  underruns: number; overflowMs: number; renderedMs: number; clientDroppedMs: number;
  elapsedInputMs: number; postRenderConflicts: number; counters: Counters; errors: string[]; conflicts: string[];
  latency: ReturnType<Latency['summary']>;
};

export const emptyCounters: Counters = {
  inputMs: 0, sttAudioMs: 0, sttConnectionMs: 0, chars: 0, conflicts: 0, revisedCommittedWords: 0,
  abandonedWords: 0, droppedInputMs: 0, droppedOutputMs: 0, fallbackCount: 0, reconnects: 0, flushes: 0,
};

export type SessionResult = {
  snapshot: Snapshot; recording?: Recording; latency: Latency; points: BufferPoint[];
};

export type AudioSource = File | { sample: true } | { microphone: string };
export const sampleName = 'sustained-speech.wav';

export function beginSession(options: {
  settings: Settings; source: AudioSource; record: boolean; change: (snapshot: Snapshot) => void; context?: AudioContext;
}) {
  const { settings, source } = options;
  let context: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let microphone: MediaStream | undefined;
  let fileNode: AudioBufferSourceNode | undefined;
  let inputNode: AudioNode | undefined;
  let socket: WebSocket | undefined;
  let tick: ReturnType<typeof setInterval> | undefined;
  let openTimeout: ReturnType<typeof setTimeout> | undefined;
  let drainTimeout: ReturnType<typeof setTimeout> | undefined;
  let lastSnapshot = 0;
  let lastPoint = -Infinity;
  let captureAt: number | undefined;
  let ignoreBeforeFrame = -1;
  let tape: Tape | undefined;
  let latency = new Latency(48000);
  let finishing = false;
  let ended = false;
  let stoppedCapture = false;
  let requestedStop = false;
  let settled!: (result: SessionResult) => void;
  const abort = new AbortController();
  const finished = new Promise<SessionResult>(resolve => { settled = resolve; });
  const points: BufferPoint[] = [];
  const snapshot: Snapshot = {
    status: 'opening', states: { stt: 'closed', tts: 'closed' },
    passthrough: settings.routing === 'passthrough',
    interim: '', finalText: '', sentText: '',
    inputDb: -90, outputDb: -90, playbackMs: 0, browserUploadMs: 0,
    inputQueueMs: 0, outputQueueMs: 0, ttsQueue: 0,
    underruns: 0, overflowMs: 0, renderedMs: 0, clientDroppedMs: 0, elapsedInputMs: 0, postRenderConflicts: 0,
    counters: { ...emptyCounters }, errors: [], conflicts: [], latency: latency.summary(),
  };
  const measure = rates(settings);
  const control = (message: object) => { if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message)); };
  const workletMessage = (message: WorkletInput, transfer: Transferable[] = []) => worklet?.port.postMessage(message, transfer);
  const issue = (message: string) => {
    snapshot.errors = [...snapshot.errors.slice(-49), message];
  };

  function update(force = false) {
    const now = performance.now();
    if (!force && now - lastSnapshot < 150) return;
    lastSnapshot = now;
    snapshot.latency = latency.summary();
    options.change({ ...snapshot, states: { ...snapshot.states } });
  }

  function stopSource() {
    microphone?.getTracks().forEach(track => track.stop());
    try { fileNode?.stop(); } catch { /* The file may not have been scheduled. */ }
    inputNode?.disconnect();
  }

  function finish(cancelled = false) {
    if (ended) return;
    ended = true;
    abort.abort();
    clearInterval(tick);
    clearTimeout(openTimeout);
    clearTimeout(drainTimeout);
    stopSource();
    if (socket?.readyState === WebSocket.OPEN || socket?.readyState === WebSocket.CONNECTING) socket.close();
    if (worklet) {
      worklet.port.onmessage = null;
      worklet.port.close();
      worklet.disconnect();
    }
    if (context && !options.context && context.state !== 'closed') void context.close();
    snapshot.status = cancelled ? 'cancelled' : 'finished';
    snapshot.states = { stt: 'closed', tts: 'closed' };
    snapshot.inputDb = snapshot.outputDb = -90;
    update(true);
    settled({ snapshot: { ...snapshot }, recording: tape?.finish(), latency, points });
  }

  function drain() {
    if (finishing || ended) return;
    finishing = true;
    clearTimeout(openTimeout);
    stopSource();
    if (!worklet || captureAt === undefined) { finish(); return; }
    snapshot.status = 'draining';
    workletMessage({ type: 'stopCapture' });
    workletMessage({ type: 'drain' });
    drainTimeout = setTimeout(() => {
      issue('Playback drain timed out');
      finish();
    }, settings.maxQueueMs + 2000);
    update(true);
  }

  function readWorklet({ data }: MessageEvent<WorkletOutput>) {
    if (ended || !context) return;
    const now = performance.now();
    switch (data.type) {
      case 'pcm': {
        workletMessage({ type: 'inputAck' });
        if (finishing) break;
        if (data.frame < ignoreBeforeFrame || socket?.readyState !== WebSocket.OPEN ||
            socket.bufferedAmount > measure.inputRate * 2 * 0.25) {
          snapshot.clientDroppedMs += data.pcm.length * 1000 / measure.inputRate;
          break;
        }
        latency.capture(data.seq, { frame: data.frame, sentAt: now,
          observedAt: now + (data.frame / context.sampleRate - context.currentTime) * 1000 });
        socket.send(packet(data.seq, data.pcm));
        break;
      }
      case 'captureEnd':
        if (stoppedCapture) break;
        stoppedCapture = true;
        snapshot.elapsedInputMs = data.frames * 1000 / context.sampleRate;
        snapshot.status = 'draining';
        stopSource();
        if (!finishing) control({ type: 'stop' });
        break;
      case 'dropInput': snapshot.clientDroppedMs += data.samples * 1000 / measure.inputRate; break;
      case 'queued': latency.queued(data.id, data.frame, data.aheadFrames); break;
      case 'render': latency.render(data.id, data.frame, data.prebufferFrames, data.priorAudioFrames); break;
      case 'renderEnd': latency.renderEnd(data.id, data.frame); break;
      case 'stats': {
        snapshot.inputDb = data.inputDb;
        snapshot.outputDb = data.outputDb;
        snapshot.playbackMs = data.queuedMs;
        snapshot.browserUploadMs = (socket?.bufferedAmount ?? 0) * 500 / measure.inputRate;
        snapshot.underruns = data.underruns;
        snapshot.overflowMs = data.overflowMs;
        snapshot.renderedMs = data.renderedMs;
        control({ type: 'played', released: data.released });
        if (captureAt !== undefined && points.length < 7200 && now - lastPoint >= 250) {
          lastPoint = now;
          points.push({ at: Math.max(0, now - captureAt), playback: data.queuedMs, transport: snapshot.outputQueueMs,
            input: snapshot.inputQueueMs + snapshot.browserUploadMs, tts: snapshot.ttsQueue });
        }
        break;
      }
      case 'record': tape?.append(data.frame, data.pcm); break;
      case 'recordLimit': issue('Recording reached the 15-minute limit'); break;
      case 'drained':
        snapshot.outputQueueMs = snapshot.inputQueueMs = snapshot.browserUploadMs = 0;
        if (captureAt !== undefined) points.push({ at: Math.max(0, now - captureAt), playback: 0, transport: 0, input: 0, tts: 0 });
        finish();
        return;
    }
    update();
  }

  async function connect() {
    context = options.context ?? new AudioContext({ latencyHint: 'interactive' });
    await context.resume();
    if (ended) return;
    latency = new Latency(context.sampleRate);
    if (options.record) tape = new Tape(context.sampleRate);
    const media = 'microphone' in source ? navigator.mediaDevices.getUserMedia({
      audio: { deviceId: source.microphone ? { exact: source.microphone } : undefined,
        channelCount: 1, echoCancellation: false, autoGainControl: false, noiseSuppression: false },
    }).then(stream => {
      if (ended) stream.getTracks().forEach(track => track.stop());
      else microphone = stream;
      return stream;
    }) : undefined;
    const file = 'microphone' in source ? undefined : (async () => {
      if (source instanceof File && source.size > 200 * 1024 * 1024) throw new Error('WAV file exceeds 200 MiB');
      const data = source instanceof File ? await source.arrayBuffer()
        : await fetch('/samples/sustained-speech.wav', { signal: abort.signal }).then(response => {
          if (!response.ok) throw new Error('Sustained speech fixture is unavailable');
          return response.arrayBuffer();
        });
      const sig = new TextDecoder().decode(data.slice(0, 12));
      if (!sig.startsWith('RIFF') || !sig.endsWith('WAVE')) throw new Error('Choose a RIFF WAV audio file');
      const decoded = await context!.decodeAudioData(data);
      if (decoded.duration > 900) throw new Error('WAV file exceeds 15 minutes');
      return decoded;
    })();
    const [stream, decoded] = await Promise.all([media, file, context.audioWorklet.addModule(workletUrl)]);
    if (ended) return;
    worklet = new AudioWorkletNode(context, 'voice-pipeline', {
      numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit',
      processorOptions: { ...measure, frameMs: settings.frameMs, playbackMs: settings.playbackMs, maxQueueMs: settings.maxQueueMs, record: options.record },
    });
    worklet.port.onmessage = readWorklet;
    worklet.onprocessorerror = () => { issue('AudioWorklet stopped processing'); finish(); };
    worklet.connect(context.destination);
    if (stream) {
      inputNode = context.createMediaStreamSource(stream);
      stream.getAudioTracks().forEach(track => track.addEventListener('ended', () => {
        if (!ended && !finishing) { issue('Microphone disconnected'); stop(); }
      }));
    } else if (decoded) {
      fileNode = context.createBufferSource();
      fileNode.buffer = decoded;
      inputNode = fileNode;
    }
    inputNode?.connect(worklet);
    const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(`${scheme}//${location.host}/stream`);
    socket.binaryType = 'arraybuffer';
    socket.onopen = () => {
      control({ type: 'start', settings });
      control({ type: 'ping', at: performance.now() });
      tick = setInterval(() => control({ type: 'ping', at: performance.now() }), 1000);
    };
    socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      const now = performance.now();
      if (typeof data !== 'string') {
        const { id, pcm } = unpack(data);
        latency.receive(id, now, Math.round(context!.currentTime * context!.sampleRate));
        workletMessage({ type: 'audio', id, pcm }, [pcm.buffer]);
        return;
      }
      const event = JSON.parse(data) as ServerEvent;
      switch (event.type) {
        case 'ready': {
          clearTimeout(openTimeout);
          if (event.inputRate !== measure.inputRate || event.outputRate !== measure.outputRate) {
            issue('Server and browser PCM rates differ');
            finish();
            return;
          }
          snapshot.passthrough = event.passthrough;
          snapshot.status = 'running';
          const earliest = Math.ceil((context!.currentTime + (fileNode ? 0.08 : 0.04)) * context!.sampleRate / 128) * 128;
          const fileLength = decoded?.length;
          workletMessage({ type: 'capture', start: earliest, end: fileLength ? earliest + fileLength : undefined });
          fileNode?.start(earliest / context!.sampleRate);
          captureAt = now + (earliest / context!.sampleRate - context!.currentTime) * 1000;
          break;
        }
        case 'state': snapshot.states[event.service] = event.state; break;
        case 'error': issue(event.message); break;
        case 'transcript': {
          if (event.stage === 'interim') snapshot.interim = event.text;
          else if (event.stage === 'final') {
            snapshot.interim = '';
            snapshot.finalText += (snapshot.finalText && event.text ? ' ' : '') + event.text;
          } else snapshot.sentText += (snapshot.sentText ? ' ' : '') + event.text;
          break;
        }
        case 'conflict': {
          const rendered = event.groupIds.some(id => latency.traces.get(id)?.renderedAtFrame !== undefined);
          if (rendered) snapshot.postRenderConflicts++;
          const stage = rendered ? 'after group playback began' : 'after commitment';
          snapshot.conflicts = [...snapshot.conflicts.slice(-19),
            `${event.affected} word edit(s) ${stage} · “${event.committed}” → “${event.revised}”`];
          break;
        }
        case 'firstText': latency.firstText(event); break;
        case 'segment': latency.segment(event.segment); break;
        case 'group': latency.group(event.group); break;
        case 'groupEnd': workletMessage({ type: 'groupEnd', id: event.id }); break;
        case 'stats':
          snapshot.counters = event.counters;
          snapshot.inputQueueMs = event.inputQueueMs;
          snapshot.outputQueueMs = event.outputQueueMs;
          snapshot.ttsQueue = event.ttsQueue;
          break;
        case 'resetAudio':
          snapshot.passthrough = event.passthrough;
          snapshot.interim = '';
          ignoreBeforeFrame = Math.ceil(context!.currentTime * context!.sampleRate);
          workletMessage({ type: 'reset' });
          control({ type: 'resume' });
          break;
        case 'pong': latency.sync(event.clientAt, event.receivedAt, event.sentAt, now); break;
        case 'done': drain(); break;
      }
      update();
    };
    socket.onerror = () => { if (!ended && !finishing) issue('Backend WebSocket error'); };
    socket.onclose = ({ code }) => {
      if (ended || finishing) return;
      issue(`Backend WebSocket closed (${code})`);
      drain();
    };
    openTimeout = setTimeout(() => { issue('Backend or provider handshake timed out'); finish(); }, 19_000);
    if (requestedStop) stop();
  }

  function stop() {
    requestedStop = true;
    if (ended || finishing) return;
    if (!worklet || captureAt === undefined) { control({ type: 'cancel' }); finish(true); return; }
    if (!stoppedCapture) {
      workletMessage({ type: 'stopCapture' });
      snapshot.status = 'draining';
      update(true);
      openTimeout = setTimeout(() => { issue('The pipeline did not drain before its stop deadline'); drain(); }, 30_000);
    }
  }

  void connect().catch(error => {
    if (ended) return;
    issue(error instanceof Error ? error.message : 'Audio initialization failed');
    finish();
  });
  update(true);
  return {
    stop,
    cancel() { control({ type: 'cancel' }); finish(true); },
    finished,
  };
}
