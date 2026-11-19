<?php

namespace App\Http\Controllers;

use App\Models\LiveClassDeck;
use App\Models\LiveClassSession;
use App\Models\Subject;
use App\Models\Topic;
use App\Models\User;
use App\Services\Chat\ChatPrincipal;
use App\Services\LiveClass\LiveClassAssistant;
use App\Services\LiveClass\LiveClassAssistantException;
use App\Services\LiveClass\LiveClassService;
use App\Support\MediaUrl;
use App\Support\SubjectRoster;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Storage;
use Illuminate\Support\Str;

/**
 * The AI half of live classes — see docs/modules/LiveClass/LIVE_CLASS.md:
 *
 *   decks     slides the teacher presents in the room, written by Tala from a
 *             lesson or by hand, editable before use
 *   assist    during class: group students' questions, draft a quick check
 *   summary   after class, from the teacher's transcript
 *   replay    the deck with narration, the summary, open to the roster
 *
 * Everything a teacher does here is on their own subject (`subjects.adviser`),
 * like the rest of the module. Anything that calls Tala also needs the
 * teacher's own Tala access (`tala.manage`) and runs on the school's key.
 * Narration is Workers AI on the platform's account and needs only the feature.
 */
class LiveClassAiController extends Controller
{
    public function __construct(
        private LiveClassAssistant $assistant,
        private LiveClassService $live,
    ) {}

    // ─── Decks ─────────────────────────────────────────────────────────────────

    public function decks(Request $request, string $subjectId): JsonResponse
    {
        $subject = $this->ownSubject($request, $subjectId);
        if (! $subject) {
            return $this->notFound();
        }

        $decks = LiveClassDeck::where('subject_id', $subject->id)->latest('updated_at')->get();
        $lessons = Topic::where('subject_id', $subject->id)->orderBy('quarter')->orderBy('order')->get(['id', 'title', 'quarter']);

        return response()->json([
            'success' => true,
            'data' => [
                'decks' => $decks->map(fn (LiveClassDeck $d) => $this->presentDeck($d, false))->values(),
                'lessons' => $lessons,
                'can_use_tala' => $this->canUseTala($request->user(), $subject),
            ],
        ]);
    }

    public function storeDeck(Request $request, string $subjectId): JsonResponse
    {
        $subject = $this->ownSubject($request, $subjectId);
        if (! $subject) {
            return $this->notFound();
        }

        $data = $request->validate([
            'title' => 'required|string|max:200',
            'slides' => 'sometimes|array|max:'.LiveClassDeck::MAX_SLIDES,
            'topic_id' => 'nullable|uuid',
        ]);

        $deck = LiveClassDeck::create([
            'institution_id' => $subject->institution_id,
            'subject_id' => $subject->id,
            'topic_id' => $this->lessonOf($subject, $data['topic_id'] ?? null)?->id,
            'created_by_user_id' => $request->user()->id,
            'title' => $data['title'],
            'slides' => LiveClassDeck::cleanSlides($data['slides'] ?? [['title' => $data['title'], 'bullets' => []]]),
        ]);

        return response()->json(['success' => true, 'data' => $this->presentDeck($deck)], 201);
    }

