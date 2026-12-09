import { z } from 'zod';

export const providers = ['deepgram', 'cartesia'] as const;
export const ttsSampleRate = 24000;
export type Provider = typeof providers[number];
export const strategies = ['final-only', 'stable-prefix', 'adaptive'] as const;
export const voices = {
  deepgram: [
    { id: 'aura-2-theia-en', name: 'Theia' },
    { id: 'aura-2-hyperion-en', name: 'Hyperion' },
  ],
  cartesia: [
    { id: '2a12b36c-7f9b-4c3a-9f7a-72731b15323a', name: 'Ella' },
    { id: '12e85709-099c-480a-ba3e-875c41a9611a', name: 'Arlo' },
  ],
} satisfies Record<Provider, { id: string; name: string }[]>;

export const integer = (min: number, max: number) => z.number().int().min(min).max(max);
export const settingsSchema = z.object({
  profile: z.enum(['baseline', 'ultra']).default('baseline'),
  stt: z.enum(providers),
  tts: z.enum(providers),
  voice: z.string().max(80),
  mode: z.enum(['wideband', 'telephony']),
  routing: z.enum(['convert', 'passthrough']),
  strategy: z.enum(strategies),
  frameMs: integer(10, 100),
  stableWords: integer(1, 16),
  interimMatches: integer(2, 8),
  minSegmentWords: integer(1, 24),
  segmentWords: integer(1, 24),
  maxWaitMs: integer(50, 3000),
  endpointMs: integer(10, 3000),
  cartesiaTimeoutMs: integer(640, 11200),
  cartesiaEndThreshold: z.number().min(0.05).max(0.5),
  localSilenceDb: z.number().min(-75).max(-15),
  flush: z.enum(['segment', 'adaptive', 'utterance']),
  playbackMs: integer(0, 500),
  sonicSpeed: z.number().min(0.6).max(1.5).default(1),
  maxQueueMs: integer(1000, 10000),
  fallback: z.boolean(),
}).refine(value => voices[value.tts].some(voice => voice.id === value.voice), 'Choose a supported Australian English voice');

export type Settings = z.infer<typeof settingsSchema>;
export const defaults: Settings = {
  profile: 'baseline',
  stt: 'deepgram', tts: 'deepgram', voice: voices.deepgram[0].id,
  mode: 'wideband', routing: 'convert', strategy: 'adaptive',
  frameMs: 20, stableWords: 2, interimMatches: 2, minSegmentWords: 2, segmentWords: 6, maxWaitMs: 350,
  endpointMs: 300, cartesiaTimeoutMs: 5600, cartesiaEndThreshold: 0.3, localSilenceDb: -42,
  flush: 'adaptive', playbackMs: 60, sonicSpeed: 1, maxQueueMs: 5000, fallback: true,
};

export function effectiveSettings(settings: Settings): Settings {
  if (settings.profile !== 'ultra' || settings.routing === 'passthrough') return settings;
  return { ...settings, frameMs: 10, playbackMs: 10, endpointMs: 120, flush: 'segment' };
}

export function rates(settings: Settings) {
  return {
    inputRate: settings.mode === 'telephony' ? 8000 : 16000,
    outputRate: settings.mode === 'telephony' ? 8000 : ttsSampleRate,
  };
}

export function modelIds(settings: Settings) {
  return { stt: settings.stt === 'deepgram' ? 'nova-3' : 'ink-2', tts: settings.tts === 'deepgram' ? settings.voice : 'sonic-3.6' };
}

export const clientControl = z.discriminatedUnion('type', [
  z.object({ type: z.literal('start'), settings: settingsSchema }),
  z.object({ type: z.literal('stop') }),
  z.object({ type: z.literal('cancel') }),
  z.object({ type: z.literal('ping'), at: z.number() }),
  z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('played'), released: integer(0, Number.MAX_SAFE_INTEGER) }),
]);

