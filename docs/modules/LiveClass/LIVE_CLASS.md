# Live Classes

Video classes inside ScholasticCloud, much like Google Meet. A subject's teacher opens a room, and the
students on that subject's roster wait in a waiting room until the teacher lets them in. Attendance is
recorded from who joined and for how long.

Feature-gated (`live-classroom`, off by default) and not permission-gated, the same way chat is. Who
hosts and who may join is a fact of enrolment, not a role the school hands out:

- **Host** — the subject's teacher, `subjects.adviser`, at the moment of asking. If a subject is
  reassigned, its new teacher becomes the host.
- **Students** — whoever `App\Support\SubjectRoster::studentIdsFor()` names.
- **Nobody else**, including principals and other teachers. A room with minors in it must contain
  exactly the people the records say.

The module was built in four phases:

1. **The room**: video, the waiting room, chat, host controls and attendance.
2. **AI lesson presenter**:
   - Tala writes a slide deck from a lesson, and the teacher edits it.
   - The teacher presents it in the room, with slides synced as data.
3. **Tala in class**, visible to the teacher only:
   - a transcript of the teacher's own speech
   - student questions grouped from chat
   - a quick check drafted by Tala and run as a live poll
4. **Narrated replay**:
   - The deck is narrated with TTS, and Tala writes a summary from the transcript.
   - The teacher shares the replay with the roster.

