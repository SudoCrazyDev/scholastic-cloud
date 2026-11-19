<?php

namespace Tests\Feature;

use App\Models\ClassSection;
use App\Models\Institution;
use App\Models\LiveClassSession;
use App\Models\Role;
use App\Models\Student;
use App\Models\StudentAuth;
use App\Models\StudentInstitution;
use App\Models\StudentSection;
use App\Models\Subject;
use App\Models\User;
use App\Models\UserInstitution;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Hash;
use Illuminate\Support\Facades\Http;
use Tests\Concerns\EnablesInstitutionFeatures;
use Tests\TestCase;

/**
 * Who gets into a live class.
 *
 * The room is at the edge and trusts a signed token, so this is the only place
 * the question "may this person be in this room" is ever asked. The fixture:
 *
 *   Section 7-A   students Ana, Ben
 *                 Math    (Santos)
 *   Section 7-B   student  Cruz
 *   Another school, teacher Other, student Dee
 */
class LiveClassTest extends TestCase
{
    use EnablesInstitutionFeatures;
    use RefreshDatabase;

    private Institution $school;

    private User $santos;

    private User $reyes;

    private Student $ana;

    private Student $cruz;

    private Subject $math;

    protected function setUp(): void
    {
        parent::setUp();

        config([
            'live_class.tenant' => 'test',
            'live_class.worker.url' => 'https://live.example.test',
            'live_class.worker.secret' => 'live-secret',
        ]);

        $this->school = Institution::factory()->create([
            'title' => 'Live Elementary',
            'current_academic_year' => '2026-2027',
        ]);
        $this->enableFeature($this->school->id, 'live-classroom');

        $this->santos = $this->makeTeacher($this->school, 'santos@live.test', 'token-santos');
        $this->reyes = $this->makeTeacher($this->school, 'reyes@live.test', 'token-reyes');

        $this->ana = $this->makeStudent($this->school, 'ana@live.test', 'Ana');
        $ben = $this->makeStudent($this->school, 'ben@live.test', 'Ben');
        $this->cruz = $this->makeStudent($this->school, 'cruz@live.test', 'Cruz');

        $sectionA = $this->makeSection($this->school, '7-A');
        $sectionB = $this->makeSection($this->school, '7-B');
        $this->enrol($this->ana, $sectionA);
        $this->enrol($ben, $sectionA);
        $this->enrol($this->cruz, $sectionB);

        $this->math = Subject::create([
            'institution_id' => $this->school->id,
            'class_section_id' => $sectionA->id,
            'adviser' => $this->santos->id,
            'title' => 'Mathematics',
            'order' => 0,
        ]);
    }

    public function test_only_the_subjects_teacher_can_start_a_class(): void
    {
        $this->as($this->reyes)->postJson("/api/subjects/{$this->math->id}/live-classes")->assertNotFound();
        $this->asStudent($this->ana)->postJson("/api/subjects/{$this->math->id}/live-classes")->assertNotFound();

        $this->as($this->santos)->postJson("/api/subjects/{$this->math->id}/live-classes")
            ->assertCreated()
            ->assertJsonPath('data.status', 'live')
            ->assertJsonPath('data.title', 'Mathematics — 7-A');
    }

    public function test_starting_twice_lands_in_the_same_room(): void
    {
        $first = $this->as($this->santos)->postJson("/api/subjects/{$this->math->id}/live-classes")->json('data.id');
        $second = $this->as($this->santos)->postJson("/api/subjects/{$this->math->id}/live-classes")
            ->assertOk()
            ->json('data.id');

        $this->assertSame($first, $second);
        $this->assertSame(1, LiveClassSession::count());
    }

    public function test_the_host_gets_a_host_token_and_a_roster_student_a_student_token(): void
    {
        $id = $this->startMath();

        $host = $this->as($this->santos)->postJson("/api/live-classes/{$id}/join")->assertOk();
        $this->assertSame('host', $host->json('data.ticket.role'));
        $claims = $this->claims($host->json('data.ticket.token'));
        $this->assertSame('test', $claims['tenant']);
        $this->assertSame($id, $claims['session_id']);
        $this->assertSame('host', $claims['role']);
        $this->assertSame('wss://live.example.test/connect', $host->json('data.ticket.socket'));

        $student = $this->asStudent($this->ana)->postJson("/api/live-classes/{$id}/join")->assertOk();
        $claims = $this->claims($student->json('data.ticket.token'));
        $this->assertSame('student', $claims['role']);
        $this->assertSame('student', $claims['participant_type']);
        $this->assertSame($this->ana->id, $claims['participant_id']);
    }

