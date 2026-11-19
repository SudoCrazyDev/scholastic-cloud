<?php

namespace Tests\Feature;

use App\Models\ClassSection;
use App\Models\Institution;
use App\Models\LiveClassDeck;
use App\Models\LiveClassSession;
use App\Models\Role;
use App\Models\Student;
use App\Models\StudentAuth;
use App\Models\StudentInstitution;
use App\Models\StudentSection;
use App\Models\Subject;
use App\Models\TalaAccess;
use App\Models\TalaCredential;
use App\Models\TalaMessage;
use App\Models\Topic;
use App\Models\User;
use App\Models\UserInstitution;
use App\Services\Ai\Chat\ChatProvider;
use App\Services\Ai\Chat\ChatResult;
use App\Services\LiveClass\LiveClassAssistant;
use App\Services\Tala\CredentialResolver;
use App\Services\Tala\ResolvedCredential;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Storage;
use Tests\Concerns\EnablesInstitutionFeatures;
use Tests\TestCase;

/**
 * Tala in a live class: decks, in-class help, the summary, and the replay.
 *
 * Tala is replaced with a scripted provider: what matters here is who may ask,
 * what is sent, what is kept, and that every call lands on the school's
 * allowance — not what a real model would write.
 */
class LiveClassAiTest extends TestCase
{
    use EnablesInstitutionFeatures;
    use RefreshDatabase;

    private Institution $school;

    private User $santos;

    private User $reyes;

    private Student $ana;

    private Student $cruz;

    private Subject $math;

    private Topic $lesson;

    /** @var array<int, string> replies the fake provider will give, in order */
    public static array $replies = [];

    /** @var array<int, array{system: string, prompt: string}> */
    public static array $asked = [];

    protected function setUp(): void
    {
        parent::setUp();

        self::$replies = [];
        self::$asked = [];

        config([
            'live_class.tenant' => 'test',
            'live_class.worker.url' => 'https://live.example.test',
            'live_class.worker.secret' => 'live-secret',
        ]);

        $this->school = Institution::factory()->create(['current_academic_year' => '2026-2027']);
        $this->enableFeature($this->school->id, 'live-classroom');

        $this->santos = $this->makeTeacher('santos@ai.test', 'token-santos');
        $this->reyes = $this->makeTeacher('reyes@ai.test', 'token-reyes');
        $this->grantTala($this->santos);

        $this->ana = $this->makeStudent('ana@ai.test', 'Ana');
        $this->cruz = $this->makeStudent('cruz@ai.test', 'Cruz');

        $section = ClassSection::create([
            'institution_id' => $this->school->id, 'grade_level' => '7', 'title' => '7-A', 'academic_year' => '2026-2027',
        ]);
        StudentSection::create(['student_id' => $this->ana->id, 'section_id' => $section->id, 'academic_year' => '2026-2027', 'is_active' => true]);

        $this->math = Subject::create([
            'institution_id' => $this->school->id, 'class_section_id' => $section->id,
            'adviser' => $this->santos->id, 'title' => 'Mathematics', 'order' => 0,
        ]);

        $this->lesson = Topic::create([
            'subject_id' => $this->math->id,
            'quarter' => 1,
            'title' => 'Fractions',
            'description' => '<p>Parts of a whole.</p>',
            'content' => [['type' => 'rich_text', 'html' => '<p>A fraction has a numerator and a denominator.</p>']],
            'order' => 0,
        ]);

        $this->fakeTala();
    }

    // ─── Decks ─────────────────────────────────────────────────────────────────

    public function test_tala_writes_a_deck_from_a_lesson_and_it_counts_against_the_school(): void
    {
        self::$replies[] = "```json\n".json_encode([
            'title' => 'Fractions',
            'slides' => [
                ['title' => 'What is a fraction?', 'bullets' => ['Part of a whole'], 'notes' => 'Today we learn fractions.'],
                ['title' => 'Numerator', 'bullets' => ['Top number'], 'notes' => 'The top number counts parts.'],
            ],
        ])."\n```";

        $response = $this->as($this->santos)->postJson("/api/subjects/{$this->math->id}/live-decks/generate", [
            'topic_id' => $this->lesson->id,
            'slide_count' => 5,
        ])->assertCreated();

        $this->assertSame(2, $response->json('data.slide_count'));
        $this->assertSame('Numerator', $response->json('data.slides.1.title'));
        $this->assertSame($this->lesson->id, $response->json('data.topic_id'));

        // The lesson's own text was what Tala was given.
        $this->assertStringContainsString('numerator and a denominator', self::$asked[0]['prompt']);

        // Recorded as a Tala turn on the school's key, so the allowance applies.
        $this->assertSame(1, TalaMessage::where('user_id', $this->santos->id)->where('role', 'user')->count());
        $this->assertSame(1, TalaMessage::where('user_id', $this->santos->id)->where('role', 'assistant')->count());
    }

