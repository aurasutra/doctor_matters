import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import sql from '@/lib/db';
import { requireDoctor } from '@/lib/authz';
import { notifyOnce, PATIENT_PUSH_CHANNEL } from '@/lib/shared/notifications/inApp';
import {
  formatTokenNumber,
  getServiceDateInTimezone,
  recomputeQueuePositionsAndEtasInTx,
  recordQueueAudit,
  releaseOfflineTokenOnCancelInTx,
} from '@/lib/offlineQueue';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function todayIst(): string {
  return getServiceDateInTimezone('Asia/Kolkata');
}

async function notifyPatientToken(
  uid: string | null | undefined,
  aid: string,
  title: string,
  body: string,
  kind: string,
  dedupeSuffix?: string,
) {
  if (!uid) return;
  try {
    await notifyOnce({
      uid,
      eventKey: `${kind}:${aid}:${dedupeSuffix || Date.now()}`,
      type: 'appointment',
      actionUrl: '/dashboard/appointments',
      pushChannelId: PATIENT_PUSH_CHANNEL,
      title,
      body,
      metadata: { aid, kind },
    });
  } catch (err) {
    console.warn('[doctor queue] push/in-app notify warning:', err);
  }
}

const patchSchema = z.object({
  action: z.enum([
    'call_next',
    'call_token',
    'start_consultation',
    'complete_consultation',
    'skip_token',
    'requeue_token',
    'toggle_pause',
    'set_avg_minutes',
    'collect_cash',
    'reorder_queue',
    'adjust_eta',
    'reset_eta',
    'cancel_token',
  ]),
  date: z.string().optional(),
  aid: z.string().uuid().optional(),
  avg_consult_minutes: z.number().int().min(5).max(60).optional(),
  ordered_aids: z.array(z.string().uuid()).optional(),
  direction: z.enum(['up', 'down']).optional(),
  estimated_start_at: z.string().optional(),
  offset_minutes: z.number().int().min(-240).max(480).optional(),
  reason: z.string().max(300).optional(),
});

export async function GET(request: NextRequest) {
  const auth = await requireDoctor();
  if (!auth.ok) return auth.response;

  const did = auth.data.did;
  const dateParam = request.nextUrl.searchParams.get('date') || todayIst();

  try {
    const [state] = await sql`
      SELECT *
      FROM public.doctor_queue_state
      WHERE did = ${did} AND queue_date = ${dateParam}::date
      LIMIT 1
    `;

    const tokens = await sql`
      SELECT
        a.aid,
        a.pid,
        a.token_number,
        a.queue_position,
        a.queue_order,
        COALESCE(a.queue_status, 'waiting') AS queue_status,
        a.estimated_wait_minutes,
        a.estimated_start_at,
        COALESCE(a.eta_source, 'auto') AS eta_source,
        a.eta_adjusted_at,
        a.scheduled_date,
        a.scheduled_time,
        a.status,
        a.chief_complaint,
        COALESCE(a.payment_method, 'online') AS payment_method,
        a.payment_status,
        a.cash_collected_at,
        a.cash_collected_by,
        a.completed_at,
        d.consultation_fee,
        d.clinic_name,
        u.name AS patient_name,
        u.phone AS patient_phone,
        u.profile_image_url AS patient_avatar
      FROM public.appointments a
      JOIN public.doctors d ON d.did = a.did
      JOIN public.patients p ON p.pid = a.pid
      JOIN public.users u ON u.uid = p.uid
      WHERE a.did = ${did}
        AND a.scheduled_date = ${dateParam}::date
        AND a.mode = 'offline'
        AND a.status != 'cancelled'
        AND a.token_number IS NOT NULL
      ORDER BY COALESCE(a.queue_order, a.token_number) ASC, a.token_number ASC, a.scheduled_time ASC
    `;

    return NextResponse.json({
      success: true,
      date: dateParam,
      state: state || {
        did,
        queue_date: dateParam,
        current_token: 0,
        last_issued_token: tokens.length,
        avg_consult_minutes: 15,
        is_paused: false,
        timezone: 'Asia/Kolkata',
      },
      tokens: tokens || [],
    });
  } catch (error: any) {
    console.error('[doctor queue GET] error:', error);
    return NextResponse.json({ error: error.message || 'Failed to load queue' }, { status: 500 });
  }
}

