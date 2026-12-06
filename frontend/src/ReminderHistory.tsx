import { useEffect, useMemo, useRef, useState } from 'react';
import { useInfiniteQuery, useMutation, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { Check, ExternalLink, Filter, Info, LockKeyhole, RefreshCw } from 'lucide-react';
import { ApiError, apiRequest } from '@/api';
import { commitOutcomeMessage } from '@/acknowledgement';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { PrivateMarker } from '@/PrivateMarker';
import { useHistoryPosition } from '@/useHistoryPosition';
import { ReminderSourceDialog } from '@/ReminderSourceDialog';
import type { ReminderSource } from '@/reminder-ui';
import { useOutbox } from '@/outbox/view';
import { barrier, getSnapshot } from '@/outbox/core';
import { uuidv7 } from '@/lib/uuidv7';
import { navigate } from '@/lib/route';
import { selectMimiConversation } from '@/mimi-selection';
import type { TrackerNotificationTarget } from '@/notification-target';
import {
    confirmTrackerReminder, historyDay, historyIdentity, historyStatus, historyTime, newTrackerConfirmation,
    trackerNotificationKey, type HistoryRow, type HistoryPage, type HistoryBatch,
} from '@/reminder-history';
const sources = [['all', 'Tất cả nguồn'], ['task', 'Task'], ['event', 'Buổi'], ['annotation', 'Dấu ngày'], ['tracker', 'Tracker'], ['subscription', 'Đăng ký'], ['mimi', 'Mimi']];
const originLabel: Record<string, string> = { one_shot: 'Một lần', tracker_dispatch: 'Tracker định kỳ', subscription_dispatch: 'Gia hạn đăng ký', mimi_intent: 'Mimi' };
class HistoryCommitUnknownError extends Error {}
const historyCommitUnknownMessage = 'Chưa xác định kết quả xử lý. Giữ phiên này và thử lại đúng danh sách đã chốt.';
type Props = {
    notification: TrackerNotificationTarget | null;
    notifiedItems?: HistoryRow[];
    onOpenTrackerEntry: (id: string, isPrivate: boolean) => void;
};

export function ReminderHistory({ notification, notifiedItems, onOpenTrackerEntry }: Props) {
    const client = useQueryClient(), state = useOutbox();
    const { rootRef, capturePosition, settlePosition, forgetPosition } = useHistoryPosition();
    const [epoch, setEpoch] = useState(0), [source, setSource] = useState('all'), [status, setStatus] = useState('all'), [handled, setHandled] = useState('all');
    const [from, setFrom] = useState(''), [to, setTo] = useState(''), [selected, setSelected] = useState<string[]>([]);
    const [filtersOpen,setFiltersOpen]=useState(false),[selectionMode,setSelectionMode]=useState(false);
    const [batch, setBatch] = useState<HistoryBatch | null>(null), [message, setMessage] = useState(''), [opened, setOpened] = useState<HistoryRow | null>(null);
    const gate = useRef(0), replayId = useRef<string | null>(null), replayScope = useRef('');
    const filter = useMemo(() => ({ ...(source === 'all' ? {} : { source }), ...(status === 'all' ? {} : { status }), handled, ...(from ? { day_from: from } : {}), ...(to ? { day_to: to } : {}) }), [source, status, handled, from, to]);
    const filterKey = JSON.stringify(filter);
    function changeFilter(change: () => void) { forgetPosition(); gate.current++; setSelected([]); setBatch(null); setMessage(''); replayId.current = null; change(); }
    const historyKey = ['reminder-history', state.context.principal, state.context.privateUntil > 0, epoch, filterKey] as const;
    const rows = useInfiniteQuery({
        queryKey: historyKey, initialPageParam: '',
        queryFn: async ({ pageParam, signal }) => { const openedGate = gate.current; const q = new URLSearchParams({ ...filter, limit: '50', ...(pageParam ? { cursor: pageParam } : {}) }); const data = await apiRequest<HistoryPage>('/api/reminder-history?' + q, { signal }); if (openedGate !== gate.current)
            throw new Error('Phạm vi đã đổi; tải lại lịch sử.');
            if (getSnapshot().context.privateUntil <= Date.now() && data.items.some(row => row.is_private))
                return {...data,items:data.items.filter(row=>!row.is_private),next_cursor:null,has_more:false,
                    private_notice:{title:'Nhắc việc riêng tư',body:'Nội dung được ẩn'}};
            return data; },
        getNextPageParam: page => page.next_cursor ?? undefined, retry: false, refetchOnWindowFocus: false, gcTime: 0,
    });
    const items = [...new Map((rows.data?.pages.flatMap(p => p.items) ?? []).map(r => [historyIdentity(r), r])).values()];
    const notified = notifiedItems ?? [];
    const highlighted = new Map(notified.map(row => [historyIdentity(row), row]));
    const listed = new Set(items.map(historyIdentity));
    const notifiedOutsideList = notified.filter(row => !listed.has(historyIdentity(row)));
    const selectedRows = items.filter(row => !row.handled_at && selected.includes(historyIdentity(row)));
    const groups = new Map<string, HistoryRow[]>();
    for (const row of items) {
        const day = row.occurrence_on ?? '';
        const dayRows = groups.get(day);
        if (dayRows) dayRows.push(row);
        else groups.set(day, [row]);
    }
    const scrollTarget = notifiedOutsideList[0] ?? notified[0];
    const firstNotified = scrollTarget ? historyIdentity(scrollTarget) : null;
    const notificationRow = useRef<HTMLElement>(null);
    const scrolledNotification = useRef<TrackerNotificationTarget | null>(null);
    useEffect(() => {
        if (!firstNotified) {
            scrolledNotification.current = null;
            return;
        }
        if (scrolledNotification.current === notification) return;
        const frame = requestAnimationFrame(() => {
            notificationRow.current?.scrollIntoView({ block: 'start', behavior: 'instant' });
            scrolledNotification.current = notification;
        });
        return () => cancelAnimationFrame(frame);
    }, [firstNotified, notification]);
    const refresh = () => {
        setSelected([]); setBatch(null); replayId.current = null;
        const position = capturePosition();
        void Promise.all([
            client.invalidateQueries({ queryKey: historyKey, exact: true }),
            client.invalidateQueries({ queryKey: trackerNotificationKey }),
        ]).finally(() => settlePosition(position));
    };
    async function queueBarrier(row?: Pick<HistoryRow, 'source_ref'>) {
        if (!navigator.onLine)
            throw new Error('Cần kết nối để xác nhận đã xử lý; chưa lưu thay đổi.');
        if (row && row.source_ref.kind !== 'subscription') {
            const kind = row.source_ref.kind;
            if (kind === 'task' || kind === 'tracker')
                await barrier(kind + ':' + row.source_ref.id);
            return;
        }
        // A whole-filter selection cannot safely count a relevant local pending source.
        const pending = getSnapshot().rows.filter(r => r.principal === getSnapshot().context.principal);
        for (const command of pending) {
            const kind = command.kind.startsWith('task') ? 'task' : 'tracker';
            if (source === 'all' || source === kind || source === 'subscription' && kind === 'tracker')
                await barrier(command.aggregate);
        }
    }
    const mark = useMutation({ networkMode: 'always', mutationFn: async (row: Pick<HistoryRow,'occurrence_ref'|'source_ref'>) => { const g = gate.current; await queueBarrier(row); const ack = await apiRequest<{occurrence_ref:HistoryRow['occurrence_ref'];handled:true;handled_at:string}>('/api/reminder-history/' + row.occurrence_ref.origin + '/' + row.occurrence_ref.id + '/handled', { method: 'PUT', body: JSON.stringify({ handled: true }) }); if (g !== gate.current)
            throw new Error('Phạm vi đã đổi; tải lại để xem trạng thái hiện tại.'); return { ack, key: historyKey, gate: g }; },
        onSuccess: ({ack,key,gate:openedGate}) => {
            if (openedGate !== gate.current) return;
            const position = capturePosition(ack.occurrence_ref.origin + ':' + ack.occurrence_ref.id);
            setMessage('Đã xử lý lần nhắc.'); setSelected([]); setBatch(null); replayId.current = null;
            client.setQueryData<InfiniteData<HistoryPage>>(key, old => old ? ({...old,pages:old.pages.map(page=>({...page,items:page.items.flatMap(row=> {
                if(historyIdentity(row)!==ack.occurrence_ref.origin+':'+ack.occurrence_ref.id)return [row];
                return handled==='unhandled'?[]:[{...row,handled_at:ack.handled_at,can_handle:false}];
            })}))}) : undefined);
            void Promise.all([
                client.invalidateQueries({queryKey:key,exact:true}),
                client.invalidateQueries({queryKey:trackerNotificationKey}),
            ]).finally(() => settlePosition(position));
        }, onError: (e,row) => { const position=capturePosition(row.occurrence_ref.origin+':'+row.occurrence_ref.id); setMessage(commitOutcomeMessage(e) ?? e.message); settlePosition(position); } });
    const prepare = useMutation({
        networkMode: 'always',
        mutationFn: async (mode: 'all' | 'selected') => {
            const g = gate.current;
            await queueBarrier();
            if (g !== gate.current) throw new Error('Phạm vi đã đổi; chuẩn bị lựa chọn mới.');
            const selected_refs = mode === 'selected' ? selectedRows.map(row => row.occurrence_ref) : undefined;
            const scope = JSON.stringify({filter, selected_refs});
            if (scope !== replayScope.current) {
                replayId.current = null;
                replayScope.current = scope;
            }
            replayId.current ??= uuidv7();
            const result = await apiRequest<HistoryBatch>('/api/reminder-history/handled-batches/prepare', {
                method: 'POST', body: JSON.stringify({ batch_id: replayId.current, filter, selected_refs }),
            });
            if (g !== gate.current) throw new Error('Phạm vi đã đổi; chuẩn bị lựa chọn mới.');
            return result;
        },
        onSuccess: result => { commit.reset(); setBatch(result); },
        onError: e => setMessage(commitOutcomeMessage(e) ?? e.message),
    });
    const commit = useMutation({
        networkMode: 'always',
        mutationFn: async (intent: { id: string; gate: number; retryingUnknown: boolean }) => {
            try { await queueBarrier(); }
            catch (error) {
                // A new pre-send refusal cannot resolve an earlier lost ACK.
                if (intent.retryingUnknown) throw new HistoryCommitUnknownError(historyCommitUnknownMessage, { cause: error });
                throw error;
            }
            if (intent.gate !== gate.current) throw new Error('Phạm vi đã đổi; tải lại lịch sử.');
            let result: HistoryBatch;
            try {
                result = await apiRequest<HistoryBatch>('/api/reminder-history/handled-batches/' + intent.id + '/commit', { method: 'POST', body: '{}' });
                if (!result || result.id !== intent.id || typeof result.scope_visible !== 'boolean' || (result.scope_visible && typeof result.result?.selected_count !== 'number')) throw new Error('Invalid History commit acknowledgement');
            } catch (error) {
                // A failed transport or server ACK can follow a durable commit.
                // Pre-send barriers and definitive HTTP rejections stay outside
                // this uncertainty boundary; no automatic retry is introduced.
                if (error instanceof ApiError && error.status < 500) throw error;
                throw new HistoryCommitUnknownError(historyCommitUnknownMessage, { cause: error });
            }
            if (intent.gate !== gate.current) throw new Error('Phạm vi đã đổi; tải lại lịch sử.');
            return result;
        },
        onSuccess: (result, intent) => {
            if (intent.gate !== gate.current) return;
            setMessage(result.scope_visible ? 'Đã xử lý ' + result.result?.selected_count + ' lần nhắc.' : 'Đã xác nhận thao tác trước; nội dung hiện không còn hiển thị.'); refresh();
        },
        onError: (error, intent) => { if (intent.gate === gate.current) setMessage(error.message); },
    });
    const bulkAwaitingAck = commit.isPending || commit.error instanceof HistoryCommitUnknownError;
    const {reset:resetMark}=mark, {reset:resetPrepare}=prepare, {reset:resetCommit}=commit;
    useEffect(() => {
        const purge = () => { forgetPosition(); resetMark(); resetPrepare(); resetCommit(); gate.current++; setEpoch(x => x + 1); setSelected([]); setBatch(null); setOpened(row => row?.is_private ? null : row); setMessage(''); replayId.current = null; void client.cancelQueries({ queryKey: ['reminder-history'] }); client.removeQueries({ queryKey: ['reminder-history'] }); };
        window.addEventListener('microsched:visibility', purge);
        window.addEventListener('microsched:auth-lost', purge);
        return () => { window.removeEventListener('microsched:visibility', purge); window.removeEventListener('microsched:auth-lost', purge); client.removeQueries({ queryKey: ['reminder-history'] }); };
    }, [client, resetMark, resetPrepare, resetCommit, forgetPosition]);
    function open(row: HistoryRow) { if (row.source_kind === 'mimi') {
        selectMimiConversation(row.source_ref.id);
        navigate('/mimi');
    }
    else if (row.source_kind === 'subscription')
        navigate('/subscription');
    else
        setOpened(row); }

    function renderRow(row: HistoryRow, selectable: boolean) {
        const id = historyIdentity(row);
        const pendingRef = mark.variables?.occurrence_ref;
        const pending = mark.isPending && pendingRef?.origin === row.occurrence_ref.origin && pendingRef.id === row.occurrence_ref.id;
        const fromNotification = highlighted.get(id);
        const entryAction = fromNotification?.tracker_entry_action;
        return <article key={id} ref={id === firstNotified ? notificationRow : undefined} data-testid="history-row"
            data-occurrence={id} data-from-notification={fromNotification ? true : undefined} aria-busy={pending} tabIndex={-1}
            className={'min-w-0 space-y-2 rounded-lg border p-3' + (fromNotification ? ' scroll-mt-4 border-primary ring-1 ring-primary' : '')}>
          <div className="flex min-w-0 items-start gap-2">
            {selectionMode && selectable && <label className="flex min-h-11 min-w-11 items-center justify-center">
              <Checkbox aria-label={'Chọn ' + row.title} checked={selected.includes(id)} disabled={!!row.handled_at}
                onCheckedChange={v => { replayId.current = null; setSelected(s => v ? [...new Set([...s, id])] : s.filter(x => x !== id)); }}/>
            </label>}
            <div className="min-w-0 flex-1">
              {fromNotification && <p className="text-xs font-semibold text-primary">Từ thông báo</p>}
              <p className="break-words font-semibold">{row.title}</p>
              <p className="text-xs text-muted-foreground">
                {originLabel[row.origin]} · {!selectable && `${historyDay(row.occurrence_on ?? '')} · `}{historyTime(row)}
              </p>
            </div>
            {row.is_private && <PrivateMarker />}
          </div>
          {row.body && <details className="group/history-body text-sm">
            <summary className="min-h-11 cursor-pointer list-none py-1">
              <span className="line-clamp-2 whitespace-pre-wrap [overflow-wrap:anywhere] group-open/history-body:hidden">{row.body}</span>
              <span className="text-xs font-semibold text-primary"><span className="group-open/history-body:hidden">Xem đầy đủ</span><span className="hidden group-open/history-body:inline">Thu gọn</span></span>
            </summary>
            <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">{row.body}</p>
          </details>}
          <p className="text-xs text-muted-foreground">{historyStatus[row.status] ?? row.status}{row.handled_at ? ' · Đã xử lý' : ''}</p>
          <div className="flex flex-wrap gap-2">
            {fromNotification && <TrackerReminderRecord row={{ ...row, tracker_entry_action: entryAction }} />}
            <Button data-testid="history-handle" size="lg" variant={row.handled_at ? 'ghost' : 'outline'}
              disabled={!!row.handled_at || mark.isPending || prepare.isPending || commit.isPending}
              onClick={() => mark.mutate({ occurrence_ref: row.occurrence_ref, source_ref: row.source_ref })}>
              <Check aria-hidden="true"/>{pending ? 'Đang xác nhận…' : row.handled_at ? 'Đã xử lý' : 'Đánh dấu đã xử lý'}
            </Button>
            {row.can_open && <Button size="lg" variant="ghost" onClick={() => {
                if (entryAction === 'enter_amount') onOpenTrackerEntry(row.source_ref.id, row.is_private);
                else open(row);
            }}><ExternalLink aria-hidden="true"/>{fromNotification ? 'Mở tracker' : 'Mở đối tượng'}</Button>}
          </div>
        </article>;
    }
    return <section ref={rootRef} data-testid="reminder-history" className="min-w-0 space-y-4">
  <div className="space-y-1"><h3 data-history-heading tabIndex={-1} className="text-base font-bold">Lịch sử nhắc</h3><p className="text-xs text-muted-foreground">Gần nhất trước · Xử lý lần nhắc, không hoàn thành công việc.</p></div>
  {notifiedOutsideList.length > 0 && <section data-testid="history-notification-region" aria-labelledby="history-notification-heading" className="space-y-2">
    <h4 id="history-notification-heading" className="text-sm font-bold">Lời nhắc từ thông báo</h4>
    <p className="text-sm text-muted-foreground">Các mục dưới đây chưa có trong kết quả đang hiển thị.</p>
    {notifiedOutsideList.map(row => renderRow(row, false))}
  </section>}
  <div className="grid min-w-0 grid-cols-2 items-center gap-2">
   <Select value={source} onValueChange={v => changeFilter(() => setSource(v))}><SelectTrigger className="col-span-2 min-h-11 w-full sm:col-span-1" aria-label="Nguồn lịch sử"><SelectValue /></SelectTrigger><SelectContent>{sources.map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}</SelectContent></Select>
   <Select value={handled} onValueChange={v => changeFilter(() => setHandled(v))}><SelectTrigger className="min-h-11 w-full" aria-label="Trạng thái xử lý"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">Tất cả xử lý</SelectItem><SelectItem value="unhandled">Chưa xử lý</SelectItem><SelectItem value="handled">Đã xử lý</SelectItem></SelectContent></Select>
   <div className="flex items-center justify-end gap-1"><Button data-testid="history-filters-toggle" size="lg" variant="outline" aria-expanded={filtersOpen} aria-controls="history-filters" onClick={()=>setFiltersOpen(open=>!open)}><Filter aria-hidden="true"/>Lọc{status!=='all'||from||to?' · Đang lọc':''}</Button><Button size="icon-lg" variant="ghost" aria-label="Làm mới lịch sử" onClick={refresh}><RefreshCw aria-hidden="true"/></Button></div>
  </div>
  <div id="history-filters" hidden={!filtersOpen} className="grid min-w-0 gap-2 rounded-lg border p-3 sm:grid-cols-2">
   <Select value={status} onValueChange={v => changeFilter(() => setStatus(v))}><SelectTrigger className="min-h-11 w-full" aria-label="Trạng thái gửi"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">Mọi trạng thái gửi</SelectItem>{Object.entries(historyStatus).map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}</SelectContent></Select>
   <Button size="lg" variant="ghost" onClick={()=>changeFilter(()=>{setStatus('all');setFrom('');setTo('')})}>Đặt lại lọc nâng cao</Button>
   <label className="space-y-1 text-sm">Từ ngày<Input name="history-from" type="date" value={from} onChange={e => changeFilter(() => setFrom(e.target.value))} className="min-h-11"/></label>
   <label className="space-y-1 text-sm">Đến ngày<Input name="history-to" type="date" value={to} onChange={e => changeFilter(() => setTo(e.target.value))} className="min-h-11"/></label>
  </div>
  <div className="flex flex-wrap items-start justify-between gap-2">{rows.data?.pages[0].private_notice && <p className="flex min-h-11 items-center gap-1 text-xs text-muted-foreground"><LockKeyhole aria-hidden="true" className="size-4"/>Nhắc riêng tư được ẩn</p>}
  <details className="text-xs text-muted-foreground"><summary className="flex min-h-11 cursor-pointer items-center gap-2"><Info aria-hidden="true" className="size-4"/>Về lịch sử</summary><p className="max-w-sm pb-2">Chỉ gồm các lần nhắc còn bản ghi. Nội dung đối tượng là hiện tại; giờ gửi hoặc lịch sử cũ không được lưu sẽ không suy đoán.</p></details></div>
  {message && <p role="status" aria-live="polite" className="break-words text-sm">{message}</p>}
  {rows.isPending ? <p role="status">Đang tải lịch sử…</p> : rows.isError ? <p role="alert">Chưa tải được lịch sử. Làm mới để thử lại.</p> : groups.size === 0 ? <p className="text-sm text-muted-foreground">Chưa có lần nhắc phù hợp.</p> : null}
  {[...groups].map(([day, dayRows]) => <section key={day} className="space-y-2" aria-label={historyDay(day)}>
    <h4 className="border-b pb-2 text-sm font-bold">{historyDay(day)}</h4>
    {dayRows.map(row => renderRow(row, true))}
  </section>)}
  <div className="flex flex-wrap items-center gap-2">
   <Button data-testid="history-selection-toggle" size="lg" variant="outline" disabled={prepare.isPending||commit.isPending} aria-pressed={selectionMode} onClick={()=>{setSelectionMode(value=>!value);setSelected([]);setBatch(null);replayId.current=null}}>{selectionMode?'Huỷ chọn nhiều':'Chọn nhiều'}</Button>
   {selectionMode?<><Button size="lg" variant="outline" disabled={!selectedRows.length || prepare.isPending} onClick={() => prepare.mutate('selected')}>{prepare.isPending ? 'Đang đếm…' : 'Xử lý ' + selectedRows.length + ' đã chọn'}</Button>
   <Button data-testid="history-prepare-all" size="lg" variant="outline" disabled={prepare.isPending} onClick={() => prepare.mutate('all')}>{prepare.isPending ? 'Đang đếm…' : 'Xử lý tất cả theo bộ lọc'}</Button></>:null}
  </div>
  {rows.hasNextPage && <Button data-testid="history-more" size="lg" variant="outline" disabled={rows.isFetchingNextPage} onClick={() => void rows.fetchNextPage()}>{rows.isFetchingNextPage ? 'Đang tải…' : 'Xem thêm lịch sử'}</Button>}
  {batch && <Dialog open onOpenChange={v => { if (!v && !bulkAwaitingAck) {
        setBatch(null);
        replayId.current = null;
    } }}><DialogContent showCloseButton={!bulkAwaitingAck} data-testid="history-bulk-confirm" className="max-h-[90dvh] overflow-y-auto overscroll-contain"><DialogHeader><DialogTitle>Xử lý {batch.selected_count} lần nhắc?</DialogTitle><DialogDescription>{batch.filter.selected_refs ? 'Các lần nhắc bạn đã chọn.' : 'Toàn bộ lần nhắc chưa xử lý theo bộ lọc này, kể cả phần chưa tải.'} Lần nhắc mới sau khi đếm sẽ không được thêm vào.</DialogDescription></DialogHeader><p className="break-words text-sm">Nguồn: {sources.find(x => x[0] === source)?.[1]} · Trạng thái gửi: {status === 'all' ? 'Tất cả' : historyStatus[status]} · {from || 'Không giới hạn đầu'} – {to || 'Không giới hạn cuối'}</p><p className="text-sm">Chốt lúc {new Intl.DateTimeFormat('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', dateStyle: 'short', timeStyle: 'medium' }).format(new Date(batch.cutoff))}. Xác nhận trong 15 phút.</p>{commit.isError && <p role="alert" className="text-sm break-words">{commit.error.message}</p>}<Button data-testid="history-bulk-commit" size="lg" disabled={commit.isPending || batch.selected_count === 0} onClick={() => commit.mutate({ id: batch.id, gate: gate.current, retryingUnknown: commit.error instanceof HistoryCommitUnknownError })}>{commit.isPending ? 'Đang xác nhận…' : 'Xác nhận xử lý ' + batch.selected_count}</Button><Button size="lg" variant="outline" disabled={bulkAwaitingAck} onClick={() => { setBatch(null); replayId.current = null; }}>Huỷ</Button></DialogContent></Dialog>}
  {opened && <ReminderSourceDialog kind={opened.source_kind as ReminderSource} sourceId={opened.source_ref.id} onClose={() => setOpened(null)}/>}
 </section>;
}

