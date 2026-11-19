<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

/*
 * Live classes: a teacher opens a video room for one subject, and the students
 * the subject roster names may come in.
 *
 * The room itself lives at the edge (microservices/live-class) — media through
 * Cloudflare Realtime, room state in a Durable Object. These two tables are the
 * part the school keeps: that a class happened, who ran it, and who attended
 * for how long. Attendance is copied here from the room when the teacher ends
 * the class, so it survives the room being gone.
 */
return new class extends Migration
{
    public function up(): void
    {
        Schema::create('live_class_sessions', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->uuid('institution_id')->index();
            $table->uuid('subject_id')->index();
            $table->uuid('host_user_id')->index();
            $table->string('title');
            // live | ended
            $table->string('status', 16)->default('live');
            $table->timestamp('started_at')->nullable();
            $table->timestamp('ended_at')->nullable();
            // Set when ending could not read the room's attendance, so the gap is
            // visible on the record rather than reading as "nobody came".
            $table->boolean('attendance_missing')->default(false);
            $table->timestamps();

            $table->index(['subject_id', 'status']);
        });

        Schema::create('live_class_attendances', function (Blueprint $table) {
            $table->uuid('id')->primary();
            $table->uuid('live_class_session_id')->index();
            // user | student — the same identity split chat uses.
            $table->string('participant_type', 16);
            $table->string('participant_id', 64);
            $table->string('name');
            $table->string('role', 16);
            $table->timestamp('first_joined_at')->nullable();
            $table->timestamp('last_left_at')->nullable();
            $table->unsignedInteger('seconds_present')->default(0);
            $table->unsignedInteger('joins')->default(0);
            $table->timestamps();

            $table->unique(['live_class_session_id', 'participant_type', 'participant_id'], 'live_attendance_unique');
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('live_class_attendances');
        Schema::dropIfExists('live_class_sessions');
    }
};
