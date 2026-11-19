# Module Docs

Context docs for individual feature modules. Read the relevant file before working on or
integrating with a module — each one covers its data model, API, frontend, and how other
modules should consume its data.

## Index
- [Announcements](Announcements/ANNOUNCEMENTS.md) — Communication. Institution-scoped posts targeted by
  audience/scope (institution, grade levels, sections), with attachments, scheduling, and per-viewer
  read tracking. Two surfaces: the **Announcements** board (all roles) and **Manage Announcements**
  (teachers + admins).
- [Finance](Finance/FINANCE.md) — Staff-facing student money: fee setup + default amounts,
  cashiering (POS with printed receipts), per-student ledgers/NOA, collections reports, three
  discount mechanisms, receipt templates, payment plans, and a payment-void approval queue. One
  page (`/finance/*`) with a grouped two-level nav; Payment Plans is a standalone sibling page.
- [Online Payments](Finance/ONLINE_PAYMENTS.md) — Finance. Taking money through a third-party
  provider. The point of the module is **whose merchant account it lands in**: credentials are
  per institution, encrypted, and set only by the platform (`payment-gateways` is `system_only`) —
  never in `.env`, because two schools on one server are never the same merchant. Provider catalog
  in `config/payments.php` + a `PaymentGatewayDriver` per provider; **only Maya (PayMaya) has a
  driver today**. Webhooks are public, signature-verified per school, and routed by a random slug.
  Read before adding a provider, touching `PaymentWebhookController`, or changing how a completed
  payment posts to the ledger.
- [Finance Announcements](Finance/Announcements/FINANCE_ANNOUNCEMENTS.md) — Finance office's
  announcements channel (`/finance-announcements`, below Payment Plans in the sidebar). A thin
  surface over the Announcements module: posts get `category='finance'` and are **always for all
  students** (server-forced `audience=students`, `scope=institution`).
