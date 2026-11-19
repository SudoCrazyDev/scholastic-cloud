<?php

namespace App\Services\LiveClass;

use App\Models\LiveClassAttendance;
use App\Models\LiveClassSession;
use App\Services\Chat\ChatPrincipal;
use Illuminate\Support\Carbon;
use Illuminate\Support\Facades\DB;
use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;

/**
 * The API's half of a live class: minting the token that lets someone into a
 * room, and collecting attendance from the room when it ends.
 *
 * Who may enter is decided here, in Laravel, from the subject roster — the
 * Worker trusts the signed token and knows nothing about enrolment. Media and
 * room state never pass through this server.
 */
class LiveClassService
{
    public const ROLE_HOST = 'host';

    public const ROLE_STUDENT = 'student';

    public function configured(): bool
    {
        return filled(config('live_class.tenant'))
            && filled(config('live_class.worker.url'))
            && filled(config('live_class.worker.secret'));
    }

    /**
     * A signed ticket into one room.
     *
     * @return array{service:string, socket:string, token:string, expires_in:int, role:string}
     */
    public function joinTicket(LiveClassSession $session, ChatPrincipal $principal, string $role): array
    {
        $ttl = max(300, (int) config('live_class.token_ttl'));
        $now = time();

        $token = $this->sign([
            'tenant' => config('live_class.tenant'),
            'session_id' => $session->id,
            'participant_type' => $principal->type,
            'participant_id' => $principal->id,
            'name' => $principal->name,
            'role' => $role,
            'iat' => $now,
            'exp' => $now + $ttl,
        ], (string) config('live_class.worker.secret'));

        $base = rtrim((string) config('live_class.worker.url'), '/');

        return [
            'service' => $base.'/v1',
            'socket' => preg_replace('#^http#', 'ws', $base).'/connect',
            'token' => $token,
            'expires_in' => $ttl,
            'role' => $role,
        ];
    }

    /**
     * Close the room and copy its attendance into MySQL.
     *
     * The class ends here whatever the Worker says: a teacher pressing End must
     * never be left with a class that will not stop. If the room cannot be read,
     * the record says so instead of reading as an empty class.
     */
    public function end(LiveClassSession $session): LiveClassSession
    {
        $rows = $this->closeRoom($session);

        DB::transaction(function () use ($session, $rows) {
            $session->forceFill([
                'status' => LiveClassSession::STATUS_ENDED,
                'ended_at' => now(),
                'attendance_missing' => $rows === null,
                'transcript' => $this->closedTranscript ?: $session->transcript,
            ])->save();

            foreach ($rows ?? [] as $row) {
                if (! is_array($row) || empty($row['participant_type']) || empty($row['participant_id'])) {
                    continue;
                }

                LiveClassAttendance::updateOrCreate(
                    [
                        'live_class_session_id' => $session->id,
                        'participant_type' => (string) $row['participant_type'],
                        'participant_id' => (string) $row['participant_id'],
                    ],
                    [
                        'name' => mb_substr((string) ($row['name'] ?? 'Unknown'), 0, 255),
                        'role' => $row['role'] === self::ROLE_HOST ? self::ROLE_HOST : self::ROLE_STUDENT,
                        'first_joined_at' => $this->time($row['first_joined_at'] ?? null),
                        'last_left_at' => $this->time($row['last_left_at'] ?? null),
                        'seconds_present' => max(0, (int) ($row['seconds_present'] ?? 0)),
                        'joins' => max(0, (int) ($row['joins'] ?? 0)),
                    ]
                );
            }
        });

        return $session->refresh();
    }

