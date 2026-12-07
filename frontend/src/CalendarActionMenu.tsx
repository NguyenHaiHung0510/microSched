import { useRef } from 'react'
import { ChevronDown, Ellipsis, type LucideIcon } from 'lucide-react'
import { DropdownMenu } from 'radix-ui'

import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

export type CalendarAction = {
  label: string
  icon: LucideIcon
  select: (trigger: HTMLButtonElement) => void
  testId?: string
  disabled?: boolean
  destructive?: boolean
}

export function CalendarActionMenu({ name, label, actions, disabled }: {
  name: string
  label?: string
  actions: CalendarAction[]
  disabled?: boolean
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const selection = useRef<CalendarAction['select'] | null>(null)

  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>
        <Button
          ref={trigger}
          type="button"
          variant={label ? 'outline' : 'ghost'}
          size={label ? 'default' : 'icon'}
          className={label ? 'min-h-11 bg-card' : 'size-11 shrink-0'}
          aria-label={name}
          disabled={disabled}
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
          onCloseAutoFocus={event => {
            const select = selection.current
            selection.current = null
            if (!select) return
            event.preventDefault()
            const opener = trigger.current
            if (!opener?.isConnected) return
            // Restore the stable trigger before a nested dialog takes focus.
            opener.focus({ preventScroll: true })
            select(opener)
          }}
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
    </DropdownMenu.Root>
  )
}
