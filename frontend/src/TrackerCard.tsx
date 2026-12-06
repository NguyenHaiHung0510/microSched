import { type FormEvent, type TouchEvent, useRef, useState } from 'react'
import { MoreHorizontal, X } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/utils'
import { PrivateMarker } from '@/PrivateMarker'
import { PRIVATE_SURFACE_CLASS } from '@/private-presentation'
import { FundingSelector } from '@/FundingSelector'
import {
  amountToNumber,
  canSubmitAmount,
  decimalInput,
  digitsOnly,
  formatLastSeen,
  formatQuantity,
  formatVnd,
  quantityToNumber,
  type Tracker,
} from '@/tracker-ui'

const LONG_PRESS_MS = 500
const CLICK_SUPPRESS_MS = 400

export type TrackerCaptureDraft = { inputOpen: boolean; input: string }

type TrackerCardProps = {
  tracker: Tracker
  publicDraft?: TrackerCaptureDraft
  onPublicDraftChange?: (patch: Partial<TrackerCaptureDraft>) => void
  locked: boolean
  pending: boolean
  /** input is the digit string for money/quantity trackers; undefined = event capture. */
  onCapture: (input?: string, fundingId?:string|null) => Promise<boolean>
  onBackdate: () => void
  startWithAmount?: boolean
  onCancelCapture?: () => void
}

