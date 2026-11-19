import React, { useEffect, useRef, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { ArrowLeft, ChevronLeft, ChevronRight, Pause, Play, Sparkles } from 'lucide-react'
import { Button } from '../../components/button'
import { Select } from '../../components/select'
import { useLiveDecks, useLiveReplay, useLiveReplayMutations } from '../../hooks/useLiveClasses'
import type { DeckSlide } from '../../services/liveClassService'

/**
 * A class after it ends.
 *
 * The teacher writes (or has Tala write) the summary, picks which deck to
 * attach, and opens the replay to the class. Students on the roster then see
 * the summary and can play the deck with its narration — the catch-up for
 * anyone who missed the class.
 */
const LiveReplay: React.FC = () => {
  const { id = '' } = useParams<{ id: string }>()
  const { data, isLoading, isError } = useLiveReplay(id)

  if (isLoading) return <div className="p-6 text-sm text-gray-500">Loading…</div>
  if (isError || !data) return <div className="p-6 text-sm text-red-600">This replay is not available.</div>

  return (
    <div className="space-y-6 p-4 sm:p-6">
      <Link to="/live-classes" className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700">
        <ArrowLeft className="h-4 w-4" /> Live classes
      </Link>
      <div>
        <h1 className="text-2xl font-semibold text-gray-900 dark:text-white">{data.session.title}</h1>
        <p className="text-sm text-gray-500">
          {data.session.host_name}
          {data.session.started_at && ` · ${new Date(data.session.started_at).toLocaleString('en-PH')}`}
        </p>
      </div>

      {data.my_role === 'host' && <HostControls sessionId={id} />}

      <section className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
        <h2 className="mb-2 font-medium text-gray-900 dark:text-white">Summary</h2>
        {data.summary ? (
          <div className="whitespace-pre-wrap text-sm leading-relaxed text-gray-700 dark:text-gray-300">{data.summary}</div>
        ) : (
          <p className="text-sm text-gray-500">No summary yet.</p>
        )}
      </section>

      {data.deck?.slides?.length ? <DeckPlayer slides={data.deck.slides} title={data.deck.title} /> : null}
    </div>
  )
}

const HostControls: React.FC<{ sessionId: string }> = ({ sessionId }) => {
  const { data } = useLiveReplay(sessionId)
  const subjectId = data?.session.subject_id
  const deckList = useLiveDecks(subjectId)
  const { summarize, update } = useLiveReplayMutations(sessionId)
  const [summary, setSummary] = useState('')

  useEffect(() => setSummary(data?.summary ?? ''), [data?.summary])

  if (!data) return null
  const ended = data.session.status === 'ended'

  return (
    <section className="space-y-4 rounded-xl border border-primary-200 bg-primary-50/40 p-4 dark:border-primary-900 dark:bg-primary-950/20">
      <h2 className="font-medium text-gray-900 dark:text-white">Share with the class</h2>

      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="text-sm text-gray-600 dark:text-gray-300">Summary</span>
          <Button
            type="button"
            size="sm"
            variant="outline"
            leftIcon={<Sparkles className="h-4 w-4" />}
            loading={summarize.isPending}
            onClick={() => summarize.mutate()}
          >
            {data.summary ? 'Rewrite with Tala' : 'Write with Tala'}
          </Button>
        </div>
        <textarea
          value={summary}
          onChange={e => setSummary(e.target.value)}
          rows={8}
          placeholder={
            data.transcript_lines
              ? 'Tala can write this from what you said in class.'
              : 'No transcript was kept for this class. Tala can still summarise from the deck, or write it yourself.'
          }
          className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm dark:border-gray-600 dark:bg-gray-900 dark:text-white"
        />
        <Button
          type="button"
          size="sm"
          className="mt-2"
          disabled={summary === (data.summary ?? '')}
          loading={update.isPending}
          onClick={() => update.mutate({ summary })}
        >
          Save summary
        </Button>
      </div>

      {subjectId && (
        <label className="block text-sm">
          <span className="mb-1 block text-gray-600 dark:text-gray-300">Deck to include</span>
          <Select
            value={data.deck?.id ?? ''}
            onChange={e => update.mutate({ deck_id: e.target.value || null })}
            options={[
              { value: '', label: 'No deck' },
              ...(deckList.data?.decks ?? []).map(d => ({
                value: d.id,
                label: `${d.title} (${d.slide_count} slides${d.narrated_count ? `, ${d.narrated_count} narrated` : ''})`,
              })),
            ]}
          />
        </label>
      )}

      <div className="flex items-center gap-3">
        <Button
          type="button"
          color={data.published ? 'secondary' : 'primary'}
          disabled={!ended}
          loading={update.isPending}
          onClick={() => update.mutate({ published: !data.published })}
        >
          {data.published ? 'Hide replay from students' : 'Share replay with students'}
        </Button>
        <span className="text-xs text-gray-500">
          {!ended ? 'End the class first.' : data.published ? 'Students in this subject can open it.' : 'Only you can see this.'}
        </span>
      </div>
    </section>
  )
}

/** Plays the deck with its narration, advancing when each slide's audio ends. */
const DeckPlayer: React.FC<{ slides: DeckSlide[]; title: string }> = ({ slides, title }) => {
  const [index, setIndex] = useState(0)
  const [playing, setPlaying] = useState(false)
  const audioRef = useRef<HTMLAudioElement>(null)
  const slide = slides[index]

  useEffect(() => {
    const audio = audioRef.current
    if (!audio) return
    if (playing && slide.audio_url) void audio.play().catch(() => setPlaying(false))
    else audio.pause()
  }, [index, playing, slide.audio_url])

  const next = () => setIndex(i => Math.min(slides.length - 1, i + 1))

  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
      <h2 className="mb-3 font-medium text-gray-900 dark:text-white">{title}</h2>
      <SlideView slide={slide} index={index} total={slides.length} />
      <audio
        ref={audioRef}
        src={slide.audio_url ?? undefined}
        onEnded={() => (index < slides.length - 1 ? next() : setPlaying(false))}
      />
      <div className="mt-3 flex items-center justify-center gap-3">
        <button type="button" disabled={index === 0} onClick={() => setIndex(i => i - 1)} className="rounded-full p-2 hover:bg-gray-100 disabled:opacity-30 dark:hover:bg-gray-700">
          <ChevronLeft className="h-5 w-5" />
        </button>
        {slides.some(s => s.audio_url) && (
          <button
            type="button"
            onClick={() => setPlaying(p => !p)}
            className="flex items-center gap-1 rounded-full bg-primary-600 px-4 py-2 text-sm text-white hover:bg-primary-500"
          >
            {playing ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />} {playing ? 'Pause' : 'Play narration'}
          </button>
        )}
        <button type="button" disabled={index >= slides.length - 1} onClick={next} className="rounded-full p-2 hover:bg-gray-100 disabled:opacity-30 dark:hover:bg-gray-700">
          <ChevronRight className="h-5 w-5" />
        </button>
      </div>
    </section>
  )
}

export const SlideView: React.FC<{ slide: DeckSlide; index: number; total: number; dark?: boolean }> = ({ slide, index, total, dark }) => (
  <div
    className={
      dark
        ? 'flex h-full flex-col justify-center rounded-lg bg-white p-6 text-gray-900 sm:p-10'
        : 'flex aspect-video flex-col justify-center rounded-lg border border-gray-200 bg-gradient-to-br from-white to-gray-50 p-6 sm:p-10 dark:border-gray-700 dark:from-gray-900 dark:to-gray-800'
    }
  >
    <h3 className="mb-4 text-xl font-bold sm:text-3xl">{slide.title}</h3>
    <ul className="list-disc space-y-2 pl-6 text-base sm:text-xl">
      {slide.bullets.map((b, i) => (
        <li key={i}>{b}</li>
      ))}
    </ul>
    <span className="mt-auto pt-4 text-right text-xs text-gray-400">
      {index + 1} / {total}
    </span>
  </div>
)

export default LiveReplay
