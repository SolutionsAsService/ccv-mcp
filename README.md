# ccv

Realtime voice for Claude Code: a LiveKit room you join from the browser, speech-to-text (Underdog Bark 3.0 Clean), and text-to-speech (Paradee). Runs as an MCP server through `npx`. This fork (SolutionsAsService/ccv-mcp) adds the hardening below for clinical use.

## Use

Add the server to Claude Code (`.mcp.json` in the project, or `claude mcp add ccv -- npx -y github:SolutionsAsService/ccv-mcp#<commit>`). Pin a commit: without one, `npx` runs whatever the default branch holds at start, then from the session:

1. `voice_setup`: installs LiveKit and downloads the models in the background (about 1 GB once).
2. `voice_start`: starts LiveKit and the voice host. Open the printed page (http://127.0.0.1:8800/) and click join.
3. `voice_heard` (open room only) lists what was said; `voice_speak` replies. Long replies stream sentence by sentence.
4. `voice_session_start` opens a private two-person session and returns a link for each person (below).
5. `voice_status` shows setup progress and recent logs; `voice_stop` shuts the stack down.

## Configuration

`.env` in the current directory is read at start. Process environment variables win over it.

| Variable | Default | Purpose |
| --- | --- | --- |
| `HF_TOKEN` | none | Faster Hugging Face downloads (sent as an Authorization header) |
| `LIVEKIT_URL` | started locally | Use an existing LiveKit server instead of starting one |
| `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` | made new at each start | Keys for the room. With `LIVEKIT_URL` both are required, and LiveKit's published dev pair is refused |
| `CCV_OFFLINE` | unset | `1`: never download. Setup uses only the LiveKit binary and models already staged in `CCV_HOME` |
| `LK_ROOM` | `lk-voice` | Room name |
| `CCV_PORT` | `8800` | Voice page and host port |
| `CCV_ENGINE_URL` | none | The Fidelity Engine that receives sessions, for example `http://127.0.0.1:8766`. Must be https unless it is on this computer |
| `CCV_BIND` | `127.0.0.1` | Address the page listens on. Anything else needs the next four |
| `CCV_PUBLIC_URL` | none | The https address people open, for example `https://voice.clinic.example:8800` |
| `CCV_TLS_CERT` / `CCV_TLS_KEY` | none | Certificate and key files for that address |
| `CCV_NODE_IP` | none | This computer's address as the client reaches it, for the sound |
| `CCV_HOME` | `./.ccv` | Where binaries and models live |
| `END_SILENCE_MS` | `800` | Quiet time that ends an utterance (debounce only, nothing is force-sent) |
| `MIN_SPEECH_MS` | `250` | Shorter bursts (clicks, knocks) are dropped |
| `BARGE_DBFS` / `BARGE_MS` | `-30` / `250` | Level and duration that interrupt playback |

## Hardening (0.2.0)

For use where speech can be protected health information:

- **No spoken words in logs.** An utterance is logged as `utterance transcribed: 6 words, 3.0 s`. Barge-in lines carry no participant. `voice_status` and `ccv.log` therefore hold sizes and states only. Transcripts reach the caller through `voice_heard` alone, from an in-memory buffer of the last 50.
- **Pinned models.** Each model downloads from a fixed Hugging Face commit, and every file is checked against its SHA-256 (previously one file of six).
- **Offline runs.** With `CCV_OFFLINE=1` nothing is downloaded, so after staging `CCV_HOME` the stack runs with no network beyond the local room.
- **Keys.** An external LiveKit server must come with its own key and secret; the dev pair is refused there.
- **Inputs.** Token identities must be short ids (`[A-Za-z0-9_.-]`, up to 64 characters), else `browser`. `/speak` bodies are capped at 64 KiB.

`npm test` runs the checks (Node's built-in test runner, no models needed): no log call interpolates transcribed text, every model file is pinned, offline mode never touches the network, and the key and identity rules hold.

## Platforms

- LiveKit: Linux amd64/arm64 and Windows amd64/arm64 use the release archive, checked against its SHA-256 checksums. macOS uses `brew install livekit`, with Docker (`livekit/livekit-server`) as a fallback.
- Speech runs in Node with onnxruntime-node and an espeak-ng WebAssembly build. No Python and no native build step.

## Models

- STT: `velddev/Underdog-Bark-3.0-Clean-sherpa-onnx` (int8 encoder, decoder, joiner, tokens).
- TTS: `sahilmahendrakar/Paradee-8M-v1.1` (`onnx/paradee_int8.onnx`, `config.json`).

## A session with a client (0.4.0)

Each person joins from their own microphone, so the transcript knows who spoke because it knows who joined.

**From the Clinician Workspace** (`ccv room` running, with `CCV_ENGINE_URL` set):

1. The clinician records the client's consent in the Workspace, which opens this page with a one-use code from the Fidelity Engine.
2. The page gives the clinician a link to send to the client. The client reads what will happen and agrees or refuses on their own screen.
   After refusing they can still talk, and nothing is written down.
3. The clinician presses start. Both pages say the whole time that the talk is being written down. The client can stop at any point, which deletes it.
4. **End and send** hands the transcript to the engine. It never touches a file. If the engine is down the transcript stays in memory, and the button sends it again.

The code and the links are in the part of the address after `#`, which browsers do not send to servers or write in logs. The room does not learn the
clinician's name or the session's id. The assistant never sees the words, and cannot speak into a session.

**Without the Workspace:** `voice_session_start` with `client_agreed_to_recording: true` returns the two links, and `voice_session_end` writes a WebVTT file, readable
only by your account and never over an existing file. `discard: true` throws the session away. Delete the file once you have used it: it holds the words in plain text.

### A client on another computer

Set the five variables above, and open `CCV_PORT` (tcp), 7881 (tcp) and 7882 (udp) in the firewall. LiveKit's own port stays closed: the page passes its
messages through. The client needs only a browser. The certificate must be one their browser already trusts. With a remote client, `/speak` is off.

## What has been measured

`node test/live/run.mjs clinician.wav client.wav <seconds> out.vtt` joins a real room with two browsers whose microphones play recordings.
`BARGE=1` also checks spoken replies.

**A whole session with the Workspace and the engine** (0.4.0, 22 December 2026; the Workspace's `tests/live/capture.mjs`). Five minutes, 46 turns, with the client's browser on
a second network that could reach this computer and nothing else:

| Check | Result |
| --- | --- |
| Consent, client's agreement, capture, handover, score, report | 15 of 15 checks; 16 of 16 with the engine turned off before the handover |
| Marks compared with the typed script | the same on all 12 items |
| Words heard wrong | 11 of 698. The voices were computer-made and clear, so expect far worse from people |
| Handover after pressing end | under 0.1 s |
| Spoken words found in logs or unencrypted files | none |

The second network was a separate network address on the same hardware, not a second physical computer, and its certificate was made for the test.

**Capture alone** (0.3.0). On 22 December 2026, with the first three minutes of one consultation from
[PriMock57](https://github.com/babylonhealth/primock57) (mock GP consultations, CC BY 4.0):

| Check | Result |
| --- | --- |
| Turns captured, with the right speaker by construction | 35 |
| Word error rate, fillers such as "um" left out | 18.5% of 525 words (clinician 16.3%, client 21.2%) |
| Requests to anything outside the computer | none |
| Capture without the client's agreement | refused |
| Time from asking for a spoken reply to hearing it | 0.6 s |
| Talking over a reply | stops it |

One recording of a GP consultation is a small sample, and it is not therapy speech. Not measured: therapy sessions, people in one room
sharing a microphone's sound, long sessions, accents.

## Not built

- **A relay (TURN).** A client whose network blocks ports 7881 and 7882 cannot join.
- **Phone calls, group sessions and children's sessions.**
- **Surviving a crash.** A session lives in memory until it is sent. If the computer stops, it is lost.

## Where this fits in Kuddo

This is the voice layer. It captures a consented session between two people and hands the transcript to the Fidelity Engine once. The clinician then confirms
who said what in the Workspace, because no session can be shown as a pass until a person has.
The whole stack, and what is still unproven, is in the [plan](https://github.com/PrometheusIntelligence/medical-startup-plan).
