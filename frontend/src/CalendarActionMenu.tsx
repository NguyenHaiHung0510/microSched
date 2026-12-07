import { useId, useRef, useState, useSyncExternalStore } from 'react'
import { ChevronDown, ChevronRight, Ellipsis, type LucideIcon } from 'lucide-react'
import { DropdownMenu } from 'radix-ui'

import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

export type CalendarAction = {
  label: string
  icon: LucideIcon
  select: (trigger: HTMLButtonElement) => void
  testId?: string
  disabled?: boolean
  destructive?: boolean
}

const desktopMedia = '(min-width: 640px)'

function watchCalendarWidth(notify: () => void) {
  const media = window.matchMedia(desktopMedia)
  media.addEventListener('change', notify)
  return () => media.removeEventListener('change', notify)
}

const noViewportSubscription = () => () => {}

export function CalendarActionMenu({ name, label, actions, disabled, mobileSheet = false }: {
  name: string
  label?: string
  actions: CalendarAction[]
  disabled?: boolean
  mobileSheet?: boolean
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const selection = useRef<CalendarAction['select'] | null>(null)
  const sheetId = useId()
  const prefersSheet = useSyncExternalStore(
    mobileSheet ? watchCalendarWidth : noViewportSubscription,
    () => mobileSheet && !window.matchMedia(desktopMedia).matches,
    () => false,
  )
  const [surface, setSurface] = useState<'menu' | 'sheet' | null>(null)
  const nextSurface = prefersSheet ? 'sheet' : 'menu'
  const sheetTrigger = (surface ?? nextSurface) === 'sheet'
  const sheetOpen = surface === 'sheet'

  function handoff(event: Event) {
    const select = selection.current
    selection.current = null
    if (!select) return
    event.preventDefault()
    const opener = trigger.current
    if (!opener?.isConnected) return
    // Restore the stable trigger before a nested dialog takes focus.
    opener.focus({ preventScroll: true })
    select(opener)
  }

  return (
    <DropdownMenu.Root open={surface === 'menu'} onOpenChange={open => setSurface(open ? nextSurface : null)}>
      <DropdownMenu.Trigger asChild disabled={disabled} {...(sheetTrigger ? {
        'aria-haspopup': 'dialog',
        'aria-expanded': sheetOpen,
        'aria-controls': sheetOpen ? sheetId : undefined,
      } : {})}>
        <Button
          ref={trigger}
          type="button"
          variant={label ? 'outline' : 'ghost'}
          size={label ? 'default' : 'icon'}
          className={label ? 'min-h-11 bg-card' : 'size-11 shrink-0'}
          aria-label={name}
          onClick={() => {
            if (sheetTrigger) setSurface('sheet')
          }}
        >
          {label ? <>{label}<ChevronDown aria-hidden="true" /></> : <Ellipsis aria-hidden="true" />}
        </Button>
      </DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          collisionPadding={12}
          className="z-50 w-60 max-w-[calc(100vw-1.5rem)] max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto overscroll-contain rounded-lg border bg-popover p-1 text-popover-foreground shadow-md"
          aria-label={name}
          onCloseAutoFocus={handoff}
        >
          {actions.map(({ label: itemLabel, icon: Icon, testId, disabled: itemDisabled, destructive, select }) => (
            <DropdownMenu.Item
              key={itemLabel}
              disabled={itemDisabled}
              data-testid={testId}
              className={cn(
                'flex min-h-11 cursor-default select-none items-center gap-2 rounded-md px-2 py-2 text-sm outline-none data-highlighted:bg-accent data-highlighted:text-accent-foreground data-disabled:opacity-50',
                destructive && 'text-bad',
              )}
              onSelect={() => { selection.current = select }}
            >
              <Icon aria-hidden="true" className="size-4 shrink-0" />
              {itemLabel}
            </DropdownMenu.Item>
          ))}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
      {mobileSheet ? (
        <Dialog open={sheetOpen} onOpenChange={open => setSurface(open ? 'sheet' : null)}>
          <DialogContent
            id={sheetId}
            className="top-auto bottom-0 left-0 max-h-[85dvh] max-w-none translate-x-0 translate-y-0 grid-rows-[auto_minmax(0,1fr)] gap-2 overflow-hidden rounded-b-none pb-[max(1rem,env(safe-area-inset-bottom))] sm:left-1/2 sm:max-w-md sm:-translate-x-1/2"
            onCloseAutoFocus={event => {
              handoff(event)
              if (event.defaultPrevented) return
              event.preventDefault()
              trigger.current?.focus({ preventScroll: true })
            }}
          >
            <DialogHeader className="min-h-9 justify-center pr-10">
              <DialogTitle className="text-xl font-bold">{name}</DialogTitle>
              <DialogDescription className="sr-only">Chọn thao tác với lịch của Task.</DialogDescription>
            </DialogHeader>
            <div className="min-h-0 divide-y divide-border/60 overflow-y-auto overscroll-contain border-t border-border/60">
              {actions.map(({ label: itemLabel, icon: Icon, testId, disabled: itemDisabled, destructive, select }) => (
                <Button
                  key={itemLabel}
                  type="button"
                  variant="ghost"
                  size="lg"
                  disabled={itemDisabled}
                  data-testid={testId}
                  className={cn('h-auto min-h-12 w-full justify-start gap-3 rounded-none px-2 py-2 text-left whitespace-normal focus-visible:ring-inset', destructive && 'text-bad')}
                  onClick={() => {
                    selection.current = select
                    setSurface(null)
                  }}
                >
                  <Icon aria-hidden="true" className="size-5 shrink-0" />
                  <span className="min-w-0 flex-1">{itemLabel}</span>
                  <ChevronRight aria-hidden="true" className="shrink-0 text-muted-foreground" />
                </Button>
              ))}
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </DropdownMenu.Root>
  )
}