    public function test_a_teacher_without_tala_cannot_generate_but_can_write_a_deck_by_hand(): void
    {
        $this->as($this->reyes)->postJson("/api/subjects/{$this->math->id}/live-decks/generate", ['instructions' => 'x'])
            ->assertNotFound(); // not Reyes's subject at all

        $this->math->update(['adviser' => $this->reyes->id]);

        $this->as($this->reyes)->postJson("/api/subjects/{$this->math->id}/live-decks/generate", ['instructions' => 'x'])
            ->assertForbidden();

        $this->as($this->reyes)->postJson("/api/subjects/{$this->math->id}/live-decks", [
            'title' => 'By hand',
            'slides' => [['title' => 'One', 'bullets' => ['a', '', 'b']]],
        ])->assertCreated()->assertJsonPath('data.slides.0.bullets', ['a', 'b']);
    }

    public function test_an_unreadable_reply_is_an_error_not_an_empty_deck(): void
    {
        self::$replies[] = 'Sorry, I cannot help with that.';

        $this->as($this->santos)->postJson("/api/subjects/{$this->math->id}/live-decks/generate", ['instructions' => 'fractions'])
            ->assertStatus(502);

        $this->assertSame(0, LiveClassDeck::count());
    }

    public function test_only_the_subjects_teacher_can_see_or_edit_its_decks(): void
    {
        $deck = $this->makeDeck();

        $this->as($this->reyes)->getJson("/api/live-decks/{$deck->id}")->assertNotFound();
        $this->asStudent($this->ana)->getJson("/api/live-decks/{$deck->id}")->assertNotFound();
        $this->as($this->reyes)->putJson("/api/live-decks/{$deck->id}", ['title' => 'x'])->assertNotFound();

        $this->as($this->santos)->putJson("/api/live-decks/{$deck->id}", [
            'title' => 'Renamed',
            'slides' => [['title' => 'Only slide', 'bullets' => ['b'], 'notes' => 'n']],
        ])->assertOk()->assertJsonPath('data.title', 'Renamed')->assertJsonPath('data.slide_count', 1);
    }

    // ─── Narration ─────────────────────────────────────────────────────────────

    public function test_narrating_a_slide_stores_the_audio_and_editing_the_notes_drops_it(): void
    {
        Storage::fake('r2');
        Http::fake(['live.example.test/internal/tts' => Http::response(['success' => true, 'data' => ['audio' => base64_encode('MP3BYTES')]])]);

        $deck = $this->makeDeck();

        $url = $this->as($this->santos)->postJson("/api/live-decks/{$deck->id}/slides/0/narrate")
            ->assertOk()
            ->json('data.audio_url');
        $this->assertNotEmpty($url);

        $path = $deck->fresh()->slides[0]['audio_path'];
        Storage::disk('r2')->assertExists($path);
        $this->assertStringStartsWith($this->school->id.'/live-classes/decks/'.$deck->id.'/', $path);

        Http::assertSent(fn ($r) => $r['text'] === 'Say this aloud.' && $r->hasHeader('X-Live-Tenant', 'test'));

        // Unchanged notes keep their audio …
        $slides = $deck->fresh()->presentedSlides();
        $this->as($this->santos)->putJson("/api/live-decks/{$deck->id}", ['slides' => $slides])->assertOk();
        $this->assertSame($path, $deck->fresh()->slides[0]['audio_path']);

        // … changed notes lose it, so a slide is never read out with old words.
        $slides[0]['notes'] = 'Something new.';
        $this->as($this->santos)->putJson("/api/live-decks/{$deck->id}", ['slides' => $slides])->assertOk();
        $this->assertArrayNotHasKey('audio_path', $deck->fresh()->slides[0]);
    }

    // ─── In class ──────────────────────────────────────────────────────────────

    public function test_tala_groups_student_questions_from_the_room(): void
    {
        $session = $this->liveSession();
        Http::fake(["live.example.test/internal/rooms/{$session->id}/transcript" => Http::response(['success' => true, 'data' => [
            'transcript' => [['text' => 'A fraction is part of a whole.', 'at' => 1]],
            'chat' => [
                ['role' => 'student', 'name' => 'Ana', 'text' => 'what is a denominator?'],
                ['role' => 'host', 'name' => 'T', 'text' => 'good question'],
            ],
        ]])]);

        self::$replies[] = json_encode(['groups' => [['theme' => 'Denominator', 'count' => 1, 'examples' => ['what is a denominator?'], 'suggested_answer' => 'The bottom number.']]]);

        $this->as($this->santos)->postJson("/api/live-classes/{$session->id}/assist", ['action' => 'questions'])
            ->assertOk()
            ->assertJsonPath('data.groups.0.theme', 'Denominator');

        // Only students' lines go to Tala as questions, and no names.
        $this->assertStringContainsString('what is a denominator?', self::$asked[0]['prompt']);
        $this->assertStringNotContainsString('good question', self::$asked[0]['prompt']);
        $this->assertStringNotContainsString('Ana', self::$asked[0]['prompt']);
    }

