/** Shared same-origin API primitives for authenticated screens. */

export class UnauthenticatedError extends Error {}

export class ApiError extends Error {
  status: number
  body: unknown
  headers: Headers

  constructor(status: number, message: string, body?: unknown, headers?: HeadersInit) {
    super(message)
    this.status = status
    this.body = body
    this.headers = new Headers(headers)
  }
}

/** Mạng treo là một kết cục riêng, không phải một lỗi HTTP — nó cần lời riêng. */
export class TimeoutError extends Error {}

/* Mọi request phải có một kết cục hữu hạn kể cả khi mạng di động, proxy hoặc
   server treo. 20 giây rộng hơn nhiều so với lần đánh thức Neon đã đo (~1,7 giây)
   và các request tương tác bình thường, nhưng vẫn đủ ngắn để người dùng không
   nhìn một nút đứng im tới vô hạn. Tác vụ nặng như import lịch dùng `timeoutMs`
   tường minh; caller signal vẫn được ghép vào chứ không thay timeout. */
const REQUEST_TIMEOUT_MS = 20_000
type ApiRequestInit = RequestInit & { timeoutMs?: number }

/* Hạn 20 giây là hạn của MỌI request, kể cả khi người gọi tự mang signal của mình.
   Viết `init.signal ?? timeout` thì signal của người gọi THAY THẾ hạn giờ — ai đó ở
   009–012 truyền vào một signal chỉ để huỷ khi component unmount là vô tình gỡ mất
   hạn giờ cho đúng request đó, và không có gì báo. Ghép hai signal, đừng chọn một.

   Ghép tay chứ không dùng `AbortSignal.any`: hàm đó cần iOS 17.4, còn
   `AbortSignal.timeout` chỉ cần iOS 16. Thiết bị chính của chủ là iPhone nên đừng
   nâng sàn thiết bị chỉ để bớt bốn dòng code. */
function requestSignal(
  callerSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!callerSignal) return timeout

  const controller = new AbortController()
  for (const source of [callerSignal, timeout]) {
    if (source.aborted) {
      controller.abort(source.reason)
      break
    }
    // `reason` được chuyển tiếp nguyên vẹn: nhờ đó hạn giờ vẫn tới `catch` bên dưới
    // dưới dạng DOMException tên `TimeoutError`, không bị hoá thành `AbortError`.
    source.addEventListener('abort', () => controller.abort(source.reason), {
      once: true,
    })
  }
  return controller.signal
}

export async function apiRequest<T>(path: string, init?: ApiRequestInit): Promise<T> {
  let response: Response
  const visibility = privateVisibilityEpoch
  if (path === '/api/private/lock' && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('microsched:private-lock',{detail:{requested:true}}))
  const { timeoutMs = REQUEST_TIMEOUT_MS, ...requestInit } = init ?? {}
  try {
    response = await fetch(path, {
      ...requestInit,
      credentials: 'same-origin',
      // Không có dòng này thì `fetch` KHÔNG bao giờ tự bỏ cuộc: request treo ⇒
      // promise không bao giờ settle ⇒ mutation kẹt `isPending` vĩnh viễn ⇒ nút
      // đứng ở "Đang thêm…" mà không lỗi, không retry, không đường thoát ngoài
      // tải lại trang. Đã gặp thật khi QA 2026-07-25.
      signal: requestSignal(requestInit.signal, timeoutMs),
      headers: {
        ...(requestInit.body ? { 'Content-Type': 'application/json' } : {}),
        ...requestInit.headers,
      },
    })
  } catch (error) {
    if (error instanceof DOMException && error.name === 'TimeoutError') {
      throw new TimeoutError('Máy chủ không trả lời. Kiểm tra mạng rồi thử lại.')
    }
    throw error
  }

  let body: unknown
  if (response.status !== 204) {
    try {
      body = await response.json()
    } catch {
      // A proxy may return a non-JSON error; status still carries the verdict.
    }
  }

  const detail =
    body && typeof body === 'object' && 'detail' in body
      ? (body as { detail?: unknown }).detail
      : undefined

  // Private PIN mismatch deliberately uses 401 too, with a different envelope.
  // Only the shared auth guard means "the login session is gone".
  if (
    response.status === 401 &&
    (body === undefined || detail === 'Not authenticated')
  ) {
    if (typeof window !== 'undefined') window.dispatchEvent(new Event('microsched:auth-lost'))
    throw new UnauthenticatedError('No active session')
  }

  if (!response.ok) {
    const message =
      typeof detail === 'string'
        ? detail
        : `API request failed with status ${response.status}`
    const headers = new Headers()
    for (const name of ['Retry-After','X-MicroSched-Error-Code']) {
      const value = response.headers.get(name)
      if (value !== null) headers.set(name,value)
    }
    if (headers.get('X-MicroSched-Error-Code') === 'PRIVATE_UNLOCK_REQUIRED' && typeof window !== 'undefined')
      window.dispatchEvent(new CustomEvent('microsched:private-lock',{detail:{requested:true}}))
    if (headers.get('X-MicroSched-Error-Code') === 'OUTBOX_PRINCIPAL_MISMATCH' && typeof window !== 'undefined')
      window.dispatchEvent(new Event('microsched:auth-lost'))
    throw new ApiError(response.status, message, body, headers)
  }

  if ((init?.method ?? 'GET') === 'GET' && visibility !== privateVisibilityEpoch &&
      /^\/api\/(tasks|tracker|calendar|notes|reminders|reminder-history)/.test(path))
    throw new ApiError(409,'Phạm vi hiển thị đã đổi; tải lại dữ liệu.')
  // The Task outbox adopts write responses only after checking its session and
  // visibility generation and validating the acknowledgement.
  const isTaskOutboxWrite = path.startsWith('/api/tasks') &&
    new Headers(requestInit.headers).has('X-MicroSched-Outbox-Protocol')
  if (typeof window !== 'undefined' && !isTaskOutboxWrite)
    window.dispatchEvent(new CustomEvent('microsched:api',{detail:{path,body}}))
  if (response.status === 204) return undefined as T
  return body as T
}

let privateVisibilityEpoch = 0
if (typeof window !== 'undefined') window.addEventListener('microsched:visibility',() => { privateVisibilityEpoch++ })
