<?php

namespace App\Services\LiveClass;

use App\Models\LiveClassSession;
use App\Models\TalaConversation;
use App\Models\TalaCredential;
use App\Models\TalaMessage;
use App\Models\Topic;
use App\Models\User;
use App\Services\Tala\CredentialResolver;
use App\Services\Tala\ResolvedCredential;
use App\Services\Tala\Tools\LessonText;
use App\Services\Tala\UsageGuard;

/**
 * Tala inside a live class: writing a slide deck from a lesson, grouping what
 * students asked, drafting a quick check, and summarising the class.
 *
 * Runs on the school's own Tala key through Tala's own credential path, so the
 * school pays, its monthly allowance applies, and every call is recorded as a
 * Tala conversation the teacher can see — one per class (or per deck), titled
 * so it is obvious where it came from. Nothing here writes to the school's
 * records on the model's say-so: everything comes back to the teacher to
 * accept, the same rule Tala's own write path follows.
 */
class LiveClassAssistant
{
    public function __construct(
        private CredentialResolver $credentials,
        private UsageGuard $usage,
    ) {}

    /**
     * Slides from a lesson, or from a topic the teacher typed.
     *
     * @return array{title: string, slides: array<int, array<string, mixed>>}
     */
    public function deckFor(User $teacher, string $institutionId, ?Topic $lesson, string $brief, int $slideCount, string $subjectTitle): array
    {
        $source = $lesson ? $this->lessonText($lesson) : '';

        $system = 'You write classroom slide decks for Philippine K-12 teachers. '
            .'Slides are short: a title and at most 5 bullets of under 15 words each. '
            .'Each slide has speaker notes: what the teacher would say aloud, 60–120 words, warm and clear, '
            .'suitable to be read as narration. Use only facts from the lesson material when it is given. '
            .'Reply with JSON only, no prose and no code fences: '
            .'{"title": string, "slides": [{"title": string, "bullets": [string], "notes": string}]}';

        $prompt = "Subject: {$subjectTitle}\n"
            ."Number of slides: {$slideCount}\n"
            .($lesson ? "Lesson title: {$lesson->title}\n" : '')
            .($brief !== '' ? "Teacher's instructions: {$brief}\n" : '')
            .($source !== '' ? "\nLesson material:\n{$source}\n" : '');

        $conversation = $this->conversation($teacher, $institutionId, 'Live class deck — '.($lesson?->title ?: $subjectTitle));
        $data = $this->json($teacher, $institutionId, $conversation, $system, $prompt);

        $slides = is_array($data['slides'] ?? null) ? $data['slides'] : [];
        if ($slides === []) {
            throw new LiveClassAssistantException('Tala did not return any slides. Try again or add instructions.', 502);
        }

        return [
            'title' => mb_substr(trim((string) ($data['title'] ?? ($lesson?->title ?: $subjectTitle))), 0, 200),
            'slides' => $slides,
        ];
    }

    /**
     * Group the questions students have asked in chat, with an answer the
     * teacher could give for each group.
     *
     * @return array{groups: array<int, array{theme: string, count: int, examples: array<int, string>, suggested_answer: string}>}
     */
    public function groupQuestions(User $teacher, LiveClassSession $session, array $chat, array $transcript): array
    {
        $studentLines = collect($chat)
            ->where('role', 'student')
            ->map(fn ($m) => '- '.($m['text'] ?? ''))
            ->take(-120)
            ->implode("\n");

        if (trim($studentLines) === '') {
            return ['groups' => []];
        }

        $system = 'You help a teacher during a live class. Group the students\' chat messages that are questions or '
            .'confusions into at most 5 themes, most-asked first. Ignore greetings and off-topic chat. For each theme give '
            .'a one-sentence answer the teacher could say. Do not name students. Reply with JSON only: '
            .'{"groups": [{"theme": string, "count": number, "examples": [string], "suggested_answer": string}]}';

        $prompt = "Class: {$session->title}\n\nWhat the teacher said recently:\n".$this->recentTranscript($transcript, 1500)
            ."\n\nStudent chat:\n{$studentLines}";

        $data = $this->json($teacher, $session->institution_id, $this->sessionConversation($teacher, $session), $system, $prompt);

        $groups = collect(is_array($data['groups'] ?? null) ? $data['groups'] : [])
            ->filter(fn ($g) => is_array($g) && ! empty($g['theme']))
            ->take(5)
            ->map(fn ($g) => [
                'theme' => mb_substr((string) $g['theme'], 0, 200),
                'count' => max(1, (int) ($g['count'] ?? 1)),
                'examples' => array_slice(array_map(fn ($e) => mb_substr((string) $e, 0, 300), is_array($g['examples'] ?? null) ? $g['examples'] : []), 0, 3),
                'suggested_answer' => mb_substr((string) ($g['suggested_answer'] ?? ''), 0, 600),
            ])
            ->values()
            ->all();

        return ['groups' => $groups];
    }

