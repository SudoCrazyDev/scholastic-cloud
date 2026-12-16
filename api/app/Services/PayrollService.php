<?php

namespace App\Services;

use App\Models\AttendanceLog;
use App\Models\Institution;
use App\Models\PayrollCompensation;
use App\Models\PayrollCompensationDeduction;
use App\Models\PayrollDeductionType;
use App\Models\PayrollPeriod;
use App\Models\Payslip;
use App\Models\PayslipDay;
use App\Models\PayslipDeduction;
use App\Models\StaffAttendanceRequest;
use App\Models\StaffCalendarEvent;
use App\Models\StaffLoanInstallment;
use App\Models\StaffScheduleAssignment;
use Carbon\Carbon;
use Carbon\CarbonPeriod;
use Illuminate\Support\Facades\DB;

class PayrollService
{
    public function __construct(private readonly StaffLoanService $loans) {}

    /**
     * Punches are stored as local wall-clock times, and config/app.php pins the
     * application to UTC — so "today" for payroll has to be asked for in the
     * school's own timezone or the boundary between recorded and assumed
     * attendance slips by eight hours every evening.
     */
    public const TIMEZONE = 'Asia/Manila';

    /**
     * The first date whose attendance cannot be trusted to be complete: today.
     * Yesterday's punches are all in; today's punch-outs have not happened yet,
     * and tomorrow's nothing has.
     */
    public function assumeFrom(): Carbon
    {
        return Carbon::now(self::TIMEZONE)->startOfDay();
    }

    /**
     * (Re)build every payslip for a period from the biometric attendance logs.
     * Payslips are generated for staff that have a compensation record.
     * Existing payslips for the period are replaced.
     *
     * @return array{generated: int, skipped_no_rate: int}
     */
    public function generateForPeriod(PayrollPeriod $period): array
    {
        $institutionId = $period->institution_id;
        $from = $period->date_from->copy()->startOfDay();
        $to = $period->date_to->copy()->endOfDay();

        // Institution-wide penalty rates plus the default overtime rate,
        // snapshotted per payslip. Overtime can be overridden per staff.
        $institution = Institution::find($institutionId);
        $lateRate = (float) ($institution->late_penalty_per_minute ?? 0);
        $undertimeRate = (float) ($institution->undertime_penalty_per_minute ?? 0);
        $defaultOvertimeRate = (float) ($institution->overtime_rate_per_minute ?? 0);

        $compensations = PayrollCompensation::with('deductions.deductionType')
            ->where('institution_id', $institutionId)
            ->get();

        // A period scoped to specific staff schedules pays only the employees
        // assigned to those schedules — anyone unassigned falls outside it.
        if (! $period->coversAllSchedules()) {
            $scheduleIds = $period->staffSchedules()->pluck('staff_schedules.id')->all();
            $coveredUserIds = StaffScheduleAssignment::where('institution_id', $institutionId)
                ->whereIn('staff_schedule_id', $scheduleIds ?: ['-'])
                ->pluck('user_id')
                ->flip();

            $compensations = $compensations
                ->filter(fn (PayrollCompensation $compensation) => $coveredUserIds->has($compensation->user_id))
                ->values();
        }

        $userIds = $compensations->pluck('user_id')->all();

        // The institution's deduction catalog. A type carrying a default
        // amount applies to every staff member who has no amount of their own,
        // so a new deduction reaches payroll without being typed per employee.
        $deductionTypes = PayrollDeductionType::with('brackets')
            ->where('institution_id', $institutionId)
            ->where('is_active', true)
            ->orderBy('sort_order')
            ->orderBy('name')
            ->get();

        // Approved staff loans falling due by the end of this period. Unlike a
        // catalog deduction these run out: each one is a numbered installment
        // off a schedule, and after the last one the loan stops taking money by
        // itself.
        $loanInstallments = $this->loans->dueForPeriod($institutionId, $userIds, $period);

        $calendarEntries = StaffCalendarEvent::where('institution_id', $institutionId)
            ->whereBetween('event_date', [$from->toDateString(), $to->toDateString()])
            ->get();

        $holidayDates = $calendarEntries
            ->where('type', 'holiday')
            ->pluck('event_date')
            ->map(fn ($date) => Carbon::parse($date)->toDateString())
            ->flip();

        // Institution-wide pay policy per date (suspensions, paid holidays).
        $dayPolicies = $this->buildDayPolicies($calendarEntries);

        // Approved per-staff exceptions, expanded per date: [user_id][Y-m-d].
        $staffExceptions = $this->buildStaffExceptions($institutionId, $userIds, $from, $to);

        $assignments = StaffScheduleAssignment::with('staffSchedule.days')
            ->where('institution_id', $institutionId)
            ->whereIn('user_id', $userIds ?: ['-'])
            ->get()
            ->keyBy('user_id');

        // punches[user_id][Y-m-d] => sorted list of punched_at Carbon instances
        $punches = [];
        AttendanceLog::where('institution_id', $institutionId)
            ->whereIn('user_id', $userIds ?: ['-'])
            ->whereBetween('punched_at', [$from, $to])
            ->orderBy('punched_at')
            ->get(['user_id', 'punched_at'])
            ->each(function (AttendanceLog $log) use (&$punches) {
                $punches[$log->user_id][$log->punched_at->toDateString()][] = $log->punched_at;
            });

        $generated = 0;

        // Everything from today on is still to happen, so its punches are
        // assumed rather than read. Fixed once for the whole run so a
        // generation crossing midnight cannot price two payslips differently.
        $assumeFrom = $this->assumeFrom();

        DB::transaction(function () use ($period, $compensations, $deductionTypes, $loanInstallments, $assignments, $punches, $holidayDates, $dayPolicies, $staffExceptions, $lateRate, $undertimeRate, $defaultOvertimeRate, $assumeFrom, &$generated) {
            $period->payslips()->delete();

            foreach ($compensations as $compensation) {
                // Per-staff overtime rate, falling back to the institution default.
                $overtimeRate = $compensation->effectiveOvertimeRate($defaultOvertimeRate);
                $this->buildPayslip(
                    $period,
                    $compensation,
                    $deductionTypes,
                    $loanInstallments->get($compensation->user_id) ?? collect(),
                    $assignments->get($compensation->user_id),
                    $punches[$compensation->user_id] ?? [],
                    $holidayDates,
                    $dayPolicies,
                    $staffExceptions[$compensation->user_id] ?? [],
                    $lateRate,
                    $undertimeRate,
                    $overtimeRate,
                    $assumeFrom
                );
                $generated++;
            }
        });

        return ['generated' => $generated];
    }

    /**
     * The last date the biometric devices recorded anything for this
     * institution, or null when they never have.
     *
     * Attendance that stopped arriving days ago is indistinguishable from
     * everybody being absent, and absences are exactly what payroll does not
     * pay for — so the caller can say so rather than quietly issuing a month of
     * short payslips.
     */
    public function lastAttendanceDate(string $institutionId, Carbon $before): ?Carbon
    {
        $latest = AttendanceLog::where('institution_id', $institutionId)
            ->where('punched_at', '<=', $before)
            ->max('punched_at');

        return $latest ? Carbon::parse($latest)->startOfDay() : null;
    }