export async function PATCH(request: NextRequest) {
  const auth = await requireDoctor();
  if (!auth.ok) return auth.response;

  try {
    const raw = await request.json();
    const parsed = patchSchema.safeParse(raw);
    if (!parsed.success) {
      return NextResponse.json({ error: 'Invalid request', details: parsed.error.flatten() }, { status: 400 });
    }

    const { action, aid, avg_consult_minutes, ordered_aids, direction, estimated_start_at, offset_minutes, reason } = parsed.data;
    const queueDate = (parsed.data.date || todayIst()).slice(0, 10);
    const did = auth.data.did;

    const result = await sql.begin(async (tx: any) => {
      await tx`
        INSERT INTO public.doctor_queue_state (did, queue_date)
        VALUES (${did}, ${queueDate}::date)
        ON CONFLICT (did, queue_date) DO NOTHING
      `;

      const [state] = await tx`
        SELECT * FROM public.doctor_queue_state
        WHERE did = ${did} AND queue_date = ${queueDate}::date
        LIMIT 1
      `;
      let avgMins = Math.max(5, Number(state?.avg_consult_minutes || 15));
      const notifications: Array<{ uid: string; aid: string; title: string; body: string; kind: string }> = [];

      if (action === 'toggle_pause') {
        const nextPaused = !Boolean(state?.is_paused);
        await tx`
          UPDATE public.doctor_queue_state
          SET is_paused = ${nextPaused},
              paused_at = CASE WHEN ${nextPaused} THEN NOW() ELSE NULL END,
              updated_at = NOW()
          WHERE did = ${did} AND queue_date = ${queueDate}::date
        `;
        await recordQueueAudit(tx, {
          did,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: nextPaused ? 'queue_paused' : 'queue_resumed',
          previousValue: { is_paused: Boolean(state?.is_paused) },
          newValue: { is_paused: nextPaused },
        });
        const waitingPatients = await tx`
          SELECT a.aid, a.token_number, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.did = ${did}
            AND a.scheduled_date = ${queueDate}::date
            AND a.mode = 'offline'
            AND a.status NOT IN ('completed', 'cancelled')
            AND COALESCE(a.queue_status, 'waiting') IN ('waiting', 'called')
        `;
        for (const wp of waitingPatients) {
          notifications.push({
            uid: wp.uid,
            aid: wp.aid,
            title: nextPaused ? 'Clinic Queue Paused' : 'Clinic Queue Resumed',
            body: nextPaused
              ? `The doctor has temporarily paused the OPD queue for Token #${formatTokenNumber(wp.token_number)}. Estimated arrival times may adjust.`
              : `The OPD queue has resumed. Please keep an eye on your live countdown for Token #${formatTokenNumber(wp.token_number)}.`,
            kind: nextPaused ? 'queue_paused' : 'queue_resumed',
          });
        }
      } else if (action === 'set_avg_minutes' && avg_consult_minutes) {
        avgMins = avg_consult_minutes;
        await tx`
          UPDATE public.doctor_queue_state
          SET avg_consult_minutes = ${avgMins}, updated_at = NOW()
          WHERE did = ${did} AND queue_date = ${queueDate}::date
        `;
        await recomputeQueuePositionsAndEtasInTx(tx, did, queueDate, avgMins);
      } else if (action === 'reorder_queue') {
        const activeRows = await tx`
          SELECT a.aid, a.token_number, a.queue_position, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.did = ${did}
            AND a.scheduled_date = ${queueDate}::date
            AND a.mode = 'offline'
            AND a.status NOT IN ('completed', 'cancelled')
            AND COALESCE(a.queue_status, 'waiting') IN ('waiting', 'called')
            AND a.token_number IS NOT NULL
          ORDER BY COALESCE(a.queue_order, a.token_number) ASC, a.token_number ASC, a.scheduled_time ASC
        `;

        let nextIds: string[] = activeRows.map((r: any) => r.aid);

        if (ordered_aids && ordered_aids.length > 0) {
          const validSet = new Set(nextIds);
          const filtered = ordered_aids.filter((id) => validSet.has(id));
          const remaining = nextIds.filter((id) => !filtered.includes(id));
          nextIds = [...filtered, ...remaining];
        } else if (aid && direction) {
          const idx = nextIds.indexOf(aid);
          if (idx === -1) throw new Error('Token is not in active waiting queue');
          const targetIdx = direction === 'up' ? idx - 1 : idx + 1;
          if (targetIdx >= 0 && targetIdx < nextIds.length) {
            const temp = nextIds[idx];
            nextIds[idx] = nextIds[targetIdx];
            nextIds[targetIdx] = temp;
          }
        } else {
          throw new Error('Provide ordered_aids or aid with direction');
        }

        for (let i = 0; i < nextIds.length; i++) {
          await tx`
            UPDATE public.appointments
            SET queue_order = ${i + 1}, updated_at = NOW()
            WHERE aid = ${nextIds[i]} AND did = ${did}
          `;
        }

        const changes = await recomputeQueuePositionsAndEtasInTx(tx, did, queueDate, avgMins);

        await recordQueueAudit(tx, {
          did,
          aid: aid ?? null,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: 'queue_reordered',
          previousValue: { order: activeRows.map((r: any) => r.aid) },
          newValue: { order: nextIds },
        });

        // Notify only patients whose queue position actually changed
        for (const ch of changes) {
          notifications.push({
            uid: ch.uid,
            aid: ch.aid,
            title: `Queue Position Updated (Token #${formatTokenNumber(ch.tokenNumber)})`,
            body: `Your OPD queue position is now #${ch.newPosition}. Check the app for your updated estimated arrival time.`,
            kind: 'queue_reordered',
          });
        }
      } else if (action === 'adjust_eta' && aid) {
        const [apt] = await tx`
          SELECT a.aid, a.token_number, a.estimated_start_at, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did} AND a.mode = 'offline'
          LIMIT 1
        `;
        if (!apt) throw new Error('Appointment not found');

        let nextEta: Date;
        if (estimated_start_at) {
          nextEta = new Date(estimated_start_at);
        } else if (typeof offset_minutes === 'number') {
          const base = apt.estimated_start_at ? new Date(apt.estimated_start_at).getTime() : Date.now();
          nextEta = new Date(base + offset_minutes * 60_000);
        } else {
          throw new Error('Provide estimated_start_at or offset_minutes');
        }
        if (Number.isNaN(nextEta.getTime())) throw new Error('Invalid ETA timestamp');

        const nextEtaIso = nextEta.toISOString();
        const waitMins = Math.max(0, Math.round((nextEta.getTime() - Date.now()) / 60_000));

        await tx`
          UPDATE public.appointments
          SET estimated_start_at = ${nextEtaIso},
              estimated_wait_minutes = ${waitMins},
              eta_source = 'manual',
              eta_adjusted_at = NOW(),
              eta_adjusted_by = ${auth.data.uid},
              updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;

        await recordQueueAudit(tx, {
          did,
          aid,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: 'eta_adjusted',
          previousValue: { estimated_start_at: apt.estimated_start_at },
          newValue: { estimated_start_at: nextEtaIso, eta_source: 'manual' },
        });

        const formattedTime = nextEta.toLocaleTimeString('en-IN', {
          timeZone: 'Asia/Kolkata',
          hour: 'numeric',
          minute: '2-digit',
          hour12: true,
        });
        notifications.push({
          uid: apt.uid,
          aid: apt.aid,
          title: `Arrival Time Updated (Token #${formatTokenNumber(apt.token_number)})`,
          body: `Your estimated arrival time has been updated to ${formattedTime}.`,
          kind: 'eta_adjusted',
        });
      } else if (action === 'reset_eta' && aid) {
        await tx`
          UPDATE public.appointments
          SET eta_source = 'auto',
              eta_adjusted_at = NULL,
              eta_adjusted_by = NULL,
              updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        await recomputeQueuePositionsAndEtasInTx(tx, did, queueDate, avgMins);
        await recordQueueAudit(tx, {
          did,
          aid,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: 'eta_reset',
        });
        const [resetApt] = await tx`
          SELECT a.token_number, a.estimated_start_at, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did}
          LIMIT 1
        `;
        if (resetApt?.uid) {
          const formattedTime = resetApt.estimated_start_at
            ? new Date(resetApt.estimated_start_at).toLocaleTimeString('en-IN', {
                hour: '2-digit',
                minute: '2-digit',
                timeZone: 'Asia/Kolkata',
              })
            : 'updated schedule';
          notifications.push({
            uid: resetApt.uid,
            aid,
            title: `Estimated Time Updated (Token #${formatTokenNumber(resetApt.token_number)})`,
            body: `Your estimated arrival time has been reset to ${formattedTime}.`,
            kind: 'eta_reset',
          });
        }
      } else if (action === 'cancel_token' && aid) {
        const [apt] = await tx`
          SELECT a.aid, a.status, a.token_number, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did} AND a.mode = 'offline'
          LIMIT 1
        `;
        if (!apt) throw new Error('Appointment not found');
        if (apt.status === 'completed') throw new Error('Completed consultations cannot be cancelled');
        if (apt.status === 'cancelled') throw new Error('Token is already cancelled');

        await tx`
          UPDATE public.appointments
          SET status = 'cancelled',
              cancelled_at = NOW(),
              cancelled_by = ${auth.data.uid},
              cancellation_reason = ${reason || 'Cancelled by doctor'},
              updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;

        await releaseOfflineTokenOnCancelInTx(tx, {
          aid,
          did,
          scheduledDate: queueDate,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          reason: reason || 'Cancelled by doctor',
        });

        if (apt.payment_status === 'paid' || apt.payment_status === 'completed') {
          const [existingRefund] = await tx`
            SELECT refund_id FROM public.refund_requests WHERE aid = ${aid} LIMIT 1
          `;
          if (!existingRefund) {
            const [paidTx] = await tx`
              SELECT amount, razorpay_payment_id
              FROM public.finance_transactions
              WHERE aid = ${aid} AND transaction_type = 'consultation' AND status = 'paid'
              ORDER BY created_at DESC LIMIT 1
            `;
            const [docRow] = !paidTx
              ? await tx`SELECT consultation_fee FROM public.doctors WHERE did = ${did} LIMIT 1`
              : [null];
            const refundAmount = Number(paidTx?.amount ?? docRow?.consultation_fee ?? 0);
            if (refundAmount > 0) {
              await tx`
                INSERT INTO public.refund_requests (aid, pid, did, razorpay_payment_id, amount, refund_type, reason, status, reviewer_role)
                VALUES (${aid}, ${apt.pid}, ${did}, ${paidTx?.razorpay_payment_id || null}, ${refundAmount}, 'full', ${reason || 'Doctor cancelled in-clinic token'}, 'pending', 'doctor')
              `;
            }
          }
        }

        notifications.push({
          uid: apt.uid,
          aid: apt.aid,
          title: `Token #${formatTokenNumber(apt.token_number)} Cancelled`,
          body: `Your in-clinic appointment (Token #${formatTokenNumber(apt.token_number)}) was cancelled by the doctor.`,
          kind: 'token_cancelled',
        });
      } else if (action === 'call_next') {
        const [inProg] = await tx`
          SELECT a.aid, a.token_number, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.did = ${did}
            AND a.scheduled_date = ${queueDate}::date
            AND a.mode = 'offline'
            AND COALESCE(a.queue_status, 'waiting') = 'in_consultation'
          LIMIT 1
        `;

        if (inProg) {
          await tx`
            UPDATE public.appointments
            SET queue_status = 'completed', status = 'completed', end_time = NOW(), completed_at = NOW(), updated_at = NOW()
            WHERE aid = ${inProg.aid}
          `;
          await recordQueueAudit(tx, {
            did,
            aid: inProg.aid,
            actorUid: auth.data.uid,
            actorRole: 'doctor',
            action: 'consultation_completed',
          });
          notifications.push({
            uid: inProg.uid,
            aid: inProg.aid,
            title: `Consultation Completed (Token #${formatTokenNumber(inProg.token_number)})`,
            body: `Your in-clinic consultation for Token #${formatTokenNumber(inProg.token_number)} has been marked completed.`,
            kind: 'consultation_completed',
          });
        }

        const waiting = await tx`
          SELECT a.aid, a.token_number, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.did = ${did}
            AND a.scheduled_date = ${queueDate}::date
            AND a.mode = 'offline'
            AND a.status NOT IN ('completed', 'cancelled')
            AND COALESCE(a.queue_status, 'waiting') = 'waiting'
            AND a.token_number IS NOT NULL
          ORDER BY COALESCE(a.queue_order, a.token_number) ASC, a.token_number ASC, a.scheduled_time ASC
          LIMIT 2
        `;

        if (waiting.length > 0) {
          const current = waiting[0];
          await tx`
            UPDATE public.appointments
            SET queue_status = 'called', status = 'confirmed', updated_at = NOW()
            WHERE aid = ${current.aid}
          `;
          await tx`
            UPDATE public.doctor_queue_state
            SET current_token = ${Number(current.token_number || 0)},
                session_started_at = COALESCE(session_started_at, NOW()),
                updated_at = NOW()
            WHERE did = ${did} AND queue_date = ${queueDate}::date
          `;
          await recordQueueAudit(tx, {
            did,
            aid: current.aid,
            actorUid: auth.data.uid,
            actorRole: 'doctor',
            action: 'token_called',
            newValue: { token_number: current.token_number },
          });
          notifications.push({
            uid: current.uid,
            aid: current.aid,
            title: `Token #${formatTokenNumber(current.token_number)} Called`,
            body: `Please proceed to the doctor's cabin — Token #${formatTokenNumber(current.token_number)} is now being served.`,
            kind: 'token_called',
          });
          if (waiting[1]) {
            notifications.push({
              uid: waiting[1].uid,
              aid: waiting[1].aid,
              title: `Your Turn Is Next (Token #${formatTokenNumber(waiting[1].token_number)})`,
              body: `Token #${formatTokenNumber(waiting[1].token_number)} is up next. Please stay near the clinic waiting area.`,
              kind: 'token_next',
            });
          }
        }
        await recomputeQueuePositionsAndEtasInTx(tx, did, queueDate, avgMins);
      } else if (action === 'call_token' && aid) {
        const [apt] = await tx`
          SELECT a.aid, a.token_number, a.status, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did}
          LIMIT 1
        `;
        if (!apt) throw new Error('Appointment not found');
        if (apt.status === 'cancelled' || apt.status === 'completed') {
          throw new Error('Cannot call a completed or cancelled token');
        }
        await tx`
          UPDATE public.appointments
          SET queue_status = 'called', status = 'confirmed', updated_at = NOW()
          WHERE aid = ${aid}
        `;
        await tx`
          UPDATE public.doctor_queue_state
          SET current_token = ${Number(apt.token_number || 0)}, updated_at = NOW()
          WHERE did = ${did} AND queue_date = ${queueDate}::date
        `;
        await recordQueueAudit(tx, {
          did,
          aid,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: 'token_called',
          newValue: { token_number: apt.token_number },
        });
        notifications.push({
          uid: apt.uid,
          aid: apt.aid,
          title: `Token #${formatTokenNumber(apt.token_number)} Called`,
          body: `Please proceed to the doctor's cabin — Token #${formatTokenNumber(apt.token_number)} is now being served.`,
          kind: 'token_called',
        });
        await recomputeQueuePositionsAndEtasInTx(tx, did, queueDate, avgMins);
      } else if (action === 'start_consultation' && aid) {
        const [apt] = await tx`
          SELECT status, token_number FROM public.appointments WHERE aid = ${aid} AND did = ${did} LIMIT 1
        `;
        if (!apt) throw new Error('Appointment not found');
        if (apt.status === 'cancelled' || apt.status === 'completed') {
          throw new Error('Cannot start consultation for completed or cancelled appointment');
        }
        await tx`
          UPDATE public.appointments
          SET queue_status = 'in_consultation', status = 'in_progress', start_time = COALESCE(start_time, NOW()), updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        await tx`
          UPDATE public.doctor_queue_state
          SET current_token = ${Number(apt.token_number || 0)},
              session_started_at = COALESCE(session_started_at, NOW()),
              updated_at = NOW()
          WHERE did = ${did} AND queue_date = ${queueDate}::date
        `;
        await recordQueueAudit(tx, {
          did,
          aid,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: 'consultation_started',
        });
        await recomputeQueuePositionsAndEtasInTx(tx, did, queueDate, avgMins);
        const [startedApt] = await tx`
          SELECT p.uid FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did}
          LIMIT 1
        `;
        if (startedApt?.uid) {
          notifications.push({
            uid: startedApt.uid,
            aid,
            title: `Consultation Started (Token #${formatTokenNumber(apt.token_number)})`,
            body: `Your in-clinic consultation for Token #${formatTokenNumber(apt.token_number)} has started.`,
            kind: 'consultation_started',
          });
        }
      } else if (action === 'complete_consultation' && aid) {
        const [apt] = await tx`
          SELECT a.start_time, a.status, a.token_number, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did}
          LIMIT 1
        `;
        if (!apt) throw new Error('Appointment not found');
        if (apt.status === 'completed') throw new Error('Consultation is already completed');
        if (apt.status === 'cancelled') throw new Error('Cancelled appointment cannot be completed');

        await tx`
          UPDATE public.appointments
          SET queue_status = 'completed', status = 'completed', end_time = NOW(), completed_at = NOW(), updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        if (apt.start_time) {
          const actualMins = Math.min(60, Math.max(5, Math.round((Date.now() - new Date(apt.start_time).getTime()) / 60_000)));
          avgMins = Math.round(0.7 * avgMins + 0.3 * actualMins);
          await tx`
            UPDATE public.doctor_queue_state
            SET avg_consult_minutes = ${avgMins}, updated_at = NOW()
            WHERE did = ${did} AND queue_date = ${queueDate}::date
          `;
        }
        await recomputeQueuePositionsAndEtasInTx(tx, did, queueDate, avgMins);
        await recordQueueAudit(tx, {
          did,
          aid,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: 'consultation_completed',
          newValue: { status: 'completed', queue_status: 'completed' },
        });
        notifications.push({
          uid: apt.uid,
          aid,
          title: `Consultation Completed (Token #${formatTokenNumber(apt.token_number)})`,
          body: `Your consultation for Token #${formatTokenNumber(apt.token_number)} has been marked completed by the doctor.`,
          kind: 'consultation_completed',
        });
      } else if (action === 'skip_token' && aid) {
        await tx`
          UPDATE public.appointments
          SET queue_status = 'skipped', no_show_at = NOW(), updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        await recomputeQueuePositionsAndEtasInTx(tx, did, queueDate, avgMins);
        await recordQueueAudit(tx, {
          did,
          aid,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: 'token_skipped',
        });
        const [skippedApt] = await tx`
          SELECT a.token_number, p.uid FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did}
          LIMIT 1
        `;
        if (skippedApt?.uid) {
          notifications.push({
            uid: skippedApt.uid,
            aid,
            title: `Token #${formatTokenNumber(skippedApt.token_number)} Skipped`,
            body: `Your OPD Token #${formatTokenNumber(skippedApt.token_number)} was marked skipped. Please check with the clinic desk.`,
            kind: 'token_skipped',
          });
        }
      } else if (action === 'requeue_token' && aid) {
        await tx`
          UPDATE public.appointments
          SET queue_status = 'waiting', no_show_at = NULL, updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        await recomputeQueuePositionsAndEtasInTx(tx, did, queueDate, avgMins);
        await recordQueueAudit(tx, {
          did,
          aid,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: 'token_requeued',
        });
        const [requeuedApt] = await tx`
          SELECT a.token_number, a.queue_position, p.uid FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did}
          LIMIT 1
        `;
        if (requeuedApt?.uid) {
          notifications.push({
            uid: requeuedApt.uid,
            aid,
            title: `Back in OPD Queue (Token #${formatTokenNumber(requeuedApt.token_number)})`,
            body: `Your Token #${formatTokenNumber(requeuedApt.token_number)} is back in the queue (Position #${requeuedApt.queue_position ?? '—'}).`,
            kind: 'token_requeued',
          });
        }
      } else if (action === 'collect_cash' && aid) {
        const [apt] = await tx`
          SELECT a.aid, a.mode, a.payment_status, a.token_number, p.uid
          FROM public.appointments a
          JOIN public.patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did}
          LIMIT 1
        `;
        if (!apt) throw new Error('Appointment not found');
        if (apt.mode !== 'offline') throw new Error('Pay at Clinic is only valid for offline appointments');
        if (apt.payment_status === 'paid') throw new Error('Payment has already been confirmed');

        await tx`
          UPDATE public.appointments
          SET payment_status = 'paid',
              payment_method = 'cash',
              cash_collected_at = NOW(),
              cash_collected_by = ${auth.data.uid},
              updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        await tx`
          UPDATE public.finance_transactions
          SET status = 'paid', paid_at = NOW(), updated_at = NOW()
          WHERE aid = ${aid} AND payment_method = 'cash'
        `;
        await recordQueueAudit(tx, {
          did,
          aid,
          actorUid: auth.data.uid,
          actorRole: 'doctor',
          action: 'payment_confirmed',
          previousValue: { payment_status: apt.payment_status },
          newValue: { payment_status: 'paid', payment_method: 'cash' },
        });
        notifications.push({
          uid: apt.uid,
          aid,
          title: `Clinic Payment Confirmed (Token #${formatTokenNumber(apt.token_number)})`,
          body: `Your Pay at Clinic payment for Token #${formatTokenNumber(apt.token_number)} has been confirmed.`,
          kind: 'payment_confirmed',
        });
      }

      return { notifications };
    });

    for (const n of result.notifications) {
      await notifyPatientToken(n.uid, n.aid, n.title, n.body, n.kind);
    }

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('[doctor queue PATCH] error:', error);
    const msg = error?.message || 'Failed to update queue';
    const isConflict =
      msg.includes('already') ||
      msg.includes('Cannot') ||
      msg.includes('only valid');
    return NextResponse.json({ error: msg }, { status: isConflict ? 409 : 500 });
  }
}
