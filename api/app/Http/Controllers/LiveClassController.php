<?php

namespace App\Http\Controllers;

use App\Models\LiveClassSession;
use App\Models\Subject;
use App\Services\Chat\ChatPrincipal;
use App\Services\LiveClass\LiveClassService;
use App\Support\AcademicYear;
use App\Support\SubjectRoster;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;

/**
 * Live classes — see docs/modules/LiveClass/LIVE_CLASS.md.
 *
 * Gated on the `live-classroom` feature only, like chat: who may enter a room is
 * not a permission the school hands out but a fact of enrolment. The subject's
 * teacher (`subjects.adviser`) hosts; the students SubjectRoster names may join.
 * Nobody else — not a principal, not another teacher — is let in, because a room
 * with minors in it must have exactly the people the records say.
 *
 * Every lookup is scoped through the subject's own institution and that
 * relationship, so a session id from another school simply is not found.
 */
class LiveClassController extends Controller
{
    public function __construct(private LiveClassService $live) {}

    /**
     * The landing screen: for a teacher, the subjects they teach this year with
     * any class running; for a student, the classes running now that they may
     * join.
     */
    public function index(Request $request): JsonResponse
    {
        $principal = ChatPrincipal::resolve($request->user());
        if (! $principal) {
            return $this->notFound();
        }

        $configured = $this->live->configured();

        if ($principal->isStudent()) {
            return response()->json([
                'success' => true,
                'data' => [
                    'configured' => $configured,
                    'role' => 'student',
                    'live' => $this->liveForStudent($principal),
                    'replays' => $this->replaysForStudent($principal),
                ],
            ]);
        }

        $subjects = Subject::query()
            ->where('adviser', $principal->id)
            ->with('classSection:id,title,grade_level,academic_year')
            ->orderBy('order')
            ->get()
            ->filter(fn (Subject $s) => $s->classSection
                && $s->classSection->academic_year === AcademicYear::forInstitution($s->institution_id))
            ->values();

        $live = LiveClassSession::whereIn('subject_id', $subjects->pluck('id'))
            ->where('status', LiveClassSession::STATUS_LIVE)
            ->get()
            ->keyBy('subject_id');

        $recent = LiveClassSession::whereIn('subject_id', $subjects->pluck('id'))
            ->where('status', LiveClassSession::STATUS_ENDED)
            ->withCount('attendances')
            ->latest('started_at')
            ->limit(20)
            ->get();

        $counts = SubjectRoster::studentIdsForMany($subjects);

        return response()->json([
            'success' => true,
            'data' => [
                'configured' => $configured,
                'role' => 'teacher',
                'subjects' => $subjects->map(fn (Subject $s) => [
                    'id' => $s->id,
                    'title' => $s->title,
                    'section' => $s->classSection?->title,
                    'grade_level' => $s->classSection?->grade_level,
                    'student_count' => count($counts[$s->id] ?? []),
                    'live_session' => isset($live[$s->id]) ? $this->present($live[$s->id]) : null,
                ])->all(),
                'recent' => $recent->map(fn (LiveClassSession $session) => $this->present($session) + [
                    'attendance_count' => $session->attendances_count,
                ])->all(),
            ],
        ]);
    }

    /** A teacher opens the room for a subject they teach. One live room per subject. */
    public function start(Request $request, string $subjectId): JsonResponse
    {
        $principal = ChatPrincipal::resolve($request->user());
        if (! $principal || $principal->isStudent()) {
            return $this->notFound();
        }

        $subject = Subject::with('classSection:id,title')->find($subjectId);
        if (! $subject || (string) $subject->adviser !== $principal->id) {
            return $this->notFound();
        }

        if (! $this->live->configured()) {
            return $this->notConfigured();
        }

        $existing = LiveClassSession::where('subject_id', $subject->id)
            ->where('status', LiveClassSession::STATUS_LIVE)
            ->first();

        // Pressing Start twice, or from two tabs, lands in the same room rather
        // than splitting the class across two.
        $session = $existing ?? LiveClassSession::create([
            'institution_id' => $subject->institution_id,
            'subject_id' => $subject->id,
            'host_user_id' => $principal->id,
            'title' => trim($subject->title.($subject->classSection ? ' — '.$subject->classSection->title : '')),
            'status' => LiveClassSession::STATUS_LIVE,
            'started_at' => now(),
        ]);

        return response()->json([
            'success' => true,
            'data' => $this->present($session),
        ], $existing ? 200 : 201);
    }

    public function show(Request $request, string $sessionId): JsonResponse
    {
        [$session, $role] = $this->resolveAccess($request, $sessionId);
        if (! $session) {
            return $this->notFound();
        }

        return response()->json([
            'success' => true,
            'data' => $this->present($session) + ['my_role' => $role],
        ]);
    }

    /** A ticket into the room, for the host or a student on the roster. */
    public function join(Request $request, string $sessionId): JsonResponse
    {
        [$session, $role, $principal] = $this->resolveAccess($request, $sessionId);
        if (! $session) {
            return $this->notFound();
        }

        if (! $session->isLive()) {
            return response()->json(['success' => false, 'message' => 'This class has ended.'], 410);
        }

        if (! $this->live->configured()) {
            return $this->notConfigured();
        }

        return response()->json([
            'success' => true,
            'data' => [
                'session' => $this->present($session),
                'ticket' => $this->live->joinTicket($session, $principal, $role),
            ],
        ]);
    }