    /**
     * One row per date of what payroll currently sees for a single staff
     * member: the schedule they are on, the punches actually on record, and
     * any exception already covering the day.
     *
     * Nothing is priced and nothing is assumed — the point is to hand the
     * staff member the raw state so they can spot the punch the device never
     * got, while payroll still reads the logs itself. Today is reported but
     * never flagged: the day is still running, and so is its punch-out.
     *
     * @return array<int, array<string, mixed>>
     */
    public function timesheetFor(string $institutionId, string $userId, Carbon $from, Carbon $to): array
    {
        // Re-read both ends as school-local dates. The caller may have parsed
        // them in the app's UTC, and a UTC midnight sorts after a Manila one —
        // enough to drop today off the end of the range.
        $from = Carbon::parse($from->toDateString(), self::TIMEZONE)->startOfDay();
        $to = Carbon::parse($to->toDateString(), self::TIMEZONE)->startOfDay();

        $scheduleDays = StaffScheduleAssignment::with('staffSchedule.days')
            ->where('institution_id', $institutionId)
            ->where('user_id', $userId)
            ->first()
            ?->staffSchedule
            ?->days;

        $calendarEntries = StaffCalendarEvent::where('institution_id', $institutionId)
            ->whereBetween('event_date', [$from->toDateString(), $to->toDateString()])
            ->get();

        $holidayDates = $calendarEntries
            ->where('type', 'holiday')
            ->pluck('event_date')
            ->map(fn ($date) => Carbon::parse($date)->toDateString())
            ->flip();

        $dayPolicies = $this->buildDayPolicies($calendarEntries);
        $userExceptions = $this->buildStaffExceptions($institutionId, [$userId], $from, $to)[$userId] ?? [];

        $punches = [];
        AttendanceLog::where('institution_id', $institutionId)
            ->where('user_id', $userId)
            ->whereBetween('punched_at', [$from, $to->copy()->endOfDay()])
            ->orderBy('punched_at')
            ->get(['punched_at'])
            ->each(function (AttendanceLog $log) use (&$punches) {
                $punches[$log->punched_at->toDateString()][] = $log->punched_at;
            });

        $today = $this->assumeFrom();
        $rows = [];

        foreach (CarbonPeriod::create($from, $to) as $date) {
            $dateKey = $date->toDateString();
            $weekday = strtolower($date->format('l'));
            $scheduleDay = $scheduleDays?->firstWhere('day_of_week', $weekday);

            $isRestDay = $scheduleDays !== null && $scheduleDays->isNotEmpty()
                ? $scheduleDay === null
                : $date->isWeekend();

            $exception = $this->mergeException(
                $dayPolicies[$dateKey] ?? null,
                $userExceptions[$dateKey] ?? null,
                $isRestDay
            );

            $dayPunches = $punches[$dateKey] ?? [];
            $timeIn = count($dayPunches) >= 1 ? $dayPunches[0]->format('H:i:s') : null;
            $timeOut = count($dayPunches) >= 2 ? end($dayPunches)->format('H:i:s') : null;

            // The same fallback payroll applies: an approved request may stand
            // in for a punch that was never made, but never overwrites one.
            $creditedIn = $timeIn === null && $exception['credited_time_in'] !== null;
            $creditedOut = $timeOut === null && $exception['credited_time_out'] !== null;
            $timeIn ??= $exception['credited_time_in'];
            $timeOut ??= $exception['credited_time_out'];

            $scheduleStart = $scheduleDay?->start_time;
            $scheduleEnd = $this->effectiveScheduleEnd($scheduleStart, $scheduleDay?->end_time, $exception['dismissal_time']);
            $graceMinutes = (int) ($scheduleDay->grace_minutes ?? 0);

            $isHoliday = $holidayDates->has($dateKey);
            $isToday = $date->isSameDay($today);

            $lateMinutes = 0;
            $undertimeMinutes = 0;
            if ($scheduleStart && $scheduleEnd && $timeIn && $timeOut) {
                $lateMinutes = $exception['waive_late']
                    ? 0
                    : intdiv(max(0, $this->toSeconds($timeIn) - ($this->toSeconds($scheduleStart) + $graceMinutes * 60)), 60);
                $undertimeMinutes = $exception['waive_undertime']
                    ? 0
                    : intdiv(max(0, $this->toSeconds($scheduleEnd) - $this->toSeconds($timeOut)), 60);
            }

            $rows[] = [
                'date' => $dateKey,
                'weekday' => $date->format('D'),
                'is_rest_day' => $isRestDay,
                'is_holiday' => $isHoliday,
                'is_today' => $isToday,
                'schedule_start' => $this->shortTime($scheduleStart),
                'schedule_end' => $this->shortTime($scheduleEnd),
                'grace_minutes' => $graceMinutes,
                'time_in' => $this->shortTime($timeIn),
                'time_out' => $this->shortTime($timeOut),
                'credited_time_in' => $creditedIn,
                'credited_time_out' => $creditedOut,
                'punch_count' => count($dayPunches),
                'hours_worked' => $this->workedHours($timeIn, $timeOut, $scheduleDay?->lunch_start, $scheduleDay?->lunch_end),
                'late_minutes' => $lateMinutes,
                'undertime_minutes' => $undertimeMinutes,
                'pay_policy' => $exception['pay_policy'],
                'exception_label' => $exception['label'],
                'issue' => $this->timesheetIssue(
                    $timeIn,
                    $timeOut,
                    $lateMinutes,
                    $undertimeMinutes,
                    $exception['pay_policy'],
                    $isRestDay || $isHoliday || $isToday || $date->gt($today)
                ),
            ];
        }

        return $rows;
    }

    /**
     * What is wrong with a day, worst first, or null when nothing is.
     *
     * A missing punch outranks a late arrival: it costs the whole day rather
     * than a few minutes, and it is the one a staff member most needs to see.
     *
     * @param  bool  $exempt  the day is not one attendance is expected on, or is not over yet
     * @return null|'no_punch'|'missing_out'|'late'|'undertime'
     */
    private function timesheetIssue(
        ?string $timeIn,
        ?string $timeOut,
        int $lateMinutes,
        int $undertimeMinutes,
        string $payPolicy,
        bool $exempt
    ): ?string {
        // A no-pay day was signed off as such, and a fully-paid one already
        // pays without punches — neither is a problem to report. A half day is
        // still paid off its punches, so a missing one is.
        if ($exempt || in_array($payPolicy, [PayslipDay::PAY_FULL_DAY, PayslipDay::PAY_NO_PAY], true)) {
            return null;
        }

        if ($timeIn === null && $timeOut === null) {
            return 'no_punch';
        }

        // One punch, or two that cannot bracket a day: payroll reads zero
        // hours from this and pays nothing for it.
        if ($timeIn === null || $timeOut === null || $timeOut <= $timeIn) {
            return 'missing_out';
        }

        if ($lateMinutes > 0) {
            return 'late';
        }

        return $undertimeMinutes > 0 ? 'undertime' : null;
    }

    /** "HH:MM:SS" as the UI wants it, "HH:MM". */
    private function shortTime(?string $time): ?string
    {
        return ($time === null || $time === '') ? null : substr($time, 0, 5);
    }

