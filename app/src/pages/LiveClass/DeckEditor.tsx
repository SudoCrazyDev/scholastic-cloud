import React, { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { toast } from 'react-hot-toast'
import { ArrowDown, ArrowLeft, ArrowUp, Plus, Trash2, Volume2 } from 'lucide-react'
import { Button } from '../../components/button'
import { useLiveDeck, useLiveDeckMutations } from '../../hooks/useLiveClasses'
import { liveDeckService, type DeckSlide } from '../../services/liveClassService'

/**
 * Edit a deck slide by slide, and narrate it for the replay.
 *
 * Narration reads each slide's speaker notes aloud (Workers AI, English). It
 * is made one slide at a time from here, so a long deck never becomes one
 * request long enough for the server to cut off. Changing a slide's notes
 * drops its narration — the audio would no longer match.
 */
const DeckEditor: React.FC = () => {
  const { deckId = '' } = useParams<{ deckId: string }>()
  const queryClient = useQueryClient()
  const { data: deck, isLoading, isError } = useLiveDeck(deckId)
  const { update } = useLiveDeckMutations(deck?.subject_id)

  const [title, setTitle] = useState('')
  const [slides, setSlides] = useState<DeckSlide[]>([])
  const [dirty, setDirty] = useState(false)
  const [narrating, setNarrating] = useState<{ done: number; total: number } | null>(null)

  useEffect(() => {
    if (!deck) return
    setTitle(deck.title)
    setSlides(deck.slides ?? [])
    setDirty(false)
  }, [deck])

  if (isLoading) return <div className="p-6 text-sm text-gray-500">Loading deck…</div>
  if (isError || !deck) return <div className="p-6 text-sm text-red-600">Could not load this deck.</div>

  const edit = (i: number, patch: Partial<DeckSlide>) => {
    setSlides(prev => prev.map((s, j) => (j === i ? { ...s, ...patch } : s)))
    setDirty(true)
  }
  const move = (i: number, by: number) => {
    setSlides(prev => {
      const next = [...prev]
      const [s] = next.splice(i, 1)
      next.splice(i + by, 0, s)
      return next
    })
    setDirty(true)
  }

  const save = () => update.mutateAsync({ deckId, title, slides })

  const narrateAll = async () => {
    if (dirty) await save()
    const fresh = await liveDeckService.show(deckId)
    const todo = (fresh.slides ?? []).map((s, i) => ({ s, i })).filter(({ s }) => !s.audio_url)
    setNarrating({ done: 0, total: todo.length })
    let failed = 0
    for (const [n, { i }] of todo.entries()) {
      try {
        await liveDeckService.narrate(deckId, i)
      } catch {
        failed++
      }
      setNarrating({ done: n + 1, total: todo.length })
    }
    setNarrating(null)
    await queryClient.invalidateQueries({ queryKey: ['live-decks'] })
    if (failed) toast.error(`${failed} slide(s) could not be narrated. Try again.`)
    else toast.success('Every slide is narrated.')
  }

  return (
    <div className="space-y-5 p-4 sm:p-6">
      <Link to={`/live-classes/subjects/${deck.subject_id}/decks`} className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700">
        <ArrowLeft className="h-4 w-4" /> Decks
      </Link>

      <div className="flex flex-wrap items-center gap-3">
        <input
          value={title}
          onChange={e => {
            setTitle(e.target.value)
            setDirty(true)
          }}
          maxLength={200}
          className="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-2 text-lg font-semibold dark:border-gray-600 dark:bg-gray-900 dark:text-white"
        />
        <Button type="button" onClick={save} loading={update.isPending} disabled={!dirty}>
          Save
        </Button>
        <Button type="button" variant="outline" onClick={narrateAll} loading={Boolean(narrating)} leftIcon={<Volume2 className="h-4 w-4" />}>
          {narrating ? `Narrating ${narrating.done}/${narrating.total}…` : 'Narrate for replay'}
        </Button>
      </div>
      <p className="text-xs text-gray-500">
        Narration reads the speaker notes in English. Read every slide over before you present — Tala can be wrong.
      </p>

      <ol className="space-y-4">
        {slides.map((slide, i) => (
          <li key={i} className="rounded-xl border border-gray-200 bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
            <div className="mb-2 flex items-center justify-between">
              <span className="text-xs font-semibold text-gray-500">Slide {i + 1}</span>
              <span className="flex gap-1">
                <IconBtn title="Move up" disabled={i === 0} onClick={() => move(i, -1)}>
                  <ArrowUp className="h-4 w-4" />
                </IconBtn>
                <IconBtn title="Move down" disabled={i === slides.length - 1} onClick={() => move(i, 1)}>
                  <ArrowDown className="h-4 w-4" />
                </IconBtn>
                <IconBtn
                  title="Delete slide"
                  disabled={slides.length === 1}
                  onClick={() => {
                    setSlides(prev => prev.filter((_, j) => j !== i))
                    setDirty(true)
                  }}
                >
                  <Trash2 className="h-4 w-4" />
                </IconBtn>
              </span>
            </div>
            <input
              value={slide.title}
              onChange={e => edit(i, { title: e.target.value })}
              placeholder="Slide title"
              maxLength={200}
              className="mb-2 w-full rounded-md border border-gray-300 px-3 py-1.5 font-medium dark:border-gray-600 dark:bg-gray-900 dark:text-white"
            />
            <div className="grid gap-3 md:grid-cols-2">
              <label className="text-xs text-gray-500">
                Bullets, one per line
                <textarea
                  value={slide.bullets.join('\n')}
                  onChange={e => edit(i, { bullets: e.target.value.split('\n') })}
                  rows={5}
                  className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 dark:border-gray-600 dark:bg-gray-900 dark:text-white"
                />
              </label>
              <label className="text-xs text-gray-500">
                Speaker notes (only you see these; narration reads them)
                <textarea
                  value={slide.notes ?? ''}
                  onChange={e => edit(i, { notes: e.target.value, audio_url: null })}
                  rows={5}
                  maxLength={4000}
                  className="mt-1 w-full rounded-md border border-gray-300 px-3 py-2 text-sm text-gray-900 dark:border-gray-600 dark:bg-gray-900 dark:text-white"
                />
              </label>
            </div>
            {slide.audio_url && <audio controls preload="none" src={slide.audio_url} className="mt-2 h-8 w-full" />}
          </li>
        ))}
      </ol>

      <Button
        type="button"
        variant="outline"
        leftIcon={<Plus className="h-4 w-4" />}
        disabled={slides.length >= 40}
        onClick={() => {
          setSlides(prev => [...prev, { title: '', bullets: [], notes: '' }])
          setDirty(true)
        }}
      >
        Add slide
      </Button>
    </div>
  )
}

const IconBtn: React.FC<{ title: string; disabled?: boolean; onClick: () => void; children: React.ReactNode }> = ({ title, disabled, onClick, children }) => (
  <button
    type="button"
    title={title}
    aria-label={title}
    disabled={disabled}
    onClick={onClick}
    className="rounded p-1 text-gray-500 hover:bg-gray-100 disabled:opacity-30 dark:hover:bg-gray-700"
  >
    {children}
  </button>
)

export default DeckEditor
