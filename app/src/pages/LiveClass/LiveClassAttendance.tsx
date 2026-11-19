import React from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft } from 'lucide-react'
import { useLiveClassAttendance } from '../../hooks/useLiveClasses'

const minutes = (seconds: number) => `${Math.round(seconds / 60)} min`
const clock = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString('en-PH', { hour: 'numeric', minute: '2-digit' }) : '—'

/** Who came to one live class, for how long, and who on the roster never did. */
const LiveClassAttendance: React.FC = () => {
  const { id } = useParams<{ id: string }>()
  const { data, isLoading, isError } = useLiveClassAttendance(id)

  if (isLoading) return <div className="p-6 text-sm text-gray-500">Loading attendance…</div>
  if (isError || !data) return <div className="p-6 text-sm text-red-600">Could not load this class.</div>

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <Link to="/live-classes" className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700">
        <ArrowLeft className="h-4 w-4" /> Live classes
      </Link>

      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900 dark:text-white">{data.session.title}</h1>
          <p className="text-sm text-gray-500">
            {data.session.started_at && new Date(data.session.started_at).toLocaleString('en-PH')}
            {data.session.status === 'live' && ' · still running'}
          </p>
        </div>
        <Link
          to={`/live-classes/${data.session.id}/replay`}
          className="rounded-md bg-primary-600 px-3 py-2 text-sm font-medium text-white hover:bg-primary-500"
        >
          Summary &amp; replay
        </Link>
      </div>

      {data.session.attendance_missing && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800">
          The room could not be reached when this class ended, so its attendance was not recorded.
        </div>
      )}

      <div className="overflow-hidden rounded-xl border border-gray-200 dark:border-gray-700">
        <table className="min-w-full divide-y divide-gray-200 text-sm dark:divide-gray-700">
          <thead className="bg-gray-50 dark:bg-gray-800">
            <tr>
              {['Name', 'Joined', 'Left', 'Time in class', 'Times joined'].map(h => (
                <th key={h} className="px-4 py-2 text-left font-medium text-gray-600 dark:text-gray-300">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 bg-white dark:divide-gray-800 dark:bg-gray-900">
            {data.attendance.map(row => (
              <tr key={`${row.participant_type}:${row.participant_id}`}>
                <td className="px-4 py-2 text-gray-900 dark:text-white">
                  {row.name}
                  {row.role === 'host' && <span className="ml-2 text-xs text-gray-500">(teacher)</span>}
                </td>
                <td className="px-4 py-2 text-gray-500">{clock(row.first_joined_at)}</td>
                <td className="px-4 py-2 text-gray-500">{clock(row.last_left_at)}</td>
                <td className="px-4 py-2 text-gray-500">{minutes(row.seconds_present)}</td>
                <td className="px-4 py-2 text-gray-500">{row.joins}</td>
              </tr>
            ))}
            {data.attendance.length === 0 && (
              <tr>
                <td colSpan={5} className="px-4 py-6 text-center text-gray-500">
                  Nobody joined.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <section>
        <h2 className="mb-2 text-sm font-semibold uppercase tracking-wide text-gray-500">
          Did not join ({data.absent.length})
        </h2>
        {data.absent.length === 0 ? (
          <p className="text-sm text-gray-500">Everyone on the roster came.</p>
        ) : (
          <ul className="flex flex-wrap gap-2">
            {data.absent.map(s => (
              <li key={s.student_id} className="rounded-full bg-gray-100 px-3 py-1 text-sm text-gray-700 dark:bg-gray-800 dark:text-gray-300">
                {s.name}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

export default LiveClassAttendance