    /**
     * Tell the Worker to end the room; it answers with the attendance it kept.
     *
     * @return array<int, array<string, mixed>>|null null when the room could not be reached
     */
    private function closeRoom(LiveClassSession $session): ?array
    {
        if (! $this->configured()) {
            return null;
        }

        $base = rtrim((string) config('live_class.worker.url'), '/');

        try {
            $response = Http::timeout((float) config('live_class.worker.timeout'))
                ->withToken((string) config('live_class.worker.secret'))
                ->withHeaders(['X-Live-Tenant' => (string) config('live_class.tenant')])
                ->post($base.'/internal/rooms/'.$session->id.'/end');
        } catch (\Throwable $e) {
            Log::warning('Live class: could not reach the room to end it', [
                'session_id' => $session->id,
                'error' => $e->getMessage(),
            ]);

            return null;
        }

        if (! $response->successful()) {
            Log::warning('Live class: the room refused to end', [
                'session_id' => $session->id,
                'status' => $response->status(),
            ]);

            return null;
        }

        $rows = $response->json('data.attendance');
        $this->closedTranscript = $this->cleanTranscript($response->json('data.transcript'));

        return is_array($rows) ? $rows : [];
    }

    /** Transcript lines the room returned when it closed; read by end(). */
    private ?array $closedTranscript = null;

    /**
     * The teacher's transcript and the class chat so far, for Tala during the
     * class. Empty when the room cannot be reached.
     *
     * @return array{transcript: array<int, array{text: string, at: int}>, chat: array<int, array<string, mixed>>}
     */
    public function roomTranscript(LiveClassSession $session): array
    {
        if (! $this->configured()) {
            return ['transcript' => [], 'chat' => []];
        }

        try {
            $response = $this->worker()->get('/internal/rooms/'.$session->id.'/transcript');
        } catch (\Throwable) {
            return ['transcript' => [], 'chat' => []];
        }

        if (! $response->successful()) {
            return ['transcript' => [], 'chat' => []];
        }

        $chat = $response->json('data.chat');

        return [
            'transcript' => $this->cleanTranscript($response->json('data.transcript')) ?? [],
            'chat' => is_array($chat) ? $chat : [],
        ];
    }

    /**
     * Narration for one slide, as MP3 bytes, from Workers AI through the room
     * service. Null when it could not be made.
     */
    public function speak(string $text, string $lang = 'en'): ?string
    {
        if (! $this->configured() || trim($text) === '') {
            return null;
        }

        try {
            $response = $this->worker(60)->post('/internal/tts', ['text' => $text, 'lang' => $lang]);
        } catch (\Throwable $e) {
            Log::warning('Live class: narration failed', ['error' => $e->getMessage()]);

            return null;
        }

        $audio = $response->successful() ? $response->json('data.audio') : null;
        $bytes = is_string($audio) ? base64_decode($audio, true) : false;

        return $bytes === false || $bytes === '' ? null : $bytes;
    }

    private function worker(?float $timeout = null): \Illuminate\Http\Client\PendingRequest
    {
        return Http::baseUrl(rtrim((string) config('live_class.worker.url'), '/'))
            ->timeout($timeout ?? (float) config('live_class.worker.timeout'))
            ->withToken((string) config('live_class.worker.secret'))
            ->withHeaders(['X-Live-Tenant' => (string) config('live_class.tenant')]);
    }

    /** @return array<int, array{text: string, at: int}>|null */
    private function cleanTranscript(mixed $lines): ?array
    {
        if (! is_array($lines)) {
            return null;
        }

        return array_values(array_filter(array_map(
            fn ($l) => is_array($l) && trim((string) ($l['text'] ?? '')) !== ''
                ? ['text' => mb_substr(trim((string) $l['text']), 0, 4000), 'at' => (int) ($l['at'] ?? 0)]
                : null,
            $lines
        )));
    }

    private function time(mixed $value): ?Carbon
    {
        if (! is_numeric($value) || (int) $value <= 0) {
            return null;
        }

        // The room records epoch milliseconds.
        return Carbon::createFromTimestampMs((int) $value);
    }

    private function sign(array $claims, string $secret): string
    {
        $signing = $this->base64Url(json_encode(['alg' => 'HS256', 'typ' => 'JWT']))
            .'.'.$this->base64Url(json_encode($claims));

        return $signing.'.'.$this->base64Url(hash_hmac('sha256', $signing, $secret, true));
    }

    private function base64Url(string $raw): string
    {
        return rtrim(strtr(base64_encode($raw), '+/', '-_'), '=');
    }
}