    public function end(Request $request, string $sessionId): JsonResponse
    {
        [$session, $role] = $this->resolveAccess($request, $sessionId);
        if (! $session || $role !== LiveClassService::ROLE_HOST) {
            return $this->notFound();
        }

        if ($session->isLive()) {
            $session = $this->live->end($session);
        }

        return response()->json(['success' => true, 'data' => $this->present($session)]);
    }

    public function attendance(Request $request, string $sessionId): JsonResponse
    {
        [$session, $role] = $this->resolveAccess($request, $sessionId);
        if (! $session || $role !== LiveClassService::ROLE_HOST) {
            return $this->notFound();
        }

        $rows = $session->attendances()
            ->orderBy('role')
            ->orderBy('name')
            ->get()
            ->map(fn ($a) => [
                'participant_type' => $a->participant_type,
                'participant_id' => $a->participant_id,
                'name' => $a->name,
                'role' => $a->role,
                'first_joined_at' => $a->first_joined_at?->toIso8601String(),
                'last_left_at' => $a->last_left_at?->toIso8601String(),
                'seconds_present' => $a->seconds_present,
                'joins' => $a->joins,
            ]);

        // Roster students who never came in, so absence is visible and not just
        // an absence of rows.
        $attended = $rows->where('participant_type', 'student')->pluck('participant_id')->all();
        $absentIds = array_values(array_diff(SubjectRoster::studentIdsFor($session->subject), $attended));
        $absent = \App\Models\Student::whereIn('id', $absentIds)
            ->orderBy('last_name')
            ->get(['id', 'first_name', 'last_name'])
            ->map(fn ($s) => ['student_id' => $s->id, 'name' => trim($s->first_name.' '.$s->last_name)]);

        return response()->json([
            'success' => true,
            'data' => [
                'session' => $this->present($session),
                'attendance' => $rows->values(),
                'absent' => $absent->values(),
            ],
        ]);
    }

    /**
     * Find a session this person may reach, and in what role.
     *
     * @return array{0: ?LiveClassSession, 1: ?string, 2: ?ChatPrincipal}
     */
    private function resolveAccess(Request $request, string $sessionId): array
    {
        $principal = ChatPrincipal::resolve($request->user());
        $session = $principal ? LiveClassSession::with('subject')->find($sessionId) : null;

        if (! $session || ! $session->subject) {
            return [null, null, null];
        }

        if (! $principal->isStudent()) {
            // The host is whoever teaches the subject now, so a reassigned
            // subject passes to its new teacher.
            return (string) $session->subject->adviser === $principal->id
                ? [$session, LiveClassService::ROLE_HOST, $principal]
                : [null, null, null];
        }

        return in_array($principal->id, SubjectRoster::studentIdsFor($session->subject), true)
            ? [$session, LiveClassService::ROLE_STUDENT, $principal]
            : [null, null, null];
    }

    /** @return array<int, array<string, mixed>> */
    private function liveForStudent(ChatPrincipal $principal): array
    {
        $sessions = LiveClassSession::with(['subject', 'host:id,first_name,last_name'])
            ->where('status', LiveClassSession::STATUS_LIVE)
            ->when($principal->institutionId, fn ($q) => $q->where('institution_id', $principal->institutionId))
            ->get();

        $rosters = SubjectRoster::studentIdsForMany($sessions->pluck('subject')->filter());

        return $sessions
            ->filter(fn (LiveClassSession $s) => in_array($principal->id, $rosters[$s->subject_id] ?? [], true))
            ->map(fn (LiveClassSession $s) => $this->present($s))
            ->values()
            ->all();
    }

    /**
     * Ended classes whose teacher opened the replay, in subjects this student
     * is on the roster of. Most recent first.
     *
     * @return array<int, array<string, mixed>>
     */
    private function replaysForStudent(ChatPrincipal $principal): array
    {
        $sessions = LiveClassSession::with(['subject', 'host:id,first_name,last_name'])
            ->where('status', LiveClassSession::STATUS_ENDED)
            ->where('replay_published', true)
            ->when($principal->institutionId, fn ($q) => $q->where('institution_id', $principal->institutionId))
            ->latest('started_at')
            ->limit(200)
            ->get();

        $rosters = SubjectRoster::studentIdsForMany($sessions->pluck('subject')->filter()->unique('id'));

        return $sessions
            ->filter(fn (LiveClassSession $s) => in_array($principal->id, $rosters[$s->subject_id] ?? [], true))
            ->take(30)
            ->map(fn (LiveClassSession $s) => $this->present($s))
            ->values()
            ->all();
    }

    /** @return array<string, mixed> */
    private function present(LiveClassSession $session): array
    {
        $host = $session->relationLoaded('host') ? $session->host : $session->host()->first(['id', 'first_name', 'last_name']);

        return [
            'id' => $session->id,
            'subject_id' => $session->subject_id,
            'title' => $session->title,
            'status' => $session->status,
            'host_name' => $host ? trim($host->first_name.' '.$host->last_name) : null,
            'started_at' => $session->started_at?->toIso8601String(),
            'ended_at' => $session->ended_at?->toIso8601String(),
            'attendance_missing' => (bool) $session->attendance_missing,
            'deck_id' => $session->deck_id,
            'has_summary' => filled($session->summary),
            'replay_published' => (bool) $session->replay_published,
        ];
    }

    /** The same answer for "does not exist" and "not yours", so ids cannot be probed. */
    private function notFound(): JsonResponse
    {
        return response()->json(['success' => false, 'message' => 'Live class not found'], 404);
    }

    private function notConfigured(): JsonResponse
    {
        return response()->json([
            'success' => false,
            'message' => 'Live classes are not set up for this school yet.',
        ], 503);
    }
}