    /**
     * One multiple-choice question on what was just taught, for the teacher to
     * review and put to the class as a live check.
     *
     * @return array{question: string, choices: array<int, string>, correct: int, explanation: string}
     */
    public function quickCheck(User $teacher, LiveClassSession $session, array $transcript, ?array $slide, string $focus): array
    {
        $system = 'You write one quick multiple-choice check for a live class, about what the teacher just taught. '
            .'Four short choices, exactly one correct, plausible wrong choices, age-appropriate wording. '
            .'Reply with JSON only: {"question": string, "choices": [string, string, string, string], "correct": number (0-3), "explanation": string}';

        $prompt = "Class: {$session->title}\n"
            .($focus !== '' ? "Teacher wants it about: {$focus}\n" : '')
            .($slide ? "\nCurrent slide: ".($slide['title'] ?? '')."\n- ".implode("\n- ", array_map('strval', $slide['bullets'] ?? []))."\n" : '')
            ."\nWhat the teacher said recently:\n".$this->recentTranscript($transcript, 3000);

        $data = $this->json($teacher, $session->institution_id, $this->sessionConversation($teacher, $session), $system, $prompt);

        $choices = array_values(array_filter(array_map(
            fn ($c) => mb_substr(trim((string) $c), 0, 200),
            is_array($data['choices'] ?? null) ? $data['choices'] : []
        ), fn ($c) => $c !== ''));
        $correct = (int) ($data['correct'] ?? -1);

        if (empty($data['question']) || count($choices) < 2 || $correct < 0 || $correct >= count($choices)) {
            throw new LiveClassAssistantException('Tala could not write a check from this. Say a little more first, or type a focus.', 502);
        }

        return [
            'question' => mb_substr(trim((string) $data['question']), 0, 500),
            'choices' => array_slice($choices, 0, 6),
            'correct' => $correct,
            'explanation' => mb_substr((string) ($data['explanation'] ?? ''), 0, 600),
        ];
    }

    /** A summary of the class from the teacher's transcript, for the replay and for absent students. */
    public function summary(User $teacher, LiveClassSession $session, array $transcript, ?array $slides): string
    {
        $text = $this->recentTranscript($transcript, 24000);
        $outline = collect($slides ?? [])->map(fn ($s) => '- '.($s['title'] ?? ''))->implode("\n");

        if (trim($text) === '' && trim($outline) === '') {
            throw new LiveClassAssistantException('There is no transcript or deck to summarise. Turn on the transcript during class.', 422);
        }

        $system = 'You summarise a live class for students who missed it and for review. Write in clear, simple English '
            .'for the students\' grade level. Use short Markdown: a one-paragraph overview, then "Key points" as a bullet list, '
            .'then "Things to remember or do" if the teacher gave any instructions or homework. Only include what was actually '
            .'said or shown. Do not mention students by name.';

        $prompt = "Class: {$session->title}\n"
            .($outline !== '' ? "\nSlides shown:\n{$outline}\n" : '')
            ."\nWhat the teacher said:\n".($text !== '' ? $text : '(no transcript)');

        return trim($this->complete($teacher, $session->institution_id, $this->sessionConversation($teacher, $session), $system, $prompt));
    }

    // ─── Plumbing ──────────────────────────────────────────────────────────────

    private function json(User $teacher, string $institutionId, TalaConversation $conversation, string $system, string $prompt): array
    {
        $text = $this->complete($teacher, $institutionId, $conversation, $system, $prompt);
        $data = self::extractJson($text);

        if ($data === null) {
            throw new LiveClassAssistantException('Tala answered in a shape this screen could not read. Try again.', 502);
        }

        return $data;
    }