    public function test_a_quick_check_must_come_back_well_formed(): void
    {
        $session = $this->liveSession();
        Http::fake(['*' => Http::response(['success' => true, 'data' => ['transcript' => [['text' => 'Halves', 'at' => 1]], 'chat' => []]])]);

        self::$replies[] = json_encode(['question' => 'Which is a half?', 'choices' => ['1/2', '1/3', '2/3', '3/4'], 'correct' => 0, 'explanation' => 'One of two.']);
        $this->as($this->santos)->postJson("/api/live-classes/{$session->id}/assist", ['action' => 'quick_check'])
            ->assertOk()
            ->assertJsonPath('data.correct', 0)
            ->assertJsonCount(4, 'data.choices');

        self::$replies[] = json_encode(['question' => 'Broken', 'choices' => ['only one'], 'correct' => 3]);
        $this->as($this->santos)->postJson("/api/live-classes/{$session->id}/assist", ['action' => 'quick_check'])
            ->assertStatus(502);
    }

    public function test_students_and_other_teachers_cannot_use_the_assistant(): void
    {
        $session = $this->liveSession();

        $this->asStudent($this->ana)->postJson("/api/live-classes/{$session->id}/assist", ['action' => 'questions'])->assertNotFound();
        $this->as($this->reyes)->postJson("/api/live-classes/{$session->id}/assist", ['action' => 'questions'])->assertNotFound();
        $this->asStudent($this->ana)->postJson("/api/live-classes/{$session->id}/summary")->assertNotFound();
    }

    // ─── After class ───────────────────────────────────────────────────────────

    public function test_ending_keeps_the_transcript_and_the_summary_is_written_from_it(): void
    {
        $session = $this->liveSession();
        Http::fake(["live.example.test/internal/rooms/{$session->id}/end" => Http::response(['success' => true, 'data' => [
            'attendance' => [],
            'transcript' => [['text' => 'Today: fractions.', 'at' => 1], ['text' => '  ', 'at' => 2], ['text' => 'Homework page 5.', 'at' => 3]],
        ]])]);

        $this->as($this->santos)->postJson("/api/live-classes/{$session->id}/end")->assertOk();
        $this->assertCount(2, $session->fresh()->transcript);

        self::$replies[] = "Overview\n\n- Fractions\n- Homework page 5";
        $this->as($this->santos)->postJson("/api/live-classes/{$session->id}/summary")
            ->assertOk()
            ->assertJsonPath('data.summary', "Overview\n\n- Fractions\n- Homework page 5");

        $this->assertStringContainsString('Homework page 5.', self::$asked[0]['prompt']);
    }

    public function test_the_replay_opens_to_the_roster_only_once_the_teacher_publishes_it(): void
    {
        $session = $this->liveSession();
        $deck = $this->makeDeck();

        // Not while the class is running.
        $this->as($this->santos)->putJson("/api/live-classes/{$session->id}/replay", ['published' => true])->assertStatus(422);

        $session->update(['status' => LiveClassSession::STATUS_ENDED, 'ended_at' => now(), 'summary' => 'We did fractions.']);

        $this->asStudent($this->ana)->getJson("/api/live-classes/{$session->id}/replay")->assertNotFound();

        $this->as($this->santos)->putJson("/api/live-classes/{$session->id}/replay", ['deck_id' => $deck->id, 'published' => true])
            ->assertOk()
            ->assertJsonPath('data.published', true);

        $replay = $this->asStudent($this->ana)->getJson("/api/live-classes/{$session->id}/replay")->assertOk();
        $this->assertSame('We did fractions.', $replay->json('data.summary'));
        $this->assertArrayNotHasKey('notes', $replay->json('data.deck.slides.0'));

        $this->assertCount(1, $this->asStudent($this->ana)->getJson('/api/live-classes')->json('data.replays'));

        // Off the roster: nothing.
        $this->asStudent($this->cruz)->getJson("/api/live-classes/{$session->id}/replay")->assertNotFound();
        $this->assertCount(0, $this->asStudent($this->cruz)->getJson('/api/live-classes')->json('data.replays'));
    }

