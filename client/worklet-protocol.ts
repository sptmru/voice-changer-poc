export type WorkletInput =
  | { type: 'capture'; start: number; end?: number }
  | { type: 'stopCapture' }
  | { type: 'inputAck' }
  | { type: 'audio'; id: number; pcm: Int16Array }
  | { type: 'groupEnd'; id: number }
  | { type: 'reset' }
  | { type: 'drain' };

export type WorkletOutput =
  | { type: 'pcm'; seq: number; frame: number; pcm: Int16Array }
  | { type: 'captureEnd'; frames: number }
  | { type: 'dropInput'; samples: number }
  | { type: 'queued'; id: number; frame: number; aheadFrames: number }
  | { type: 'render'; id: number; frame: number; prebufferFrames: number; priorAudioFrames: number }
  | { type: 'renderEnd'; id: number; frame: number }
  | { type: 'stats'; inputDb: number; outputDb: number; queuedMs: number; released: number; underruns: number; overflowMs: number; renderedMs: number }
  | { type: 'record'; frame: number; pcm: Int16Array }
  | { type: 'recordLimit' }
  | { type: 'drained'; frame: number };

export type WorkletOptions = {
  inputRate: number;
  outputRate: number;
  frameMs: number;
  playbackMs: number;
  maxQueueMs: number;
  record: boolean;
};
