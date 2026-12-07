import { useRef } from 'react'
import { ArrowLeftRight } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { startCalendarDrag, type CalendarGripActions, type CalendarGripSource } from '@/calendar-drag'
import { cn } from '@/lib/utils'

export function CalendarRangeGrip({ source, title, draggable, actions }: {
  source: CalendarGripSource
  title: string
  draggable: boolean
  actions: CalendarGripActions
}) {
  const dragged = useRef(false)
  return (
    <Button type="button" variant="ghost" size="icon-xs"
      data-testid="calendar-range-grip" aria-haspopup="dialog"
      aria-label={`Chỉnh khoảng ngày · ${title}`} title="Chỉnh khoảng ngày"
      className={cn('size-6 shrink-0 rounded-sm text-muted-foreground',
        draggable && 'cursor-ew-resize')}
      draggable={draggable}
      onPointerDown={() => { dragged.current = false }}
      onDragStart={event => {
        if (!actions.start(source)) {
          event.preventDefault()
          return
        }
        dragged.current = true
        startCalendarDrag(event, { kind: 'extend-range', itemKind: source.itemKind, id: source.id })
      }}
      onClick={event => {
        if (!dragged.current || event.detail === 0) actions.open(source, event.currentTarget)
      }}>
      <ArrowLeftRight aria-hidden="true" className="size-3" />
    </Button>
  )
}
