<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;

/**
 * One live class: a teacher's video room for a subject, from start to end.
 *
 * See docs/modules/LiveClass/LIVE_CLASS.md.
 */
class LiveClassSession extends Model
{
    use HasUuids;

    public const STATUS_LIVE = 'live';

    public const STATUS_ENDED = 'ended';

    protected $fillable = [
        'institution_id',
        'subject_id',
        'host_user_id',
        'title',
        'status',
        'started_at',
        'ended_at',
        'attendance_missing',
        'deck_id',
        'transcript',
        'summary',
        'tala_conversation_id',
        'replay_published',
    ];

    protected $casts = [
        'started_at' => 'datetime',
        'ended_at' => 'datetime',
        'attendance_missing' => 'boolean',
        'transcript' => 'array',
        'replay_published' => 'boolean',
    ];

    public function subject(): BelongsTo
    {
        return $this->belongsTo(Subject::class);
    }

    public function host(): BelongsTo
    {
        return $this->belongsTo(User::class, 'host_user_id');
    }

    public function deck(): BelongsTo
    {
        return $this->belongsTo(LiveClassDeck::class, 'deck_id');
    }

    public function attendances(): HasMany
    {
        return $this->hasMany(LiveClassAttendance::class);
    }

    public function isLive(): bool
    {
        return $this->status === self::STATUS_LIVE;
    }
}
