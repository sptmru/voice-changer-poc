import { readFile } from 'node:fs/promises';
import { loadEnvFile } from 'node:process';
import { z } from 'zod';
import { alignTracks } from '../shared/alignment.js';
import { providerEnv } from './providers.js';

try { loadEnvFile(); } catch (error) {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
}

const timedWord = z.object({ word: z.string(), start: z.number(), end: z.number() });
const transcript = z.object({
  metadata: z.object({ request_id: z.string().optional(), duration: z.number().optional() }).optional(),
  results: z.object({ channels: z.array(z.object({ alternatives: z.array(z.object({ words: z.array(timedWord) })).min(1) })).length(2) }),
});

async function main() {
  const path = process.argv[2];
  if (!path) throw new Error('Usage: npm run align -- aligned-stereo.wav');
  const env = providerEnv(process.env);
  if (!env.keys.deepgram) throw new Error('DEEPGRAM_API_KEY is required for offline alignment');
  const data = await readFile(path);
  if (data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE' ||
      data.toString('ascii', 12, 16) !== 'fmt ' || data.length < 44 || data.readUInt16LE(22) !== 2) {
    throw new Error('Choose the aligned stereo WAV exported by Voice Lab');
  }
  const url = new URL('/v1/listen?model=nova-3&language=en&multichannel=true&smart_format=false', env.deepgramBase.replace('wss:', 'https:'));
  const response = await fetch(url, {
    method: 'POST', headers: { Authorization: `Token ${env.keys.deepgram}`, 'Content-Type': 'audio/wav' },
    body: data, signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok) throw new Error(`Deepgram batch transcription returned HTTP ${response.status}`);
  const result = transcript.parse(await response.json());
  const [original, converted] = result.results.channels.map(channel => channel.alternatives[0].words);
  const analysis = alignTracks(original, converted);
  process.stdout.write(JSON.stringify({
    method: 'Deepgram Nova-3 batch STT on both channels and monotonic word alignment',
    requestId: result.metadata?.request_id, durationSeconds: result.metadata?.duration, ...analysis,
  }, null, 2) + '\n');
}

void main().catch(error => {
  process.stderr.write((error instanceof z.ZodError ? 'Deepgram did not return two word-timestamp channels' : String(error.message)) + '\n');
  process.exitCode = 1;
});