    /** Tala writes a deck. Synchronous: one call, usually well under a minute. */
    public function generateDeck(Request $request, string $subjectId): JsonResponse
    {
        $subject = $this->ownSubject($request, $subjectId);
        if (! $subject) {
            return $this->notFound();
        }
        if (! $this->canUseTala($request->user(), $subject)) {
            return $this->noTala();
        }

        $data = $request->validate([
            'topic_id' => 'nullable|uuid',
            'instructions' => 'nullable|string|max:2000',
            'slide_count' => 'nullable|integer|min:3|max:20',
        ]);

        $lesson = $this->lessonOf($subject, $data['topic_id'] ?? null);
        $brief = trim((string) ($data['instructions'] ?? ''));
        if (! $lesson && $brief === '') {
            return response()->json(['success' => false, 'message' => 'Pick a lesson or describe what the deck should cover.'], 422);
        }

        try {
            $written = $this->assistant->deckFor(
                $request->user(),
                $subject->institution_id,
                $lesson,
                $brief,
                (int) ($data['slide_count'] ?? 8),
                $subject->title,
            );
        } catch (LiveClassAssistantException $e) {
            return response()->json(['success' => false, 'message' => $e->getMessage()], $e->status);
        }

        $slides = LiveClassDeck::cleanSlides($written['slides']);
        if ($slides === []) {
            return response()->json(['success' => false, 'message' => 'Tala did not return usable slides. Try again.'], 502);
        }

        $deck = LiveClassDeck::create([
            'institution_id' => $subject->institution_id,
            'subject_id' => $subject->id,
            'topic_id' => $lesson?->id,
            'created_by_user_id' => $request->user()->id,
            'title' => $written['title'] ?: ($lesson?->title ?? $subject->title),
            'slides' => $slides,
        ]);

        return response()->json(['success' => true, 'data' => $this->presentDeck($deck)], 201);
    }

    public function showDeck(Request $request, string $deckId): JsonResponse
    {
        $deck = $this->ownDeck($request, $deckId);

        return $deck
            ? response()->json(['success' => true, 'data' => $this->presentDeck($deck)])
            : $this->notFound();
    }

    public function updateDeck(Request $request, string $deckId): JsonResponse
    {
        $deck = $this->ownDeck($request, $deckId);
        if (! $deck) {
            return $this->notFound();
        }

        $data = $request->validate([
            'title' => 'sometimes|required|string|max:200',
            'slides' => 'sometimes|array|min:1|max:'.LiveClassDeck::MAX_SLIDES,
        ]);

        if (isset($data['title'])) {
            $deck->title = $data['title'];
        }
        if (isset($data['slides'])) {
            $slides = LiveClassDeck::cleanSlides($data['slides'], $deck->slides ?? []);
            if ($slides === []) {
                return response()->json(['success' => false, 'message' => 'A deck needs at least one slide with a title or a bullet.'], 422);
            }
            $deck->slides = $slides;
        }
        $deck->save();

        return response()->json(['success' => true, 'data' => $this->presentDeck($deck)]);
    }

    public function destroyDeck(Request $request, string $deckId): JsonResponse
    {
        $deck = $this->ownDeck($request, $deckId);
        if (! $deck) {
            return $this->notFound();
        }

        foreach ($deck->slides ?? [] as $slide) {
            if (! empty($slide['audio_path'])) {
                Storage::disk('r2')->delete($slide['audio_path']);
            }
        }
        LiveClassSession::where('deck_id', $deck->id)->update(['deck_id' => null]);
        $deck->delete();

        return response()->json(['success' => true]);
    }

    /**
     * Narrate one slide from its speaker notes. One slide per request so a
     * deck is narrated in short calls the browser makes in turn — no queue,
     * and no request long enough for shared hosting to kill.
     */
    public function narrateSlide(Request $request, string $deckId, int $index): JsonResponse
    {
        $deck = $this->ownDeck($request, $deckId);
        if (! $deck) {
            return $this->notFound();
        }

        $slides = $deck->slides ?? [];
        if (! isset($slides[$index])) {
            return $this->notFound();
        }

        $slide = $slides[$index];
        $text = trim((string) ($slide['notes'] ?? ''));
        if ($text === '') {
            $text = trim(($slide['title'] ?? '').'. '.implode('. ', $slide['bullets'] ?? []));
        }

        $audio = $this->live->speak($text);
        if ($audio === null) {
            return response()->json(['success' => false, 'message' => 'Narration could not be made for this slide.'], 502);
        }

        $path = $deck->institution_id.'/live-classes/decks/'.$deck->id.'/slide-'.$index.'-'.Str::uuid().'.mp3';
        Storage::disk('r2')->put($path, $audio);

        if (! empty($slide['audio_path'])) {
            Storage::disk('r2')->delete($slide['audio_path']);
        }

        // Narration is tied to the notes it was made from; editing the notes drops it (cleanSlides).
        $slides[$index]['audio_path'] = $path;
        $slides[$index]['notes'] = $slide['notes'] ?? '';
        $deck->slides = $slides;
        $deck->save();

        return response()->json(['success' => true, 'data' => ['index' => $index, 'audio_url' => MediaUrl::for($path)]]);
    }