    /**
     * @param  \Illuminate\Support\Collection<int, PayrollDeductionType>  $deductionTypes  the institution's active catalog
     * @param  \Illuminate\Support\Collection<int, StaffLoanInstallment>  $loanInstallments  this staff member's loan collections falling due
     * @param  array<string, array>  $dayPolicies  institution-wide policy keyed by Y-m-d
     * @param  array<string, array>  $userExceptions  this staff member's approved exceptions keyed by Y-m-d
     */
    private function buildPayslip(
        PayrollPeriod $period,
        PayrollCompensation $compensation,
        \Illuminate\Support\Collection $deductionTypes,
        \Illuminate\Support\Collection $loanInstallments,
        ?StaffScheduleAssignment $assignment,
        array $userPunches,
        \Illuminate\Support\Collection $holidayDates,
        array $dayPolicies,
        array $userExceptions,
        float $lateRate,
        float $undertimeRate,
        float $overtimeRate,
        Carbon $assumeFrom
    ): Payslip {
        $hourlyRate = $compensation->effectiveHourlyRate();
        $scheduleDays = $assignment?->staffSchedule?->days;

        $payslip = Payslip::create([
            'institution_id' => $period->institution_id,
            'payroll_period_id' => $period->id,
            'user_id' => $compensation->user_id,
            'designation' => $compensation->designation,
            'daily_rate' => $compensation->daily_rate,
            'hourly_rate' => $hourlyRate,
            'hours_per_day' => $compensation->hours_per_day,
            'late_penalty_per_minute' => $lateRate,
            'undertime_penalty_per_minute' => $undertimeRate,
            'overtime_rate_per_minute' => $overtimeRate,
        ]);

        $rows = [];
        foreach (CarbonPeriod::create($period->date_from, $period->date_to) as $date) {
            $dateKey = $date->toDateString();
            $weekday = strtolower($date->format('l'));
            $scheduleDay = $scheduleDays?->firstWhere('day_of_week', $weekday);

            // With a schedule, an absent weekday row means a rest day;
            // without one, Saturday and Sunday are treated as rest days.
            $isRestDay = $scheduleDays !== null && $scheduleDays->isNotEmpty()
                ? $scheduleDay === null
                : $date->isWeekend();

            // Institution-wide policy for the date merged with this staff
            // member's own approved requests.
            $exception = $this->mergeException(
                $dayPolicies[$dateKey] ?? null,
                $userExceptions[$dateKey] ?? null,
                $isRestDay
            );

            $dayPunches = $userPunches[$dateKey] ?? [];
            $timeIn = null;
            $timeOut = null;
            if (count($dayPunches) >= 1) {
                $timeIn = $dayPunches[0]->format('H:i:s');
            }
            if (count($dayPunches) >= 2) {
                $timeOut = end($dayPunches)->format('H:i:s');
            }

            // An approved request may supply the times a missing punch would
            // have recorded. It never overwrites a real punch.
            $timeIn ??= $exception['credited_time_in'];
            $timeOut ??= $exception['credited_time_out'];

            $lunchStart = $scheduleDay?->lunch_start;
            $lunchEnd = $scheduleDay?->lunch_end;

            $scheduleStart = $scheduleDay?->start_time;
            // A dismissal time (LGU half-day) shortens the day: payroll stores
            // it as the effective schedule end, so undertime is measured
            // against dismissal and a staff member who stayed until then earns
            // the full daily rate through the ordinary penalty model.
            $scheduleEnd = $this->effectiveScheduleEnd($scheduleStart, $scheduleDay?->end_time, $exception['dismissal_time']);

            $requiredHours = $scheduleDay
                ? $this->netScheduleHours($scheduleStart, $scheduleEnd, $lunchStart, $lunchEnd)
                : (float) $compensation->hours_per_day;

            $isHoliday = $holidayDates->has($dateKey);

            // Payroll is run before the period is over, so today's punch-out
            // and every punch on a later date do not exist yet. Pricing them as
            // recorded would pay nothing for days the staff member is going to
            // work, so they are filled in from the schedule and flagged.
            //
            // Only from today forward: a day already past with no punches is an
            // absence, and assuming it would quietly pay for one.
            $assumed = $this->assumeUnrecordedPunches(
                $timeIn,
                $timeOut,
                $scheduleStart,
                $scheduleEnd,
                $exception['pay_policy'],
                $date->gte($assumeFrom) && ! $isRestDay && ! $isHoliday
            );

            $timeIn = $assumed['time_in'];
            $timeOut = $assumed['time_out'];
            $payPolicy = $assumed['pay_policy'];

            $hours = $this->workedHours($timeIn, $timeOut, $lunchStart, $lunchEnd);
            $priced = $this->priceDay(
                $timeIn,
                $timeOut,
                $scheduleStart,
                $scheduleEnd,
                (int) ($scheduleDay->grace_minutes ?? 0),
                $isHoliday,
                $hours,
                $requiredHours,
                (float) $compensation->daily_rate,
                $hourlyRate,
                $lateRate,
                $undertimeRate,
                0, // approved overtime starts at zero — a payroll manager grants it per day
                $overtimeRate,
                $exception['waive_late'],
                $exception['waive_undertime'],
                $payPolicy,
                $assumed['assumed_time_in'] || $assumed['assumed_time_out']
            );

            $rows[] = new PayslipDay([
                'work_date' => $dateKey,
                'time_in' => $timeIn,
                'time_out' => $timeOut,
                'assumed_time_in' => $assumed['assumed_time_in'],
                'assumed_time_out' => $assumed['assumed_time_out'],
                'lunch_start' => $lunchStart,
                'lunch_end' => $lunchEnd,
                'schedule_start' => $scheduleStart,
                'schedule_end' => $scheduleEnd,
                'grace_minutes' => (int) ($scheduleDay->grace_minutes ?? 0),
                'waive_late' => $exception['waive_late'],
                'waive_undertime' => $exception['waive_undertime'],
                'pay_policy' => $payPolicy,
                'exception_label' => $exception['label'],
                'required_hours' => round($requiredHours, 2),
                'hours_worked' => $hours,
                'late_minutes' => $priced['late_minutes'],
                'undertime_minutes' => $priced['undertime_minutes'],
                'penalty_amount' => $priced['penalty_amount'],
                'detected_overtime_minutes' => $priced['detected_overtime_minutes'],
                'overtime_minutes' => 0,
                'overtime_amount' => $priced['overtime_amount'],
                'amount_earned' => $priced['amount_earned'],
                'is_holiday' => $isHoliday,
                'is_rest_day' => $isRestDay,
            ]);
        }

        $payslip->days()->saveMany($rows);

        // The day rows are in, so a percentage deduction already has a salary
        // to be a percentage of. recomputeTotals reprices them anyway.
        $basis = $this->deductionBasis($payslip);

        foreach ($this->resolveDeductions($compensation, $deductionTypes, $basis) as $line) {
            $payslip->deductions()->create($line);
        }

        foreach ($this->loanLines($loanInstallments) as $line) {
            $payslip->deductions()->create($line);
        }

        $this->recomputeTotals($payslip);

        return $payslip;
    }

