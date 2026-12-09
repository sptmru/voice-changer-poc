import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import { createApp } from '../server/http.js';
import { Tape } from '../client/recording.js';
import { mockProviders } from './mock-providers.js';

const long = process.argv.includes('--long');
const mock = await mockProviders(long ? { intervalMs: 3200, synthesisMs: 3360 } : { intervalMs: 420, synthesisMs: 170 });
const backend = createApp({ env: mock.env, cartesiaPrice: 65 });
const temp = await mkdtemp(join(tmpdir(), 'voice-lab-'));
try {
  const pulse = new Tape(16000);
  const samples = Int16Array.from({ length: 16000 * 2 * 1.25 }, (_, i) =>
    i % 2 ? Math.round(8500 * Math.sin(Math.floor(i / 2) / 8)) : Math.round(8500 * Math.sin(i / 16)));
  pulse.append(0, samples);
  const fixture = join(temp, 'probe.wav');
  await writeFile(fixture, Buffer.from(await pulse.finish().left.arrayBuffer()));
  backend.app.listen(0, '127.0.0.1');
  await once(backend.app, 'listening');
  const port = (backend.app.address() as AddressInfo).port;
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
      `--use-file-for-fake-audio-capture=${fixture}`, '--autoplay-policy=no-user-gesture-required'],
  });
  const errors: string[] = [];
  try {
    const page = await browser.newPage({ acceptDownloads: true });
    page.on('pageerror', value => errors.push(value.message));
    await page.goto(`http://127.0.0.1:${port}/`);
    const status = page.locator('.status');
    await status.waitFor();
    if (!long) {
      await page.getByLabel('Pipeline').selectOption('passthrough');
      await page.getByRole('button', { name: 'Start', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.status')?.textContent === 'running');
      await page.waitForFunction(() => {
        const meter = document.querySelector<HTMLMeterElement>('meter[aria-label="Rendered output"]');
        return !!meter && meter.value > -50;
      });
      await page.getByRole('button', { name: 'Stop', exact: true }).click();
      await page.waitForFunction(() => document.querySelector('.status')?.textContent === 'finished');
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.getByRole('button', { name: 'Download WAV' }).nth(2).click(),
      ]);
      const file = await download.path();
      const stereo = await readFile(file!);
      assert.equal(stereo.readUInt16LE(22), 2);
      let firstLeft = -1;
      let firstRight = -1;
      for (let i = 44; i + 3 < stereo.length; i += 4) {
        if (firstLeft === -1 && Math.abs(stereo.readInt16LE(i)) > 500) firstLeft = i;
        if (firstRight === -1 && Math.abs(stereo.readInt16LE(i + 2)) > 500) firstRight = i;
      }
      assert.ok(firstLeft >= 44 && firstRight > firstLeft, 'WAV preserves audible output and genuine playback delay');
      await page.getByRole('button', { name: 'Reset', exact: true }).click();
    }

    await page.getByRole('button', { name: 'Benchmark', exact: true }).click();
    await page.getByLabel('TTS provider').selectOption('cartesia');
    await page.getByLabel('Strategy', { exact: true }).selectOption('final-only');
    await page.getByLabel('Audio mode', { exact: true }).selectOption('telephony');
    await page.getByLabel('Record WAV tracks locally').uncheck();
    if (long) {
      await page.getByText('Segmentation and buffer tuning', { exact: true }).click();
      await page.getByLabel('Playback limit (ms)').fill('10000');
      await page.getByRole('button', { name: 'Load sustained speech sample' }).click();
      await page.waitForFunction(() => (document.querySelector('textarea')?.value ?? '').startsWith('Thanks for calling'));
    } else {
      await page.getByLabel('WAV input').setInputFiles(fixture);
      await page.getByLabel('Reference transcript (optional)').fill('mock phrase mock phrase mock phrase');
    }
    await page.getByRole('button', { name: 'Run benchmark' }).click();
    await page.getByRole('heading', { name: 'Benchmark results' }).waitFor({ timeout: long ? 85_000 : 20_000 });
    const [json] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export JSON' }).click(),
    ]);
    const result = JSON.parse(await readFile((await json.path())!, 'utf8'))[0];
    assert.equal(result.settings.mode, 'telephony');
    assert.equal(result.models.tts, 'sonic-3.6');
    assert.ok(result.latencyMs.tts.n > 0);
    assert.ok(result.latencyMs.e2e.n > 0);
    assert.ok(result.renderedMs > 0);
    assert.ok(result.waterfall.some((segment: { groupOnsetMs?: number; groupEndReferenceMs?: number }) =>
      segment.groupOnsetMs !== undefined && segment.groupEndReferenceMs !== undefined && segment.groupOnsetMs >= segment.groupEndReferenceMs));
    assert.ok(result.traces.every((group: { renderedAtFrame?: number; renderedThroughFrame?: number }) =>
      group.renderedAtFrame !== undefined && group.renderedThroughFrame !== undefined && group.renderedThroughFrame > group.renderedAtFrame));
    assert.ok(result.latencyMs.playbackQueue.n > 0);
    await page.getByRole('heading', { name: 'Segment waterfall' }).waitFor();
    await page.getByLabel('Segment', { exact: true }).selectOption({ index: 1 });
    const [trace] = await Promise.all([
      page.waitForEvent('download'), page.getByRole('button', { name: 'Export trace' }).click(),
    ]);
    assert.equal(trace.suggestedFilename(), 'voice-waterfall.json');
    assert.equal(result.errors.length, 0, JSON.stringify(result.errors));
    if (long) {
      assert.ok(result.elapsedInputMs > 60_000);
      assert.ok(result.buffer.growthMs > 350, JSON.stringify(result.buffer));
      assert.ok(result.renderedMs > result.elapsedInputMs, 'Mock conversion is deliberately longer than the source');
    } else {
      assert.equal(result.accuracy.wer, 0);
    }
    assert.deepEqual(errors, []);
    const [csv] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: 'Export CSV' }).click(),
    ]);
    assert.match(await readFile((await csv.path())!, 'utf8'), /tts_p95/);
    process.stdout.write(JSON.stringify({
      path: long ? 'sustained WAV → mock conversion → AudioWorklet' : 'fake microphone passthrough and WAV → mock conversion → AudioWorklet',
      inputMs: result.elapsedInputMs, renderedMs: result.renderedMs, queues: result.buffer, latency: result.latencyMs,
    }, null, 2) + '\n');
  } finally { await browser.close(); }
} finally {
  backend.dispose();
  mock.close();
  await rm(temp, { recursive: true, force: true });
}