    public function test_the_token_is_signed_with_the_tenant_secret(): void
    {
        $id = $this->startMath();
        $token = $this->as($this->santos)->postJson("/api/live-classes/{$id}/join")->json('data.ticket.token');

        [$header, $payload, $signature] = explode('.', $token);
        $expected = rtrim(strtr(base64_encode(hash_hmac('sha256', "{$header}.{$payload}", 'live-secret', true)), '+/', '-_'), '=');

        $this->assertSame($expected, $signature);
    }

    public function test_students_off_the_roster_and_other_teachers_are_not_let_in(): void
    {
        $id = $this->startMath();

        $this->asStudent($this->cruz)->postJson("/api/live-classes/{$id}/join")->assertNotFound();
        $this->as($this->reyes)->postJson("/api/live-classes/{$id}/join")->assertNotFound();
    }

    public function test_another_school_cannot_reach_the_room(): void
    {
        $id = $this->startMath();

        $other = Institution::factory()->create(['title' => 'Other School']);
        $this->enableFeature($other->id, 'live-classroom');
        $teacher = $this->makeTeacher($other, 'other@live.test', 'token-other');
        $dee = $this->makeStudent($other, 'dee@live.test', 'Dee');

        $this->as($teacher)->postJson("/api/live-classes/{$id}/join")->assertNotFound();
        $this->asStudent($dee)->postJson("/api/live-classes/{$id}/join")->assertNotFound();
        $this->as($teacher)->postJson("/api/live-classes/{$id}/end")->assertNotFound();
    }

    public function test_a_school_without_the_feature_is_refused(): void
    {
        $this->enableFeature($this->school->id, 'live-classroom', false);

        $this->as($this->santos)->postJson("/api/subjects/{$this->math->id}/live-classes")->assertForbidden();
    }

    public function test_a_student_sees_only_the_live_classes_they_may_join(): void
    {
        $this->startMath();

        $this->assertCount(1, $this->asStudent($this->ana)->getJson('/api/live-classes')->json('data.live'));
        $this->assertCount(0, $this->asStudent($this->cruz)->getJson('/api/live-classes')->json('data.live'));
    }

    public function test_the_teacher_list_shows_their_subjects_and_the_running_class(): void
    {
        $id = $this->startMath();

        $data = $this->as($this->santos)->getJson('/api/live-classes')->assertOk()->json('data');

        $this->assertTrue($data['configured']);
        $this->assertCount(1, $data['subjects']);
        $this->assertSame(2, $data['subjects'][0]['student_count']);
        $this->assertSame($id, $data['subjects'][0]['live_session']['id']);

        $this->assertSame([], $this->as($this->reyes)->getJson('/api/live-classes')->json('data.subjects'));
    }

    public function test_ending_copies_attendance_from_the_room_and_lists_who_never_came(): void
    {
        $id = $this->startMath();
        $joined = 1_795_000_000_000;

        Http::fake([
            "live.example.test/internal/rooms/{$id}/end" => Http::response([
                'success' => true,
                'data' => ['attendance' => [
                    [
                        'participant_type' => 'user', 'participant_id' => $this->santos->id,
                        'name' => 'Teacher', 'role' => 'host',
                        'first_joined_at' => $joined, 'last_left_at' => $joined + 2_400_000,
                        'seconds_present' => 2400, 'joins' => 1,
                    ],
                    [
                        'participant_type' => 'student', 'participant_id' => $this->ana->id,
                        'name' => 'Ana', 'role' => 'student',
                        'first_joined_at' => $joined + 60_000, 'last_left_at' => $joined + 2_400_000,
                        'seconds_present' => 2100, 'joins' => 2,
                    ],
                ]],
            ]),
        ]);

        // A student cannot end the class.
        $this->asStudent($this->ana)->postJson("/api/live-classes/{$id}/end")->assertNotFound();

        $this->as($this->santos)->postJson("/api/live-classes/{$id}/end")
            ->assertOk()
            ->assertJsonPath('data.status', 'ended')
            ->assertJsonPath('data.attendance_missing', false);

        Http::assertSent(fn ($request) => $request->hasHeader('X-Live-Tenant', 'test')
            && $request->hasHeader('Authorization', 'Bearer live-secret'));

        $report = $this->as($this->santos)->getJson("/api/live-classes/{$id}/attendance")->assertOk()->json('data');
        $this->assertCount(2, $report['attendance']);
        $this->assertSame(2100, collect($report['attendance'])->firstWhere('name', 'Ana')['seconds_present']);
        $this->assertSame(['Ben'], array_map(fn ($r) => explode(' ', $r['name'])[0], $report['absent']));

        // An ended class cannot be joined again.
        $this->asStudent($this->ana)->postJson("/api/live-classes/{$id}/join")->assertStatus(410);
    }

