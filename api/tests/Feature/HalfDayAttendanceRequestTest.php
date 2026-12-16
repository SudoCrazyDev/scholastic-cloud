<?php

namespace Tests\Feature;

use App\Models\AttendanceLog;
use App\Models\BiometricDevice;
use App\Models\Institution;
use App\Models\PayrollCompensation;
use App\Models\PayrollPeriod;
use App\Models\Payslip;
use App\Models\PayslipDay;
use App\Models\Role;
use App\Models\StaffAttendanceRequest;
use App\Models\StaffCalendarEvent;
use App\Models\StaffSchedule;
use App\Models\StaffScheduleAssignment;
use App\Models\StaffScheduleDay;
use App\Models\User;
use App\Models\UserInstitution;
use App\Services\PayrollService;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Tests\TestCase;

/**
 * A half day is a price, not a waiver: an employee who works only the morning or
 * only the afternoon, with permission, earns exactly half the daily rate. The
 * missing half is already paid for by that, so it is never charged again as late
 * or undertime — and a half day nobody turned up for earns nothing.
 */
class HalfDayAttendanceRequestTest extends TestCase
{
    use RefreshDatabase;

    /** Wed 29 Jul 2026 — the principal reviews, and payroll runs, on this day. */
    private const TODAY = '2026-07-29 10:00:00';

    /** Mon 27 Jul 2026: a past workday the half day is filed for. */
    private const HALF_DAY = '2026-07-27';

    private const DAILY_RATE = 1000.0;

    private Institution $institution;

    private User $principal;

    private User $staff;

    private BiometricDevice $device;

    protected function setUp(): void
    {
        parent::setUp();

        $this->institution = Institution::factory()->create([
            'late_penalty_per_minute' => 2,
            'undertime_penalty_per_minute' => 2,
        ]);

        $principalRole = Role::factory()->create(['title' => 'Principal', 'slug' => 'principal']);
        $this->principal = User::factory()->create([
            'first_name' => 'Maria',
            'last_name' => 'Santos',
            'email' => 'principal@half.test',
            'token' => 'principal-token',
            'token_expiry' => now()->addYears(5)->toDateTimeString(),
        ]);
        UserInstitution::factory()->create([
            'user_id' => $this->principal->id,
            'institution_id' => $this->institution->id,
            'role_id' => $principalRole->id,
            'is_default' => true,
            'is_main' => true,
        ]);

        $teacherRole = Role::factory()->create(['title' => 'Subject Teacher', 'slug' => 'subject-teacher']);
        $this->staff = User::factory()->create([
            'email' => 'teacher@half.test',
            'token' => 'staff-token',
            'token_expiry' => now()->addYears(5)->toDateTimeString(),
        ]);
        UserInstitution::factory()->create([
            'user_id' => $this->staff->id,
            'institution_id' => $this->institution->id,
            'role_id' => $teacherRole->id,
            'is_default' => true,
            'is_main' => true,
        ]);

        PayrollCompensation::create([
            'institution_id' => $this->institution->id,
            'user_id' => $this->staff->id,
            'designation' => 'Teacher',
            'daily_rate' => self::DAILY_RATE,
            'hours_per_day' => 8,
        ]);

        // 8am–5pm Monday to Friday, one hour of lunch: eight paid hours.
        $schedule = StaffSchedule::create([
            'institution_id' => $this->institution->id,
            'name' => 'Regular Office Hours',
            'is_active' => true,
        ]);
        foreach (['monday', 'tuesday', 'wednesday', 'thursday', 'friday'] as $weekday) {
            StaffScheduleDay::create([
                'staff_schedule_id' => $schedule->id,
                'day_of_week' => $weekday,
                'start_time' => '08:00:00',
                'end_time' => '17:00:00',
                'lunch_start' => '12:00:00',
                'lunch_end' => '13:00:00',
                'grace_minutes' => 0,
            ]);
        }
        StaffScheduleAssignment::create([
            'institution_id' => $this->institution->id,
            'staff_schedule_id' => $schedule->id,
            'user_id' => $this->staff->id,
        ]);

        $this->device = BiometricDevice::create([
            'institution_id' => $this->institution->id,
            'name' => 'Front gate',
            'serial_number' => 'ZK-HALFDAY-1',
        ]);

        $this->travelTo(self::TODAY);
    }