Phases 2–4 are described in [Tala and the AI phases](#tala-and-the-ai-phases-24).

## What lives where

```
   browser                         the API (per tenant)               microservices/live-class
      │                                  │                                 │
      │ 1. POST /live-classes/:id/join   │  roster check, signs HS256      │
      ├─────────────────────────────────>│  join token (role in it)        │
      │                                  │                                 │
      │ 2. WS /connect?token= ─────────────────────────────────────────────>│  LiveRoom Durable Object
      │    waiting room, admit, chat, hand, mute, lock, presence           │  (one per class)
      │                                  │                                 │
      │ 3. POST /v1/sfu/* (token) ─────────────────────────────────────────>│  room checks, then calls
      │    publish / pull tracks                                           │  Cloudflare Realtime SFU
      │                                  │                                 │
      │ 4. ◀══ WebRTC media ═════════════ Cloudflare Realtime SFU ═════════╡
      │                                  │                                 │
      │ 5. POST /live-classes/:id/end    │ 6. POST /internal/rooms/:id/end │
      ├─────────────────────────────────>├────────────────────────────────>│  closes room, returns
      │                                  │◀── attendance ───────────────────┤  attendance
```

- **Laravel decides who may enter.** It is the only place the roster is known. The Worker trusts the
  signed token and checks nothing about enrolment.
- **The room decides everything after that**: the waiting room, admissions, removals, the lock, who
  may pull which track. Its state is in the Durable Object.
- **Media never touches Laravel or the Worker.** Browsers exchange WebRTC media with Cloudflare
  Realtime SFU directly. The Worker only brokers the SFU's HTTPS API, so the app token stays
  server-side and every call is checked.

The token scheme copies the chat service's: per-tenant secrets in one `LIVE_TENANTS` Worker secret,
and the token's `tenant` claim picks which secret verifies it. See
`microservices/chat-realtime/README.md` for the reasoning.

## Data model (MySQL)

| Table | What |
|---|---|
| `live_class_sessions` | One row per class: `institution_id`, `subject_id`, `host_user_id`, `title`, `status` (`live`/`ended`), `started_at`, `ended_at`, `attendance_missing`. |
| `live_class_attendances` | One row per person per class, copied from the room when the class ends: `participant_type` (`user`/`student`), `participant_id`, `name`, `role`, `first_joined_at`, `last_left_at`, `seconds_present`, `joins`. |

- **Ending a class always succeeds.** If the Worker cannot be reached, the class is still marked ended
  and `attendance_missing` is set. That way the gap is visible on the record, rather than reading as
  a class nobody attended.
- **Starting twice gives the same room.** There is one live session per subject at a time.

The room's own Durable Object state (attendance clock, chat, SFU session ownership) is deleted 7 days
after the class ends. The chat transcript is never copied to MySQL.

## API

All routes are under `feature:live-classroom`. A session id the caller may not reach returns 404 —
the same response whether the id does not exist or belongs to someone else.

| Route | Who | What |
|---|---|---|
| `GET /live-classes` | anyone | Teacher: this year's subjects they teach, any live class on each, and recent classes. Student: classes live right now that they may join. Both carry `configured`. |
| `POST /subjects/{id}/live-classes` | subject's teacher | Start a class, or return the one already running. 503 if the Worker is not configured. |
| `GET /live-classes/{id}` | host or roster student | The session, with `my_role`. |
| `POST /live-classes/{id}/join` | host or roster student | Returns `{session, ticket: {service, socket, token, role, expires_in}}`. 410 once ended. |
| `POST /live-classes/{id}/end` | host | Closes the room, then stores its attendance. |
| `GET /live-classes/{id}/attendance` | host | Attendance, plus `absent`: roster students who never joined. |

## The Worker (`microservices/live-class`)

| Route | Caller | Auth |
|---|---|---|
| `GET /connect?token=` | browser | join token |
| `GET /v1/ice` | browser | join token |
| `POST /v1/sfu/session` · `tracks` · `renegotiate` · `close` | browser | join token; the room also requires the caller to be admitted and to own the SFU session |
| `POST /internal/rooms/:id/end` | API | tenant secret + `X-Live-Tenant` |
| `GET /internal/rooms/:id/attendance` | API | tenant secret + `X-Live-Tenant` |

### Room rules (`src/room.js`)

**Joining**

- The host is admitted on connect.
- A student goes to the waiting room unless the teacher has turned the waiting room off.
- A student who was admitted earlier and reconnects (for example after a network drop or a second
  tab) goes straight back in.

**Lock, removal and denial**

- **Lock**: a locked room refuses anyone who has not been admitted before.
- **Remove**: a removed student is closed with code `4003`, cannot rejoin this class, and has their
  SFU tracks force-closed so no media keeps flowing to them.
- **Deny**: a denied student is closed with code `4003`. They are not banned and may try again.

**Same person twice**

- Opening the class a second time with the same account closes the older connection with code
  `4000`.

**Chat**

- Only admitted people see chat or can post.
- A person may post at most 5 messages per 10 seconds, each up to 500 characters.
- The host can turn student chat off.
- The room keeps the last 100 messages.

**Host controls**

- Mute one student, turn off a student's camera, mute all, lower a hand, spotlight someone, lock
  the room, toggle the waiting room.
- Turning the waiting room off admits everyone who is waiting.

**SFU brokering**

- A browser may publish only into the SFU session the room issued to it.
- It may pull only tracks whose SFU session belongs to someone currently admitted to the same room.

**Attendance clock**

- The clock runs from admission to disconnect, so time spent in the waiting room does not count.
- Each socket's state lives in its hibernation attachment, so the clock survives the object being
  evicted between messages.

### Bandwidth choices (these drive the bill)

| Choice | Setting / place |
|---|---|
| Mic and camera start off | Device check (`DeviceCheck.tsx`) |
| Camera capped at 640×360, 15 fps, 450 kbps | `sfuClient.ts` `BITRATE` |
| Screen share capped at 8 fps, 1.2 Mbps | `sfuClient.ts` `BITRATE` |
| Cameras are pulled only for tiles on screen (9 per page, 4 on phones); all audio is pulled | `useLiveRoom.ts` `syncPulls()` |
| A camera turned off swaps the sender's track for `null`, so it sends nothing and nobody renegotiates | `sfuClient.ts` |
| Slides, when they come, travel as data over the room socket, never as video | — |

Cost model, from Cloudflare's published prices: $0.05/GB egress, first 1,000 GB/month free per
account, TURN free alongside the SFU. A 30-student, 40-minute class with only the teacher's camera on
uses about 5 GB, roughly **$0.25**. A full 9-tile grid uses about 16 GB, roughly **$0.80**. Measure on
a pilot before setting school prices.

## Frontend

| Path | What |
|---|---|
| `app/src/pages/LiveClass/LiveClasses.tsx` | `/live-classes`: teacher's subjects with Start/Rejoin and recent classes; student's live classes (polls every 20 s). |
| `app/src/pages/LiveClass/LiveClassRoom.tsx` | `/live-classes/:id`: device check, waiting, the room (grid, stage for screen/spotlight, chat, people, host controls). |
| `app/src/pages/LiveClass/DeviceCheck.tsx` | The screen before joining: camera preview, mic level meter, speaker test chime, a picker per device, background blur. Choices are remembered per browser (`localStorage`). |
| `app/src/lib/liveClass/devices.ts` | Remembered device choices; `openMic`/`openCamera` fall back to the default device if the chosen one is gone; `routeToSpeaker` (`setSinkId` — not in Safari, which hides the speaker picker). |
| `app/src/lib/liveClass/backgroundBlur.ts` | `BlurredCamera`: MediaPipe selfie segmenter over the raw camera, person drawn sharp over a blurred frame, canvas captured as the published track. Blur is applied on the device, so every viewer sees it. |
| `app/src/pages/LiveClass/LiveClassAttendance.tsx` | `/live-classes/:id/attendance`: who came, for how long, who never did. |
| `app/src/pages/LiveClass/useLiveRoom.ts` | Room socket + SFU + what to publish/pull. |
| `app/src/lib/liveClass/sfuClient.ts` | One `RTCPeerConnection` to the SFU, every negotiation serialized through one queue. |
| `app/src/lib/liveClass/roomSocket.ts` | Socket with backoff reconnect. Close codes `4000`/`4001`/`4003` are final. |
| `app/src/services/liveClassService.ts` | API calls + `LiveEdgeClient` for the Worker. |

Sidebar item: **Live Classes**, gated on `feature: 'live-classroom'`.

### Background blur

- **Self-hosted, loaded on demand.** `@mediapipe/tasks-vision` (pinned) ships its Wasm runtime from the
  npm package and the model (`selfie_segmenter.tflite`, 250 KB, from Google's `mediapipe-models`
  bucket) sits beside `backgroundBlur.ts`. Both are Vite `?url` assets in a separate chunk, so the
  ~4 MB (gzipped) runtime is fetched only when someone turns blur on. No CDN, because school networks
  block them.
- **GPU first, CPU fallback.** If neither loads, the person is told blur is unavailable and the plain
  camera is used.
- **Frame clock runs in a worker.** A hidden tab throttles timers to 1/s, which would freeze the
  teacher's camera for the class whenever they switched tabs.
- **No canvas `filter` (older Safari).** The background is blurred by shrinking and stretching it
  instead. A runtime test decides which method is used, because Safari exposed the property before it
  honoured it.
- **Toggling mid-class** swaps the video sender's track (`replaceTrack`). The camera stays open and
  nothing renegotiates.

## Configuration

**Worker secrets** (`npx wrangler secret put …` in `microservices/live-class`):

```
LIVE_TENANTS        {"prod": {"secret": "…"}, "maranatha": {"secret": "…"}}
REALTIME_APP_ID     Cloudflare dashboard → Realtime → SFU → create app
REALTIME_APP_TOKEN
TURN_KEY_ID         optional; recommended (school networks that block UDP)
TURN_KEY_TOKEN
```

The Worker also has an `[ai]` binding in `wrangler.toml` for Workers AI, which runs the transcript
and narration.

- It needs no secret.
- `wrangler dev` with the binding needs a Cloudflare login.
- Without it, the room reports `transcription: false` and narration returns 503.

**API `.env`**, per deployment:

```
LIVE_CLASS_TENANT=prod
LIVE_CLASS_WORKER_URL=https://scholastic-live-class.<account>.workers.dev
LIVE_CLASS_WORKER_SECRET=<that tenant's secret>
```

With these settings unset, a school that has the feature sees the screen with a "not set up yet"
notice, and Start returns 503.

The Worker is **not** in a deploy workflow yet. Deploy it by hand with `npm run deploy`, or add a
path-filtered workflow like the one chat-realtime has.

## Testing

- `api/tests/Feature/LiveClassTest.php` — who may start, join and end a class, cross-school
  isolation, the feature gate, token signing, attendance copy, and ending when the room is
  unreachable.
- `api/tests/Feature/LiveClassAiTest.php`, with Tala replaced by a scripted provider. It covers:
  - deck writing: the lesson's text goes in, and the call counts against the school's allowance
  - refusal when the teacher has no Tala; replies Tala gives in an unreadable shape
  - deck ownership
  - narration storage, and narration dropped when a slide's notes are edited
  - question grouping, with no student names sent
  - malformed quick checks
  - the transcript kept on End and summarised
  - replay publishing and roster gating, and decks from another subject refused
- The Worker was checked by hand against `wrangler dev`, without the AI binding, using two
  WebSocket scripts.
  - Phase 1 script:
    - token refusal: garbage, tampered, expired, and bad role
    - the waiting room and admit, deny, remove, and lock
    - chat limits and chat off
    - mute, and SFU-session claim checks
    - replacing a second tab, internal auth, end, and attendance
  - Phases 2–4 script:
    - presenting: notes stripped for students, slide clamping, only the host changes slides,
      late joiners get the current slide
    - polls: answer hidden until close, an answer replaced rather than added, out-of-range and
      host answers ignored, nothing accepted after close
    - transcription refused for students; internal auth on the transcript and TTS routes

  The scripts are not checked in.
- **Not yet exercised: Workers AI output.** That covers Whisper on real classroom audio and
  MeloTTS audio quality, and needs a deployed Worker or a logged-in `wrangler dev`.
- **Not yet exercised: real media through Cloudflare Realtime.** It needs an SFU app id and token.
  Run a two-browser call on a pilot before any school uses this.

## Known gaps and decisions to revisit

- **Join token in the WebSocket URL.** The join token is valid for 3 hours and travels in the
  WebSocket URL, because browsers cannot set headers on a WebSocket handshake. Chat uses a
  short-lived separate socket ticket instead; do the same here if URL logging becomes a concern.
- **Recording.** There is no recording. The SFU does not record on its own; it would need a recorder
  bot or client-side composition. Recording minors also needs a consent rule under RA 10173.
- **Classes left running.** A class nobody ends stays `live` in MySQL. Consider auto-ending a room
  that has been empty for a few hours, using a Durable Object alarm and a callback to the API. Note
  that Hostinger's bot challenge blocks the chat cron's callbacks, so an API-pulled check may be safer.
- **Simulcast.** Not used. Every viewer gets the same 360p layer.
- **No audio level or active speaker indicator** yet.

## Tala and the AI phases (2–4)

### Who pays for what

| Piece | Runs on | Billed to | Gate |
|---|---|---|---|
| Deck writing, question grouping, quick check, summary | Tala's credential path (`CredentialResolver`, then `ResolvedCredential::provider()`) | **The school's own Tala key** | Feature, plus the teacher's own `tala.manage`, plus the subject's teacher |
| Teacher transcript | Workers AI `@cf/openai/whisper-large-v3-turbo`, inside the room | Platform's Cloudflare account | Feature, plus host of the room |
| Narration | Workers AI `@cf/myshell-ai/melotts`, via `POST /internal/tts` | Platform's Cloudflare account | Feature, plus the subject's teacher |

**Tala calls are recorded as Tala turns.**

- `LiveClassAssistant` writes `TalaMessage` user and assistant rows into a `TalaConversation`:
  - for a class: one conversation, titled "Live class — …"
  - for a deck: titled "Live class deck — …"
- So the school's monthly allowance (`UsageGuard`) applies, and the teacher can see every call in
  Tala.

**One-shot calls.** `ChatProvider` only streams, so the assistant drains the stream and reads
`getReturn()`. Calls are synchronous, with `set_time_limit(180)` and client timeouts of up to 3 minutes:

- A deck is one call.
- Narration is one call per slide, made by the browser one slide at a time, so no request gets
  long enough for shared hosting to kill.
- No queue is used.

**Nothing Tala writes is applied on its own.**

- Decks open in the editor.
- A quick check is a draft the teacher edits before "Ask the class".
- The summary is editable before sharing.

### Data

- `live_class_decks`:
  - `institution_id`, `subject_id`, `topic_id?`, `created_by_user_id`, `title`
  - `slides` JSON: `[{title, bullets[], notes, audio_path?}]`
  - `LiveClassDeck::cleanSlides()` keeps a slide's `audio_path` only if its notes are unchanged, so
    an edited slide is never read out with old words.
- `live_class_sessions` gains:
  - `deck_id`
  - `transcript` JSON: `[{text, at}]`, copied from the room on End
  - `summary`, `tala_conversation_id`, `replay_published`
- Narration MP3s are stored in R2 at `{institution_id}/live-classes/decks/{deck_id}/slide-{n}-{uuid}.mp3`
  and served through `MediaUrl::for()`. Deleting a deck deletes its audio.

### Routes (all under `feature:live-classroom`)

| Route | Who | What |
|---|---|---|
| `GET subjects/{id}/live-decks` | subject teacher | decks, the subject's lessons, `can_use_tala` |
| `POST subjects/{id}/live-decks` | subject teacher | blank or hand-written deck |
| `POST subjects/{id}/live-decks/generate` | + `tala.manage` | `{topic_id?, instructions?, slide_count}`. Tala reads the lesson's **text** (`LessonText`), not its files |
| `GET/PUT/DELETE live-decks/{id}` | subject teacher | edit, delete (removes audio) |
| `POST live-decks/{id}/slides/{n}/narrate` | subject teacher | TTS one slide from its notes |
| `POST live-classes/{id}/assist` | host + `tala.manage` | `action: questions` (chat → themes; student names never sent) or `quick_check` (transcript + current slide → 4-choice question) |
| `POST live-classes/{id}/summary` | host + `tala.manage` | from the stored transcript (or the room's, while live) and the deck outline |
| `GET live-classes/{id}/replay` | host; roster student once published and ended | summary + deck (students get no speaker notes) |
| `PUT live-classes/{id}/replay` | host | `{deck_id?, summary?, published?}`. A deck must belong to the same subject; can only be published once ended |

The student `GET live-classes` response also lists `replays`: published replays in subjects the
student is on the roster of.

### In the room

**Presenting** (`present`, `slide`, `stop_presenting`, host only)

- The deck is sent once over the socket as data, and after that only slide indexes.
- It is stored in the room, so late joiners get it too.
- Speaker notes are stripped from every copy except the teacher's.
- Only `https:` image URLs survive.
- The teacher can move between slides with the arrow keys or PageUp/PageDown.

**Polls** (`poll_start` and `poll_end` from the host; `poll_answer` from students)

- Students see the choices but not the correct answer until the poll closes.
- Each student has one answer per poll; answering again replaces it.
- The teacher sees the tally live.
- When the poll closes, every student sees the correct answer and their own pick.

**Transcript** (`POST /v1/transcribe`, host token only)

- The teacher's browser taps **their own microphone** (`lib/liveClass/transcriber.ts`).
- Audio is downsampled to 16 kHz mono WAV and sent every 12 seconds. Silent chunks are skipped.
- **Students are never transcribed.** The room refuses a non-host token with 403.
- Lines go only to the teacher, and the room's internal transcript route feeds Tala.
- The transcript is switched off by default; the teacher turns it on in the Tala panel.

**Frontend**

| Path | What |
|---|---|
| `pages/LiveClass/LiveDecks.tsx` | `/live-classes/subjects/:subjectId/decks`: list decks, Tala generator, blank deck. |
| `pages/LiveClass/DeckEditor.tsx` | `/live-classes/decks/:deckId`: edit slides, "Narrate for replay" (one slide per request, with progress). |
| `pages/LiveClass/RoomPanels.tsx` | `PresentPanel`, `PresentationStage` (teacher sees notes), `TalaPanel` (live check, quick check draft and edit, grouped questions, transcript), `StudentPollCard`. |
| `pages/LiveClass/LiveReplay.tsx` | `/live-classes/:id/replay`: the teacher writes or edits the summary, picks the deck and shares; students read the summary and play the narrated deck, which auto-advances when each slide's audio ends. |

### Costs (in addition to video)

| Item | Cost |
|---|---|
| Transcript, Whisper | about $0.0005 per audio minute of the teacher speaking. Silence costs nothing. Workers AI gives 10,000 free neurons a day. |
| Narration, MeloTTS | about $0.0002 per audio minute. A 10-slide deck costs well under a cent. |
| Tala | the school's own tokens. Roughly a few cents a class on Sonnet-class models. |

### Limits to know

- **Narration language.** MeloTTS speaks English, plus a handful of other languages, but **not
  Filipino**. Narration is English-only, and the deck editor says so.
- **Deck sources.** Decks are written from a lesson's text. Its uploaded PDFs and images are not
  read. Tala's `AttachmentReader` could be added, at a higher token cost.
- **Quick checks are not saved as gradebook items.** A live check exists only in the room.
  To keep one, use Tala's existing `propose_assessment` flow in `/tala`, which needs
  `subjects.manage`.
- **Taglish transcripts.** Whisper accuracy on Taglish is unmeasured. Pilot it. Deepgram Nova-3
  would be the upgrade.

## File map

| Layer | Files |
|---|---|
| Migrations | `api/database/migrations/2026_11_19_000001_create_live_class_tables.php`, `…000002_add_live_class_ai_tables.php` |
| Models | `api/app/Models/LiveClassSession.php`, `LiveClassAttendance.php`, `LiveClassDeck.php` |
| Services | `api/app/Services/LiveClass/LiveClassService.php` (tokens, end, transcript pull, TTS), `LiveClassAssistant.php` (Tala), `LiveClassAssistantException.php` |
| Controllers | `api/app/Http/Controllers/LiveClassController.php` (rooms), `LiveClassAiController.php` (decks, assist, summary, replay) |
| Config | `api/config/live_class.php`, `api/config/features.php` (`live-classroom`) |
| Routes | `api/routes/api.php` (search `live-classes`) |
| Tests | `api/tests/Feature/LiveClassTest.php`, `LiveClassAiTest.php` |
| Worker | `microservices/live-class/src/{index,auth,room,sfu}.js`, `wrangler.toml` |
| Frontend | `app/src/pages/LiveClass/*`, `app/src/lib/liveClass/*`, `app/src/services/liveClassService.ts`, `app/src/hooks/useLiveClasses.ts` |

## Integration

- **Reads**
  - `subjects`: `adviser`, `title`, `class_section_id`, `is_limited_student`, via `SubjectRoster`
  - `class_sections`: `title`, `grade_level`, `academic_year`
  - `institutions.current_academic_year`, via `AcademicYear::forInstitution`
  - students and users, via `ChatPrincipal`, which is reused for identity
- **Writes** only its own two tables.
- **Consumers.** None yet. Student-attendance integration (marking a day present from a live class)
  is a natural next step. It is not wired: decide first whether online presence counts as school
  attendance.