    public function test_a_class_still_ends_when_the_room_cannot_be_reached(): void
    {
        $id = $this->startMath();
        Http::fake(['*' => Http::response('down', 502)]);

        $this->as($this->santos)->postJson("/api/live-classes/{$id}/end")
            ->assertOk()
            ->assertJsonPath('data.status', 'ended')
            ->assertJsonPath('data.attendance_missing', true);
    }

    public function test_without_the_worker_configured_the_screen_says_so_and_nothing_starts(): void
    {
        config(['live_class.worker.url' => null]);

        $this->as($this->santos)->getJson('/api/live-classes')->assertJsonPath('data.configured', false);
        $this->as($this->santos)->postJson("/api/subjects/{$this->math->id}/live-classes")->assertStatus(503);
    }

    private function startMath(): string
    {
        return $this->as($this->santos)->postJson("/api/subjects/{$this->math->id}/live-classes")->json('data.id');
    }

    /** @return array<string, mixed> */
    private function claims(string $token): array
    {
        $payload = explode('.', $token)[1];

        return json_decode(base64_decode(strtr($payload, '-_', '+/')), true);
    }

    private function as(User $user): self
    {
        return $this->withHeader('Authorization', 'Bearer '.$user->token);
    }

    private function asStudent(Student $student): self
    {
        return $this->withHeader('Authorization', 'Bearer '.StudentAuth::where('student_id', $student->id)->value('token'));
    }

    private function makeTeacher(Institution $school, string $email, string $token): User
    {
        $role = Role::firstOrCreate(['slug' => 'subject-teacher'], ['title' => 'Subject Teacher']);

        $user = User::factory()->create([
            'first_name' => ucfirst(explode('@', $email)[0]),
            'last_name' => 'Teacher',
            'email' => $email,
            'token' => $token,
            'token_expiry' => now()->addYear()->toDateTimeString(),
        ]);

        UserInstitution::factory()->create([
            'user_id' => $user->id,
            'institution_id' => $school->id,
            'role_id' => $role->id,
            'is_default' => true,
            'is_main' => true,
        ]);

        return $user;
    }

    private function makeStudent(Institution $school, string $email, string $first): Student
    {
        $student = Student::create([
            'first_name' => $first,
            'last_name' => 'Student',
            'gender' => 'female',
            'birthdate' => '2012-01-01',
            'is_active' => true,
        ]);

        StudentInstitution::create(['student_id' => $student->id, 'institution_id' => $school->id, 'is_active' => true]);

        StudentAuth::create([
            'student_id' => $student->id,
            'email' => $email,
            'password' => Hash::make('student-password'),
            'is_new' => false,
            'token' => 'portal-'.$email,
            'token_expiry' => now()->addYear()->toDateTimeString(),
        ]);

        return $student;
    }

    private function makeSection(Institution $school, string $title): ClassSection
    {
        return ClassSection::create([
            'institution_id' => $school->id,
            'grade_level' => '7',
            'title' => $title,
            'academic_year' => '2026-2027',
        ]);
    }

    private function enrol(Student $student, ClassSection $section): void
    {
        StudentSection::create([
            'student_id' => $student->id,
            'section_id' => $section->id,
            'academic_year' => '2026-2027',
            'is_active' => true,
        ]);
    }
}