    /**
     * The loan collections falling due on this payslip, as deduction lines.
     *
     * One line per installment, named with the loan's reference and how far
     * through the schedule it is — "Loan LN-0007 (3/12)". That name is a
     * snapshot like every other deduction name, so a payslip reprinted after
     * the loan has been paid off and archived still says what it was for.
     *
     * Two installments of the same loan can land together when a payroll run
     * was skipped. They stay as two lines rather than one summed one, because a
     * staff member seeing double the usual figure is owed the reason.
     *
     * @param  \Illuminate\Support\Collection<int, StaffLoanInstallment>  $installments
     * @return array<int, array<string, mixed>>
     */
    private function loanLines(\Illuminate\Support\Collection $installments): array
    {
        return $installments->map(fn (StaffLoanInstallment $installment) => [
            'deduction_type_id' => null,
            'staff_loan_id' => $installment->staff_loan_id,
            'staff_loan_installment_id' => $installment->id,
            'name' => sprintf(
                'Loan %s (%d/%d)',
                $installment->loan->reference_no,
                $installment->sequence,
                $installment->loan->term_months
            ),
            // A loan installment is a flat peso figure for the period: the
            // schedule already decided it, and no salary re-pricing may move it.
            'calculation_type' => PayrollDeductionType::CALC_FIXED,
            'amount' => (float) $installment->amount,
            'rate_percent' => 0,
            // The school is being repaid, not co-paying. Nothing under Other
            // Benefits.
            'employer_amount' => 0,
            'employer_rate_percent' => 0,
            'percent_basis' => null,
            'basis_amount' => 0,
            'bracket_min' => null,
            'bracket_max' => null,
        ])->values()->all();
    }

    /**
     * Fill in the punches a day has not had the chance to record yet.
     *
     * A real punch always wins. Someone who arrived late this morning keeps the
     * late arrival and its penalty — only the punch-out they have not made yet
     * is assumed, at the scheduled end. A day nobody has started is assumed on
     * both sides, which prices it as a full day with no late and no undertime.
     *
     * $eligible is the caller's decision that this date is genuinely still to
     * come and is a working day at all; rest days and holidays are not assumed
     * into worked days.
     *
     * @param  string  $payPolicy  the policy the day's exceptions already resolved to
     * @return array{time_in: ?string, time_out: ?string, assumed_time_in: bool, assumed_time_out: bool, pay_policy: string}
     */
    private function assumeUnrecordedPunches(
        ?string $timeIn,
        ?string $timeOut,
        ?string $scheduleStart,
        ?string $scheduleEnd,
        string $payPolicy,
        bool $eligible
    ): array {
        $unchanged = [
            'time_in' => $timeIn,
            'time_out' => $timeOut,
            'assumed_time_in' => false,
            'assumed_time_out' => false,
            'pay_policy' => $payPolicy,
        ];

        // An approved unpaid leave filed ahead of time stays unpaid — assuming
        // punches over it would pay for the very day somebody signed off as
        // no-pay.
        if (! $eligible || $payPolicy === PayslipDay::PAY_NO_PAY) {
            return $unchanged;
        }

        // Both punches already in: nothing was missing, so nothing is assumed.
        if ($timeIn !== null && $timeOut !== null) {
            return $unchanged;
        }

        // No schedule to read times off — staff paid against hours_per_day
        // rather than a shift. The day is still owed, so it is paid the daily
        // rate outright (or half of it, on an approved half day) and the
        // missing sides are flagged just the same.
        if ($scheduleStart === null || $scheduleEnd === null) {
            return [
                'time_in' => $timeIn,
                'time_out' => $timeOut,
                'assumed_time_in' => $timeIn === null,
                'assumed_time_out' => $timeOut === null,
                'pay_policy' => $payPolicy === PayslipDay::PAY_HALF_DAY
                    ? PayslipDay::PAY_HALF_DAY
                    : PayslipDay::PAY_FULL_DAY,
            ];
        }

        return [
            'time_in' => $timeIn ?? $scheduleStart,
            // The effective end, so an announced half-day dismissal is what
            // gets assumed rather than the ordinary shift end.
            'time_out' => $timeOut ?? $scheduleEnd,
            'assumed_time_in' => $timeIn === null,
            'assumed_time_out' => $timeOut === null,
            'pay_policy' => $payPolicy,
        ];
    }

    /**
     * The deduction lines a payslip starts with.
     *
     * Each active type in the catalog resolves to one figure: the staff
     * member's own when they have a row for it, otherwise the type's default.
     * That fallback is what lets a deduction added to the catalog reach
     * payroll on the next generate without being entered per employee.
     *
     * A percentage type resolves a rate instead of an amount, and the peso is
     * computed from $basis. A bracket type resolves neither: the salary picks
     * a range out of the type's table and the range names both figures. A
     * fixed type behaves exactly as it always has.
     *
     * A staff row of 0 against a type that *does* carry a default is an
     * exemption and stays at 0 — somebody set that deliberately in Employee
     * Rates. A bracket type has no figure to zero, so its exemption is the
     * row's `is_exempt` flag instead. Lines that resolve to nothing on both
     * sides are skipped.
     *
     * @param  \Illuminate\Support\Collection<int, PayrollDeductionType>  $deductionTypes
     * @param  array<string, float>|null  $basis  salary figures keyed by PayrollDeductionType::BASIS_*.
     *                                            Null when there is no payslip yet (the rates preview),
     *                                            which leaves percentage lines priced at 0 — the rate is
     *                                            still on the line for the caller to show.
     * @return array<int, array<string, mixed>>
     */
    public function resolveDeductions(PayrollCompensation $compensation, \Illuminate\Support\Collection $deductionTypes, ?array $basis = null): array
    {
        $staffAmounts = $compensation->deductions->keyBy('deduction_type_id');
        $lines = [];

        foreach ($deductionTypes as $type) {
            if (! $type->is_active) {
                continue;
            }

            $own = $staffAmounts->get($type->id);

            $line = match (true) {
                $type->isBracket() => $this->bracketLine($type, $own, $basis),
                $type->isPercentage() => $this->percentageLine($type, $own, $basis),
                default => $this->fixedLine($type, $own),
            };

            if ($line === null) {
                continue;
            }

            // Snapshot the name so deleting the type never rewrites history.
            $lines[] = ['deduction_type_id' => $type->id, 'name' => $type->name] + $line;
        }

        return $lines;
    }

    /**
     * @return array<string, mixed>|null null when the type applies to nobody
     */
    private function fixedLine(PayrollDeductionType $type, ?PayrollCompensationDeduction $own): ?array
    {
        $amount = $own !== null
            ? (float) $own->amount
            : (float) $type->default_amount;

        $employerAmount = 0.0;
        if ($type->has_employer_share) {
            $employerAmount = $own !== null
                ? (float) $own->employer_amount
                : (float) $type->default_employer_amount;
        }

        if ($amount <= 0 && $employerAmount <= 0) {
            return null;
        }

        return [
            'calculation_type' => PayrollDeductionType::CALC_FIXED,
            'amount' => $amount,
            'rate_percent' => 0,
            'employer_amount' => $employerAmount,
            'employer_rate_percent' => 0,
            'percent_basis' => null,
            'basis_amount' => 0,
            'bracket_min' => null,
            'bracket_max' => null,
        ];
    }