    // ─── During class ──────────────────────────────────────────────────────────

    public function assist(Request $request, string $sessionId): JsonResponse
    {
        $session = $this->hostedSession($request, $sessionId);
        if (! $session) {
            return $this->notFound();
        }
        if (! $this->canUseTala($request->user(), $session->subject)) {
            return $this->noTala();
        }

        $data = $request->validate([
            'action' => 'required|in:questions,quick_check',
            'focus' => 'nullable|string|max:500',
            'slide' => 'nullable|array',
            'slide.title' => 'nullable|string|max:200',
            'slide.bullets' => 'nullable|array|max:12',
        ]);

        $room = $this->live->roomTranscript($session);

        try {
            $result = $data['action'] === 'questions'
                ? $this->assistant->groupQuestions($request->user(), $session, $room['chat'], $room['transcript'])
                : $this->assistant->quickCheck($request->user(), $session, $room['transcript'], $data['slide'] ?? null, trim((string) ($data['focus'] ?? '')));
        } catch (LiveClassAssistantException $e) {
            return response()->json(['success' => false, 'message' => $e->getMessage()], $e->status);
        }

        return response()->json(['success' => true, 'data' => $result]);
    }

    // ─── After class ───────────────────────────────────────────────────────────

    public function summarize(Request $request, string $sessionId): JsonResponse
    {
        $session = $this->hostedSession($request, $sessionId);
        if (! $session) {
            return $this->notFound();
        }
        if (! $this->canUseTala($request->user(), $session->subject)) {
            return $this->noTala();
        }

        // While a class runs the transcript is still in the room.
        $transcript = $session->isLive()
            ? $this->live->roomTranscript($session)['transcript']
            : ($session->transcript ?? []);

        try {
            $summary = $this->assistant->summary($request->user(), $session, $transcript, $session->deck?->slides);
        } catch (LiveClassAssistantException $e) {
            return response()->json(['success' => false, 'message' => $e->getMessage()], $e->status);
        }

        $session->forceFill(['summary' => mb_substr($summary, 0, 20000)])->save();

        return response()->json(['success' => true, 'data' => ['summary' => $session->summary]]);
    }

    /** The teacher edits the summary, picks the deck, and opens or closes the replay. */
    public function updateReplay(Request $request, string $sessionId): JsonResponse
    {
        $session = $this->hostedSession($request, $sessionId);
        if (! $session) {
            return $this->notFound();
        }

        $data = $request->validate([
            'deck_id' => 'nullable|uuid',
            'summary' => 'nullable|string|max:20000',
            'published' => 'sometimes|boolean',
        ]);

        if (array_key_exists('deck_id', $data)) {
            $deck = $data['deck_id'] ? LiveClassDeck::where('subject_id', $session->subject_id)->find($data['deck_id']) : null;
            if ($data['deck_id'] && ! $deck) {
                return response()->json(['success' => false, 'message' => 'That deck is not one of this subject\'s.'], 422);
            }
            $session->deck_id = $deck?->id;
            $session->unsetRelation('deck');
        }
        if (array_key_exists('summary', $data)) {
            $session->summary = $data['summary'];
        }
        if (array_key_exists('published', $data)) {
            if ($data['published'] && $session->isLive()) {
                return response()->json(['success' => false, 'message' => 'End the class before opening its replay.'], 422);
            }
            $session->replay_published = (bool) $data['published'];
        }
        $session->save();

        return $this->replayResponse($session, 'host');
    }

