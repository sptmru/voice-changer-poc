import { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { defaults, effectiveSettings, modelIds, providers, settingsSchema, strategies, ttsSampleRate, voices } from '../shared/protocol.js';
import type { Provider, Settings } from '../shared/protocol.js';
import { benchmarkCsv, bufferTrend, estimateCost, metricLabels, report } from './metrics.js';
import type { Benchmark, BufferPoint, Percentiles } from './metrics.js';
import { download } from './recording.js';
import type { Recording } from './recording.js';
import { beginSession, sampleName } from './session.js';
import type { AudioSource, Snapshot } from './session.js';
import './style.css';

const providerNames: Record<Provider, string> = { deepgram: 'Deepgram', cartesia: 'Cartesia' };
const strategyNames: Record<Settings['strategy'], string> = {
  'final-only': 'Final-only', 'stable-prefix': 'Stable-prefix', adaptive: 'Adaptive',
};
const numberFields = [
  ['frameMs', 'Input frame (ms)', 10, 100, 1],
  ['stableWords', 'Minimum stable words', 1, 16, 1],
  ['interimMatches', 'Matching interim results', 2, 8, 1],
  ['minSegmentWords', 'Minimum segment words', 1, 24, 1],
  ['segmentWords', 'Target segment words', 1, 24, 1],
  ['maxWaitMs', 'Maximum stable text wait (ms)', 50, 3000, 10],
  ['localSilenceDb', 'Local silence (dBFS)', -75, -15, 1],
  ['playbackMs', 'Playback prebuffer (ms)', 0, 500, 5],
  ['maxQueueMs', 'Playback limit (ms)', 1000, 10000, 100],
] as const;
type NumberField = typeof numberFields[number] | readonly ['endpointMs' | 'cartesiaTimeoutMs' | 'cartesiaEndThreshold' | 'sonicSpeed', string, number, number, number];

const ms = (value?: number) => value === undefined ? '—' : `${Math.round(value)} ms`;
const count = (value?: number) => value === undefined ? '—' : value.toLocaleString();
const money = (value?: number) => value === undefined ? '—' : '$' + value.toFixed(4);
const percent = (value?: number) => value === undefined ? '—' : `${(value * 100).toFixed(1)}%`;

function AudioTrack({ label, blob, name }: { label: string; blob: Blob; name: string }) {
  const [url, setUrl] = useState('');
  useEffect(() => {
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return <div className="track">
    <strong>{label}</strong>
    <audio aria-label={label} controls preload="metadata" src={url || undefined} />
    <button onClick={() => download(blob, name)} className="small">Download WAV</button>
  </div>;
}

function Signal({ label, level = -90 }: { label: string; level?: number }) {
  return <div className="signal">
    <div><span>{label}</span><strong>{Math.round(level)} dBFS</strong></div>
    <meter min={-90} max={0} low={-62} high={-5} optimum={-18} value={level} aria-label={label} />
  </div>;
}

function PercentileTable({ values }: { values?: Record<string, Percentiles> }) {
  return <table className="measurements">
    <thead><tr><th>Stage</th><th>N</th><th>p50</th><th>p95</th><th>p99</th></tr></thead>
    <tbody>{Object.entries(metricLabels).map(([key, title]) => {
      const row = values?.[key];
      return <tr key={key}><th>{title}</th><td>{count(row?.n)}</td><td>{ms(row?.p50)}</td><td>{ms(row?.p95)}</td><td>{ms(row?.p99)}</td></tr>;
    })}</tbody>
  </table>;
}

function BufferChart({ points }: { points: BufferPoint[] }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const plot = canvas.current?.getContext('2d');
    if (!plot) return;
    const { width, height } = plot.canvas;
    plot.clearRect(0, 0, width, height);
    if (!points.length) return;
    const maxY = Math.max(100, ...points.flatMap(p => [p.playback, p.transport, p.input]));
    const maxX = Math.max(1000, points.at(-1)?.at ?? 0);
    plot.font = '17px monospace';
    plot.fillStyle = '#afbdc8';
    plot.fillText(`${Math.ceil(maxY)} ms`, 4, 17);
    plot.fillText(`${Math.round(maxX / 1000)} s`, width - 58, height - 4);
    plot.strokeStyle = '#334350';
    plot.strokeRect(54, 6, width - 64, height - 29);
    for (const [key, color] of [['transport', '#999ef5'], ['playback', '#78e1be'], ['input', '#eeb477']] as const) {
      plot.strokeStyle = color;
      plot.lineWidth = 2;
      plot.beginPath();
      points.forEach((point, index) => {
        const x = 54 + point.at / maxX * (width - 64);
        const y = height - 23 - point[key] / maxY * (height - 29);
        if (!index) plot.moveTo(x, y); else plot.lineTo(x, y);
      });
      plot.stroke();
    }
  }, [points]);
  return <div>
    <canvas ref={canvas} width="760" height="135" role="img" aria-label="Queue duration in milliseconds over elapsed seconds" />
    <div className="legend"><span>Worklet playback</span><span>Backend awaiting playback credit</span><span>Input transport</span></div>
  </div>;
}

type WaterfallData = Pick<Benchmark, 'waterfall' | 'traces'> & { audioRate: number };

function SegmentWaterfall({ data }: { data: WaterfallData }) {
  const [selected, setSelected] = useState(0);
  const item = data.waterfall[selected] ?? data.waterfall[0];
  if (!item) return null;
  const group = data.traces.find(trace => trace.id === item.groupId);
  const { stages } = item;
  const head = item.isGroupHead;
  const phases = [
    ['Capture to browser send', stages.captureToSend],
    ['Uplink (estimate)', stages.uplink],
    ['Backend receipt to STT send', stages.frameToSttSend],
    ['STT send to first recognition', stages.stt],
    ['Recognition to eligibility', stages.recognizeToEligible],
    ['Eligibility to text commitment', stages.eligibleToCommit],
    ['Commitment to dispatch eligibility', stages.grouping],
    ['Dispatch eligibility to TTS dispatch', stages.dispatchGate],
    ['TTS submit to flush', stages.submitToFlush],
    ['Flush to first PCM for group', head ? stages.tts : undefined],
    ['First PCM to backend send', head ? stages.outputHold : undefined],
    ['Downlink (estimate)', head ? stages.downlink : undefined],
    ['Browser arrival to worklet enqueue', head ? stages.workletDelivery : undefined],
    ['Earlier PCM played before group', head ? stages.playbackQueue : undefined],
    ['Prebuffer wait', head ? stages.prebuffer : undefined],
    ['Worklet scheduling remainder', head ? stages.workletRemainder : undefined],
  ] as const;
  const total = Math.max(1, phases.reduce((sum, [, value]) => sum + Math.max(0, value ?? 0), 0));
  let elapsed = 0;
  return <section className="waterfall">
    <div className="section-title"><h3>Segment waterfall</h3>
      <button className="small" onClick={() => download(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }), 'voice-waterfall.json')}>Export trace</button>
    </div>
    <label>Segment<select aria-label="Segment" value={item.id} onChange={event => setSelected(data.waterfall.findIndex(segment => segment.id === Number(event.target.value)))}>
      {data.waterfall.map(segment => <option key={segment.id} value={segment.id}>{segment.id} · {segment.text}</option>)}
    </select></label>
    <p className="hint">STT window {item.windowId} · {item.reason} · {item.groupId ? 'TTS group ' + item.groupId : 'No TTS group'}
      {item.abandoned || group?.abandoned ? ' · abandoned' : ''}
      {item.blockedByGroup ? ' · waited for group ' + item.blockedByGroup : ''}
      {item.groupId && !head ? ' · see the first segment in this group for PCM and render timing' : ''}</p>
    <div className="table-scroll"><table>
      <thead><tr><th>Stage</th><th>Duration</th><th>Elapsed phases</th></tr></thead>
      <tbody>{phases.map(([label, duration]) => {
        const start = elapsed;
        const width = Math.max(0, duration ?? 0);
        elapsed += width;
        return <tr key={label}><th>{label}</th><td>{ms(duration)}</td><td className="phase-track">
          {duration !== undefined && <span style={{ marginInlineStart: `${100 * start / total}%`, width: `${100 * width / total}%` }} />}
        </td></tr>;
      })}</tbody>
    </table></div>
    {head && <p className="hint">Source onset → render {ms(item.groupOnsetMs)} · source end → render {ms(item.groupEndReferenceMs)}
      {' · '}synthesized group PCM {ms(group?.audioSamples === undefined ? undefined : group.audioSamples * 1000 / ttsSampleRate)}
      {' · '}render span {ms(group?.renderedThroughFrame === undefined || group.renderedAtFrame === undefined
        ? undefined : (group.renderedThroughFrame - group.renderedAtFrame) * 1000 / data.audioRate)}</p>}
  </section>;
}

