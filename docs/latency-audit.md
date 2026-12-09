# Streaming latency audit

The production profile remains **Baseline**. Choose **Ultra-low latency (experimental)** to remove the application’s stability and grouping waits. The experiment leaves the source-to-render clock and the historical benchmark definitions in place. The timing target is 600 ms of original word onset to converted word onset on aligned speech. The streaming group-onset estimate is a diagnostic proxy and can include leading PCM silence or refer to text sharing a group.

## Measurement boundaries

1. The input AudioWorklet assigns a sequence and first `AudioContext` sample index to each PCM packet. The server retains the packet’s position on the audio stream actually sent to STT, WebSocket receipt, and STT send time. For a Nova word, `start` maps to the onset packet and `end` maps to the last packet covering the word. At a packet boundary the exclusive end maps to the preceding packet. The browser recovers corresponding source sample positions from the sequences. An STT reconnect starts a new provider audio timeline and the segment trace keeps its generation.
2. Recognition time is the first observation of that normalized word position in the surviving hypothesis. Word timing can move as the hypothesis changes. The export retains timings at first observation and at commitment, the provider’s processed audio cursor, and the submitted audio cursor. Ink 2 in the pinned API supplies turn notifications and cumulative text, which support a turn-start-to-text metric. Source-word estimates require timed input. The stereo recording supports offline word matching for either STT.
3. A text segment has its own ID, STT window, word range, eligibility timestamp, commitment reason, and dispatch eligibility. Multiple segments may share a TTS group in Baseline. Cartesia output is attributed by context and flush ID. Aura binary audio is attributed to the single outstanding flush. Group events include provider dispatch, first and last PCM, completion, backend send, and worklet first and last rendered samples. Only the group’s first segment can use its first rendered sample as the streaming word-to-group estimate. Exported timings for the other segments share the group’s PCM and cannot identify the instance of a particular spoken word.
4. Capture-to-render uses one `AudioContext` sample clock. Provider and server stages use backend monotonic time. The waterfall estimates one-way network portions from ping/pong and reports the residual between the browser monotonic and projected audio clocks. RTT is a separate transport diagnostic. Adding it to the waterfall would count estimated uplink/downlink again. The old downlink metric uses first provider PCM and includes server work before sending. The new waterfall uses first backend send for its wire interval. Peak worklet queue and backend awaiting credit can contain the same PCM. Summing them would count those samples twice. Stage p50s and p95s describe separate distributions and cannot be summed to calculate an end-to-end percentile.
5. The worklet counts how many frames were actually rendered ahead of the group and how many frame periods it waited with queued audio below the configured startup threshold. The difference between the browser audio frame at packet arrival and the first worklet enqueue is reported separately. Packet arrival uses the block-granular `AudioContext.currentTime` exposed to the main thread. The measurements end at the worklet. Physical device output latency is outside the measurement.

## Causes

