export type Recording = { left: Blob; right: Blob; stereo: Blob; duration: number };

function wavHeader(rate: number, channels: number, frames: number) {
  const size = frames * channels * 2;
  const header = new DataView(new ArrayBuffer(44));
  const tag = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i++) header.setUint8(offset + i, value.charCodeAt(i));
  };
  tag(0, 'RIFF'); header.setUint32(4, size + 36, true);
  tag(8, 'WAVE'); tag(12, 'fmt '); header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); header.setUint16(22, channels, true);
  header.setUint32(24, rate, true); header.setUint32(28, rate * channels * 2, true);
  header.setUint16(32, channels * 2, true); header.setUint16(34, 16, true);
  tag(36, 'data'); header.setUint32(40, size, true);
  return header.buffer;
}

export class Tape {
  private blocks: { frame: number; pcm: Int16Array }[] = [];
  constructor(readonly rate: number) {}

  append(frame: number, pcm: Int16Array) { this.blocks.push({ frame, pcm }); }

  finish(): Recording {
    const tracks: [BlobPart[], BlobPart[], BlobPart[]] = [[], [], []];
    let last = 0;
    for (const { frame, pcm } of this.blocks) {
      if (frame > last) {
        for (let track = 0; track < tracks.length; track++) {
          tracks[track].push(new ArrayBuffer((frame - last) * (track === 2 ? 4 : 2)));
        }
      }
      const frames = pcm.length / 2;
      const left = new DataView(new ArrayBuffer(frames * 2));
      const right = new DataView(new ArrayBuffer(frames * 2));
      const stereo = new DataView(new ArrayBuffer(frames * 4));
      for (let i = 0; i < frames; i++) {
        left.setInt16(i * 2, pcm[i * 2], true);
        right.setInt16(i * 2, pcm[i * 2 + 1], true);
        stereo.setInt16(i * 4, pcm[i * 2], true);
        stereo.setInt16(i * 4 + 2, pcm[i * 2 + 1], true);
      }
      tracks[0].push(left.buffer);
      tracks[1].push(right.buffer);
      tracks[2].push(stereo.buffer);
      last = frame + frames;
    }
    this.blocks = [];
    const make = (track: number) => new Blob([wavHeader(this.rate, track === 2 ? 2 : 1, last), ...tracks[track]], { type: 'audio/wav' });
    return { left: make(0), right: make(1), stereo: make(2), duration: last / this.rate };
  }
}

export function download(data: Blob, name: string) {
  const url = URL.createObjectURL(data);
  const anchor = Object.assign(document.createElement('a'), { href: url, download: name });
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