    public function test_a_deck_from_another_subject_cannot_be_attached(): void
    {
        $session = $this->liveSession();
        $other = Subject::create([
            'institution_id' => $this->school->id, 'class_section_id' => $this->math->class_section_id,
            'adviser' => $this->santos->id, 'title' => 'Science', 'order' => 1,
        ]);
        $deck = LiveClassDeck::create([
            'institution_id' => $this->school->id, 'subject_id' => $other->id, 'created_by_user_id' => $this->santos->id,
            'title' => 'Cells', 'slides' => [['title' => 'Cell', 'bullets' => [], 'notes' => '']],
        ]);

        $this->as($this->santos)->putJson("/api/live-classes/{$session->id}/replay", ['deck_id' => $deck->id])->assertStatus(422);
    }

    public function test_json_is_pulled_out_of_a_chatty_reply(): void
    {
        $this->assertSame(['a' => 1], LiveClassAssistant::extractJson("Here you go:\n{\"a\": 1}\nHope that helps"));
        $this->assertNull(LiveClassAssistant::extractJson('no json here'));
    }

    // ─── Fixture ───────────────────────────────────────────────────────────────

    /** Tala with a scripted provider in place of a real one. */
    private function fakeTala(): void
    {
        $provider = new class implements ChatProvider
        {
            public function stream(string $system, array $messages, array $tools = []): \Generator
            {
                LiveClassAiTest::$asked[] = ['system' => $system, 'prompt' => (string) end($messages)['content']];
                $reply = array_shift(LiveClassAiTest::$replies) ?? '{}';
                yield $reply;

                return new ChatResult(text: $reply, tokensIn: 10, tokensOut: 20, stopReason: 'end_turn');
            }

            public function withToolResults(array $messages, ChatResult $result, array $results, array $errors = [], array $attachments = []): array
            {
                return $messages;
            }

            public function supportsAttachment(string $mediaType): bool
            {
                return false;
            }
        };

        $credential = new class($provider) extends ResolvedCredential
        {
            public function __construct(private ChatProvider $fake)
            {
                parent::__construct('cred-1', TalaCredential::SOURCE_INSTITUTION, 'anthropic', 'claude-test', 'key', null);
            }

            public function provider(): ChatProvider
            {
                return $this->fake;
            }
        };

        $resolver = \Mockery::mock(CredentialResolver::class);
        $resolver->shouldReceive('resolve')->andReturn($credential);
        $this->app->instance(CredentialResolver::class, $resolver);
    }

    private function liveSession(): LiveClassSession
    {
        return LiveClassSession::create([
            'institution_id' => $this->school->id,
            'subject_id' => $this->math->id,
            'host_user_id' => $this->santos->id,
            'title' => 'Mathematics — 7-A',
            'status' => LiveClassSession::STATUS_LIVE,
            'started_at' => now(),
        ]);
    }

    private function makeDeck(): LiveClassDeck
    {
        return LiveClassDeck::create([
            'institution_id' => $this->school->id,
            'subject_id' => $this->math->id,
            'created_by_user_id' => $this->santos->id,
            'title' => 'Fractions',
            'slides' => [['title' => 'Intro', 'bullets' => ['Parts'], 'notes' => 'Say this aloud.']],
        ]);
    }

    private function grantTala(User $user): void
    {
        TalaAccess::create([
            'institution_id' => $this->school->id,
            'user_id' => $user->id,
            'is_active' => true,
            'granted_at' => now(),
        ]);
    }

    private function as(User $user): self
    {
        return $this->withHeader('Authorization', 'Bearer '.$user->token);
    }

    private function asStudent(Student $student): self
    {
        return $this->withHeader('Authorization', 'Bearer '.StudentAuth::where('student_id', $student->id)->value('token'));
    }

    private function makeTeacher(string $email, string $token): User
    {
        $role = Role::firstOrCreate(['slug' => 'subject-teacher'], ['title' => 'Subject Teacher']);
        $user = User::factory()->create([
            'first_name' => ucfirst(explode('@', $email)[0]), 'last_name' => 'Teacher', 'email' => $email,
            'token' => $token, 'token_expiry' => now()->addYear()->toDateTimeString(),
        ]);
        UserInstitution::factory()->create([
            'user_id' => $user->id, 'institution_id' => $this->school->id, 'role_id' => $role->id,
            'is_default' => true, 'is_main' => true,
        ]);

        return $user;
    }

    private function makeStudent(string $email, string $first): Student
    {
        $student = Student::create([
            'first_name' => $first, 'last_name' => 'Student', 'gender' => 'female', 'birthdate' => '2012-01-01', 'is_active' => true,
        ]);
        StudentInstitution::create(['student_id' => $student->id, 'institution_id' => $this->school->id, 'is_active' => true]);
        StudentAuth::create([
            'student_id' => $student->id, 'email' => $email, 'password' => Hash::make('student-password'),
            'is_new' => false, 'token' => 'portal-'.$email, 'token_expiry' => now()->addYear()->toDateTimeString(),
        ]);

        return $student;
    }
}
