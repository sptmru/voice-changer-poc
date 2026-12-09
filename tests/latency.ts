import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium } from 'playwright';
import type { Benchmark } from '../client/metrics.js';
import { percentiles } from '../shared/statistics.js';

const [url, directory, pair = 'deepgram:cartesia', profiles = 'baseline,ultra', repetitions = '3'] = process.argv.slice(2);
const [stt, tts] = pair.split(':');
const modes = profiles.split(',');
const runs = Number(repetitions);
const fixture = process.env.VOICE_AUDIT_WAV;
const reference = process.env.VOICE_AUDIT_REFERENCE;
const sonicSpeed = process.env.VOICE_AUDIT_SONIC_SPEED;
const maxQueueMs = process.env.VOICE_AUDIT_MAX_QUEUE_MS;
const completed: { file: string; profile: string; row: Benchmark }[] = [];
if (!url || !directory || ![stt, tts].every(value => ['deepgram', 'cartesia'].includes(value)) ||
    !modes.every(value => ['baseline', 'ultra'].includes(value)) || !Number.isSafeInteger(runs) || runs < 1) {
  throw new Error('Usage: npm run test:latency -- URL OUTPUT_DIR [deepgram:cartesia] [baseline,ultra] [3]');
}
await mkdir(directory, { recursive: true });
const fixtureBytes = fixture ? await readFile(fixture)
  : await fetch(new URL('/samples/sustained-speech.wav', url)).then(async response => {
    if (!response.ok) throw new Error('Sample GET returned HTTP ' + response.status);
    return new Uint8Array(await response.arrayBuffer());
  });
const sha256 = createHash('sha256').update(fixtureBytes).digest('hex');
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
  args: ['--autoplay-policy=no-user-gesture-required'],
});
try {
  const page = await browser.newPage({ acceptDownloads: true });
  for (let i = 0; i < runs; i++) {
    for (const profile of i % 2 === 0 ? modes : [...modes].reverse()) {
      await page.goto(url);
      await page.getByRole('button', { name: 'Benchmark', exact: true }).click();
      await page.getByLabel('STT provider').selectOption(stt);
      await page.getByLabel('TTS provider').selectOption(tts);
      const selector = page.getByLabel('Latency profile');
      if (await selector.count()) await selector.selectOption(profile);
      else if (profile !== 'baseline') throw new Error('This build has no ultra latency profile');
      if (sonicSpeed || maxQueueMs) {
        await page.getByText('Segmentation and buffer tuning', { exact: true }).click();
        if (sonicSpeed) await page.getByLabel('Sonic speech rate').fill(sonicSpeed);
        if (maxQueueMs) await page.getByLabel('Playback limit (ms)').fill(maxQueueMs);
      }
      if (fixture) {
        await page.getByLabel('WAV input').setInputFiles(fixture);
        if (reference) await page.getByLabel('Reference transcript (optional)').fill(await readFile(reference, 'utf8'));
      } else {
        await page.getByRole('button', { name: 'Load sustained speech sample' }).click();
        await page.waitForFunction(() => !!document.querySelector<HTMLTextAreaElement>('textarea')?.value);
      }
      if (i !== 0 && !process.env.VOICE_AUDIT_RECORD_ALL) await page.getByLabel('Record WAV tracks locally').uncheck();
      const run = page.getByRole('button', { name: 'Run benchmark' });
      await run.click();
      await page.getByRole('heading', { name: 'Benchmark results' }).waitFor({ timeout: 110_000 });
      const [download] = await Promise.all([
        page.waitForEvent('download'), page.getByRole('button', { name: 'Export JSON' }).click(),
      ]);
      const file = join(directory, profile + '-' + (i + 1));
      await download.saveAs(file + '.json');
      const [row] = JSON.parse(await readFile(file + '.json', 'utf8')) as Benchmark[];
      completed.push({ file, profile, row });
      console.log(JSON.stringify({ file, errors: row.errors, inputMs: row.elapsedInputMs, renderedMs: row.renderedMs,
        latency: row.latencyMs, overflowMs: row.overflowMs, queue: row.buffer, conflicts: row.counters.conflicts }));
      if (await page.getByRole('button', { name: 'Download WAV' }).count() === 3) {
        const [audio] = await Promise.all([
          page.waitForEvent('download'), page.getByRole('button', { name: 'Download WAV' }).nth(2).click(),
        ]);
        await audio.saveAs(file + '-aligned.wav');
      }
      const byProfile = Object.fromEntries([...new Set(modes)].map(mode => {
        const reports = completed.filter(run => run.profile === mode);
        const metricKeys = Object.keys(row.latencyMs) as (keyof Benchmark['latencyMs'])[];
        const pooled = (runs: typeof completed) => Object.fromEntries(metricKeys.map(key =>
          [key, percentiles(runs.flatMap(run => run.row.latencySamplesMs?.[key] ?? []))]));
        return [mode, {
          runs: reports.map(run => ({ file: run.file, errors: run.row.errors, inputMs: run.row.elapsedInputMs,
            synthesizedMs: run.row.synthesizedMs, renderedMs: run.row.renderedMs, quality: run.row.synthesisEditsVsFinal })),
          complete: pooled(reports.filter(run => run.row.errors.length === 0)),
          allIncludingPartial: pooled(reports),
        }];
      }));
      await writeFile(join(directory, 'summary.json'), JSON.stringify({ sha256, stt, tts, byProfile }, null, 2) + '\n');
    }
  }
} finally {
  await browser.close();
}