    /**
     * @param  array<string, float>|null  $basis
     * @return array<string, mixed>|null null when the type applies to nobody
     */
    private function percentageLine(PayrollDeductionType $type, ?PayrollCompensationDeduction $own, ?array $basis): ?array
    {
        $rate = $own !== null
            ? (float) $own->rate_percent
            : (float) $type->rate_percent;

        $employerRate = 0.0;
        if ($type->has_employer_share) {
            $employerRate = $own !== null
                ? (float) $own->employer_rate_percent
                : (float) $type->employer_rate_percent;
        }

        if ($rate <= 0 && $employerRate <= 0) {
            return null;
        }

        // A rate against a salary of zero is still a real line: the staff
        // member is on the deduction, they just earned nothing this period.
        $basisAmount = round((float) ($basis[$type->percent_basis] ?? 0), 2);

        return [
            'calculation_type' => PayrollDeductionType::CALC_PERCENTAGE,
            'amount' => round($basisAmount * $rate / 100, 2),
            'rate_percent' => $rate,
            'employer_amount' => round($basisAmount * $employerRate / 100, 2),
            'employer_rate_percent' => $employerRate,
            'percent_basis' => $type->percent_basis,
            'basis_amount' => $basisAmount,
            'bracket_min' => null,
            'bracket_max' => null,
        ];
    }

    /**
     * The salary picks one range out of the type's table, and that range says
     * what each side pays. Nothing per-staff is read but the exemption: the
     * whole point of a schedule is that the same table applies to everybody,
     * and what differs between two employees is their salary, not their rate.
     *
     * With no payslip yet (the rates preview) there is no salary to match on,
     * so the line comes back at 0 with no range named — the caller shows the
     * table itself rather than a figure that would only be a guess.
     *
     * @param  array<string, float>|null  $basis
     * @return array<string, mixed>|null null when the type applies to nobody
     */
    private function bracketLine(PayrollDeductionType $type, ?PayrollCompensationDeduction $own, ?array $basis): ?array
    {
        if ($own?->is_exempt) {
            return null;
        }

        $empty = [
            'calculation_type' => PayrollDeductionType::CALC_BRACKET,
            'amount' => 0,
            'rate_percent' => 0,
            'employer_amount' => 0,
            'employer_rate_percent' => 0,
            'percent_basis' => $type->percent_basis,
            'basis_amount' => 0,
            'bracket_min' => null,
            'bracket_max' => null,
        ];

        // A type whose table was never filled in deducts nothing at all — it
        // is not a ₱0 line on every payslip in the school.
        if ($type->brackets->isEmpty()) {
            return null;
        }

        if ($basis === null) {
            return $empty;
        }

        $basisAmount = round((float) ($basis[$type->percent_basis] ?? 0), 2);
        $bracket = $type->bracketFor($basisAmount);

        if ($bracket === null) {
            return null;
        }

        return [
            'calculation_type' => PayrollDeductionType::CALC_BRACKET,
            'amount' => $bracket->employeeShare($basisAmount),
            // Carried only when the range is quoted as a percentage, so the
            // payslip can print "3% of ₱15,000" the way it does for a
            // percentage type. A peso range leaves them at 0.
            'rate_percent' => $bracket->isPercentage() ? (float) $bracket->employee_rate_percent : 0,
            'employer_amount' => $type->has_employer_share ? $bracket->employerShare($basisAmount) : 0,
            'employer_rate_percent' => ($type->has_employer_share && $bracket->isPercentage())
                ? (float) $bracket->employer_rate_percent
                : 0,
            'percent_basis' => $type->percent_basis,
            'basis_amount' => $basisAmount,
            'bracket_min' => (float) $bracket->min_salary,
            'bracket_max' => $bracket->max_salary !== null ? (float) $bracket->max_salary : null,
        ];
    }

    /**
     * The salary figures a percentage deduction can be taken from.
     *
     * @param  \Illuminate\Support\Collection<int, PayslipDay>|null  $days
     * @return array<string, float>
     */
    public function deductionBasis(Payslip $payslip, ?\Illuminate\Support\Collection $days = null): array
    {
        $days ??= $payslip->days()->get();

        return [
            PayrollDeductionType::BASIS_BASIC_PAY => $this->basicPay($payslip, $days),
            PayrollDeductionType::BASIS_GROSS_PAY => round((float) $days->sum('amount_earned'), 2),
        ];
    }

    /**
     * The period's salary with nothing taken off: the daily rate for every
     * scheduled working day, whether or not it was actually worked.
     *
     * Attendance is deliberately ignored. A contribution charged as a
     * percentage of salary must not shrink because somebody was late, absent,
     * or on unpaid leave — that is the whole point of "5% of the gross, no
     * deductions, no lates".
     *
     * Two kinds of day are excluded, because neither was ever part of the
     * salary: rest days, and days an unpaid suspension zeroed out. The second
     * is a school decision, not an attendance one — the day pays nothing to
     * anybody, so charging a percentage contribution against it would bill
     * staff for a day the school did not buy.
     *
     * @param  \Illuminate\Support\Collection<int, PayslipDay>  $days
     */
    private function basicPay(Payslip $payslip, \Illuminate\Support\Collection $days): float
    {
        $scheduledDays = $days
            ->reject(fn (PayslipDay $day) => (bool) $day->is_rest_day)
            ->reject(fn (PayslipDay $day) => $day->pay_policy === PayslipDay::PAY_NO_PAY)
            ->count();

        return round($scheduledDays * (float) $payslip->daily_rate, 2);
    }

    /**
     * Re-price the payslip's salary-driven lines against the salary they are
     * taken from, so a corrected punch or an edited daily rate moves them too.
     * A percentage line keeps its rate and recomputes its peso; a bracket line
     * is re-matched against the table, because a changed salary may well land
     * in a different range.
     *
     * Only lines already on the payslip are touched — one a payroll manager
     * deleted stays deleted. A bracket line whose type has since been deleted
     * keeps the figures it was generated with: the snapshot is all that is
     * left to go on.
     *
     * @param  array<string, float>  $basis
     */
    private function repriceSalaryDrivenDeductions(Payslip $payslip, array $basis): void
    {
        $lines = $payslip->deductions()
            ->whereIn('calculation_type', [PayrollDeductionType::CALC_PERCENTAGE, PayrollDeductionType::CALC_BRACKET])
            ->get();

        if ($lines->isEmpty()) {
            return;
        }

        $bracketTypes = $this->bracketTypesFor($lines);

        foreach ($lines as $line) {
            $basisAmount = round((float) ($basis[$line->percent_basis] ?? $basis[PayrollDeductionType::BASIS_BASIC_PAY]), 2);

            if ($line->isBracket()) {
                $this->repriceBracketLine($line, $bracketTypes->get($line->deduction_type_id), $basisAmount);

                continue;
            }

            $line->update([
                'basis_amount' => $basisAmount,
                'amount' => round($basisAmount * (float) $line->rate_percent / 100, 2),
                'employer_amount' => round($basisAmount * (float) $line->employer_rate_percent / 100, 2),
            ]);
        }
    }

    /**
     * The catalog entries, tables and all, behind this payslip's bracket lines.
     *
     * @param  \Illuminate\Support\Collection<int, PayslipDeduction>  $lines
     * @return \Illuminate\Support\Collection<string, PayrollDeductionType>
     */
    private function bracketTypesFor(\Illuminate\Support\Collection $lines): \Illuminate\Support\Collection
    {
        $typeIds = $lines
            ->filter(fn (PayslipDeduction $line) => $line->isBracket())
            ->pluck('deduction_type_id')
            ->filter()
            ->unique()
            ->values();

        if ($typeIds->isEmpty()) {
            return collect();
        }

        return PayrollDeductionType::with('brackets')->whereIn('id', $typeIds)->get()->keyBy('id');
    }