    private function asPrincipal()
    {
        return $this->withHeader('Authorization', 'Bearer principal-token');
    }

    private function asStaff()
    {
        return $this->withHeader('Authorization', 'Bearer staff-token');
    }

    private function punch(string $time, string $date = self::HALF_DAY): void
    {
        AttendanceLog::create([
            'institution_id' => $this->institution->id,
            'device_id' => $this->device->id,
            'zk_user_id' => '1',
            'user_id' => $this->staff->id,
            'punched_at' => "{$date} {$time}",
        ]);
    }

    /** The principal files on the staff member's behalf, which records it approved. */
    private function approve(array $overrides = []): StaffAttendanceRequest
    {
        $id = $this->asPrincipal()->postJson('/api/staff-attendance-requests', array_merge([
            'user_id' => $this->staff->id,
            'date_from' => self::HALF_DAY,
            'date_to' => self::HALF_DAY,
            'kind' => StaffAttendanceRequest::KIND_HALF_DAY,
            'reason' => 'Working the morning only.',
        ], $overrides))->assertCreated()->json('data.id');

        return StaffAttendanceRequest::findOrFail($id);
    }

    private function payslip(): Payslip
    {
        $period = PayrollPeriod::firstOrCreate(
            ['institution_id' => $this->institution->id, 'name' => 'July 2026'],
            ['date_from' => '2026-07-27', 'date_to' => '2026-07-31', 'status' => 'draft'],
        );

        app(PayrollService::class)->generateForPeriod($period);

        return $period->payslips()->where('user_id', $this->staff->id)->firstOrFail();
    }

    private function day(Payslip $payslip, string $date = self::HALF_DAY): PayslipDay
    {
        return $payslip->days()->where('work_date', $date)->firstOrFail();
    }

    private function assertHalfPaid(PayslipDay $day): void
    {
        $this->assertSame(PayslipDay::PAY_HALF_DAY, $day->pay_policy);
        $this->assertSame(500.0, (float) $day->amount_earned);
        $this->assertSame(0, $day->late_minutes);
        $this->assertSame(0, $day->undertime_minutes);
        $this->assertSame(0.0, (float) $day->penalty_amount);
    }

    public function test_a_morning_or_an_afternoon_pays_half_the_daily_rate_with_no_penalty(): void
    {
        $this->punch('08:00:00');
        $this->punch('12:00:00');
        $this->punch('13:00:00', '2026-07-28');
        $this->punch('17:00:00', '2026-07-28');
        $this->approve(['date_to' => '2026-07-28']);

        $payslip = $this->payslip();

        $this->assertHalfPaid($this->day($payslip));
        $this->assertHalfPaid($this->day($payslip, '2026-07-28'));
    }

    public function test_half_pay_does_not_depend_on_penalty_rates_being_set(): void
    {
        $this->institution->update(['late_penalty_per_minute' => 0, 'undertime_penalty_per_minute' => 0]);
        $this->punch('08:00:00');
        $this->punch('11:00:00');
        $this->approve();

        $this->assertHalfPaid($this->day($this->payslip()));
    }

    public function test_a_half_day_counts_as_half_a_working_day(): void
    {
        $this->punch('08:00:00');
        $this->punch('12:00:00');
        $this->punch('08:00:00', '2026-07-28');
        $this->punch('17:00:00', '2026-07-28');
        $this->approve();

        $payslip = $this->payslip();

        // The half day, one full day, and Wed–Fri assumed from the schedule.
        $this->assertSame(4.5, (float) $payslip->days_worked);
        $this->assertSame(4500.0, (float) $payslip->gross_pay);
        // Contributions are still taken from the full scheduled salary.
        $this->assertSame(5000.0, (float) $payslip->basic_pay);
    }