- [Tala](Tala/TALA.md) — AI teaching assistant. A streaming chat module (`/tala`) an administrator
  grants to **individual teachers** (`tala_access` — the one module a role cannot hand out), running
  on the **school's key**, which an administrator also sets. Teachers have no setup step at all.
  Claude or OpenAI, model picked from an allowlist. Six read **tools**
  (`list_assigned_subjects`, `list_lessons`, `get_lesson`, `read_lesson_material` — which opens a
  lesson's uploaded **images and PDFs**, bytes sent server-side so no signed media URL ever reaches
  the provider — `list_assessments`, `get_assessment`) plus
  `propose_assessment`, which drafts a quiz/assignment/exam for the teacher to approve — **the model
  has no write access; an approval card and an authenticated endpoint do the writing**, and it needs
  `subjects.manage` as well. **Read [Guardrails](Tala/TALA.md#guardrails) before adding a tool**:
  scope comes from the authenticated request, never from the model; the institution-wide widening that
  `getMySubjects()` grants principals is deliberately not reproduced;
  [Their records versus your knowledge](Tala/TALA.md#their-records-versus-your-knowledge) is why a
  missing tool has to be built rather than left for the model to fill in; and
  [the write path](Tala/TALA.md#the-write-path-nothing-the-model-says-changes-anything) is the pattern
  any future mutating tool must follow.
- [Live Classes](LiveClass/LIVE_CLASS.md) — Google-Meet-style video classes (`/live-classes`),
  feature-gated (`live-classroom`, off by default) and not permission-gated. The subject's teacher
  hosts; only SubjectRoster students may join, through a waiting room. Laravel signs a join token;
  the room (Durable Object in `microservices/live-class`) runs the waiting room, chat and host
  controls and brokers every Cloudflare Realtime SFU call, so a browser publishes only into its own
  session and pulls only tracks from the same room. Attendance is copied to MySQL on End. On top of
  it: Tala-written slide decks presented as synced data (notes teacher-only), a teacher-only Tala
  panel (Whisper transcript of the **teacher's** mic only, grouped chat questions, quick checks run
  as live polls), and a narrated replay (MeloTTS, English only) with a Tala summary, shared with the
  roster. Tala calls run on the **school's** key through `CredentialResolver` and are recorded as
  Tala turns so the allowance applies. **Real media and Workers AI output have not been exercised
  yet** — needs SFU credentials, a deployed Worker and a two-browser pilot.
- [Teaching Activity](TeachingActivity/TEACHING_ACTIVITY.md) — Academics, **view-only**. What each
  teacher has put up for their subjects (lessons, the files uploaded to them, assessments) and how
  many of their students have submitted, for an institution administrator or principal. Owns no
  data: it reports on Subjects and the student portal, so the module has no `manage` and all three
  routes are GETs. Added `created_by_user_id` to `topics` and `subject_ecr_items` — **not
  backfilled**, so older rows fall back to the subject's adviser and say so
  (`attribution: 'adviser'`). Two shared pieces came out of it: `App\Support\SubjectRoster`, now
  the only staff-side answer to "who is expected in this subject" (`AssessmentGradingController`
  delegates to it; keep it agreeing with `ResolvesStudentSubjects`), and
  `App\Support\MediaInventory`. Read
  [What the numbers mean](TeachingActivity/TEACHING_ACTIVITY.md#what-the-numbers-mean) before
  changing a figure — the submission denominator counts only *published assessments with
  questions*, and a rate of `null` means nothing was ever set, not zero.
- [Staff Schedules](HRIS/StaffSchedules/STAFF_SCHEDULES.md) — HRIS. Reusable schedule templates
  (weekly hours + lunch + per-day grace period), assigned to staff (one per staff), plus an
  institution calendar of holidays & events. Consumed by Payroll for lateness/undertime/overtime.
- [Attendance Exceptions](HRIS/AttendanceExceptions/ATTENDANCE_EXCEPTIONS.md) — HRIS. How a day is
  paid differently from what the punches say: institution-wide suspensions / half-days with an
  early dismissal time and a pay treatment, plus per-staff requests (early out, excused late
  arrival, official business, missed punch) that a principal approves. Waives late/undertime
  penalties and can guarantee the full daily rate. Read before changing pay arithmetic.
- [Media & Uploads](Media/MEDIA.md) — Shared infrastructure, not a nav module. The layer under every
  uploaded file: assessment images, lesson and announcement attachments, student submissions, ID card
  assets, logos, profile pictures, documents, receipts. Private Cloudflare R2 bucket + permanent
  signed `/api/media` links via `MediaUrl`. **Read before adding an upload** (`MediaUrl::for()`, never
  `temporaryUrl()`), before changing `APP_URL`/`APP_KEY`/a tenant domain (run `media:repair-urls`
  after), or when files are broken in a deployed tenant — it has a
  [status-code → cause table](Media/MEDIA.md#diagnosing-a-broken-file).
- [SMS Gateway](SMS_GATEWAY/SMS_GATEWAY.md) — Communication. Sends/receives SMS over local prepaid
  SIMs via an on-prem **kiosk** (Raspberry Pi / Windows PC) with a USB GSM modem, managed entirely
  from the portal. Clones the HRIS bridge pattern: per-device agent, pairing-code → hashed token,
  heartbeat, pull-based outbox queue. Other modules send by calling `SmsService::queue()` — no
  producers wired yet. Three admin pages: **Gateways**, **Messages**, **Settings**.
- [Gate Kiosk — Offline Mode](GATE_KIOSK/OFFLINE_KIOSK_V1.md) — **Built.** The `/gate-enter` /
  `/gate-exit` kiosks on a slow or dead link: paired device tokens, a delta roster + thumbnail cache
  in IndexedDB, a USB seed bundle for a campus too large to sync, and an **idempotent scan outbox** —
  a tap is recorded on the device before anything touches the network and uploaded later carrying the
  time of the tap. Gate SMS **suppresses notifications for scans older than
  `late_threshold_minutes`** (default 15, editable per gate), which is what stops a backlog texting
  parents hours late. The portal shows each kiosk's cache/queue/clock, marks a scan whose timestamp
  the device could not vouch for, and lists **cards that tapped and could not be matched** so an
  unregistered tag stops being invisible. A kiosk must be paired; the online-only `?institution_id=` mode is retired.
  **Boot still needs the network** — see the known gaps. Read it before touching
  `RfidScanLogController::kioskScan`, `GateSmsNotifier`, or `app/src/pages/Gate/`.
  [Running a gate kiosk](GATE_KIOSK/RUNNING_A_GATE_KIOSK.md) is the operator-facing companion:
  register → pair → seed, what the office watches, and what each warning means. Hand that one to a
  technician or a school; the design doc is for us.
- [Institution Clean-up](InstitutionCleanup/INSTITUTION_CLEANUP.md) — Platform administration,
  **super-administrator only**. Empties one institution back to its people: deletes that tenant's
  academic, finance, HRIS, device and messaging records across **every academic year at once**,
  keeping students and staff with their profiles, logins and roles. 12 opt-in groups over 98 tables;
  three steps (choose → preview → type the school's name). **No undo.** Read it before adding a
  table or an upload to any module — a new table absent from `InstitutionCleanupGroups` is data a
  clean-up silently leaves behind, and a new upload column absent from
  `InstitutionDataCleaner::FILE_COLUMNS` is an orphaned R2 object. Covers the recursive
  institution-scoping that keeps a dual-enrolled student's other school intact, the delete order the
  CASCADE/SET NULL schema will not enforce for you, and why the super-administrator slug is checked
  in the controller on top of the `system_only` module.

- [MATATAG Key Stage 1](MatatagKeyStage1/MATATAG.md) — Academics. **Designed, not built.** DepEd's
  competency progress report for **Grades 1–3**: a letter descriptor **A–E** against each learning
  competency each term, the adviser's two narratives, and the PACE forms and progress report card
  printed from them. **Grades 1–3 is the end state, not today** — DO 15, s. 2026 Table 12 phases
  descriptive grading in one grade a year (Grade 1 from SY 2026–2027, Grade 2 from SY 2027–2028,
  Grade 3 from SY 2028–2029), so Grades 2 and 3 are still numeric and a missing catalog for them is
  not a gap. **Three terms, and nothing numeric** — no scores, no averages, no
  transmutation, no general average. Runs *alongside* the existing four-quarter numeric grading and
  replaces none of it. Read it before touching anything grading-adjacent for a primary grade, and
  **before assuming `App\Support\GradingPeriods` can carry this**. `GradingPeriods` *does* now take
  a grade level (`institution_grade_level_grading_periods`, added so Senior High keeps 4 quarters
  through a 3-term year), so the old mechanical objection is gone — but MATATAG's terms are DepEd's
  fixed A–E descriptor terms, not a numeric structure a school picks, and the two still coexist
  rather than merge. The doc records the current reasoning. Also covers **how to take a DepEd update**: the catalog is versioned
  and version-pinned per section, a revision is a new version rather than an edit, and a new grade
  level is a JSON file plus a fifteen-line migration — the extraction runbook and the ARGB
  macro-skill palette are in the doc, because the workbook encodes each slot's language macro skill
  *only* as a cell fill colour. Notes six defects in DepEd's own spreadsheet and one deliberate
  deviation from the printed form (September attendance).

- [Grade 1: the existing numeric scores](MatatagKeyStage1/NUMERIC_TO_DESCRIPTOR.md) — Academics.
  **Analysis, decision pending.** What happens to a Grade 1 section's numeric quiz records when the
  school switches to MATATAG mid-year, measured against Maranatha's live data (2026-09-17). Read it
  before anyone proposes transmuting scores into descriptors, or tagging ECR items to competencies —
  both were considered here and both are argued down with figures. The short answer is that the
  scores **cannot be converted but can be read from**, and the reason is not arithmetic: **76% of
  Term 1's slots are Listening and Speaking**, which no written quiz ever measured, so for three
  quarters of the term there is nothing to convert. Records why restructuring `subjects_ecr`
  components into MATATAG domains is a trap (`percentage` is a weight, and an ECR item has one score
  where a slot needs one per macro skill). Recommends pacing the marking through `MatatagFocusList`
  and building a **coverage indicator**, which does not exist. Also records a live bug in
  `extract.py` — a workbook storing its numbers as floats silently extracts 178/90 instead of
  199/604, and the loader would accept it.

- [DepEd Performance Report](DepedPerformanceReport/DEPED_PERFORMANCE_REPORT.md) — Academics.
  **Built.** The report card DepEd re-issued in **DO 15, s. 2026** (which repeals DO 8, s. 2015),
  printed for **Grades 2 to 10**. In a switched-on school it **becomes** the Report Cards tab for
  those grade levels — the older form is hidden there, because two tabs printing two different cards
  from the same marks is how a parent gets the wrong one — while every other grade level, and every
  school without the feature, keeps the old card untouched. Nothing is deleted; one tab is swapped. **Three term columns and no fourth**: a
  section whose academic year is still four quarters gets an explanation instead of a form, because
  a silently dropped quarter on a card a parent keeps is worse than no card. New descriptors
  (**Advancing / Benchmarking / Connecting / Developing / Emerging**, Table 11), **no Observed Values
  grid** — GMRC/VE is a learning-area row now — and a per-term **teacher's comment** the adviser
  types in the tab and the card prints. Read it
  before assuming Grades 2 and 3 are descriptive: DO 15 Table 12 keeps them numeric until
  **SY 2027–2028** and **SY 2028–2029**, so `isGradeTwoToTen` is a transitional rule with an expiry.
  The comment is the module's only API surface (`performance-report/comments`, feature- and
  module-gated); everything else the card draws is read through other modules' endpoints and is
  SPA-enforced. `manage` here writes that comment and nothing else — it is never a second way to
  change a mark. **Only an applied grade prints**: the card reads `final_grade`, never the running
  average `gradeUtils` falls back to, so an un-encoded term is an empty cell rather than a raw 17.
  Transmutation (§48/§50) and component weights (§44) are grading-engine work and are **not**
  implemented; this card prints whatever Consolidated Grades computed.

## Conventions
- One doc per module, named in `SCREAMING_SNAKE_CASE.md`. Group a suite's modules under a folder
  (`Announcements/`, `HRIS/<Module>/`); single-module areas can sit directly in `modules/`.
- Open with a **File map** listing every file/route/type the module touches, so an agent can find
  what to edit without re-discovering the layout.
- Keep an **Integration** section showing how other modules pull data from this one, and flag the
  live **consumers** so a schema change knows what it will break.
- Note anything **not yet wired** so future work doesn't assume it exists.
