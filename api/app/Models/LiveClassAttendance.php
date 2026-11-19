<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/**
 * Who was in a live class and for how long, copied from the room when it ends.
 */
class LiveClassAttendance extends Model
{
    use HasUuids;

    protected $fillable = [
        'live_class_session_id',
        'participant_type',
        'participant_id',
        'name',
        'role',
        'first_joined_at',
        'last_left_at',
        'seconds_present',
        'joins',
    ];

    protected $casts = [
        'first_joined_at' => 'datetime',
        'last_left_at' => 'datetime',
        'seconds_present' => 'integer',
        'joins' => 'integer',
    ];

    public function session(): BelongsTo
    {
        return $this->belongsTo(LiveClassSession::class, 'live_class_session_id');
    }
}