function TrackerReminderRecord({ row }: { row: HistoryRow }) {
    const client = useQueryClient();
    const intent = useRef<ReturnType<typeof newTrackerConfirmation> | null>(null);
    const submitting = useRef(false);
    const confirm = useMutation({
        networkMode: 'always',
        gcTime: 0,
        mutationFn: async (confirmation: ReturnType<typeof newTrackerConfirmation>) => {
            const atClick = getSnapshot().context;
            await barrier('tracker:' + row.source_ref.id);
            const current = getSnapshot().context;
            if (atClick.principal !== current.principal ||
                (row.is_private && (current.privateUntil !== atClick.privateUntil || current.privateUntil <= Date.now()))) {
                throw new Error('Phạm vi đã đổi.');
            }
            await confirmTrackerReminder(row.occurrence_ref.id, confirmation, true);
        },
        onSuccess: () => {
            void client.invalidateQueries({ queryKey: trackerNotificationKey });
            void client.invalidateQueries({ queryKey: ['tracker'] });
        },
        onSettled: () => { submitting.current = false; },
    });
    if (row.tracker_entry_action === 'recorded' || confirm.isSuccess)
        return <p role="status" className="self-center text-sm font-semibold">Đã ghi nhận</p>;
    if (row.tracker_entry_action !== 'confirm') return null;
    return <>
        <Button data-testid="history-record-entry" size="lg" disabled={confirm.isPending} onClick={() => {
            if (submitting.current) return;
            submitting.current = true;
            intent.current ??= newTrackerConfirmation();
            confirm.mutate(intent.current);
        }}>{confirm.isPending ? 'Đang ghi…' : 'Ghi nhận'}</Button>
        {confirm.isError && <p role="alert" className="basis-full text-sm">
            {confirm.error instanceof ApiError && confirm.error.status < 500
                ? 'Chưa thể ghi nhận. Làm mới lời nhắc để xem trạng thái hiện tại.'
                : 'Chưa xác nhận được kết quả. Bấm Ghi nhận để thử lại lần nhắc này.'}
        </p>}
    </>;
}
