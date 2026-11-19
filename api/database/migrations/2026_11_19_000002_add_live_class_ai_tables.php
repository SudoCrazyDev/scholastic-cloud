<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/*
 * The AI half of live classes (phases 2–4 in docs/modules/LiveClass/LIVE_CLASS.md):
 *
 *   live_class_decks     a slide deck a teacher presents in the room, written by
 *                        Tala from a lesson or by hand, with optional narration
 *                        audio per slide for the replay.
 *   live_class_sessions  gains the teacher's transcript (copied from the room on
 *                        End), a Tala summary, the deck used, and whether the
 *                        replay is open to students.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('live_class_decks', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->uuid('institution_id')->index();
            $table->uuid('subject_id')->index();
            $table->uuid('topic_id')->nullable()->index();
            $table->uuid('created_by_user_id')->index();
            $table->string('title');
            // [{title, bullets[], notes, audio_path?}]
            $table->json('slides');
            $table->timestamps();
        });

        Schema::table('live_class_sessions', function (Blueprint $table) {
            $table->uuid('deck_id')->nullable()->after('host_user_id');
            // [{text, at}] — the teacher's speech only; students are never transcribed.
            $table->json('transcript')->nullable()->after('attendance_missing');
            $table->longText('summary')->nullable()->after('transcript');
            $table->uuid('tala_conversation_id')->nullable()->after('summary');
            $table->boolean('replay_published')->default(false)->after('tala_conversation_id');
        });
    }

    public function down(): void
    {
        Schema::table('live_class_sessions', function (Blueprint $table) {
            $table->dropColumn(['deck_id', 'transcript', 'summary', 'tala_conversation_id', 'replay_published']);
        });
        Schema::dropIfExists('live_class_decks');
    }
};