    /** The replay: the summary and the deck with its narration. */
    public function replay(Request $request, string $sessionId): JsonResponse
    {
        $principal = ChatPrincipal::resolve($request->user());
        $session = $principal ? LiveClassSession::with(['subject', 'deck'])->find($sessionId) : null;
        if (! $session || ! $session->subject) {
            return $this->notFound();
        }

        if (! $principal->isStudent()) {
            return (string) $session->subject->adviser === $principal->id
                ? $this->replayResponse($session, 'host')
                : $this->notFound();
        }

        $onRoster = in_array($principal->id, SubjectRoster::studentIdsFor($session->subject), true);

        return $onRoster && $session->replay_published && ! $session->isLive()
            ? $this->replayResponse($session, 'student')
            : $this->notFound();
    }

    // ─── Helpers ───────────────────────────────────────────────────────────────

    private function replayResponse(LiveClassSession $session, string $role): JsonResponse
    {
        $session->loadMissing('deck');
        $host = $session->host()->first(['id', 'first_name', 'last_name']);

        return response()->json([
            'success' => true,
            'data' => [
                'session' => [
                    'id' => $session->id,
                    'subject_id' => $session->subject_id,
                    'title' => $session->title,
                    'status' => $session->status,
                    'host_name' => $host ? trim($host->first_name.' '.$host->last_name) : null,
                    'started_at' => $session->started_at?->toIso8601String(),
                    'ended_at' => $session->ended_at?->toIso8601String(),
                ],
                'summary' => $session->summary,
                'published' => (bool) $session->replay_published,
                'deck' => $session->deck ? $this->presentDeck($session->deck, true, $role === 'host') : null,
                'transcript_lines' => count($session->transcript ?? []),
                'my_role' => $role,
            ],
        ]);
    }

    private function presentDeck(LiveClassDeck $deck, bool $withSlides = true, bool $withNotes = true): array
    {
        $slides = $deck->slides ?? [];

        return [
            'id' => $deck->id,
            'subject_id' => $deck->subject_id,
            'topic_id' => $deck->topic_id,
            'title' => $deck->title,
            'slide_count' => count($slides),
            'narrated_count' => count(array_filter($slides, fn ($s) => ! empty($s['audio_path']))),
            'updated_at' => $deck->updated_at?->toIso8601String(),
        ] + ($withSlides ? ['slides' => $deck->presentedSlides($withNotes)] : []);
    }

    /** A subject the signed-in teacher teaches, or null. */
    private function ownSubject(Request $request, string $subjectId): ?Subject
    {
        $principal = ChatPrincipal::resolve($request->user());
        if (! $principal || $principal->isStudent()) {
            return null;
        }

        $subject = Subject::find($subjectId);

        return $subject && (string) $subject->adviser === $principal->id ? $subject : null;
    }

    private function ownDeck(Request $request, string $deckId): ?LiveClassDeck
    {
        $deck = LiveClassDeck::find($deckId);

        return $deck && $this->ownSubject($request, $deck->subject_id) ? $deck : null;
    }

    private function hostedSession(Request $request, string $sessionId): ?LiveClassSession
    {
        $session = LiveClassSession::with(['subject', 'deck'])->find($sessionId);

        return $session && $session->subject && $this->ownSubject($request, $session->subject_id) ? $session : null;
    }

    private function lessonOf(Subject $subject, ?string $topicId): ?Topic
    {
        return $topicId ? Topic::where('subject_id', $subject->id)->find($topicId) : null;
    }

    private function canUseTala(?User $user, ?Subject $subject): bool
    {
        return $user && $subject && method_exists($user, 'hasPermissionTo')
            && $user->hasPermissionTo('tala.manage', $subject->institution_id);
    }

    private function noTala(): JsonResponse
    {
        return response()->json([
            'success' => false,
            'message' => 'You do not have Tala. Ask your administrator to give you Tala access.',
        ], 403);
    }

    private function notFound(): JsonResponse
    {
        return response()->json(['success' => false, 'message' => 'Not found'], 404);
    }
}