function App() {
  const [settings, setSettings] = useState(defaults);
  const [record, setRecord] = useState(true);
  const [microphone, setMicrophone] = useState('');
  const [microphones, setMicrophones] = useState<MediaDeviceInfo[]>([]);
  const [file, setFile] = useState<File>();
  const [fixture, setFixture] = useState(false);
  const [reference, setReference] = useState('');
  const [config, setConfig] = useState<{ available: Provider[]; cartesiaPrice: number }>();
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [recording, setRecording] = useState<Recording>();
  const [points, setPoints] = useState<BufferPoint[]>([]);
  const [rows, setRows] = useState<Benchmark[]>([]);
  const [message, setMessage] = useState('');
  const [progress, setProgress] = useState('');
  const [selectedReport, setSelectedReport] = useState(0);
  const [operators, setOperators] = useState(1);
  const [matrix, setMatrix] = useState(false);
  const [bothModes, setBothModes] = useState(false);
  const [compareProfiles, setCompareProfiles] = useState(false);
  const [liveTrace, setLiveTrace] = useState<WaterfallData>();
  const fileInput = useRef<HTMLInputElement>(null);
  const active = useRef<ReturnType<typeof beginSession> | undefined>(undefined);
  const benchmark = useRef<AbortController | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const sessionSettings = useRef(settings);
  const [mode, setMode] = useState<'live' | 'benchmark'>('live');

  useEffect(() => {
    void fetch('/api/config').then(response => {
      if (!response.ok) throw new Error();
      return response.json();
    }).then(setConfig).catch(() => setMessage('Backend configuration is unavailable'));
    const devices = navigator.mediaDevices;
    const refresh = () => void devices?.enumerateDevices().then(items => setMicrophones(items.filter(item => item.kind === 'audioinput'))).catch(() => {});
    refresh();
    devices?.addEventListener('devicechange', refresh);
    return () => devices?.removeEventListener('devicechange', refresh);
  }, []);

  function patch<K extends keyof Settings>(key: K, value: Settings[K]) {
    setSettings(previous => ({ ...previous, [key]: value, ...(key === 'tts' ? { voice: voices[value as Provider][0].id } : {}) }));
  }

  function run(override: Settings, source: AudioSource, save: boolean, context?: AudioContext) {
    sessionSettings.current = override;
    const handle = beginSession({ settings: override, source, record: save, change: setSnapshot, context });
    active.current = handle;
    return handle.finished.then(result => {
      if (active.current === handle) active.current = undefined;
      setPoints(result.points);
      if (result.recording?.duration) setRecording(result.recording);
      void navigator.mediaDevices?.enumerateDevices().then(items => setMicrophones(items.filter(item => item.kind === 'audioinput'))).catch(() => {});
      return result;
    });
  }

  function valid() {
    const checked = settingsSchema.safeParse(settings);
    if (!checked.success) {
      setMessage(checked.error.issues.map(issue => `${issue.path.join('.') || 'Settings'} ${issue.message}`).join(' · '));
      return undefined;
    }
    return checked.data;
  }

  async function start() {
    const checked = valid();
    if (!checked || busy) return;
    const source = file ?? (fixture ? { sample: true } as const : { microphone });
    setBusy(true); setPoints([]); setRecording(undefined); setMessage(''); setLiveTrace(undefined);
    try {
      const { latency } = await run(effectiveSettings(checked), source, record);
      setLiveTrace({ waterfall: latency.waterfall(), traces: [...latency.traces.values()], audioRate: latency.rate });
    }
    finally { setBusy(false); }
  }

  async function runBenchmark() {
    const checked = valid();
    if (!checked || busy) return;
    const source = file ?? (fixture ? { sample: true } as const : undefined);
    if (!source) { setMessage('Choose a WAV or load the sustained speech sample'); return; }
    const available = config?.available ?? [];
    const pairs = matrix ? available.flatMap(stt => available.map(tts => ({ stt, tts })))
      : available.includes(checked.stt) && available.includes(checked.tts) ? [{ stt: checked.stt, tts: checked.tts }] : [];
    if (!pairs.length) { setMessage('Configure API keys for the provider pair before running a benchmark'); return; }
    const profiles = compareProfiles ? ['baseline', 'ultra'] as const : [checked.profile];
    const audioModes = bothModes ? ['wideband', 'telephony'] as const : [checked.mode];
    const combinations = pairs.flatMap(({ stt, tts }) => profiles.flatMap(profile => {
      const selectedStrategies = matrix && profile === 'baseline' ? strategies : [checked.strategy];
      return selectedStrategies.flatMap(strategy => audioModes.map(mode => effectiveSettings({
        ...checked, stt, tts, profile, strategy, mode, routing: 'convert', fallback: false,
        voice: tts === checked.tts ? checked.voice : voices[tts][0].id,
      })));
    }));
    const controller = new AbortController();
    benchmark.current = controller;
    setBusy(true); setRows([]); setSelectedReport(0); setRecording(undefined); setMessage('');
    let context: AudioContext | undefined;
    try {
      context = new AudioContext({ latencyHint: 'interactive' });
      await context.resume();
      const completed: Benchmark[] = [];
      for (const [index, combination] of combinations.entries()) {
        if (controller.signal.aborted) break;
        setProgress(`Run ${index + 1} of ${combinations.length} · ${providerNames[combination.stt]} → ${providerNames[combination.tts]} · ${combination.profile === 'ultra' ? 'Ultra-low latency' : strategyNames[combination.strategy]}`);
        const result = await run(combination, source, record && combinations.length === 1, context);
        const value = result.snapshot;
        completed.push(report({
          file: file?.name ?? sampleName, settings: combination, counters: value.counters, latency: result.latency, points: result.points,
          reference, finalText: value.finalText, sentText: value.sentText, underruns: value.underruns, overflowMs: value.overflowMs,
          elapsedInputMs: value.elapsedInputMs, renderedMs: value.renderedMs, clientDroppedMs: value.clientDroppedMs,
          postRenderConflicts: value.postRenderConflicts,
          errors: value.status === 'cancelled' ? [...value.errors, 'Cancelled'] : value.errors,
          cartesiaPrice: config?.cartesiaPrice ?? 65,
        }));
        setRows([...completed]);
      }
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Benchmark failed');
    } finally {
      if (context?.state !== 'closed') await context?.close();
      setProgress(''); setBusy(false);
      benchmark.current = undefined;
    }
  }

  function reset() {
    setSettings(defaults); setSnapshot(undefined); setPoints([]); setRows([]); setRecording(undefined);
    setMessage(''); setFile(undefined); setFixture(false); setReference(''); setLiveTrace(undefined);
    if (fileInput.current) fileInput.current.value = '';
  }

  async function loadFixture() {
    setFile(undefined);
    setFixture(true);
    if (fileInput.current) fileInput.current.value = '';
    try {
      const response = await fetch('/samples/sustained-speech.txt');
      if (!response.ok) throw new Error();
      setReference((await response.text()).trim());
    } catch { setMessage('Fixture reference transcript is unavailable'); }
  }

  const model = modelIds(settings);
  const ultra = settings.profile === 'ultra' && (mode === 'benchmark' || settings.routing === 'convert');
  const pricing = snapshot && estimateCost(sessionSettings.current, snapshot.counters, config?.cartesiaPrice ?? 65, snapshot.elapsedInputMs || snapshot.counters.inputMs + snapshot.clientDroppedMs);
  const detail = rows[selectedReport];
  const status = busy ? snapshot?.status ?? 'opening' : snapshot?.status ?? 'idle';
  const displayFields: NumberField[] = [
    ...numberFields,
    ...(settings.tts === 'cartesia' ? [['sonicSpeed', 'Sonic speech rate', 0.6, 1.5, 0.05] as const] : []),
    ...(settings.stt === 'deepgram' ? [['endpointMs', 'Deepgram silence endpoint (ms)', 10, 3000, 10] as const]
      : [['cartesiaTimeoutMs', 'Cartesia turn timeout (ms)', 640, 11200, 10] as const,
        ['cartesiaEndThreshold', 'Cartesia end threshold', 0.05, 0.5, 0.01] as const]),
  ];

  return <main>
    <header className="masthead">
      <div><h1>Australian English Voice Lab</h1><p>Live speech conversion and streaming latency</p></div>
      <span className={`status ${busy ? 'active' : ''}`} aria-live="polite">{status}</span>
    </header>

    <nav aria-label="Test mode">
      <button className={mode === 'live' ? 'selected' : ''} disabled={busy} onClick={() => setMode('live')}>Live test</button>
      <button className={mode === 'benchmark' ? 'selected' : ''} disabled={busy} onClick={() => setMode('benchmark')}>Benchmark</button>
    </nav>

    <div className="layout">
      <aside className="panel settings">
        <h2>Session settings</h2>
        <fieldset disabled={busy}>
          <div className="fields">
            <label>STT provider<select value={settings.stt} onChange={event => patch('stt', event.target.value as Provider)}>
              {providers.map(provider => <option key={provider} value={provider}>{providerNames[provider]}</option>)}
            </select><small>{model.stt}{config && !config.available.includes(settings.stt) ? ' · API key missing' : ''}</small></label>
            <label>TTS provider<select value={settings.tts} onChange={event => patch('tts', event.target.value as Provider)}>
              {providers.map(provider => <option key={provider} value={provider}>{providerNames[provider]}</option>)}
            </select><small>{model.tts}{config && !config.available.includes(settings.tts) ? ' · API key missing' : ''}</small></label>
            <label>Australian voice<select value={settings.voice} onChange={event => patch('voice', event.target.value)}>
              {voices[settings.tts].map(voice => <option key={voice.id} value={voice.id}>{voice.name} · en-AU</option>)}
            </select></label>
            <label>Audio mode<select aria-label="Audio mode" value={settings.mode} onChange={event => patch('mode', event.target.value as Settings['mode'])}>
              <option value="wideband">Wideband</option><option value="telephony">Telephony · 8 kHz μ-law</option>
            </select></label>
            <label>Latency profile<select value={settings.profile} onChange={event => patch('profile', event.target.value as Settings['profile'])}>
              <option value="baseline">Baseline</option><option value="ultra">Ultra-low latency (experimental)</option>
            </select></label>
            <label>Strategy<select aria-label="Strategy" disabled={ultra && !compareProfiles} value={settings.strategy} onChange={event => patch('strategy', event.target.value as Settings['strategy'])}>
              {strategies.map(strategy => <option key={strategy} value={strategy}>{strategyNames[strategy]}</option>)}
            </select></label>
            <label>Flush policy<select disabled={ultra && !compareProfiles} value={settings.flush} onChange={event => patch('flush', event.target.value as Settings['flush'])}>
              <option value="segment">Each segment</option><option value="adaptive">Adaptive grouping</option><option value="utterance">Pause or timeout</option>
            </select></label>
            {mode === 'live' && <label>Pipeline<select value={settings.routing} onChange={event => patch('routing', event.target.value as Settings['routing'])}>
              <option value="convert">Accent conversion</option><option value="passthrough">Original passthrough</option>
            </select></label>}
            {mode === 'live' && <label>Microphone<select value={microphone} onChange={event => setMicrophone(event.target.value)} disabled={!!file || fixture}>
              <option value="">System default</option>
              {microphones.filter(device => device.deviceId).map((device, index) => <option key={device.deviceId} value={device.deviceId}>{device.label || `Microphone ${index + 1}`}</option>)}
            </select></label>}
          </div>
          <details>
            <summary>Segmentation and buffer tuning</summary>
            <div className="fields compact">
              {displayFields.map(([key, label, min, max, step]) => <label key={key}>{label}
                <input type="number" min={min} max={max} step={step} value={Number.isFinite(settings[key]) ? settings[key] : ''}
                  disabled={ultra && !compareProfiles && ['frameMs', 'stableWords', 'interimMatches', 'minSegmentWords', 'segmentWords', 'maxWaitMs', 'playbackMs', 'endpointMs'].includes(key)}
                  onChange={event => patch(key, event.currentTarget.valueAsNumber)} />
              </label>)}
            </div>
          </details>
          <label className="file">WAV input<input ref={fileInput} type="file" accept=".wav,audio/wav,audio/x-wav" onChange={event => {
            setFile(event.target.files?.[0]); setFixture(false); setReference('');
          }} /></label>
          <div className="source-actions">
            <button type="button" className="small" onClick={() => void loadFixture()}>Load sustained speech sample</button>
            {(file || fixture) && <button className="small" onClick={() => {
              setFile(undefined); setFixture(false); setReference(''); if (fileInput.current) fileInput.current.value = '';
            }}>Clear WAV</button>}
          </div>
          {fixture && <small className="source-name">Sustained speech sample · 62 seconds</small>}
          <label className="toggle"><input type="checkbox" checked={record} onChange={event => setRecord(event.target.checked)} />Record WAV tracks locally</label>
          {mode === 'live' && <label className="toggle"><input type="checkbox" checked={settings.fallback}
            onChange={event => patch('fallback', event.target.checked)} />Fall back to original audio</label>}
          {mode === 'benchmark' && <>
            <label>Reference transcript (optional)<textarea value={reference} onChange={event => setReference(event.target.value)} rows={4} maxLength={40000} /></label>
            <label className="toggle"><input type="checkbox" checked={matrix} onChange={event => setMatrix(event.target.checked)} />All configured provider pairs × all strategies</label>
            <label className="toggle"><input type="checkbox" checked={bothModes} onChange={event => setBothModes(event.target.checked)} />Run both audio modes</label>
            <label className="toggle"><input type="checkbox" checked={compareProfiles} onChange={event => setCompareProfiles(event.target.checked)} />Compare baseline and ultra-low latency</label>
          </>}
        </fieldset>
        {ultra && <p className="hint">10 ms input frames and playback prebuffer. Commits eligible interim text immediately.
          {settings.tts === 'deepgram' ? ' Aura-2 allows 20 forced flushes per minute.' : ' Sonic continues a shared context with up to four groups in flight.'}</p>}
        <div className="controls">
          <button className="primary" disabled={busy} onClick={() => void (mode === 'live' ? start() : runBenchmark())}>{mode === 'live' ? 'Start' : 'Run benchmark'}</button>
          <button disabled={!busy} onClick={() => { benchmark.current?.abort(); active.current?.stop(); }}>Stop</button>
          {busy ? <button onClick={() => { benchmark.current?.abort(); active.current?.cancel(); }}>Cancel</button>
            : <button onClick={reset}>Reset</button>}
        </div>
        {mode === 'live' && !file && !fixture && <p className="hint">Use headphones when testing with a live microphone.</p>}
        {(message || progress) && <p role="status" className="hint">{message || progress}</p>}
      </aside>

      <div className="workspace">
        <section className="panel">
          <div className="section-title"><h2>Audio and transport</h2>
            <span className="mode-indicator">{snapshot?.passthrough ? 'Passthrough' : 'Conversion'}</span>
          </div>
          <div className="signals">
            <Signal label="Original input" level={snapshot?.inputDb} />
            <Signal label="Rendered output" level={snapshot?.outputDb} />
          </div>
          <div className="statistics">
            <div><small>STT connection</small><strong>{snapshot?.states.stt ?? 'idle'}</strong></div>
            <div><small>TTS connection</small><strong>{snapshot?.states.tts ?? 'idle'}</strong></div>
            <div><small>Input transport</small><strong>{ms(snapshot && snapshot.inputQueueMs + snapshot.browserUploadMs)}</strong></div>
            <div><small>Playback queue</small><strong>{ms(snapshot?.playbackMs)}</strong></div>
            <div><small>Awaiting playback credit</small><strong>{ms(snapshot?.outputQueueMs)}</strong></div>
            <div><small>TTS text queue</small><strong>{count(snapshot?.ttsQueue)}</strong></div>
            <div><small>Playback underruns</small><strong>{count(snapshot?.underruns)}</strong></div>
            <div><small>Committed text conflicts</small><strong>{count(snapshot?.counters.conflicts)}</strong></div>
            <div><small>Conflicts after playback began</small><strong>{count(snapshot?.postRenderConflicts)}</strong></div>
            <div><small>Dropped input</small><strong>{ms(snapshot && snapshot.clientDroppedMs + snapshot.counters.droppedInputMs)}</strong></div>
          </div>
          {!!snapshot?.errors.length && <ul className="issues" aria-label="Processing errors">{snapshot.errors.map((error, index) => <li key={index}>{error}</li>)}</ul>}
        </section>

        <section className="panel">
          <h2>Transcripts</h2>
          <div className="transcripts">
            <article><h3>Interim</h3><div className="text interim">{snapshot?.interim || '—'}</div></article>
            <article><h3>Final</h3><div className="text">{snapshot?.finalText || '—'}</div></article>
            <article><h3>Sent to TTS</h3><div className="text sent">{snapshot?.sentText || '—'}</div></article>
          </div>
          {!!snapshot?.conflicts.length && <details><summary>Commitment conflicts</summary><ul className="issues">
            {snapshot.conflicts.map((conflict, index) => <li key={index}>{conflict}</li>)}
          </ul></details>}
        </section>

        <section className="panel">
          <h2>Latency</h2>
          <PercentileTable values={snapshot?.latency} />
          <p className="hint">p95 requires 20 samples. p99 requires 100. The word-to-render estimate needs a source word timestamp and excludes device output latency.</p>
        </section>

        <section className="panel">
          <h2>Usage estimate</h2>
          <div className="statistics">
            <div><small>STT submitted audio</small><strong>{ms(snapshot?.counters.sttAudioMs)}</strong></div>
            <div><small>STT connected time</small><strong>{ms(snapshot?.counters.sttConnectionMs)}</strong></div>
            <div><small>TTS characters</small><strong>{count(snapshot?.counters.chars)}</strong></div>
            <div><small>USD / input minute</small><strong>{money(pricing?.usdPerMinute)}</strong></div>
            <div><small>USD / input hour</small><strong>{money(pricing?.usdPerHour)}</strong></div>
            <div><small>Cartesia credits</small><strong>{count(pricing && Math.ceil(pricing.credits))}</strong></div>
          </div>
          <label className="operators">Concurrent operators<input type="number" min="1" max="1000" value={operators}
            onChange={event => setOperators(Math.max(1, Math.min(1000, Number(event.target.value) || 1)))} />
            <strong>{money(pricing?.usdPerHour === undefined ? undefined : operators * pricing.usdPerHour)} / hour at measured usage</strong>
          </label>
        </section>

        {(recording || points.length > 0) && <section className="panel">
          <h2>{recording ? 'Recordings and playback queues' : 'Playback queues'}</h2>
          {recording && <div className="track-list">
            <AudioTrack label="Original" blob={recording.left} name="original.wav" />
            <AudioTrack label="Converted" blob={recording.right} name="converted.wav" />
            <AudioTrack label="Aligned stereo · original left, converted right" blob={recording.stereo} name="aligned-stereo.wav" />
          </div>}
          {points.length > 0 && <><BufferChart points={points} /><p className="hint">Peak queue {ms(bufferTrend(points, snapshot?.elapsedInputMs ?? 0).peakMs)}</p></>}
        </section>}
      </div>
    </div>

    {mode === 'live' && !!liveTrace?.waterfall.length && <section className="panel comparison"><SegmentWaterfall data={liveTrace} /></section>}
    {!!rows.length && <section className="panel comparison">
      <div className="section-title"><h2>Benchmark results</h2><div className="controls">
        <button onClick={() => download(new Blob([JSON.stringify(rows, null, 2)], { type: 'application/json' }), 'voice-benchmark.json')}>Export JSON</button>
        <button onClick={() => download(new Blob([benchmarkCsv(rows)], { type: 'text/csv' }), 'voice-benchmark.csv')}>Export CSV</button>
      </div></div>
      <div className="table-scroll"><table>
        <thead><tr><th>Provider pair</th><th>Profile</th><th>Audio</th><th>TTS p50</th><th>E2E est. p50</th><th>WER</th><th>Missing / duplicates</th><th>Conflicts</th><th>Underruns</th><th>Peak queue</th><th>USD / hour</th></tr></thead>
        <tbody>{rows.map((row, index) => <tr key={index} data-selected={selectedReport === index}>
          <th><button className="table-button" onClick={() => setSelectedReport(index)} aria-label={`Open run ${index + 1}`}>{providerNames[row.settings.stt]} → {providerNames[row.settings.tts]}</button></th>
          <td>{row.settings.profile === 'ultra' ? 'Ultra-low latency' : strategyNames[row.settings.strategy]}</td><td>{row.settings.mode}</td>
          <td>{ms(row.latencyMs.tts.p50)}</td><td>{ms(row.latencyMs.e2e.p50)}</td><td>{percent(row.accuracy?.wer)}</td>
          <td>{row.synthesisEditsVsFinal.omissions} / {row.synthesisEditsVsFinal.duplicates}</td><td>{row.counters.conflicts}</td>
          <td>{row.underruns}</td><td>{ms(row.buffer.peakMs)}</td><td>{money(row.cost.usdPerHour)}{row.errors.length ? ' · partial' : ''}</td>
        </tr>)}</tbody>
      </table></div>
      {detail && <div className="detail"><div>
        <h3>{detail.models.stt} → {detail.models.tts}</h3>
        <p>Voice <code>{detail.voice}</code></p>
        <p>Queue growth during input <strong>{ms(detail.buffer.growthMs)}</strong></p>
        <p>Input <strong>{ms(detail.elapsedInputMs)}</strong> · synthesized PCM <strong>{ms(detail.synthesizedMs)}</strong> · rendered PCM <strong>{ms(detail.renderedMs)}</strong></p>
        <p>STT versus reference · missing {count(detail.accuracy?.omissions)} · duplicates {count(detail.accuracy?.duplicates)}</p>
        <p>TTS input versus STT final · missing {count(detail.synthesisEditsVsFinal.omissions)} · duplicates {count(detail.synthesisEditsVsFinal.duplicates)}</p>
        <p>{money(detail.cost.usdPerMinute)} / minute · {money(detail.cost.usdPerHour)} / hour</p>
        {!!detail.errors.length && <ul className="issues">{detail.errors.map((error, index) => <li key={index}>{error}</li>)}</ul>}
        <BufferChart points={detail.bufferSeries} />
      </div><PercentileTable values={detail.latencyMs} /></div>}
      {detail && <SegmentWaterfall key={selectedReport} data={{ waterfall: detail.waterfall, traces: detail.traces, audioRate: detail.audioRates.browserSampleRate }} />}
    </section>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<App />);
