import React, { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import clsx from 'clsx'
import { toast } from 'react-hot-toast'
import { isAxiosError } from 'axios'
import { ChevronLeft, ChevronRight, ListChecks, Mic, MessageCircleQuestion, Sparkles, X } from 'lucide-react'
import { useLiveDecks } from '../../hooks/useLiveClasses'
import { liveDeckService, type QuestionGroup } from '../../services/liveClassService'
import type { LiveRoom, RoomPoll } from './useLiveRoom'
import { SlideView } from './LiveReplay'

const errorText = (e: unknown, fallback: string) =>
  (isAxiosError<{ message?: string }>(e) && e.response?.data?.message) || fallback

// ─── Presenting ──────────────────────────────────────────────────────────────

/** Teacher: pick a deck of this subject and present it. */
export const PresentPanel: React.FC<{ room: LiveRoom }> = ({ room }) => {
  const subjectId = room.session?.subject_id
  const { data, isLoading } = useLiveDecks(subjectId)
  const [loading, setLoading] = useState<string | null>(null)

  const present = async (deckId: string) => {
    setLoading(deckId)
    try {
      const deck = await liveDeckService.show(deckId)
      room.present({ id: deck.id, title: deck.title, slides: deck.slides ?? [] })
    } catch (e) {
      toast.error(errorText(e, 'Could not open that deck.'))
    } finally {
      setLoading(null)
    }
  }

  return (
    <div className="flex-1 overflow-y-auto p-3">
      <h2 className="mb-2 text-sm font-semibold">Present a deck</h2>
      {room.presentation && (
        <div className="mb-3 rounded-md bg-gray-800 p-2 text-xs">
          Presenting <span className="font-medium">{room.presentation.title}</span>
          <button type="button" onClick={room.stopPresenting} className="ml-2 text-red-300 hover:underline">
            Stop
          </button>
        </div>
      )}
      {isLoading && <p className="text-xs text-gray-500">Loading decks…</p>}
      {data?.decks.length === 0 && <p className="text-xs text-gray-500">This subject has no decks yet.</p>}
      <ul className="space-y-1">
        {data?.decks.map(d => (
          <li key={d.id} className="flex items-center justify-between gap-2 rounded px-2 py-1.5 text-sm hover:bg-gray-800">
            <span className="min-w-0 truncate">
              {d.title} <span className="text-xs text-gray-500">· {d.slide_count}</span>
            </span>
            <button
              type="button"
              disabled={loading !== null}
              onClick={() => present(d.id)}
              className="shrink-0 rounded bg-primary-600 px-2 py-1 text-xs hover:bg-primary-500 disabled:opacity-50"
            >
              {loading === d.id ? '…' : room.presentation?.deckId === d.id ? 'Restart' : 'Present'}
            </button>
          </li>
        ))}
      </ul>
      {subjectId && (
        <Link to={`/live-classes/subjects/${subjectId}/decks`} target="_blank" className="mt-3 block text-xs text-primary-300 hover:underline">
          Make or edit decks (opens a new tab)
        </Link>
      )}
    </div>
  )
}

/** The slide on the stage. The teacher gets the controls and their notes. */
export const PresentationStage: React.FC<{ room: LiveRoom }> = ({ room }) => {
  const p = room.presentation
  useEffect(() => {
    if (!room.isHost || !p) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea')) return
      if (e.key === 'ArrowRight' || e.key === 'PageDown') room.goToSlide(Math.min(p.slides.length - 1, p.index + 1))
      if (e.key === 'ArrowLeft' || e.key === 'PageUp') room.goToSlide(Math.max(0, p.index - 1))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [room, p])

  if (!p) return null
  const slide = p.slides[p.index]
  if (!slide) return null

  return (
    <div className="flex h-full min-h-0 flex-col gap-2">
      <div className="min-h-0 flex-1">
        <SlideView slide={slide} index={p.index} total={p.slides.length} dark />
      </div>
      {room.isHost && (
        <div className="flex items-start gap-3 rounded-lg bg-gray-900 p-2 text-sm">
          <div className="flex shrink-0 items-center gap-1">
            <button type="button" disabled={p.index === 0} onClick={() => room.goToSlide(p.index - 1)} className="rounded p-1 hover:bg-gray-700 disabled:opacity-30">
              <ChevronLeft className="h-5 w-5" />
            </button>
            <button
              type="button"
              disabled={p.index >= p.slides.length - 1}
              onClick={() => room.goToSlide(p.index + 1)}
              className="rounded p-1 hover:bg-gray-700 disabled:opacity-30"
            >
              <ChevronRight className="h-5 w-5" />
            </button>
          </div>
          <p className="max-h-20 flex-1 overflow-y-auto text-xs text-gray-300">
            <span className="font-semibold text-gray-400">Notes (only you): </span>
            {slide.notes || '—'}
          </p>
        </div>
      )}
    </div>
  )
}

// ─── Tala ────────────────────────────────────────────────────────────────────

interface Draft {
  question: string
  choices: string[]
  correct: number | null
  explanation?: string
}

/** Teacher: transcript, grouped questions, quick checks, and the live poll. */
export const TalaPanel: React.FC<{ room: LiveRoom; sessionId: string }> = ({ room, sessionId }) => {
  const [groups, setGroups] = useState<QuestionGroup[] | null>(null)
  const [grouping, setGrouping] = useState(false)
  const [drafting, setDrafting] = useState(false)
  const [focus, setFocus] = useState('')
  const [draft, setDraft] = useState<Draft | null>(null)
  const transcriptRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    transcriptRef.current?.scrollTo({ top: transcriptRef.current.scrollHeight })
  }, [room.transcript.length])

  const groupQuestions = async () => {
    setGrouping(true)
    try {
      setGroups((await liveDeckService.groupQuestions(sessionId)).groups)
    } catch (e) {
      toast.error(errorText(e, 'Tala could not read the questions.'))
    } finally {
      setGrouping(false)
    }
  }

  const quickCheck = async () => {
    setDrafting(true)
    try {
      const p = room.presentation
      const slide = p ? p.slides[p.index] : null
      const check = await liveDeckService.quickCheck(sessionId, {
        focus: focus.trim() || undefined,
        slide: slide ? { title: slide.title, bullets: slide.bullets } : null,
      })
      setDraft(check)
    } catch (e) {
      toast.error(errorText(e, 'Tala could not write a check.'))
    } finally {
      setDrafting(false)
    }
  }

  const livePoll = room.poll

  return (
    <div className="flex-1 space-y-4 overflow-y-auto p-3 text-sm">
      {/* Live poll results */}
      {livePoll && (
        <section className="rounded-md border border-gray-700 p-2">
          <div className="mb-1 flex items-center justify-between">
            <h3 className="text-xs font-semibold uppercase text-gray-400">{livePoll.open ? 'Live check' : 'Check closed'}</h3>
            {livePoll.open ? (
              <button type="button" onClick={room.endPoll} className="text-xs text-amber-300 hover:underline">
                Close and show answer
              </button>
            ) : (
              <button type="button" onClick={room.dismissPoll} className="text-xs text-gray-400 hover:underline">
                Dismiss
              </button>
            )}
          </div>
          <PollBars poll={livePoll} />
        </section>
      )}

      {/* Quick check */}
      <section>
        <h3 className="mb-1 flex items-center gap-1 text-xs font-semibold uppercase text-gray-400">
          <ListChecks className="h-3.5 w-3.5" /> Quick check
        </h3>
        {draft ? (
          <DraftEditor
            draft={draft}
            onChange={setDraft}
            onCancel={() => setDraft(null)}
            onSend={() => {
              room.startPoll({ question: draft.question, choices: draft.choices.filter(c => c.trim()), correct: draft.correct })
              setDraft(null)
            }}
            disabled={Boolean(livePoll?.open)}
          />
        ) : (
          <div className="space-y-2">
            <input
              value={focus}
              onChange={e => setFocus(e.target.value)}
              placeholder="Optional: what should it check?"
              className="w-full rounded border border-gray-700 bg-gray-800 px-2 py-1.5 text-xs"
            />
            <div className="flex gap-2">
              <button
                type="button"
                onClick={quickCheck}
                disabled={drafting}
                className="flex items-center gap-1 rounded bg-primary-600 px-2 py-1 text-xs hover:bg-primary-500 disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" /> {drafting ? 'Tala is writing…' : 'Draft with Tala'}
              </button>
              <button
                type="button"
                onClick={() => setDraft({ question: '', choices: ['', '', '', ''], correct: 0 })}
                className="rounded border border-gray-600 px-2 py-1 text-xs hover:bg-gray-800"
              >
                Write my own
              </button>
            </div>
          </div>
        )}
      </section>

      {/* Questions */}
      <section>
        <h3 className="mb-1 flex items-center gap-1 text-xs font-semibold uppercase text-gray-400">
          <MessageCircleQuestion className="h-3.5 w-3.5" /> Student questions
        </h3>
        <button
          type="button"
          onClick={groupQuestions}
          disabled={grouping}
          className="flex items-center gap-1 rounded border border-gray-600 px-2 py-1 text-xs hover:bg-gray-800 disabled:opacity-50"
        >
          <Sparkles className="h-3.5 w-3.5" /> {grouping ? 'Reading the chat…' : 'Group questions from chat'}
        </button>
        {groups && groups.length === 0 && <p className="mt-2 text-xs text-gray-500">No questions in the chat yet.</p>}
        {groups?.map((g, i) => (
          <div key={i} className="mt-2 rounded bg-gray-800 p-2">
            <p className="font-medium">
              {g.theme} <span className="text-xs text-gray-400">×{g.count}</span>
            </p>
            {g.examples.map((ex, j) => (
              <p key={j} className="text-xs italic text-gray-400">“{ex}”</p>
            ))}
            {g.suggested_answer && <p className="mt-1 text-xs text-gray-300">Suggested: {g.suggested_answer}</p>}
          </div>
        ))}
      </section>

      {/* Transcript */}
      <section>
        <div className="mb-1 flex items-center justify-between">
          <h3 className="flex items-center gap-1 text-xs font-semibold uppercase text-gray-400">
            <Mic className="h-3.5 w-3.5" /> My transcript
          </h3>
          {room.transcriptionAvailable && (
            <label className="flex items-center gap-1 text-xs text-gray-400">
              <input type="checkbox" checked={room.transcribing} onChange={e => room.setTranscribing(e.target.checked)} />
              On
            </label>
          )}
        </div>
        {!room.transcriptionAvailable ? (
          <p className="text-xs text-gray-500">Transcription is not set up for this school.</p>
        ) : (
          <>
            <p className="mb-1 text-[11px] text-gray-500">
              Only your microphone is transcribed, never students. Tala uses it for quick checks and the class summary.
              {room.transcribing && !room.local.micOn && ' Unmute to transcribe.'}
            </p>
            <div ref={transcriptRef} className="max-h-48 space-y-1 overflow-y-auto rounded bg-gray-950 p-2 text-xs text-gray-300">
              {room.transcript.length === 0 ? <p className="text-gray-600">Nothing yet.</p> : room.transcript.map(l => <p key={l.id}>{l.text}</p>)}
            </div>
          </>
        )}
      </section>
    </div>
  )
}

