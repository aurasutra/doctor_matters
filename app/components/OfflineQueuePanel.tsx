'use client';

import { useCallback, useEffect, useState } from 'react';
import {
  Play,
  Pause,
  SkipForward,
  CheckCircle2,
  Banknote,
  RefreshCw,
  Clock,
  RotateCcw,
  Users,
  Megaphone,
} from 'lucide-react';
import toast from 'react-hot-toast';
import { fetchWithAuth } from '@/lib/fetchWithAuth';

interface QueueToken {
  aid: string;
  token_number: number | null;
  queue_position: number | null;
  queue_status: string;
  estimated_wait_minutes: number | null;
  estimated_start_at: string | null;
  scheduled_time: string;
  status: string;
  chief_complaint: string;
  payment_method: string;
  payment_status: string;
  patient_name: string;
  patient_phone: string | null;
}

interface QueueState {
  current_token: number;
  last_issued_token: number;
  avg_consult_minutes: number;
  is_paused: boolean;
}

export default function OfflineQueuePanel({ token }: { token: string | null }) {
  const [state, setState] = useState<QueueState>({
    current_token: 0,
    last_issued_token: 0,
    avg_consult_minutes: 15,
    is_paused: false,
  });
  const [tokens, setTokens] = useState<QueueToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);

  const loadQueue = useCallback(async () => {
    if (!token) return;
    try {
      setLoading(true);
      const res = await fetchWithAuth('/api/doctor/queue', token);
      const data = await res.json();
      if (data.success) {
        setState(data.state);
        setTokens(data.tokens || []);
      }
    } catch (err) {
      console.error('Failed to load offline queue:', err);
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  async function runAction(
    action: string,
    extra: Record<string, unknown> = {},
    successMsg?: string,
  ) {
    if (!token || busy) return;
    setBusy(action + String(extra.aid || ''));
    try {
      const res = await fetchWithAuth('/api/doctor/queue', token, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, ...extra }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Queue update failed');
      }
      if (successMsg) toast.success(successMsg);
      await loadQueue();
    } catch (err: any) {
      toast.error(err?.message || 'Queue update failed');
    } finally {
      setBusy(null);
    }
  }

  const waitingCount = tokens.filter(
    (t) => t.status !== 'completed' && ['waiting', 'called'].includes(t.queue_status),
  ).length;

  return (
    <div className="mb-8 rounded-[2rem] border border-blue-100 bg-white p-5 sm:p-6 shadow-[var(--shadow-sm)] space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-blue-50 px-3 py-1 text-[11px] font-bold uppercase tracking-wider text-blue-700">
              <Users className="h-3.5 w-3.5" />
              In-Clinic Token Queue
            </span>
            {state.is_paused && (
              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-800">
                PAUSED
              </span>
            )}
          </div>
          <p className="mt-1.5 text-sm text-blue-700/80">
            Now Serving:{' '}
            <span className="font-black text-blue-900">
              {state.current_token > 0 ? `#${state.current_token}` : '—'}
            </span>{' '}
            · Waiting: <span className="font-bold">{waitingCount}</span> · Avg:{' '}
            <span className="font-bold">{state.avg_consult_minutes}m</span>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void loadQueue()}
            disabled={loading || Boolean(busy)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>

          <button
            type="button"
            onClick={() =>
              void runAction(
                'toggle_pause',
                {},
                state.is_paused ? 'Queue resumed' : 'Queue paused',
              )
            }
            disabled={Boolean(busy)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800 hover:bg-amber-100 disabled:opacity-50"
          >
            {state.is_paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
            {state.is_paused ? 'Resume' : 'Pause'}
          </button>

          <button
            type="button"
            onClick={() => void runAction('call_next', {}, 'Called next patient token')}
            disabled={Boolean(busy) || waitingCount === 0}
            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-bold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
          >
            <Megaphone className="h-3.5 w-3.5" />
            Call Next Token
          </button>
        </div>
      </div>

      {tokens.length === 0 ? (
        <p className="rounded-2xl bg-blue-50/50 px-4 py-4 text-center text-xs font-medium text-blue-600">
          No in-clinic tokens issued for today yet.
        </p>
      ) : (
        <div className="space-y-2.5">
          {tokens.map((t) => {
            const isCashPending = t.payment_method === 'cash' && t.payment_status !== 'paid';
            const isCashPaid = t.payment_method === 'cash' && t.payment_status === 'paid';

            return (
              <div
                key={t.aid}
                className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-blue-100/80 bg-blue-50/30 px-4 py-3"
              >
                <div className="flex items-center gap-3 min-w-0">
                  <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-blue-600 text-sm font-black text-white">
                    #{t.token_number ?? '—'}
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate text-sm font-bold text-blue-950">{t.patient_name}</p>
                      <span className="rounded-full bg-white px-2 py-0.5 text-[10px] font-bold uppercase text-blue-700 border border-blue-100">
                        {t.queue_status}
                      </span>
                      {t.payment_method === 'cash' ? (
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold uppercase ${
                            isCashPaid
                              ? 'bg-emerald-100 text-emerald-700'
                              : 'bg-amber-100 text-amber-800'
                          }`}
                        >
                          {isCashPaid ? 'Cash Paid' : 'Cash Due'}
                        </span>
                      ) : (
                        <span className="rounded-full bg-emerald-50 px-2 py-0.5 text-[10px] font-bold uppercase text-emerald-700">
                          Online Paid
                        </span>
                      )}
                    </div>
                    <p className="mt-0.5 text-xs text-blue-700/75 flex items-center gap-2">
                      <Clock className="h-3 w-3" />
                      Slot {t.scheduled_time}
                      {t.estimated_wait_minutes !== null && t.queue_status === 'waiting'
                        ? ` · Est wait ~${t.estimated_wait_minutes}m`
                        : ''}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {isCashPending && (
                    <button
                      type="button"
                      onClick={() =>
                        void runAction('collect_cash', { aid: t.aid }, 'Cash payment marked collected')
                      }
                      disabled={Boolean(busy)}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <Banknote className="h-3.5 w-3.5" />
                      Collect Cash
                    </button>
                  )}

                  {t.queue_status === 'waiting' && (
                    <>
                      <button
                        type="button"
                        onClick={() =>
                          void runAction('call_token', { aid: t.aid }, `Called Token #${t.token_number}`)
                        }
                        disabled={Boolean(busy)}
                        className="rounded-lg border border-blue-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                      >
                        Call
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          void runAction('skip_token', { aid: t.aid }, `Skipped Token #${t.token_number}`)
                        }
                        disabled={Boolean(busy)}
                        className="inline-flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-gray-600 hover:bg-gray-50 disabled:opacity-50"
                      >
                        <SkipForward className="h-3 w-3" />
                        Skip
                      </button>
                    </>
                  )}

                  {t.queue_status === 'called' && (
                    <button
                      type="button"
                      onClick={() =>
                        void runAction('start_consultation', { aid: t.aid }, 'Consultation started')
                      }
                      disabled={Boolean(busy)}
                      className="rounded-lg bg-indigo-600 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-indigo-700 disabled:opacity-50"
                    >
                      Start Consult
                    </button>
                  )}

                  {['called', 'in_consultation'].includes(t.queue_status) && (
                    <button
                      type="button"
                      onClick={() =>
                        void runAction('complete_consultation', { aid: t.aid }, 'Consultation completed')
                      }
                      disabled={Boolean(busy)}
                      className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3 w-3" />
                      Complete
                    </button>
                  )}

                  {t.queue_status === 'skipped' && (
                    <button
                      type="button"
                      onClick={() =>
                        void runAction('requeue_token', { aid: t.aid }, `Requeued Token #${t.token_number}`)
                      }
                      disabled={Boolean(busy)}
                      className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-blue-700 hover:bg-blue-50 disabled:opacity-50"
                    >
                      <RotateCcw className="h-3 w-3" />
                      Requeue
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
