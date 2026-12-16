<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Concerns\HasUuids;
use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;

class PayslipDay extends Model
{
    use HasUuids;

    /** Price the day by the usual hours / penalty rules. */
    public const PAY_NORMAL = 'normal';

    /** Guarantee the daily rate regardless of hours worked. */
    public const PAY_FULL_DAY = 'full_day';

    /** An approved half day: half the daily rate, provided it was attended. */
    public const PAY_HALF_DAY = 'half_day';

    /** The day earns nothing. */
    public const PAY_NO_PAY = 'no_pay';

    protected $fillable = [
        'payslip_id',
        'work_date',
        'time_in',
        'time_out',
        'assumed_time_in',
        'assumed_time_out',
        'lunch_start',
        'lunch_end',
        'schedule_start',
        'schedule_end',
        'grace_minutes',
        'waive_late',
        'waive_undertime',
        'pay_policy',
        'exception_label',
        'required_hours',
        'hours_worked',
        'late_minutes',
        'undertime_minutes',
        'penalty_amount',
        'detected_overtime_minutes',
        'overtime_minutes',
        'overtime_amount',
        'amount_earned',
        'is_holiday',
        'is_rest_day',
    ];

    protected $casts = [
        'work_date' => 'date',
        'assumed_time_in' => 'boolean',
        'assumed_time_out' => 'boolean',
        'grace_minutes' => 'integer',
        'waive_late' => 'boolean',
        'waive_undertime' => 'boolean',
        'required_hours' => 'decimal:2',
        'hours_worked' => 'decimal:2',
        'late_minutes' => 'integer',
        'undertime_minutes' => 'integer',
        'penalty_amount' => 'decimal:2',
        'detected_overtime_minutes' => 'integer',
        'overtime_minutes' => 'integer',
        'overtime_amount' => 'decimal:2',
        'amount_earned' => 'decimal:2',
        'is_holiday' => 'boolean',
        'is_rest_day' => 'boolean',
    ];

    public function payslip(): BelongsTo
    {
        return $this->belongsTo(Payslip::class);
    }

    /**
     * Whether either side of this day was filled in from the schedule rather
     * than read off a biometric device.
     */
    public function isAssumed(): bool
    {
        return (bool) $this->assumed_time_in || (bool) $this->assumed_time_out;
    }

    /**
     * How much of a working day this one counts as on the payslip, so that
     * days worked × daily rate still comes out at the salary earned.
     */
    public function workedDayShare(): float
    {
        $attended = (float) $this->hours_worked > 0;

        return match ($this->pay_policy) {
            self::PAY_NO_PAY => 0.0,
            self::PAY_FULL_DAY => 1.0,
            self::PAY_HALF_DAY => $attended || $this->isAssumed() ? 0.5 : 0.0,
            default => $attended ? 1.0 : 0.0,
        };
    }
}