const DraftEditor: React.FC<{
  draft: Draft
  onChange: (d: Draft) => void
  onCancel: () => void
  onSend: () => void
  disabled: boolean
}> = ({ draft, onChange, onCancel, onSend, disabled }) => {
  const valid = draft.question.trim() && draft.choices.filter(c => c.trim()).length >= 2
  return (
    <div className="space-y-2 rounded-md border border-gray-700 p-2">
      <textarea
        value={draft.question}
        onChange={e => onChange({ ...draft, question: e.target.value })}
        placeholder="Question"
        rows={2}
        className="w-full rounded border border-gray-700 bg-gray-800 px-2 py-1 text-xs"
      />
      {draft.choices.map((c, i) => (
        <label key={i} className="flex items-center gap-2">
          <input
            type="radio"
            name="correct"
            checked={draft.correct === i}
            onChange={() => onChange({ ...draft, correct: i })}
            title="Correct answer"
          />
          <input
            value={c}
            onChange={e => onChange({ ...draft, choices: draft.choices.map((x, j) => (j === i ? e.target.value : x)) })}
            placeholder={`Choice ${String.fromCharCode(65 + i)}`}
            className="flex-1 rounded border border-gray-700 bg-gray-800 px-2 py-1 text-xs"
          />
        </label>
      ))}
      {draft.explanation && <p className="text-[11px] text-gray-400">Why: {draft.explanation}</p>}
      <p className="text-[11px] text-gray-500">Check it over — Tala can be wrong. The dot marks the correct answer.</p>
      <div className="flex gap-2">
        <button type="button" disabled={!valid || disabled} onClick={onSend} className="rounded bg-primary-600 px-2 py-1 text-xs hover:bg-primary-500 disabled:opacity-50">
          {disabled ? 'Close the current check first' : 'Ask the class'}
        </button>
        <button type="button" onClick={onCancel} className="rounded px-2 py-1 text-xs text-gray-400 hover:bg-gray-800">
          Discard
        </button>
      </div>
    </div>
  )
}

