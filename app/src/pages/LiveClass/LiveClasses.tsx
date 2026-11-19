import React from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { PlayCircle, Presentation, Radio, Users, Video } from 'lucide-react'
import { Button } from '../../components/button'
import { useLiveClassMutations, useLiveClassOverview } from '../../hooks/useLiveClasses'
import type { LiveClassSession } from '../../services/liveClassService'

const formatTime = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString('en-PH', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : '—'

/**
 * Live classes landing screen.
 *
 * A teacher sees the subjects they teach this year with a Start button (or
 * Rejoin, when one is running). A student sees the classes running right now
 * that their enrolment lets them into. Neither can see anything else: who may
 * be in a room is decided by the subject roster, not by this screen.
 */
const LiveClasses: React.FC = () => {
  const { data, isLoading, isError } = useLiveClassOverview()
  const { start } = useLiveClassMutations()
  const navigate = useNavigate()

  if (isLoading) return <div className="p-6 text-sm text-gray-500">Loading live classes…</div>
  if (isError || !data) return <div className="p-6 text-sm text-red-600">Could not load live classes.</div>

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <div>
        <h1 className="text-2xl font-semibold text-gray-900 dark:text-white">Live Classes</h1>
        <p className="mt-1 text-sm text-gray-500 dark:text-gray-400">
          {data.role === 'teacher'
            ? 'Start a video class for a subject you teach. Only students enrolled in that subject can join, and they wait until you let them in.'
            : 'Classes your teachers are running right now.'}
        </p>
      </div>

      {!data.configured && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
          Live classes are not set up for this school yet. Your administrator needs to finish the setup first.
        </div>
      )}

      {data.role === 'student' ? (
        <>
        <section>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-500">Live now</h2>
          {data.live.length === 0 ? (
            <EmptyState text="No class is live right now. This page checks again on its own." />
          ) : (
            <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {data.live.map(session => (
                <li key={session.id} className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
                  <LiveBadge />
                  <h2 className="mt-2 font-medium text-gray-900 dark:text-white">{session.title}</h2>
                  <p className="text-sm text-gray-500 dark:text-gray-400">{session.host_name}</p>
                  <Button
                    type="button"
                    className="mt-3"
                    fullWidth
                    leftIcon={<Video className="h-4 w-4" />}
                    onClick={() => navigate(`/live-classes/${session.id}`)}
                  >
                    Join class
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-500">Replays</h2>
          {data.replays.length === 0 ? (
            <EmptyState text="When a teacher shares a class replay, it appears here." />
          ) : (
            <ul className="divide-y divide-gray-100 overflow-hidden rounded-xl border border-gray-200 bg-white dark:divide-gray-800 dark:border-gray-700 dark:bg-gray-900">
              {data.replays.map(session => (
                <li key={session.id}>
                  <Link to={`/live-classes/${session.id}/replay`} className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-gray-50 dark:hover:bg-gray-800">
                    <span className="min-w-0">
                      <span className="block truncate font-medium text-gray-900 dark:text-white">{session.title}</span>
                      <span className="text-xs text-gray-500">
                        {session.host_name} · {formatTime(session.started_at)}
                      </span>
                    </span>
                    <PlayCircle className="h-5 w-5 shrink-0 text-primary-500" />
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </section>
        </>
      ) : (
        <>
          <section>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-500">My subjects</h2>
            {data.subjects.length === 0 ? (
              <EmptyState text="You are not assigned to teach any subject this school year." />
            ) : (
              <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {data.subjects.map(subject => (
                  <li key={subject.id} className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="font-medium text-gray-900 dark:text-white">{subject.title}</h3>
                        <p className="text-sm text-gray-500 dark:text-gray-400">
                          {[subject.grade_level && `Grade ${subject.grade_level}`, subject.section].filter(Boolean).join(' · ')}
                        </p>
                      </div>
                      {subject.live_session && <LiveBadge />}
                    </div>
                    <p className="mt-2 flex items-center gap-1 text-xs text-gray-500">
                      <Users className="h-3.5 w-3.5" /> {subject.student_count} students
                    </p>
                    <Button
                      type="button"
                      className="mt-3"
                      fullWidth
                      disabled={!data.configured}
                      loading={start.isPending && start.variables === subject.id}
                      leftIcon={<Video className="h-4 w-4" />}
                      onClick={async () => {
                        const session = subject.live_session ?? (await start.mutateAsync(subject.id))
                        navigate(`/live-classes/${session.id}`)
                      }}
                    >
                      {subject.live_session ? 'Rejoin class' : 'Start class'}
                    </Button>
                    <Link
                      to={`/live-classes/subjects/${subject.id}/decks`}
                      className="mt-2 flex items-center justify-center gap-1 text-xs text-primary-600 hover:underline"
                    >
                      <Presentation className="h-3.5 w-3.5" /> Slide decks
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section>
            <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-gray-500">Recent classes</h2>
            {data.recent.length === 0 ? (
              <EmptyState text="Classes you finish appear here with their attendance." />
            ) : (
              <div className="overflow-hidden rounded-xl border border-gray-200 dark:border-gray-700">
                <table className="min-w-full divide-y divide-gray-200 text-sm dark:divide-gray-700">
                  <thead className="bg-gray-50 dark:bg-gray-800">
                    <tr>
                      <th className="px-4 py-2 text-left font-medium text-gray-600 dark:text-gray-300">Class</th>
                      <th className="px-4 py-2 text-left font-medium text-gray-600 dark:text-gray-300">Started</th>
                      <th className="px-4 py-2 text-left font-medium text-gray-600 dark:text-gray-300">Attended</th>
                      <th className="px-4 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100 bg-white dark:divide-gray-800 dark:bg-gray-900">
                    {data.recent.map((session: LiveClassSession) => (
                      <tr key={session.id}>
                        <td className="px-4 py-2 text-gray-900 dark:text-white">{session.title}</td>
                        <td className="px-4 py-2 text-gray-500">{formatTime(session.started_at)}</td>
                        <td className="px-4 py-2 text-gray-500">
                          {session.attendance_missing ? 'Not recorded' : session.attendance_count ?? 0}
                        </td>
                        <td className="space-x-3 whitespace-nowrap px-4 py-2 text-right">
                          <Link className="text-primary-600 hover:underline" to={`/live-classes/${session.id}/attendance`}>
                            Attendance
                          </Link>
                          <Link className="text-primary-600 hover:underline" to={`/live-classes/${session.id}/replay`}>
                            {session.replay_published ? 'Replay (shared)' : 'Summary & replay'}
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}

const LiveBadge: React.FC = () => (
  <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700 dark:bg-red-900/30 dark:text-red-300">
    <Radio className="h-3 w-3" /> Live
  </span>
)

const EmptyState: React.FC<{ text: string }> = ({ text }) => (
  <div className="rounded-xl border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500 dark:border-gray-700">
    {text}
  </div>
)

export default LiveClasses
