import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { isAxiosError } from 'axios'
import { toast } from 'react-hot-toast'
import { liveClassService, liveDeckService, type DeckSlide } from '../services/liveClassService'

const OVERVIEW_KEY = ['live-classes', 'overview']

/**
 * The live-classes landing screen. Refreshes every 20 seconds so a student
 * sees a class appear when the teacher starts it, without a socket of its own.
 */
export function useLiveClassOverview() {
  return useQuery({
    queryKey: OVERVIEW_KEY,
    queryFn: () => liveClassService.overview(),
    refetchInterval: 20_000,
  })
}

export function useLiveClassAttendance(sessionId: string | undefined) {
  return useQuery({
    queryKey: ['live-classes', 'attendance', sessionId],
    queryFn: () => liveClassService.attendance(sessionId as string),
    enabled: Boolean(sessionId),
  })
}

export function useLiveClassMutations() {
  const queryClient = useQueryClient()

  const start = useMutation({
    mutationFn: (subjectId: string) => liveClassService.start(subjectId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: OVERVIEW_KEY }),
    onError: (error) => toast.error(apiMessage(error, 'Could not start the class.')),
  })

  const end = useMutation({
    mutationFn: (sessionId: string) => liveClassService.end(sessionId),
    onSuccess: session => {
      queryClient.invalidateQueries({ queryKey: OVERVIEW_KEY })
      if (session.attendance_missing) {
        toast.error('Class ended, but its attendance could not be read from the room.')
      } else {
        toast.success('Class ended. Attendance saved.')
      }
    },
    onError: (error) => toast.error(apiMessage(error, 'Could not end the class.')),
  })

  return { start, end }
}

function apiMessage(error: unknown, fallback: string): string {
  return (isAxiosError<{ message?: string }>(error) && error.response?.data?.message) || fallback
}

// ─── Decks and replays ───────────────────────────────────────────────────────

const decksKey = (subjectId: string) => ['live-decks', 'subject', subjectId]
const deckKey = (deckId: string) => ['live-decks', 'deck', deckId]
const replayKey = (sessionId: string) => ['live-classes', 'replay', sessionId]

export function useLiveDecks(subjectId: string | undefined) {
  return useQuery({
    queryKey: decksKey(subjectId ?? 'none'),
    queryFn: () => liveDeckService.list(subjectId as string),
    enabled: Boolean(subjectId),
  })
}

export function useLiveDeck(deckId: string | undefined) {
  return useQuery({
    queryKey: deckKey(deckId ?? 'none'),
    queryFn: () => liveDeckService.show(deckId as string),
    enabled: Boolean(deckId),
  })
}

export function useLiveDeckMutations(subjectId?: string) {
  const queryClient = useQueryClient()
  const refreshList = () => subjectId && queryClient.invalidateQueries({ queryKey: decksKey(subjectId) })

  const generate = useMutation({
    mutationFn: (payload: { topic_id?: string | null; instructions?: string; slide_count?: number }) =>
      liveDeckService.generate(subjectId as string, payload),
    onSuccess: () => {
      refreshList()
      toast.success('Tala wrote your deck. Check it before you present.')
    },
    onError: error => toast.error(apiMessage(error, 'Tala could not write the deck.')),
  })

  const create = useMutation({
    mutationFn: (payload: { title: string; slides?: DeckSlide[]; topic_id?: string | null }) =>
      liveDeckService.create(subjectId as string, payload),
    onSuccess: () => refreshList(),
    onError: error => toast.error(apiMessage(error, 'Could not create the deck.')),
  })

  const update = useMutation({
    mutationFn: ({ deckId, ...payload }: { deckId: string; title?: string; slides?: DeckSlide[] }) =>
      liveDeckService.update(deckId, payload),
    onSuccess: deck => {
      queryClient.setQueryData(deckKey(deck.id), deck)
      queryClient.invalidateQueries({ queryKey: decksKey(deck.subject_id) })
      toast.success('Deck saved.')
    },
    onError: error => toast.error(apiMessage(error, 'Could not save the deck.')),
  })

  const destroy = useMutation({
    mutationFn: (deckId: string) => liveDeckService.destroy(deckId),
    onSuccess: () => {
      refreshList()
      toast.success('Deck deleted.')
    },
    onError: error => toast.error(apiMessage(error, 'Could not delete the deck.')),
  })

  return { generate, create, update, destroy }
}

export function useLiveReplay(sessionId: string | undefined) {
  return useQuery({
    queryKey: replayKey(sessionId ?? 'none'),
    queryFn: () => liveDeckService.replay(sessionId as string),
    enabled: Boolean(sessionId),
  })
}

export function useLiveReplayMutations(sessionId: string) {
  const queryClient = useQueryClient()

  const summarize = useMutation({
    mutationFn: () => liveDeckService.summarize(sessionId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: replayKey(sessionId) })
      toast.success('Tala wrote the summary. Read it over before you share it.')
    },
    onError: error => toast.error(apiMessage(error, 'Tala could not write the summary.')),
  })

  const update = useMutation({
    mutationFn: (payload: { deck_id?: string | null; summary?: string | null; published?: boolean }) =>
      liveDeckService.updateReplay(sessionId, payload),
    onSuccess: replay => {
      queryClient.setQueryData(replayKey(sessionId), replay)
      queryClient.invalidateQueries({ queryKey: OVERVIEW_KEY })
    },
    onError: error => toast.error(apiMessage(error, 'Could not save the replay.')),
  })

  return { summarize, update }
}