    private function repriceBracketLine(PayslipDeduction $line, ?PayrollDeductionType $type, float $basisAmount): void
    {
        $bracket = $type?->bracketFor($basisAmount);

        if ($bracket === null) {
            // Nothing left to re-match against. The salary it was taken from
            // still moved, so record that much and leave the figures alone.
            $line->update(['basis_amount' => $basisAmount]);

            return;
        }

        $sharesEmployer = (bool) $type->has_employer_share;

        $line->update([
            'basis_amount' => $basisAmount,
            'amount' => $bracket->employeeShare($basisAmount),
            'rate_percent' => $bracket->isPercentage() ? (float) $bracket->employee_rate_percent : 0,
            'employer_amount' => $sharesEmployer ? $bracket->employerShare($basisAmount) : 0,
            'employer_rate_percent' => ($sharesEmployer && $bracket->isPercentage())
                ? (float) $bracket->employer_rate_percent
                : 0,
            'bracket_min' => (float) $bracket->min_salary,
            'bracket_max' => $bracket->max_salary !== null ? (float) $bracket->max_salary : null,
        ]);
    }

    /**
     * Recompute a single day (after a manual time edit) using the
     * payslip's snapshot rates, then refresh the payslip totals.
     */
    public function recomputeDay(Payslip $payslip, PayslipDay $day): void
    {
        $hours = $this->workedHours($day->time_in, $day->time_out, $day->lunch_start, $day->lunch_end);
        $priced = $this->priceDayFromSnapshots($payslip, $day, $hours);

        $day->update([
            'hours_worked' => $hours,
            'late_minutes' => $priced['late_minutes'],
            'undertime_minutes' => $priced['undertime_minutes'],
            'penalty_amount' => $priced['penalty_amount'],
            'detected_overtime_minutes' => $priced['detected_overtime_minutes'],
            'overtime_amount' => $priced['overtime_amount'],
            'amount_earned' => $priced['amount_earned'],
        ]);

        $this->recomputeTotals($payslip);
    }

    /**
     * Re-price every day after the payslip's snapshot rates were edited
     * (hours stay as-is), then refresh the totals.
     */
    public function applyRates(Payslip $payslip): void
    {
        foreach ($payslip->days()->get() as $day) {
            $priced = $this->priceDayFromSnapshots($payslip, $day, (float) $day->hours_worked);

            $day->update([
                'late_minutes' => $priced['late_minutes'],
                'undertime_minutes' => $priced['undertime_minutes'],
                'penalty_amount' => $priced['penalty_amount'],
                'detected_overtime_minutes' => $priced['detected_overtime_minutes'],
                'overtime_amount' => $priced['overtime_amount'],
                'amount_earned' => $priced['amount_earned'],
            ]);
        }

        $this->recomputeTotals($payslip);
    }

    /**
     * Refresh derived columns from the day rows + deduction fields.
     */
    public function recomputeTotals(Payslip $payslip): void
    {
        $days = $payslip->days()->get();

        $basis = $this->deductionBasis($payslip, $days);
        $gross = $basis[PayrollDeductionType::BASIS_GROSS_PAY];

        // Percentage and bracket lines follow the salary, so they are
        // re-priced before the total is summed.
        $this->repriceSalaryDrivenDeductions($payslip, $basis);

        $totalDeductions = round((float) $payslip->deductions()->sum('amount'), 2);

        $payslip->update([
            // A fully-paid exception day counts as worked even with no punches
            // (approved official business, a paid suspension). An unpaid day
            // never counts, punches or not: a suspension the school declared
            // no-pay is not a working day, and a staff member who reported
            // anyway must not have it read back as a day the payslip paid for.
            // An approved half day counts as 0.5.
            'days_worked' => $days->sum(fn (PayslipDay $day) => $day->workedDayShare()),
            // How much of this payslip rests on punches that had not been made
            // when it was generated.
            'assumed_days' => $days->filter(fn (PayslipDay $day) => $day->isAssumed())->count(),
            'hours_worked' => round((float) $days->sum('hours_worked'), 2),
            'late_minutes' => (int) $days->sum('late_minutes'),
            'undertime_minutes' => (int) $days->sum('undertime_minutes'),
            'penalty_total' => round((float) $days->sum('penalty_amount'), 2),
            'overtime_minutes' => (int) $days->sum('overtime_minutes'),
            'overtime_total' => round((float) $days->sum('overtime_amount'), 2),
            'basic_pay' => $basis[PayrollDeductionType::BASIS_BASIC_PAY],
            'gross_pay' => $gross,
            'total_deductions' => $totalDeductions,
            'net_pay' => round($gross - $totalDeductions, 2),
        ]);
    }

    /**
     * Hours between the first and last punch, minus any overlap with the
     * lunch break. A day with no closing punch counts zero hours.
     */
    private function workedHours(?string $timeIn, ?string $timeOut, ?string $lunchStart, ?string $lunchEnd): float
    {
        if (! $timeIn || ! $timeOut || $timeOut <= $timeIn) {
            return 0.0;
        }

        $seconds = $this->toSeconds($timeOut) - $this->toSeconds($timeIn);

        if ($lunchStart && $lunchEnd && $lunchEnd > $lunchStart) {
            $overlap = min($this->toSeconds($timeOut), $this->toSeconds($lunchEnd))
                - max($this->toSeconds($timeIn), $this->toSeconds($lunchStart));
            $seconds -= max(0, $overlap);
        }

        return round(max(0, $seconds) / 3600, 2);
    }

