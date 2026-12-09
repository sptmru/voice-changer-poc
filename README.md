# Australian English Voice Lab

A standalone POC for evaluating live English speech conversion with managed streaming STT and Australian English TTS. Use the same input to compare provider pairs, text stabilization strategies, audio quality, latency, and estimated cost. The browser can run the full audio transport in passthrough with zero API keys.

## Quick start

Requires Node.js 22.13 or later and a current browser with AudioWorklet. The browser smoke tests use Chromium.

```sh
npm ci
cp .env.example .env
npm run dev
```

Open [the Vite dashboard](http://127.0.0.1:5173). To verify microphone and playback first, wear headphones, select **Original passthrough**, and press **Start**. The first run may require microphone permission. For accent conversion, set the relevant provider keys in `.env`, restart the backend, select **Accent conversion**, and choose the STT provider, TTS provider, and Australian voice independently. A single key supports that provider's STT and TTS. Two keys enable cross-provider comparisons.

Serve the production build and WebSocket on one port with the following commands.

```sh
npm run build
npm start
```

Open [the production dashboard](http://127.0.0.1:5231). To launch the same production build with Docker Compose, use `docker compose up --build` and the same loopback URL. Compose binds the published port to `127.0.0.1`.

| Variable | Purpose |
| --- | --- |
| `HOST` | Node bind address, defaults to `127.0.0.1`. Compose binds publicly inside the container and only to loopback on the Docker host. |
| `PORT` | Backend port, defaults to `5231`. In Compose it sets the published host port. |
| `DEEPGRAM_API_KEY` | Server-side key for Nova-3 and Aura-2. |
| `DEEPGRAM_REGION` | `global` (default), `us`, `eu`, `au`, or `in`. |
| `CARTESIA_API_KEY` | Server-side standard API key for Ink 2 and Sonic 3.6. |
| `ALLOWED_ORIGIN` | Exact browser origin for an HTTPS reverse proxy or other trusted development origin, including its non-default port. |
| `CARTESIA_USD_PER_MILLION` | USD per million credits for estimates. The default `65` uses published Pro overage valuation. Set `45` for Startup or `38` for Scale overage. |

Loopback HTTP supports microphone access. Remote use requires HTTPS, WSS, and WebSocket upgrade forwarding on `/stream`. Set `ALLOWED_ORIGIN` to the public HTTPS origin. Run behind a private network or an access-controlled proxy for remote tests. The POC has no application authentication. Keep keys on the backend, with no `VITE_` prefix. Audio and transcripts are processed in memory. The app does not persist them on the backend. Live conversion sends audio to the selected STT service and recognized text to the selected TTS service.

## Pipeline

```text
Microphone or paced WAV
  → capture AudioWorklet
  → binary PCM16LE WebSocket
  → Node session / STT WebSocket
  → text stabilizer + ordered synthesis groups
  → TTS WebSocket / PCM resampling
  → binary PCM16LE WebSocket
  → bounded playback AudioWorklet
```

Each binary browser packet carries a little-endian 32-bit capture sequence or synthesis group ID followed by mono PCM16LE samples. JSON carries session commands, settings, timing events and playback credit. Browser device rate is independent of the wire rate. Wideband uses 16 kHz STT input and 24 kHz TTS playback transport. Telephony uses 8 kHz input and playback transport, with real G.711 μ-law encode/decode applied to STT input and downsampled TTS output. The browser restores both outputs to its AudioContext rate for playback. The lightweight resampler uses area averaging when downsampling and interpolation when upsampling.

A session owns its sockets and queues. `ProviderFactory`, `SttStream`, and `TtsStream` in [server/providers.ts](server/providers.ts) define the provider boundary. To add a native speech-to-speech path, route PCM input and audio output at the session level and reuse the browser transport, recording, and rendering. There are no outbound-dialer or SIP dependencies. The telephony mode evaluates codec and bandwidth effects.

## Tuning

Changes are applied at **Start** with fresh provider connections. **Stop** closes capture, finalizes STT, and drains queued playback. **Cancel** clears the session immediately. **Reset** clears the dashboard and restores defaults when idle.

- **Baseline** uses the configurable stabilization and flush policies below. It is the default profile.
- **Ultra-low latency (experimental)** uses 10 ms input frames, a 10 ms playback prebuffer, and a 120 ms Nova endpoint. It commits Ink updates immediately. For Nova it commits the interim prefix immediately and holds the last token until it repeats, is finalized, or has confidence of at least 0.9 and 120 ms of subsequent source audio. It does not wait for punctuation or a text timer. Every committed segment goes to TTS as soon as the provider submission window permits.
- **Sonic** supports up to four pending groups on one context in Ultra, with immediate continuation and ordered playback. Aura uses one in-flight flush on its persistent socket and retains its 20-flush rolling limit. **Sonic speech rate** is an explicit experiment with a default of 1×. Raising it changes the generated audio.

- **Final-only** sends provider-final text, including Deepgram's finalized windows before a speech endpoint. For Cartesia it waits for `turn.end`.
- **Stable-prefix** compares normalized lexical tokens across consecutive providers' hypotheses. It waits for the configured number of matching updates and commits enough stable words for a segment or an elapsed wait. Surface text retains the available spelling and punctuation.
- **Adaptive** also responds to stable punctuation, local audio pauses, and provider pause signals. The minimum segment length applies to interim commits. Finalized or end-of-utterance tails may be shorter. The timer never commits an unstable prefix.
- **Minimum stable words** defaults to 2, **minimum segment words** to 2, **matching interim results** to 2, **target segment words** to 6, and **maximum stable text wait** to 350 ms. The timer starts when a prefix first qualifies.
- **Deepgram silence endpoint** defaults to 300 ms. **Cartesia turn timeout** defaults to 5,600 ms without new text and **end threshold** to 0.30. The app's separate **local silence** threshold defaults to −42 dBFS and informs Adaptive segmentation and its activity watchdog.
- **Each segment** dispatches promptly. **Adaptive grouping** coalesces for up to 220 ms by default and dispatches earlier at an utterance boundary or when enough words are available. **Pause or timeout** defers dispatch until a boundary or the configured maximum wait. Backlogged text cannot force parallel TTS batches out of order.
- **Input frame** defaults to 20 ms. **Playback prebuffer** defaults to 60 ms with a 5 s hard playback limit. A larger prebuffer can mask jitter and adds latency. The input transport budget is roughly 250 ms, and the text backlog has a time and size limit. Provider connection, STT activity, and TTS progress timeouts guard stalls.
- Startup transient failures retry with bounded backoff. Mid-session transient failures use bounded reconnects when fallback is off. When fallback is on, an active-session provider failure switches permanently to newly captured original audio until Stop. Pending synthesis and browser playback queues are cleared at the transition. Nothing is replayed from the failed provider. The UI shows dropped audio, abandoned text, reconnect or fallback status. The server caps open browser sessions at 24 for this POC.

Words already committed are tracked per provider window and reconciled with later hypotheses. Replacements, deletions and insertions that overlap committed text are surfaced as conflicts. Once output has started, the app cannot repair those words without interrupting or repeating speech. Read **Conflicts after playback began** as a conservative group-level event correlation. A matching group has started rendering, while a later affected word within it may still be queued. Pending groups that fail are counted as abandoned. The count can include partially rendered groups.

See [provider capabilities](docs/provider-capabilities.md) for official API references, voices, regions, plan limits and pricing. Aura-2's 20 forced flushes per minute can limit even a single continuous speaker with short groups. Switch between flush policies and compare against Sonic on the long sample. Sonic uses continuations within its short-lived context and starts new contexts after pauses. Aura keeps one conversation WebSocket and has no explicit cross-flush context contract.

## Recordings and benchmarking

1. Use **Live test** with a microphone, import a RIFF WAV, or select **Load sustained speech sample**. WAV capture is scheduled by the AudioContext and runs through the same pipeline at real-time speed. File limits are 200 MiB and 15 minutes. A multichannel input file is downmixed by the browser.
2. With recording enabled, **Stop** produces original mono, converted mono, and aligned stereo WAV. The channels use a common render sample clock. Left is the original browser input and right is actual worklet output, including silence, processing gaps, and queue delay. Both mono tracks preserve that same timeline. The 15-minute recording limit is independent of capture duration. Downloads and audio players are browser-local.
3. On **Benchmark**, choose one pair/strategy or the full configured pair × strategy matrix. **Compare baseline and ultra-low latency** runs both profiles on the selected WAV. Runs are sequential with fresh connections. The benchmark disables passthrough fallback so failures are visible. Single runs can record the audio. Select a result and open **Segment waterfall** for the selected STT segment, TTS group and worklet timing. JSON includes raw samples and matched traces. CSV includes latency quantiles and the sampled queue series.
4. The bundled 61.66-second fixture is original scripted service-desk speech rendered by eSpeak 1.48.15. Its reference is loaded automatically. To reproduce it with eSpeak, run `espeak -v en-us -s 183 -f public/samples/sustained-speech.txt -w public/samples/sustained-speech.wav`. Also test a human operator's longer recording with natural pauses, fast speech, interruptions, names, account numbers, and varied source accents.
5. Compare peak playback queue, queue growth (last five seconds versus seconds five through ten when there is at least 20 seconds of input), underruns, rendered PCM duration, and the drain following Stop. A rising queue can indicate that speech is generated or delivered in long bursts, or that it takes longer to play than the original. The sustained browser test deliberately produces longer output to verify that this drift is visible.

Benchmark **WER** compares final STT text with your optional reference. Omissions, substitutions, insertions and estimated duplicates also compare sent TTS text with STT final text. These are lexical diagnostics using edit alignment. An insertion can be a new wrong word or a repeated word. The duplicate estimate marks repeated excess after alignment. These comparisons cannot detect pronunciation differences, audible drops after dispatch, or STT errors when no reference was supplied. Read them with abandonment, audio drop, conflict and underrun counts.

### Read the timing metrics

| Metric | Measurement |
| --- | --- |
| STT word frame to first recognition | Backend monotonic interval from receipt of the frame containing the first word **onset** in the group to the first result carrying that word in the surviving hypothesis. Includes the word itself, subsequent audio and provider service/transport. The word-end metric uses the frame that completes that same word. |
| STT turn notification to first text | Backend interval from the Cartesia `turn.start` event to initial text in that turn. It starts at the provider event. Ink 2 does not provide word timestamps on this API version. |
| Transcript stabilization | Historical metric from first observation of the first emitted word to the legacy stability anchor. The waterfall records first eligibility and commitment separately. |
| Stable text to TTS dispatch | Historical metric from the stability anchor to dispatch. It can include the stabilizer's segment wait as well as dispatch grouping and an occupied TTS window. |
| TTS time to first audio | Backend monotonic interval from dispatch/flush to first returned PCM for the same flush group. |
| Browser ↔ backend RTT | Ping/pong elapsed time minus processing time at the server. |
| One-way transport estimates | Low-RTT ping/pong samples estimate clock offset. Uplink uses the matching capture sequence and its server receipt. Downlink uses the first audio of the same group. These estimates depend on path symmetry and scheduling. |
| Playback buffering | From first group PCM arriving in the browser to the worklet beginning to render it, measured on the browser AudioContext timeline. The waterfall records browser-to-worklet delivery, worklet prebuffer hold, and preceding PCM actually rendered while the group waited. |
| Estimated end-to-end | Source word's mapped capture sample to first rendered sample of the corresponding TTS group. Both use the same browser audio clock. It excludes device output latency and may include leading synthesized silence. Ink 2 has no estimate here. |

Counts are shown alongside p50. p95 requires at least 20 samples and p99 at least 100. Missing or unmatched timestamps stay empty. Target bands for additional delay are below 400 ms, 400–600 ms, 600–1,000 ms, or above 1,000 ms. Judge the bands using matched speech timing and listening tests. A network RTT or mock latency alone cannot predict conversation quality.

See [the latency audit](docs/latency-audit.md) for controlled results, timing boundaries, and the repeated-run command.
### Offline matching of recorded speech

Download **Aligned stereo** and explicitly run the analysis if you want to send both tracks to Deepgram's [pre-recorded API](https://developers.deepgram.com/reference/speech-to-text/listen-pre-recorded).

```sh
npm run --silent align -- aligned-stereo.wav > aligned-word-delays.json
```

The command uses the backend-side `DEEPGRAM_API_KEY` and selected region. Batch transcription incurs extra provider usage for two channels. It aligns normalized word sequences monotonically and reports each exact lexical match's onset difference, coverage, and latency quantiles. The inputs come from the same stereo timeline, with no cross-device subtraction. ASR timestamp precision, ambiguity on repeated words, and unmatched words limit accuracy. Use the returned pairs and coverage alongside listening.

### Usage estimate

The report meters submitted STT audio, including silence, and records the connected duration separately. It counts characters actually dispatched to TTS including separator whitespace. Telephony is a sample format in this POC and has no separate carrier fee. Per-minute and per-hour costs divide the estimated bill by source duration. The dashboard can multiply the measured hourly equivalent by a concurrent operator count. It uses published Deepgram Pay as You Go rates and the configured Cartesia per-credit valuation. Credits, plan allowances, provider concurrency and invoice rounding affect actual monthly spend. The estimator assumes no minimum billable block beyond the units in the published model rates and does not apply the separate Managed Agents rates.

## Verification

```sh
npm test
npm run typecheck
npm run lint
npm run build
npx playwright install chromium
npm run test:browser
npm run test:browser -- --long
docker compose config --quiet
docker compose build
```

The Node suite exercises text revisions, deduplication, final tail handling, resampling, G.711, buffer bounds, timing, recording, and WebSocket mock integration for all four pairs. Chromium verifies fake-microphone passthrough, WAV ingestion, worklet rendering, stereo offsets and report exports. The long mock deliberately stretches PCM and checks queue growth during the bundled WAV. Set `CHROMIUM_EXECUTABLE` to use an existing compatible Chromium binary.

The [latency audit](docs/latency-audit.md) tested authenticated Deepgram and Cartesia streaming and offline alignment. The tests used synthetic input speech. Australian pronunciation and naturalness, acoustic output latency on real devices, live operator performance, regional comparisons and concurrent provider capacity remain open before an outbound-dialer decision.