    /**
     * One turn on the school's key, recorded against its allowance.
     *
     * ChatProvider only streams, so this drains the stream and reads the result
     * it returns. Provider failures come back as a failed result, never a throw.
     */
    private function complete(User $teacher, string $institutionId, TalaConversation $conversation, string $system, string $prompt): string
    {
        $credential = $this->credential($teacher, $institutionId);

        if ($this->usage->exceeded($credential, $institutionId, (string) $teacher->id)) {
            throw new LiveClassAssistantException('Your school has used this month\'s Tala allowance.', 429);
        }

        @set_time_limit(180);

        $this->record($conversation, $credential, TalaMessage::ROLE_USER, ['content' => mb_substr($prompt, 0, 60000)]);

        $stream = $credential->provider()->stream($system, [['role' => 'user', 'content' => $prompt]]);
        foreach ($stream as $_) {
            // Fragments are not shown anywhere; only the finished turn is used.
        }
        $result = $stream->getReturn();

        $this->record($conversation, $credential, TalaMessage::ROLE_ASSISTANT, [
            'content' => $result->text,
            'tokens_in' => $result->tokensIn,
            'tokens_out' => $result->tokensOut,
            'stop_reason' => $result->stopReason,
            'error_message' => $result->errorMessage,
        ]);

        TalaCredential::query()->whereKey($credential->credentialId)->update(['last_used_at' => now()]);
        $conversation->forceFill(['last_message_at' => now()])->save();

        if ($result->failed()) {
            throw new LiveClassAssistantException($result->errorMessage ?: 'Tala could not answer just now.', 502);
        }

        return $result->text;
    }

    private function credential(User $teacher, string $institutionId): ResolvedCredential
    {
        $credential = $this->credentials->resolve($teacher, $institutionId);
        if (! $credential) {
            throw new LiveClassAssistantException('Tala is not set up for your school yet. An administrator needs to add the school\'s key.', 422);
        }

        return $credential;
    }

    private function sessionConversation(User $teacher, LiveClassSession $session): TalaConversation
    {
        if ($session->tala_conversation_id) {
            $existing = TalaConversation::whereKey($session->tala_conversation_id)->where('user_id', $teacher->id)->first();
            if ($existing) {
                return $existing;
            }
        }

        $conversation = $this->conversation($teacher, $session->institution_id, 'Live class — '.$session->title);
        $session->forceFill(['tala_conversation_id' => $conversation->id])->save();

        return $conversation;
    }

    private function conversation(User $teacher, string $institutionId, string $title): TalaConversation
    {
        $credential = $this->credential($teacher, $institutionId);

        return TalaConversation::create([
            'institution_id' => $institutionId,
            'user_id' => $teacher->id,
            'title' => mb_substr($title, 0, 200),
            'provider' => $credential->provider,
            'model' => $credential->model,
            'last_message_at' => now(),
        ]);
    }

    private function record(TalaConversation $conversation, ResolvedCredential $credential, string $role, array $attributes): void
    {
        TalaMessage::create(array_merge([
            'conversation_id' => $conversation->id,
            'institution_id' => $conversation->institution_id,
            'user_id' => $conversation->user_id,
            'role' => $role,
            'provider' => $credential->provider,
            'model' => $credential->model,
            'credential_source' => $credential->source,
        ], $attributes));
    }

    private function lessonText(Topic $lesson): string
    {
        $parts = array_filter([
            LessonText::plain($lesson->description),
            implode("\n\n", array_filter(array_map(
                fn (array $part) => match ($part['type'] ?? null) {
                    'reading' => (string) ($part['text'] ?? ''),
                    'video' => 'Video: '.($part['title'] ?? ''),
                    'attachment' => 'Attached file: '.($part['name'] ?? ''),
                    default => '',
                },
                LessonText::blocks(is_array($lesson->content) ? $lesson->content : null)
            ))),
        ]);

        return LessonText::truncate(implode("\n\n", $parts), 30000);
    }

    /** The end of the transcript, up to a character budget. */
    private function recentTranscript(array $transcript, int $budget): string
    {
        $text = collect($transcript)->pluck('text')->filter()->implode(' ');

        return mb_strlen($text) > $budget ? '…'.mb_substr($text, -$budget) : $text;
    }

    /** The first JSON object in a model's reply, tolerating fences and preamble. */
    public static function extractJson(string $text): ?array
    {
        $text = trim($text);
        $text = preg_replace('/^```(?:json)?\s*|\s*```$/i', '', $text) ?? $text;

        $decoded = json_decode($text, true);
        if (is_array($decoded)) {
            return $decoded;
        }

        $start = strpos($text, '{');
        $end = strrpos($text, '}');
        if ($start === false || $end === false || $end <= $start) {
            return null;
        }

        $decoded = json_decode(substr($text, $start, $end - $start + 1), true);

        return is_array($decoded) ? $decoded : null;
    }
}
