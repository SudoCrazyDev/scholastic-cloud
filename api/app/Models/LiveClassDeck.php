<?php

namespace App\Models;

use App\Support\MediaUrl;
use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

/**
 * A slide deck for a live class. Slides are data — title, bullets, speaker
 * notes and, once narrated, an audio file — so the room sends a few kilobytes
 * and a slide index, never video.
 */
class LiveClassDeck extends Model
{
    use HasUuids;

    public const MAX_SLIDES = 40;

    protected $fillable = [
        'institution_id',
        'subject_id',
        'topic_id',
        'created_by_user_id',
        'title',
        'slides',
    ];

    protected $casts = [
        'slides' => 'array',
    ];

    public function subject(): BelongsTo
    {
        return $this->belongsTo(Subject::class);
    }

    public function topic(): BelongsTo
    {
        return $this->belongsTo(Topic::class);
    }

    /**
     * Normalise slides from any source (Tala, the editor) to the one stored
     * shape, dropping anything else. Audio survives only for a slide whose
     * narration text is unchanged, so an edited slide is never read out wrong.
     *
     * @param  array<int, mixed>  $slides
     * @param  array<int, mixed>  $previous
     * @return array<int, array<string, mixed>>
     */
    public static function cleanSlides(array $slides, array $previous = []): array
    {
        $out = [];
        foreach (array_slice($slides, 0, self::MAX_SLIDES) as $i => $slide) {
            if (! is_array($slide)) {
                continue;
            }

            $notes = mb_substr(trim((string) ($slide['notes'] ?? '')), 0, 4000);
            $clean = [
                'title' => mb_substr(trim((string) ($slide['title'] ?? '')), 0, 200),
                'bullets' => array_values(array_filter(array_map(
                    fn ($b) => mb_substr(trim((string) $b), 0, 300),
                    array_slice(is_array($slide['bullets'] ?? null) ? $slide['bullets'] : [], 0, 12)
                ), fn ($b) => $b !== '')),
                'notes' => $notes,
            ];

            $before = $previous[$i] ?? null;
            if (is_array($before) && ! empty($before['audio_path']) && ($before['notes'] ?? null) === $notes) {
                $clean['audio_path'] = $before['audio_path'];
            }

            if ($clean['title'] !== '' || $clean['bullets'] !== []) {
                $out[] = $clean;
            }
        }

        return $out;
    }

    /** Slides as the API returns them: audio paths become signed media links. */
    public function presentedSlides(bool $withNotes = true): array
    {
        return array_map(function (array $slide) use ($withNotes) {
            $view = [
                'title' => $slide['title'] ?? '',
                'bullets' => $slide['bullets'] ?? [],
                'audio_url' => ! empty($slide['audio_path']) ? MediaUrl::for($slide['audio_path']) : null,
            ];
            if ($withNotes) {
                $view['notes'] = $slide['notes'] ?? '';
            }

            return $view;
        }, $this->slides ?? []);
    }
}
