import { useEffect, useEffectEvent, useState } from 'react'
import { useMutation } from '@tanstack/react-query'
import { toast } from 'sonner'

import { ApiError } from '@/api'
import { Button } from '@/components/ui/button'
import { confirmTrackerReminder, newTrackerConfirmation } from '@/reminder-history'

type Props = {
  dispatchId: string
  onConfirmed: () => void
  onUnavailable: () => void
}

/** Mounted only after the server classifies this legacy link as eligible and public. */
export function ReminderConfirmScreen({ dispatchId, onConfirmed, onUnavailable }: Props) {
  const [intent] = useState(newTrackerConfirmation)
  const confirm = useMutation({
    networkMode: 'always',
    gcTime: 0,
    mutationFn: () => confirmTrackerReminder(dispatchId, intent, false),
  })

  function submit() {
    confirm.mutate(undefined, {
      onSuccess: (created) => {
        if (created) toast.success('Đã ghi nhận thành công', { duration: 10000 })
        else toast.info('Lần nhắc này đã được ghi nhận từ trước', { duration: 10000 })
        onConfirmed()
      },
      onError: (error) => {
        if (error instanceof ApiError && error.status < 500) onUnavailable()
      },
    })
  }

  const confirmOnOpen = useEffectEvent(submit)
  // Schedule after mount so StrictMode's first cleanup can cancel the request.
  useEffect(() => {
    const timer = window.setTimeout(() => confirmOnOpen(), 0)
    return () => window.clearTimeout(timer)
  }, [])

  return <div className="space-y-3">
    <p role="status" className="text-sm text-muted-foreground">
      {confirm.isError ? 'Không kết nối được máy chủ. Kiểm tra mạng rồi thử lại.' : 'Đang xác nhận lời nhắc…'}
    </p>
    {confirm.isError && <Button data-testid="reminder-confirm-retry" size="lg" onClick={submit}>Thử lại</Button>}
  </div>
}