export function TrackerCard({
  tracker, publicDraft, onPublicDraftChange, locked, pending, onCapture, onBackdate,
  startWithAmount = false, onCancelCapture,
}: TrackerCardProps) {
  const [localInputOpen, setLocalInputOpen] = useState(startWithAmount)
  const [localInput, setLocalInput] = useState('')
  const inputOpen = publicDraft?.inputOpen ?? localInputOpen
  const input = publicDraft?.input ?? localInput
  const setInputOpen = (value: boolean) => publicDraft && onPublicDraftChange
    ? onPublicDraftChange({ inputOpen: value }) : setLocalInputOpen(value)
  const setInput = (value: string) => publicDraft && onPublicDraftChange
    ? onPublicDraftChange({ input: value }) : setLocalInput(value)
  const [funding,setFunding]=useState('none')
  const longPressTimer = useRef<number | null>(null)
  const longPressFired = useRef(false)
  const suppressClickUntil = useRef(0)

  function clearLongPress() {
    if (longPressTimer.current !== null) {
      window.clearTimeout(longPressTimer.current)
      longPressTimer.current = null
    }
  }

  function handleTouchStart() {
    longPressFired.current = false
    clearLongPress()
    longPressTimer.current = window.setTimeout(() => {
      longPressFired.current = true
      // iOS fires a synthetic click after touchend; ignoring it for a short window
      // is what keeps a long-press from ALSO running the one-tap capture (§5.3).
      suppressClickUntil.current = Date.now() + CLICK_SUPPRESS_MS
      onBackdate()
    }, LONG_PRESS_MS)
  }

  function handleTouchEnd(event: TouchEvent<HTMLButtonElement>) {
    clearLongPress()
    if (longPressFired.current) event.preventDefault()
  }

  function handleTouchMove() {
    clearLongPress()
    longPressFired.current = false
  }

  function handleClick() {
    if (Date.now() < suppressClickUntil.current) {
      suppressClickUntil.current = 0
      return
    }
    if (tracker.input_mode === 'event') {
      void onCapture()
      return
    }
    setInputOpen(true)
  }

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!canSubmitAmount(input) || locked || pending) return
    if (funding==='locked'||funding==='keep') return
    if (await onCapture(tracker.input_mode === 'money' ? digitsOnly(input) : input, funding==='none'?undefined:funding)) {
      setInput('')
      setFunding('none')
      setInputOpen(false)
    }
  }

  const needsAmount = tracker.input_mode === 'money' || tracker.input_mode === 'quantity'
  const echoAmount = canSubmitAmount(input) ? amountToNumber(input) : null
  const echoQuantity = canSubmitAmount(input) ? quantityToNumber(input) : null

  return (
    <Card
      data-tracker-id={tracker.id}
      data-testid="tracker-card"
      data-private={tracker.is_private}
      className={cn('relative min-w-0 gap-0 p-3 shadow-1 ring-0', tracker.is_private && PRIVATE_SURFACE_CLASS)}
    >
      {inputOpen && needsAmount ? (
        <form className="min-w-0 space-y-2 break-words" onSubmit={submit}>
          <label className="block space-y-1 text-sm font-semibold">
            <span>{tracker.input_mode === 'money' ? 'Số tiền' : `Số lượng (${tracker.unit ?? 'đơn vị'})`}</span>
            <Input
              data-testid="tracker-amount-input"
              data-tracker-id={tracker.id}
              className="h-10 bg-card text-base"
              inputMode="numeric"
              autoFocus
              disabled={locked || pending}
              value={input}
              onChange={(event) =>
                setInput(
                  tracker.input_mode === 'money'
                    ? digitsOnly(event.target.value)
                    : decimalInput(event.target.value),
                )
              }
            />
          </label>
          {tracker.input_mode === 'money' && echoAmount !== null ? (
            <p className="text-lg font-extrabold text-primary tabular-nums">
              = {formatVnd(echoAmount)}
            </p>
          ) : null}
          {tracker.input_mode === 'quantity' && echoQuantity !== null ? (
            <p className="text-lg font-extrabold text-primary tabular-nums">
              = {formatQuantity(echoQuantity)} {tracker.unit ?? 'đơn vị'}
            </p>
          ) : null}
          <div className="space-y-2">
            {tracker.input_mode==='money'&&tracker.direction==='out'?<FundingSelector value={funding} onChange={setFunding} disabled={locked||pending}/>:null}
            <Button
              size="lg"
              className="min-h-11"
              type="submit"
              disabled={!canSubmitAmount(input) || locked || pending || funding==='locked'||funding==='keep'}
            >
              {pending ? 'Đang ghi…' : 'Ghi'}
            </Button>
            <Button
              size="lg"
              variant="ghost"
              className="min-h-11"
              type="button"
              disabled={locked || pending}
              onClick={() => {
                setInput('')
                setInputOpen(false)
                onCancelCapture?.()
              }}
            >
              Huỷ
            </Button>
          </div>
        </form>
      ) : (
        <div className="flex min-w-0 items-start gap-2">
          <Button
            data-testid="tracker-button"
            data-tracker-id={tracker.id}
            variant="secondary"
            className="h-auto min-h-11 min-w-0 flex-1 shrink flex-col items-start gap-1 whitespace-normal px-3 py-2 text-left"
            disabled={locked}
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
            onTouchMove={handleTouchMove}
            onClick={handleClick}
          >
            <span data-testid="tracker-capture-name" className="w-full min-w-0 break-words text-sm font-bold">{tracker.name}</span>
            {tracker.is_private ? <PrivateMarker /> : null}
            <span
              data-testid="tracker-last-seen"
              data-tracker-id={tracker.id}
              className="text-xs text-muted-foreground"
            >
              {formatLastSeen(tracker.last_entry_at)}
            </span>
          </Button>
          <Button
            data-testid="tracker-backdate"
            data-tracker-id={tracker.id}
            variant="ghost"
            size="icon-lg"
            className="size-11 shrink-0"
            aria-label={`Ghi lùi giờ cho ${tracker.name}`}
            onClick={(event) => {
              event.stopPropagation()
              onBackdate()
            }}
          >
            <MoreHorizontal />
          </Button>
          {locked ? (
            <X className="pointer-events-none absolute top-1.5 left-1.5 size-3.5 text-muted-foreground" />
          ) : null}
        </div>
      )}
    </Card>
  )
}