    public function test_a_half_day_nobody_attended_is_an_absence(): void
    {
        $this->approve();

        $payslip = $this->payslip();

        $this->assertSame(0.0, (float) $this->day($payslip)->amount_earned);
        // Tuesday was missed as well; only Wed–Fri, still to come, count.
        $this->assertSame(3.0, (float) $payslip->days_worked);

        $days = $this->asStaff()->getJson('/api/my-timesheet')->assertOk()->json('data.days');
        $this->assertSame('no_punch', collect($days)->firstWhere('date', self::HALF_DAY)['issue']);
    }

    public function test_a_missed_punch_on_a_half_day_is_still_a_half_day(): void
    {
        $this->approve();
        $this->approve([
            'kind' => StaffAttendanceRequest::KIND_FORGOT_PUNCH,
            'credited_time_in' => '08:00',
            'credited_time_out' => '12:00',
        ]);

        $this->assertHalfPaid($this->day($this->payslip()));
    }

    public function test_a_half_day_filed_ahead_is_half_paid_before_it_happens(): void
    {
        $this->approve(['date_from' => '2026-07-31', 'date_to' => '2026-07-31']);

        $this->assertHalfPaid($this->day($this->payslip(), '2026-07-31'));

        // The same for staff with no schedule to assume times from.
        StaffScheduleAssignment::query()->delete();
        $this->assertHalfPaid($this->day($this->payslip(), '2026-07-31'));
    }

    public function test_a_fully_paid_suspension_outranks_a_half_day(): void
    {
        StaffCalendarEvent::create([
            'institution_id' => $this->institution->id,
            'title' => 'Typhoon',
            'type' => 'suspension',
            'pay_treatment' => StaffCalendarEvent::PAY_FULL_DAY,
            'event_date' => self::HALF_DAY,
        ]);
        $this->approve();

        $day = $this->day($this->payslip());
        $this->assertSame(PayslipDay::PAY_FULL_DAY, $day->pay_policy);
        $this->assertSame(self::DAILY_RATE, (float) $day->amount_earned);
    }

    public function test_correcting_the_times_by_hand_keeps_the_day_at_half_pay(): void
    {
        $this->punch('08:00:00');
        $this->punch('12:00:00');
        $this->approve();
        $payslip = $this->payslip();

        $this->asPrincipal()->putJson("/api/payslips/{$payslip->id}/days/{$this->day($payslip)->id}", [
            'time_in' => '09:00',
            'time_out' => '12:00',
            'waive_late' => false,
            'waive_undertime' => false,
        ])->assertOk();

        $this->assertHalfPaid($this->day($payslip));
    }

    public function test_the_price_of_a_half_day_is_not_adjustable(): void
    {
        $id = $this->asStaff()->postJson('/api/staff-attendance-requests', [
            'date_from' => self::HALF_DAY,
            'date_to' => self::HALF_DAY,
            'kind' => StaffAttendanceRequest::KIND_HALF_DAY,
            'reason' => 'Medical appointment in the afternoon.',
        ])->assertCreated()->assertJsonPath('data.status', 'pending')->json('data.id');

        // Pending: nothing about pay has changed yet.
        $this->punch('08:00:00');
        $this->punch('12:00:00');
        $this->assertSame(PayslipDay::PAY_NORMAL, $this->day($this->payslip())->pay_policy);

        $this->asPrincipal()->postJson("/api/staff-attendance-requests/{$id}/approve", ['pay_full_day' => true])
            ->assertOk()
            ->assertJsonPath('data.pay_full_day', false);

        $this->assertHalfPaid($this->day($this->payslip()));
    }
}