const PollBars: React.FC<{ poll: RoomPoll }> = ({ poll }) => {
  const counts = poll.results?.counts ?? poll.choices.map(() => 0)
  const total = Math.max(1, poll.results?.answered ?? 0)
  return (
    <div className="space-y-1">
      <p className="text-sm">{poll.question}</p>
      {poll.choices.map((c, i) => (
        <div key={i} className="text-xs">
          <div className="flex justify-between">
            <span className={clsx(poll.correct === i && 'font-semibold text-green-300')}>
              {String.fromCharCode(65 + i)}. {c}
            </span>
            <span className="text-gray-400">{counts[i] ?? 0}</span>
          </div>
          <div className="h-1.5 rounded bg-gray-800">
            <div
              className={clsx('h-1.5 rounded', poll.correct === i ? 'bg-green-500' : 'bg-primary-500')}
              style={{ width: `${((counts[i] ?? 0) / total) * 100}%` }}
            />
          </div>
        </div>
      ))}
      {poll.results && (
        <p className="text-[11px] text-gray-500">
          {poll.results.answered} of {poll.results.students} students answered
        </p>
      )}
    </div>
  )
}

/** Student: the live check, answered in place. */
export const StudentPollCard: React.FC<{ room: LiveRoom }> = ({ room }) => {
  const poll = room.poll
  if (!poll) return null

  return (
    <div className="absolute inset-x-2 bottom-2 z-10 mx-auto max-w-md rounded-xl bg-white p-4 text-gray-900 shadow-2xl sm:inset-x-auto sm:right-4">
      <div className="mb-2 flex items-start justify-between gap-2">
        <p className="text-xs font-semibold uppercase text-primary-600">{poll.open ? 'Quick check' : 'Answer'}</p>
        {!poll.open && (
          <button type="button" aria-label="Close" onClick={room.dismissPoll} className="text-gray-400 hover:text-gray-600">
            <X className="h-4 w-4" />
          </button>
        )}
      </div>
      <p className="mb-3 font-medium">{poll.question}</p>
      <div className="space-y-2">
        {poll.choices.map((c, i) => {
          const picked = poll.mine === i
          const correct = !poll.open && poll.correct === i
          const wrong = !poll.open && picked && poll.correct !== i
          return (
            <button
              key={i}
              type="button"
              disabled={!poll.open}
              onClick={() => room.answerPoll(poll.id, i)}
              className={clsx(
                'w-full rounded-lg border px-3 py-2 text-left text-sm',
                correct ? 'border-green-500 bg-green-50' : wrong ? 'border-red-400 bg-red-50' : picked ? 'border-primary-500 bg-primary-50' : 'border-gray-200 hover:bg-gray-50',
              )}
            >
              {String.fromCharCode(65 + i)}. {c}
            </button>
          )
        })}
      </div>
      {poll.open && poll.mine !== null && poll.mine !== undefined && (
        <p className="mt-2 text-xs text-gray-500">Answer sent. You can change it until the teacher closes the check.</p>
      )}
    </div>
  )
}