    /**
     * Price one day.
     *
     * Penalty model — applies when the day has a schedule, is not a holiday,
     * both punches exist, and at least one penalty rate is set: the day earns
     * the full daily rate minus ₱/minute for arriving beyond start + grace
     * (late) and for punching out before the end time (undertime), never
     * below zero. Only completed minutes count (seconds are dropped).
     *
     * Otherwise falls back to the V1 hours-based pricing, with no penalties
     * (rest days, holidays, staff without a schedule, incomplete punches,
     * or both rates set to 0).
     *
     * Overtime: minutes punched out past the scheduled end are only detected
     * (informational) — pay comes solely from the approved $overtimeMinutes
     * a payroll manager granted on the day, at ₱/minute, on top of the base.
     *
     * Day exceptions (a calendar suspension or an approved staff request)
     * layer on top:
     *
     * - $waiveLate / $waiveUndertime zero out the corresponding penalty. This
     *   is the only thing that forgives a penalty.
     * - $payPolicy `full_day` replaces the *hours-based fallback* with the
     *   daily rate, so a staff member out on approved official business with
     *   no punch at all is still paid. It deliberately does NOT apply on the
     *   penalty branch, which already starts from the full daily rate — the
     *   surviving penalty there is one no waiver covered, and an approved
     *   early-out must not silently forgive an unrelated late arrival.
     * - $payPolicy `half_day` pays exactly half the daily rate on either
     *   branch, with no late or undertime: the missing half is already priced
     *   in. It still has to be attended — with no hours recorded the day is an
     *   absence. $assumed marks a day payroll ran ahead of, which is taken as
     *   attended like any other assumed day.
     * - $payPolicy `no_pay` zeroes the day outright, overtime included.
     *
     * @return array{late_minutes: int, undertime_minutes: int, penalty_amount: float, detected_overtime_minutes: int, overtime_amount: float, amount_earned: float}
     */
    private function priceDay(
        ?string $timeIn,
        ?string $timeOut,
        ?string $scheduleStart,
        ?string $scheduleEnd,
        int $graceMinutes,
        bool $isHoliday,
        float $hours,
        float $requiredHours,
        float $dailyRate,
        float $hourlyRate,
        float $lateRate,
        float $undertimeRate,
        int $overtimeMinutes,
        float $overtimeRate,
        bool $waiveLate = false,
        bool $waiveUndertime = false,
        string $payPolicy = PayslipDay::PAY_NORMAL,
        bool $assumed = false
    ): array {
        $detectedOvertime = 0;
        if (! $isHoliday && $scheduleEnd && $timeOut) {
            $detectedOvertime = intdiv(max(0, $this->toSeconds($timeOut) - $this->toSeconds($scheduleEnd)), 60);
        }

        if ($payPolicy === PayslipDay::PAY_NO_PAY) {
            return [
                'late_minutes' => 0,
                'undertime_minutes' => 0,
                'penalty_amount' => 0.0,
                'detected_overtime_minutes' => $detectedOvertime,
                'overtime_amount' => 0.0,
                'amount_earned' => 0.0,
            ];
        }

        $payFullDay = $payPolicy === PayslipDay::PAY_FULL_DAY;
        $overtimeAmount = round($overtimeMinutes * $overtimeRate, 2);

        if ($payPolicy === PayslipDay::PAY_HALF_DAY) {
            $base = $hours > 0 || $assumed ? round($dailyRate / 2, 2) : 0.0;

            return [
                'late_minutes' => 0,
                'undertime_minutes' => 0,
                'penalty_amount' => 0.0,
                'detected_overtime_minutes' => $detectedOvertime,
                'overtime_amount' => $overtimeAmount,
                'amount_earned' => round($base + $overtimeAmount, 2),
            ];
        }

        $usePenalties = ! $isHoliday
            && $scheduleStart && $scheduleEnd
            && $timeIn && $timeOut
            && ($lateRate > 0 || $undertimeRate > 0);

        if (! $usePenalties) {
            $base = $payFullDay
                ? round($dailyRate, 2)
                : $this->earnedAmount($hours, $requiredHours, $dailyRate, $hourlyRate);

            return [
                'late_minutes' => 0,
                'undertime_minutes' => 0,
                'penalty_amount' => 0.0,
                'detected_overtime_minutes' => $detectedOvertime,
                'overtime_amount' => $overtimeAmount,
                'amount_earned' => round($base + $overtimeAmount, 2),
            ];
        }

        $graceEnd = $this->toSeconds($scheduleStart) + $graceMinutes * 60;
        $lateMinutes = $waiveLate ? 0 : intdiv(max(0, $this->toSeconds($timeIn) - $graceEnd), 60);
        $undertimeMinutes = $waiveUndertime ? 0 : intdiv(max(0, $this->toSeconds($scheduleEnd) - $this->toSeconds($timeOut)), 60);
        $penalty = round($lateMinutes * $lateRate + $undertimeMinutes * $undertimeRate, 2);

        // No $payFullDay here on purpose: this branch already starts from the
        // full daily rate, and the surviving penalty is one the exception did
        // not waive. An approved early-out must not also forgive lateness.
        $base = max(0, $dailyRate - $penalty);

        return [
            'late_minutes' => $lateMinutes,
            'undertime_minutes' => $undertimeMinutes,
            'penalty_amount' => $penalty,
            'detected_overtime_minutes' => $detectedOvertime,
            'overtime_amount' => $overtimeAmount,
            'amount_earned' => round($base + $overtimeAmount, 2),
        ];
    }

    /**
     * priceDay() fed from the snapshots stored on the payslip and its day row
     * (used after manual time or rate edits).
     */
    private function priceDayFromSnapshots(Payslip $payslip, PayslipDay $day, float $hours): array
    {
        return $this->priceDay(
            $day->time_in,
            $day->time_out,
            $day->schedule_start,
            $day->schedule_end,
            (int) $day->grace_minutes,
            (bool) $day->is_holiday,
            $hours,
            (float) $day->required_hours,
            (float) $payslip->daily_rate,
            (float) $payslip->hourly_rate,
            (float) $payslip->late_penalty_per_minute,
            (float) $payslip->undertime_penalty_per_minute,
            (int) $day->overtime_minutes,
            (float) $payslip->overtime_rate_per_minute,
            (bool) $day->waive_late,
            (bool) $day->waive_undertime,
            (string) ($day->pay_policy ?: PayslipDay::PAY_NORMAL),
            $day->isAssumed()
        );
    }

    /**
     * Full required hours earn the daily rate; anything less is paid
     * per hour, never exceeding the daily rate. No overtime in V1.
     */
    private function earnedAmount(float $hours, float $requiredHours, float $dailyRate, float $hourlyRate): float
    {
        if ($hours <= 0) {
            return 0.0;
        }

        if ($requiredHours > 0 && $hours >= $requiredHours) {
            return round($dailyRate, 2);
        }

        return round(min($hours * $hourlyRate, $dailyRate), 2);
    }

    /**
     * Institution-wide pay policy per date, from the staff calendar.
     *
     * Multiple entries may share a date. They are merged conservatively:
     * the earliest dismissal wins (the shortest day is the one that was
     * actually announced), and a paid treatment outranks an unpaid one.
     *
     * @param  \Illuminate\Support\Collection<int, StaffCalendarEvent>  $entries
     * @return array<string, array{pay_treatment: string, dismissal_time: ?string, label: string}>
     */
    private function buildDayPolicies(\Illuminate\Support\Collection $entries): array
    {
        $policies = [];

        foreach ($entries as $entry) {
            if (! $entry->affectsPay()) {
                continue;
            }

            $dateKey = Carbon::parse($entry->event_date)->toDateString();
            $dismissal = $entry->dismissal_time ? substr((string) $entry->dismissal_time, 0, 8) : null;
            $existing = $policies[$dateKey] ?? null;

            if ($existing === null) {
                $policies[$dateKey] = [
                    'pay_treatment' => $entry->pay_treatment,
                    'dismissal_time' => $dismissal,
                    'label' => $entry->title,
                ];

                continue;
            }

            if ($dismissal !== null && ($existing['dismissal_time'] === null || $dismissal < $existing['dismissal_time'])) {
                $policies[$dateKey]['dismissal_time'] = $dismissal;
            }

            if ($entry->pay_treatment === StaffCalendarEvent::PAY_FULL_DAY
                || ($entry->pay_treatment === StaffCalendarEvent::PAY_NO_PAY && $existing['pay_treatment'] === StaffCalendarEvent::PAY_NORMAL)) {
                $policies[$dateKey]['pay_treatment'] = $entry->pay_treatment;
            }

            $policies[$dateKey]['label'] = $existing['label'].' · '.$entry->title;
        }

        return $policies;
    }

