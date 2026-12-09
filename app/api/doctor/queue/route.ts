import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import sql from '@/lib/db';
import { requireDoctor } from '@/lib/authz';
import { notifyOnce, PATIENT_PUSH_CHANNEL } from '@/lib/shared/notifications/inApp';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

function todayIst(): string {
  return new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

async function recomputeRemainingEtas(tx: any, did: string, queueDate: string, avgMins: number) {
  const waitingRows = await tx`
    SELECT aid, scheduled_time
    FROM appointments
    WHERE did = ${did}
      AND scheduled_date = ${queueDate}::date
      AND mode = 'offline'
      AND status NOT IN ('completed', 'cancelled')
      AND COALESCE(queue_status, 'waiting') IN ('waiting', 'called')
    ORDER BY token_number ASC NULLS LAST, scheduled_time ASC
  `;

  for (let i = 0; i < waitingRows.length; i++) {
    const row = waitingRows[i];
    const waitMins = i * avgMins;
    const estStart = new Date(Date.now() + waitMins * 60_000).toISOString();
    await tx`
      UPDATE appointments
      SET queue_position = ${i + 1},
          estimated_wait_minutes = ${waitMins},
          estimated_start_at = ${estStart},
          updated_at = NOW()
      WHERE aid = ${row.aid}
    `;
  }
}

async function notifyPatientToken(uid: string | null | undefined, aid: string, title: string, body: string, kind: string) {
  if (!uid) return;
  try {
    await notifyOnce({
      uid,
      eventKey: `${kind}:${aid}:${Date.now()}`,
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
  ]),
  date: z.string().optional(),
  aid: z.string().uuid().optional(),
  avg_consult_minutes: z.number().int().min(5).max(60).optional(),
});

export async function GET(request: NextRequest) {
  const auth = await requireDoctor();
  if (!auth.ok) return auth.response;

  const did = auth.data.did;
  const dateParam = request.nextUrl.searchParams.get('date') || todayIst();

  try {
    const [state] = await sql`
      SELECT *
      FROM doctor_queue_state
      WHERE did = ${did} AND queue_date = ${dateParam}::date
      LIMIT 1
    `;

    const tokens = await sql`
      SELECT
        a.aid,
        a.pid,
        a.token_number,
        a.queue_position,
        COALESCE(a.queue_status, 'waiting') AS queue_status,
        a.estimated_wait_minutes,
        a.estimated_start_at,
        a.scheduled_date,
        a.scheduled_time,
        a.status,
        a.chief_complaint,
        COALESCE(a.payment_method, 'online') AS payment_method,
        a.payment_status,
        a.cash_collected_at,
        u.name AS patient_name,
        u.phone AS patient_phone,
        u.profile_image_url AS patient_avatar
      FROM appointments a
      JOIN patients p ON p.pid = a.pid
      JOIN users u ON u.uid = p.uid
      WHERE a.did = ${did}
        AND a.scheduled_date = ${dateParam}::date
        AND a.mode = 'offline'
        AND a.status != 'cancelled'
      ORDER BY a.token_number ASC NULLS LAST, a.scheduled_time ASC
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

    const { action, aid, avg_consult_minutes } = parsed.data;
    const queueDate = (parsed.data.date || todayIst()).slice(0, 10);
    const did = auth.data.did;

    const result = await sql.begin(async (tx: any) => {
      await tx`
        INSERT INTO doctor_queue_state (did, queue_date)
        VALUES (${did}, ${queueDate}::date)
        ON CONFLICT (did, queue_date) DO NOTHING
      `;

      const [state] = await tx`
        SELECT * FROM doctor_queue_state
        WHERE did = ${did} AND queue_date = ${queueDate}::date
        LIMIT 1
      `;
      let avgMins = Math.max(5, Number(state?.avg_consult_minutes || 15));
      let notifiedPatient: { uid: string; aid: string; token: number } | null = null;
      let nextUpPatient: { uid: string; aid: string; token: number } | null = null;

      if (action === 'toggle_pause') {
        await tx`
          UPDATE doctor_queue_state
          SET is_paused = NOT is_paused, updated_at = NOW()
          WHERE did = ${did} AND queue_date = ${queueDate}::date
        `;
      } else if (action === 'set_avg_minutes' && avg_consult_minutes) {
        avgMins = avg_consult_minutes;
        await tx`
          UPDATE doctor_queue_state
          SET avg_consult_minutes = ${avgMins}, updated_at = NOW()
          WHERE did = ${did} AND queue_date = ${queueDate}::date
        `;
        await recomputeRemainingEtas(tx, did, queueDate, avgMins);
      } else if (action === 'call_next') {
        await tx`
          UPDATE appointments
          SET queue_status = 'completed', status = 'completed', completed_at = NOW(), updated_at = NOW()
          WHERE did = ${did}
            AND scheduled_date = ${queueDate}::date
            AND mode = 'offline'
            AND COALESCE(queue_status, 'waiting') = 'in_consultation'
        `;

        const waiting = await tx`
          SELECT a.aid, a.token_number, p.uid
          FROM appointments a
          JOIN patients p ON p.pid = a.pid
          WHERE a.did = ${did}
            AND a.scheduled_date = ${queueDate}::date
            AND a.mode = 'offline'
            AND a.status NOT IN ('completed', 'cancelled')
            AND COALESCE(a.queue_status, 'waiting') = 'waiting'
          ORDER BY a.token_number ASC NULLS LAST, a.scheduled_time ASC
          LIMIT 2
        `;

        if (waiting.length > 0) {
          const current = waiting[0];
          await tx`
            UPDATE appointments
            SET queue_status = 'called', status = 'confirmed', updated_at = NOW()
            WHERE aid = ${current.aid}
          `;
          await tx`
            UPDATE doctor_queue_state
            SET current_token = ${Number(current.token_number || 0)},
                session_started_at = COALESCE(session_started_at, NOW()),
                updated_at = NOW()
            WHERE did = ${did} AND queue_date = ${queueDate}::date
          `;
          notifiedPatient = { uid: current.uid, aid: current.aid, token: Number(current.token_number || 0) };
          if (waiting[1]) {
            nextUpPatient = { uid: waiting[1].uid, aid: waiting[1].aid, token: Number(waiting[1].token_number || 0) };
          }
        }
        await recomputeRemainingEtas(tx, did, queueDate, avgMins);
      } else if (action === 'call_token' && aid) {
        const [apt] = await tx`
          SELECT a.aid, a.token_number, p.uid
          FROM appointments a
          JOIN patients p ON p.pid = a.pid
          WHERE a.aid = ${aid} AND a.did = ${did}
          LIMIT 1
        `;
        if (!apt) throw new Error('Appointment not found');
        await tx`
          UPDATE appointments
          SET queue_status = 'called', status = 'confirmed', updated_at = NOW()
          WHERE aid = ${aid}
        `;
        await tx`
          UPDATE doctor_queue_state
          SET current_token = ${Number(apt.token_number || 0)}, updated_at = NOW()
          WHERE did = ${did} AND queue_date = ${queueDate}::date
        `;
        notifiedPatient = { uid: apt.uid, aid: apt.aid, token: Number(apt.token_number || 0) };
        await recomputeRemainingEtas(tx, did, queueDate, avgMins);
      } else if (action === 'start_consultation' && aid) {
        await tx`
          UPDATE appointments
          SET queue_status = 'in_consultation', status = 'in_progress', start_time = COALESCE(start_time, NOW()), updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        await recomputeRemainingEtas(tx, did, queueDate, avgMins);
      } else if (action === 'complete_consultation' && aid) {
        const [apt] = await tx`
          SELECT start_time FROM appointments WHERE aid = ${aid} AND did = ${did} LIMIT 1
        `;
        await tx`
          UPDATE appointments
          SET queue_status = 'completed', status = 'completed', end_time = NOW(), completed_at = NOW(), updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        if (apt?.start_time) {
          const actualMins = Math.min(60, Math.max(5, Math.round((Date.now() - new Date(apt.start_time).getTime()) / 60_000)));
          avgMins = Math.round(0.7 * avgMins + 0.3 * actualMins);
          await tx`
            UPDATE doctor_queue_state
            SET avg_consult_minutes = ${avgMins}, updated_at = NOW()
            WHERE did = ${did} AND queue_date = ${queueDate}::date
          `;
        }
        await recomputeRemainingEtas(tx, did, queueDate, avgMins);
      } else if (action === 'skip_token' && aid) {
        await tx`
          UPDATE appointments
          SET queue_status = 'skipped', updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        await recomputeRemainingEtas(tx, did, queueDate, avgMins);
      } else if (action === 'requeue_token' && aid) {
        await tx`
          UPDATE appointments
          SET queue_status = 'waiting', updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        await recomputeRemainingEtas(tx, did, queueDate, avgMins);
      } else if (action === 'collect_cash' && aid) {
        await tx`
          UPDATE appointments
          SET payment_status = 'paid',
              payment_method = 'cash',
              cash_collected_at = NOW(),
              cash_collected_by = ${auth.data.uid},
              updated_at = NOW()
          WHERE aid = ${aid} AND did = ${did}
        `;
        await tx`
          UPDATE finance_transactions
          SET status = 'paid', paid_at = NOW(), updated_at = NOW()
          WHERE aid = ${aid} AND payment_method = 'cash'
        `;
      }

      return { notifiedPatient, nextUpPatient };
    });

    if (result.notifiedPatient) {
      await notifyPatientToken(
        result.notifiedPatient.uid,
        result.notifiedPatient.aid,
        `Token #${result.notifiedPatient.token} Called`,
        `Please proceed to the doctor's cabin — Token #${result.notifiedPatient.token} is now being served.`,
        'token_called',
      );
    }
    if (result.nextUpPatient) {
      await notifyPatientToken(
        result.nextUpPatient.uid,
        result.nextUpPatient.aid,
        `You Are Next (Token #${result.nextUpPatient.token})`,
        `Token #${result.nextUpPatient.token} is up next. Please stay near the clinic waiting area.`,
        'token_next',
      );
    }

    return NextResponse.json({ success: true });
  } catch (error: any) {
    console.error('[doctor queue PATCH] error:', error);
    return NextResponse.json({ error: error.message || 'Failed to update queue' }, { status: 500 });
  }
}