export type ConnectionState = 'connecting' | 'open' | 'reconnecting' | 'closed' | 'disabled';
export type Word = { text: string; start?: number; end?: number; confidence?: number };
export type Transcript = { id: string; words: Word[]; final: boolean; boundary: boolean; pause?: boolean; speechNoticeAt?: number; audioThrough?: number };
export type CommitReason = 'final' | 'interim' | 'punctuation' | 'target' | 'timeout' | 'pause';
export type WordObservation = { at: number; final: boolean; start?: number; end?: number; audioThrough?: number; submittedThrough?: number };
export type Segment = {
  text: string; words: Word[]; windowId: string; wordStart: number; stableAt: number; firstInterim?: number; firstWordSeenAt: number;
  committedAt: number; reason: CommitReason; observations: WordObservation[]; eligibleAt: number[];
};
export type SourceFrame = { seq: number; sample: number; offsetMs: number; receivedAt: number; sentToSttAt: number };
export type SegmentTrace = {
  id: number; generation: number; windowId: string; wordStart: number; text: string;
  words: (Word & { firstSeen: WordObservation; eligibleAt: number; onsetFrame?: SourceFrame; endFrame?: SourceFrame })[];
  reason: CommitReason; committedAt: number; queuedAt: number;
  dispatchEligibleAt?: number; blockedByGroup?: number; groupId?: number; abandoned?: boolean;
};
export type Group = {
  id: number; text: string; inputSeq?: number; inputOffsetMs?: number;
  backendReceived?: number; firstInterim?: number; stableAt: number; wordSeenAt: number; submittedAt: number;
  flushAt?: number; firstAudioAt?: number;
  segmentIds?: number[]; providerContext?: string; providerFlush?: number;
  firstSentAt?: number; lastAudioAt?: number; providerDoneAt?: number; outputDoneAt?: number; audioSamples?: number;
  abandoned?: boolean;
};
export type Counters = {
  inputMs: number; sttAudioMs: number; sttConnectionMs: number; chars: number;
  conflicts: number; revisedCommittedWords: number; abandonedWords: number;
  droppedInputMs: number; droppedOutputMs: number; fallbackCount: number; reconnects: number; flushes: number;
};
export type ServerEvent =
  | { type: 'ready'; inputRate: number; outputRate: number; passthrough: boolean }
  | { type: 'state'; service: 'stt' | 'tts'; state: ConnectionState }
  | { type: 'transcript'; stage: 'interim' | 'final' | 'sent'; text: string; at: number }
  | { type: 'firstText'; id: string; at: number; final: boolean; speechNoticeAt?: number }
  | { type: 'conflict'; id: string; committed: string; revised: string; affected: number; groupIds: number[] }
  | { type: 'segment'; segment: SegmentTrace }
  | { type: 'group'; group: Group }
  | { type: 'groupEnd'; id: number }
  | { type: 'stats'; counters: Counters; inputQueueMs: number; outputQueueMs: number; ttsQueue: number }
  | { type: 'resetAudio'; passthrough: boolean }
  | { type: 'error'; message: string; fatal: boolean }
  | { type: 'pong'; clientAt: number; receivedAt: number; sentAt: number }
  | { type: 'done' };

export function packet(id: number, pcm: Int16Array): ArrayBuffer {
  const result = new ArrayBuffer(4 + pcm.length * 2);
  const view = new DataView(result);
  view.setUint32(0, id, true);
  for (let i = 0; i < pcm.length; i++) view.setInt16(4 + i * 2, pcm[i], true);
  return result;
}

export function unpack(bytes: ArrayBufferLike, offset = 0, length = bytes.byteLength - offset) {
  if (length < 6 || (length - 4) % 2 !== 0) throw new Error('Invalid PCM packet');
  const view = new DataView(bytes, offset, length);
  const pcm = new Int16Array((length - 4) / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = view.getInt16(4 + 2 * i, true);
  return { id: view.getUint32(0, true), pcm };
}