    /**
     * Approved staff attendance requests, expanded to one entry per covered
     * date: [user_id][Y-m-d]. Only approved rows reach payroll — pending or
     * disapproved requests have no effect on pay.
     *
     * Overlapping approvals for the same day are unioned (any waiver granted
     * stays granted) since each was approved on its own merits.
     *
     * @param  array<int, string>  $userIds
     * @return array<string, array<string, array>>
     */
    private function buildStaffExceptions(string $institutionId, array $userIds, Carbon $from, Carbon $to): array
    {
        $requests = StaffAttendanceRequest::where('institution_id', $institutionId)
            ->where('status', StaffAttendanceRequest::STATUS_APPROVED)
            ->whereIn('user_id', $userIds ?: ['-'])
            ->whereDate('date_from', '<=', $to->toDateString())
            ->whereDate('date_to', '>=', $from->toDateString())
            ->orderBy('created_at')
            ->get();

        $exceptions = [];

        foreach ($requests as $requestRow) {
            $start = $requestRow->date_from->copy()->max($from->copy()->startOfDay());
            $end = $requestRow->date_to->copy()->min($to->copy()->startOfDay());
            $label = $this->kindLabel($requestRow->kind);

            foreach (CarbonPeriod::create($start, $end) as $date) {
                $dateKey = $date->toDateString();
                $existing = $exceptions[$requestRow->user_id][$dateKey] ?? null;

                $exceptions[$requestRow->user_id][$dateKey] = [
                    'waive_late' => ($existing['waive_late'] ?? false) || $requestRow->waive_late,
                    'waive_undertime' => ($existing['waive_undertime'] ?? false) || $requestRow->waive_undertime,
                    'pay_full_day' => ($existing['pay_full_day'] ?? false) || $requestRow->pay_full_day,
                    'pay_half_day' => ($existing['pay_half_day'] ?? false)
                        || $requestRow->kind === StaffAttendanceRequest::KIND_HALF_DAY,
                    'credited_time_in' => $existing['credited_time_in'] ?? $requestRow->credited_time_in,
                    'credited_time_out' => $existing['credited_time_out'] ?? $requestRow->credited_time_out,
                    'label' => $existing ? $existing['label'].' · '.$label : $label,
                ];
            }
        }

        return $exceptions;
    }

    /**
     * Collapse the institution-wide policy and the staff member's own
     * approved request into the single set of knobs priceDay understands.
     *
     * Precedence: an individually approved `pay_full_day` beats a blanket
     * `no_pay`, because it was granted for that specific person and date. An
     * approved half day caps the day at half even next to another approval
     * (a missed punch on a half day is still a half day), but not on a fully
     * paid suspension, when nobody was expected to work either half.
     *
     * A rest day is never turned into a paid day by an institution-wide
     * policy — otherwise a paid holiday landing on a Sunday would hand every
     * staff member an extra day's pay for a day they never work. An
     * individually approved request still counts, since somebody reviewed it.
     *
     * @return array{waive_late: bool, waive_undertime: bool, pay_policy: string, dismissal_time: ?string, credited_time_in: ?string, credited_time_out: ?string, label: ?string}
     */
    private function mergeException(?array $policy, ?array $staffException, bool $isRestDay = false): array
    {
        $waiveLate = (bool) ($staffException['waive_late'] ?? false);
        $waiveUndertime = (bool) ($staffException['waive_undertime'] ?? false);
        $payFullDay = (bool) ($staffException['pay_full_day'] ?? false);
        $payHalfDay = (bool) ($staffException['pay_half_day'] ?? false);
        $noPay = false;
        $labels = [];

        $dismissalTime = null;

        if ($policy !== null) {
            // The entry is still named on the printed record; only its pay
            // effect is suppressed on a rest day.
            $labels[] = $policy['label'];

            if (! $isRestDay) {
                $dismissalTime = $policy['dismissal_time'];

                if ($policy['pay_treatment'] === StaffCalendarEvent::PAY_FULL_DAY) {
                    // Nobody is expected to report on a fully-paid suspension,
                    // so any punch that does land must not be penalised.
                    $payFullDay = true;
                    $payHalfDay = false;
                    $waiveLate = true;
                    $waiveUndertime = true;
                } elseif ($policy['pay_treatment'] === StaffCalendarEvent::PAY_NO_PAY) {
                    $noPay = true;
                }
            }
        }

        if (($staffException['label'] ?? null) !== null) {
            $labels[] = $staffException['label'];
        }

        $payPolicy = PayslipDay::PAY_NORMAL;
        if ($payHalfDay) {
            $payPolicy = PayslipDay::PAY_HALF_DAY;
        } elseif ($payFullDay) {
            $payPolicy = PayslipDay::PAY_FULL_DAY;
        } elseif ($noPay) {
            $payPolicy = PayslipDay::PAY_NO_PAY;
        }

        return [
            'waive_late' => $waiveLate,
            'waive_undertime' => $waiveUndertime,
            'pay_policy' => $payPolicy,
            'dismissal_time' => $dismissalTime,
            'credited_time_in' => $staffException['credited_time_in'] ?? null,
            'credited_time_out' => $staffException['credited_time_out'] ?? null,
            'label' => $labels === [] ? null : implode(' · ', $labels),
        ];
    }

    /**
     * The day's effective end time: normally the scheduled end, but pulled
     * back to an announced dismissal time when that lands earlier. Clamped to
     * the start so a dismissal before a staff member's shift even begins
     * yields a zero-length day rather than a negative one.
     */
    private function effectiveScheduleEnd(?string $scheduleStart, ?string $scheduleEnd, ?string $dismissalTime): ?string
    {
        if ($scheduleEnd === null || $dismissalTime === null) {
            return $scheduleEnd;
        }

        if ($this->toSeconds($dismissalTime) >= $this->toSeconds($scheduleEnd)) {
            return $scheduleEnd;
        }

        if ($scheduleStart !== null && $this->toSeconds($dismissalTime) <= $this->toSeconds($scheduleStart)) {
            return $scheduleStart;
        }

        return $dismissalTime;
    }

    private function kindLabel(string $kind): string
    {
        return match ($kind) {
            StaffAttendanceRequest::KIND_LATE_ARRIVAL => 'Excused late arrival',
            StaffAttendanceRequest::KIND_EARLY_OUT => 'Approved early out',
            StaffAttendanceRequest::KIND_OFFICIAL_BUSINESS => 'Official business',
            StaffAttendanceRequest::KIND_FORGOT_PUNCH => 'Missed punch',
            StaffAttendanceRequest::KIND_HALF_DAY => 'Half day',
            default => 'Attendance exception',
        };
    }

    /**
     * Scheduled hours minus the lunch break. The break is clipped to the
     * working window so a shortened day (dismissal at noon with a 12:00–13:00
     * lunch) is not charged for a break that never happened.
     */
    private function netScheduleHours(string $start, string $end, ?string $lunchStart, ?string $lunchEnd): float
    {
        $startSeconds = $this->toSeconds($start);
        $endSeconds = $this->toSeconds($end);
        $seconds = max(0, $endSeconds - $startSeconds);

        if ($lunchStart && $lunchEnd && $lunchEnd > $lunchStart) {
            $overlap = min($endSeconds, $this->toSeconds($lunchEnd)) - max($startSeconds, $this->toSeconds($lunchStart));
            $seconds -= max(0, $overlap);
        }

        return round(max(0, $seconds) / 3600, 2);
    }

    private function toSeconds(string $time): int
    {
        [$hours, $minutes, $seconds] = array_pad(array_map('intval', explode(':', $time)), 3, 0);

        return $hours * 3600 + $minutes * 60 + $seconds;
    }
}
