import React, { useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { ArrowLeft, FilePlus2, Sparkles, Trash2, Volume2 } from 'lucide-react'
import { Button } from '../../components/button'
import { Select } from '../../components/select'
import { useLiveDeckMutations, useLiveDecks } from '../../hooks/useLiveClasses'

/**
 * A subject's slide decks for live classes.
 *
 * Tala can write one from a lesson already in the subject (its text, not its
 * files) or from a short brief, on the school's key. A deck is always the
 * teacher's to check and edit before it is shown to a class.
 */
const LiveDecks: React.FC = () => {
  const { subjectId = '' } = useParams<{ subjectId: string }>()
  const navigate = useNavigate()
  const { data, isLoading, isError } = useLiveDecks(subjectId)
  const { generate, create, destroy } = useLiveDeckMutations(subjectId)

  const [topicId, setTopicId] = useState('')
  const [instructions, setInstructions] = useState('')
  const [slideCount, setSlideCount] = useState('8')

  if (isLoading) return <div className="p-6 text-sm text-gray-500">Loading decks…</div>
  if (isError || !data) return <div className="p-6 text-sm text-red-600">Could not load this subject's decks.</div>

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <Link to="/live-classes" className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700">
        <ArrowLeft className="h-4 w-4" /> Live classes
      </Link>
      <div>
        <h1 className="text-2xl font-semibold text-gray-900 dark:text-white">Slide decks</h1>
        <p className="text-sm text-gray-500">Present these in a live class. Students see the slides; only you see the speaker notes.</p>
      </div>

      <section className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
        <h2 className="flex items-center gap-2 font-medium text-gray-900 dark:text-white">
          <Sparkles className="h-4 w-4 text-primary-500" /> Write a deck with Tala
        </h2>
        {!data.can_use_tala ? (
          <p className="mt-2 text-sm text-gray-500">
            You do not have Tala. Ask your administrator for Tala access, or write a deck by hand below.
          </p>
        ) : (
          <form
            className="mt-3 grid gap-3 sm:grid-cols-2"
            onSubmit={async e => {
              e.preventDefault()
              const deck = await generate.mutateAsync({
                topic_id: topicId || null,
                instructions: instructions.trim() || undefined,
                slide_count: Number(slideCount),
              })
              navigate(`/live-classes/decks/${deck.id}`)
            }}
          >
            <label className="text-sm">
              <span className="mb-1 block text-gray-600 dark:text-gray-300">From a lesson</span>
              <Select
                value={topicId}
                onChange={e => setTopicId(e.target.value)}
                options={[
                  { value: '', label: 'No lesson — use my instructions' },
                  ...data.lessons.map(l => ({ value: l.id, label: `${l.quarter ? `Q${l.quarter} · ` : ''}${l.title}` })),
                ]}
              />
            </label>
            <label className="text-sm">
              <span className="mb-1 block text-gray-600 dark:text-gray-300">Slides</span>
              <Select
                value={slideCount}
                onChange={e => setSlideCount(e.target.value)}
                options={['5', '8', '10', '12', '15', '20'].map(n => ({ value: n, label: `${n} slides` }))}
              />
            </label>
            <label className="text-sm sm:col-span-2">
              <span className="mb-1 block text-gray-600 dark:text-gray-300">Instructions (optional)</span>
              <textarea
                value={instructions}
                onChange={e => setInstructions(e.target.value)}
                rows={3}
                maxLength={2000}
                placeholder="e.g. Grade 7, focus on adding fractions with unlike denominators, include two worked examples."
                className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900"
              />
            </label>
            <div className="sm:col-span-2">
              <Button type="submit" loading={generate.isPending} disabled={!topicId && !instructions.trim()} leftIcon={<Sparkles className="h-4 w-4" />}>
                {generate.isPending ? 'Tala is writing… (up to a minute)' : 'Write deck'}
              </Button>
            </div>
          </form>
        )}
      </section>

      <section>
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-sm font-semibold uppercase tracking-wide text-gray-500">Decks</h2>
          <Button
            type="button"
            variant="outline"
            size="sm"
            leftIcon={<FilePlus2 className="h-4 w-4" />}
            loading={create.isPending}
            onClick={async () => {
              const deck = await create.mutateAsync({ title: 'Untitled deck' })
              navigate(`/live-classes/decks/${deck.id}`)
            }}
          >
            New blank deck
          </Button>
        </div>
        {data.decks.length === 0 ? (
          <div className="rounded-xl border border-dashed border-gray-300 p-6 text-center text-sm text-gray-500">No decks yet.</div>
        ) : (
          <ul className="divide-y divide-gray-100 overflow-hidden rounded-xl border border-gray-200 bg-white dark:divide-gray-800 dark:border-gray-700 dark:bg-gray-900">
            {data.decks.map(deck => (
              <li key={deck.id} className="flex items-center justify-between gap-3 px-4 py-3">
                <Link to={`/live-classes/decks/${deck.id}`} className="min-w-0">
                  <p className="truncate font-medium text-gray-900 hover:underline dark:text-white">{deck.title}</p>
                  <p className="flex items-center gap-2 text-xs text-gray-500">
                    {deck.slide_count} slides
                    {deck.narrated_count > 0 && (
                      <span className="flex items-center gap-0.5">
                        <Volume2 className="h-3 w-3" /> {deck.narrated_count} narrated
                      </span>
                    )}
                  </p>
                </Link>
                <button
                  type="button"
                  title="Delete deck"
                  className="rounded p-1.5 text-gray-400 hover:bg-red-50 hover:text-red-600"
                  onClick={() => window.confirm(`Delete "${deck.title}"? Its narration is deleted too.`) && destroy.mutate(deck.id)}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}

export default LiveDecks