- **STT** uses the first word’s onset packet as the reference for the historical latency. It includes the word duration and the time until a result. The word-end interval is shorter and remains much larger than the network RTT. The provider result-cursor diagnostic is a different measurement. Nova can report a result whose audio range is nearly current while the first word in that result is roughly a second old. [Deepgram interim results and audio cursors](https://developers.deepgram.com/docs/using-interim-results)
- **Stabilization** waits for two matching interim results by default. Nova typically returned the next hypothesis about one second later in the audit. After a prefix qualifies, Adaptive also checks for at least two words and can defer commitment up to 350 ms, rounded up by the 25 ms tick. Punctuation, a target of six words, a pause, or a provider final can end the wait early. The historical dispatch stage can include this segment wait because its clock starts before commitment.
- **Dispatch** can wait another 220 ms in adaptive flush mode. A provider boundary or ten accumulated words can dispatch earlier. The utterance policy can wait up to the configured maximum stable text wait. Baseline also holds dispatch while a previous TTS group remains active. Those waits can overlap. The waterfall records commitment to dispatch eligibility and then eligibility to actual submission, with the blocking group when a full submission window is observed. No browser playback acknowledgement is needed to submit the next text group. Playback credit serves the output queue limit.
- **TTS** took about 214 ms to first PCM on Aura in the original build. The original Cartesia adapter expected ID 1 for the first group. The live API emitted ID 0, so that build discarded the first group’s audio and completion and hit the eight-second watchdog. A live protocol probe verified the zero-based mapping and the implicit flush when a nonempty continuation uses `max_buffer_delay_ms: 0`. Ultra allows up to four submissions on the same Sonic context while earlier audio is in progress. The server preserves playback order even if completions arrive out of order. Aura has untagged binary PCM and the documented 20-flush rolling limit. [Cartesia flush IDs](https://docs.cartesia.ai/use-the-api/tts-websocket/context-flushing-and-flush-i-ds) · [Cartesia buffering](https://docs.cartesia.ai/use-the-api/tts-websocket/buffering) · [Deepgram Flush](https://developers.deepgram.com/docs/tts-ws-flush)
- **Playback** defaults to a 60 ms Baseline prebuffer. A delivered burst can satisfy it on arrival. The much larger observed waits were mainly earlier synthesized PCM. Output can be generated faster than real time and still form a growing playback queue if the synthesized speech takes longer to speak than the source. Ultra makes shorter commitments, which can increase that duration mismatch. Its 10 ms prebuffer only changes startup and recovery after starvation. The queue stays bounded and can terminate or fall back if it fills.
- **Concurrency** already overlapped provider handshakes, STT capture with ongoing TTS, and TTS generation with browser playback. The serialized dependency was from one TTS group’s completion to the next dispatch. Baseline preserves it. Sonic in Ultra decouples dispatch from completion while retaining a bounded provider window and ordered audio.

## Reproduce

Run against a loopback build with real provider keys already available to the backend. The test plays the WAV in real time through Chromium and starts a fresh session per run. It alternates profile order by repetition, saves each JSON report and optionally records aligned stereo WAV. The summary pools individual stage samples and reports counts and percentiles for complete runs as well as all runs. Browser asset SHA-256 or custom input SHA-256 is included.

```sh
npm run build
npm start
# From another shell
npm run test:latency -- http://127.0.0.1:5231 /tmp/voice-latency-long deepgram:cartesia baseline,ultra 3
```

The 8.6-second paired input was the first 8.6 seconds of the bundled 61.66-second WAV, copied without resampling. Use an identical queue limit for both profiles when reproducing the completion comparison. The retained samples are still actual worklet playback with its queue wait. The longer limit allows the experiment to observe that wait and finish.

```sh
mkdir -p /tmp/voice-latency-prefix
python3 - <<'PY'
import re, wave
with wave.open('public/samples/sustained-speech.wav', 'rb') as src, wave.open('/tmp/voice-latency-prefix/prefix.wav', 'wb') as dst:
    dst.setparams(src.getparams())
    dst.writeframes(src.readframes(round(src.getframerate() * 8.6)))
with open('public/samples/sustained-speech.txt') as source, open('/tmp/voice-latency-prefix/prefix.txt', 'w') as destination:
    destination.write(re.match(r'.*?your schedule\.', source.read()).group() + '\n')
PY
VOICE_AUDIT_WAV=/tmp/voice-latency-prefix/prefix.wav \
VOICE_AUDIT_REFERENCE=/tmp/voice-latency-prefix/prefix.txt \
VOICE_AUDIT_MAX_QUEUE_MS=8000 VOICE_AUDIT_RECORD_ALL=1 \
npm run test:latency -- http://127.0.0.1:5231 /tmp/voice-latency-complete deepgram:cartesia baseline,ultra 5
for track in /tmp/voice-latency-complete/*-aligned.wav; do
  node dist/server/server/align.js "$track" > "${track%-aligned.wav}-alignment.json"
done
```

The short WAV SHA-256 is `900914277afbc5b1085bcc18cc7b09ef0a624fb36f670dfc0938caad62454fc6`. The bundled input SHA-256 is `cc4246edc82a972115be24ca6ac997f86cf9d6f268dbeab3e8a69f95ebe73fac`. Offline alignment sends the two recorded channels to Deepgram batch STT. It reports exact lexical matches on a common recording timeline, match coverage, estimated word onset delay, and how the delay changes between early and late words. This is ASR-derived timing and lexical coverage. The eSpeak input and ASR comparison cannot establish naturalness, regional pronunciation quality, or acoustic output latency.

## Results

### Original build

The reference build was commit `5b98ef84bd62a3ac44ce7bdde030ea1525061ae2`. Local Chromium used the bundled WAV with real providers. On Nova → Aura the render queue filled to its 5 s limit about 17.4 s into the input. The 11 observed groups gave STT/stabilization/dispatch/TTS p50 of 1,191/1,003/579/214 ms and a group-onset p50 of 4,850 ms. The queue interval p50 was 1,881 ms. Nova → Sonic on that commit sent three groups but returned zero attributed PCM due to the flush ID error. Its STT/stabilization/dispatch p50 values were 1,161/992/578 ms. These original-build runs were partial.

### Controlled profile comparison

Five complete runs per profile in wideband on loopback Chromium, with Nova-3 → Sonic 3.6 Ella, voice rate 1×, an identical 8.6-second WAV, an 8,000 ms safety queue limit and fallback disabled. Baseline here includes the shared Cartesia flush-ID correction. All values in the timing table are in milliseconds. Each distribution uses its own observed sample count.

| Metric | Baseline n | Baseline p50 / p95 | Ultra n | Ultra p50 / p95 |
| --- | ---: | ---: | ---: | ---: |
| STT from first word’s onset packet | 30 | 1,148 / 3,323 | 50 | 1,109 / 1,267 |
| STT from first word’s end packet | 30 | 868 / 3,019 | 50 | 756 / 1,052 |
| Submitted audio ahead of STT result cursor | 30 | 140 / 220 | 50 | 150 / 200 |
| Transcript stabilization, historical | 30 | 613 / 2,013 | 50 | 0 / 1,011 |
| Stable text to TTS dispatch, historical | 30 | 242 / 598 | 50 | 0.19 / 0.26 |
| Commitment to TTS dispatch | 30 | 226 / 266 | 50 | 0.19 / 0.26 |
| Dispatch eligibility to dispatch | 30 | 0.04 / 266 | 50 | 0.01 / 0.02 |
| TTS flush to first provider PCM | 30 | 89 / 112 | 50 | 82 / 97 |
| Browser/backend RTT on loopback | 71 | 0.54 / 2.38 | 75 | 0.45 / 2.17 |
| Playback buffering | 30 | 280 / 3,562 | 50 | 1,121 / 4,170 |
| Worklet prebuffer hold | 30 | 0 / 0 | 50 | 0 / 0 |
| First source word to first rendered group PCM | 30 | 3,269 / 4,409 | 50 | 2,869 / 4,661 |
| Matched source word onset to converted word onset | 149 | 3,760 / 4,400 | 152 | 3,120 / 4,720 |

The profiles committed different segment boundaries. The ASR-aligned final row provides a word-level comparison with 149/156 original words matched in Baseline and 152/156 in Ultra. Zero matched onsets were under 600 ms. Both profiles had 13.3% final STT WER against the scripted reference and zero lexical edits between submitted TTS text and final STT text. Ultra had one worklet underrun across five runs. These are lexical and transport checks on synthetic source speech. Human listening quality remains unverified.

- A guard on the revisable Nova tail explains the roughly one-second stabilization p95 in Ultra, despite zero hold at the median. On the matched group distributions, Nova word-end recognition p50 alone exceeded 600 ms in both profiles.
- The median synthesized and rendered PCM duration was 10.48 s in Baseline and 12.64 s in Ultra, or 1.22× and 1.47× the original 8.6 s. The median peak outstanding PCM was 4.23 s and 5.00 s respectively. The late-minus-early matched-onset delay, using the median of the two halves of each run, grew by a median 0.80 s and 2.08 s. The larger duration debt explains why Ultra improves median onset and has a worse p95.
- The prebuffer hold distribution was zero because arriving chunks satisfied the threshold in these runs. Earlier PCM actually rendered ahead of the group accounts for the measured playback p50/p95. The absolute residual between the browser clock readings was below 14 ms across the 80 group traces.
- Baseline sent zero subsequent groups before prior provider completion. Ultra sent four before the preceding group completed. Each profile reused a Sonic context for ten groups after that context’s first flush. A regression test produces PCM for the second group first and verifies ordered playback and successful flush attribution.
- With the bundled long input and a 5 s production-style safety queue, three Nova → Sonic runs per profile reached the queue limit. Baseline reached it after 17.9–18.3 s and Ultra after 10.8–10.9 s. With Cartesia Ink → Sonic Ultra the one exploratory long run reached it at 4.53 s after frequently dispatching single-word segments. A separate Nova → Sonic Ultra run at 1.25× reached it at 12.93 s. These partial runs establish the sustained-load failure and fall outside the complete-run comparison.

### Public endpoint and Docker

Remote Playwright verified the existing public endpoint with a 24-second uploaded passthrough WAV. RTT was 64/66 ms at p50/p95 over 25 samples. Actual stereo recording showed the right-channel waveform 128 ms after the left-channel waveform at the initial threshold crossing. This is passthrough with a tone input. The deployed Docker image advertised a bundled WAV size on HEAD but failed the GET through Cloudflare with HTTP 502 because the mode-0600 file belonged to root and the server ran as `node`. A separate container from the corrected local image returned HTTP 200 and all 2,719,288 bytes with the expected SHA-256. The public endpoint was tested on its original deployment.

The current cascading configuration remains above the 600 ms target. The measured constraints are source recognition on Nova and a growing playback queue under sustained speech, including when incoming text dispatches immediately. The experimental mode exposes this tradeoff while the baseline stays available for comparison.
