import React from 'react'
import clsx from 'clsx'

/** The round mic / camera / panel buttons used on the device check and in the room. */
export const RoundToggle: React.FC<{
  on: boolean
  onClick: () => void
  label: string
  iconOn: React.ReactNode
  iconOff: React.ReactNode
  /** For toggles where "on" is the notable state (hand, panels) rather than "off" (mic, camera). */
  highlightOn?: boolean
  badge?: number
  disabled?: boolean
}> = ({ on, onClick, label, iconOn, iconOff, highlightOn, badge, disabled }) => (
  <button
    type="button"
    title={label}
    aria-label={label}
    aria-pressed={on}
    onClick={onClick}
    disabled={disabled}
    className={clsx(
      'relative flex h-11 w-11 items-center justify-center rounded-full disabled:opacity-50 [&_svg]:h-5 [&_svg]:w-5',
      highlightOn
        ? on
          ? 'bg-primary-600 text-white'
          : 'bg-gray-700 text-white hover:bg-gray-600'
        : on
          ? 'bg-gray-700 text-white hover:bg-gray-600'
          : 'bg-red-600 text-white hover:bg-red-500',
    )}
  >
    {on ? iconOn : iconOff}
    {Boolean(badge) && (
      <span className="absolute -right-1 -top-1 rounded-full bg-red-500 px-1.5 text-[10px] font-semibold">{badge}</span>
    )}
  </button>
)
