import { NextResponse } from 'next/server';
import sql from '@/lib/db';
import { requireSessionUser } from '@/lib/authz';
import {
  DOCTOR_PUSH_CHANNEL,
  NOTIFICATION_URLS,
  notifyOnce,
  PATIENT_PUSH_CHANNEL,
} from '@/lib/shared/notifications/inApp';

export async function GET(
  req: Request,
  { params }: { params: Promise<{ aid: string }> }
) {
  const { aid } = await params;
  if (!aid) {
    return NextResponse.json({ success: false, error: 'Appointment ID required' }, { status: 400 });
  }

  const auth = await requireSessionUser();
  if (!auth.ok) return auth.response;
  const user = auth.data;

  try {
    const [appointment] = await sql`
      SELECT
        a.aid, a.mode, a.status,
        p.uid as patient_uid,
        d.uid as doctor_uid
      FROM appointments a
      JOIN patients p ON a.pid = p.pid
      JOIN doctors d ON a.did = d.did
      WHERE a.aid = ${aid}
      LIMIT 1
    `;

    if (!appointment) {
      return NextResponse.json({ success: false, error: 'Appointment not found' }, { status: 404 });
    }

    if (user.uid !== appointment.patient_uid && user.uid !== appointment.doctor_uid && user.role !== 'admin') {
      return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 403 });
    }

    return NextResponse.json({
      success: true,
      mode: appointment.mode,
      status: appointment.status,
    });
  } catch (err: any) {
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ aid: string }> }
) {
  const { aid } = await params;
  if (!aid) {
    return NextResponse.json({ success: false, error: 'Appointment ID required' }, { status: 400 });
  }

  const auth = await requireSessionUser();
  if (!auth.ok) return auth.response;
  const user = auth.data;

  try {
    const body = await req.json().catch(() => ({}));
    const action = String(body.action || '').trim().toLowerCase(); // 'request' | 'confirm'
    const rawTarget = String(body.targetMode || '').trim().toLowerCase();
    const targetMode = rawTarget === 'in_person' || rawTarget === 'in-clinic' || rawTarget === 'offline' ? 'offline' : 'online';

    // Verify appointment access
    const [appointment] = await sql`
      SELECT 
        a.aid, a.status, a.mode,
        p.pid, pu.uid as patient_uid, pu.name as patient_name,
        d.did, du.uid as doctor_uid, du.name as doctor_name
      FROM appointments a
      JOIN patients p ON a.pid = p.pid
      JOIN users pu ON p.uid = pu.uid
      JOIN doctors d ON a.did = d.did
      JOIN users du ON d.uid = du.uid
      WHERE a.aid = ${aid}
      LIMIT 1
    `;

    if (!appointment) {
      return NextResponse.json({ success: false, error: 'Appointment not found' }, { status: 404 });
    }

    const isPatient = user.uid === appointment.patient_uid;
    const isDoctor = user.uid === appointment.doctor_uid;

    if (!isPatient && !isDoctor) {
      return NextResponse.json({ success: false, error: 'Unauthorized to change consultation mode' }, { status: 403 });
    }

    const targetModeDisplay = targetMode === 'online' ? 'Online Video Consultation' : 'In-Clinic Consultation';

    // STRICT BUSINESS RULE: Without confirmation of the patient, the mode will not be changed.
    if (isDoctor) {
      // Doctor can only REQUEST a mode change. Doctor cannot unilaterally change mode.
      if (action !== 'request') {
        return NextResponse.json({
          success: false,
          error: 'Patient confirmation is required to change consultation mode between in-clinic and online.',
        }, { status: 403 });
      }

      // Record a mode-change request message in the chat
      const requestMessage = `ðŸ“‹ Dr. ${appointment.doctor_name} has requested to change the consultation mode to ${targetModeDisplay}. Patient confirmation is required.`;

      const [msg] = await sql`
        INSERT INTO appointment_messages (aid, sender_uid, sender_role, content, created_at)
        VALUES (${aid}, ${user.uid}, 'doctor', ${requestMessage}, NOW())
        RETURNING message_id, aid, sender_uid, sender_role, content, created_at
      `;

      // Notify the patient that doctor requested a mode change
      await notifyOnce({
        uid: appointment.patient_uid,
        eventKey: `mode_request:${aid}:${targetMode}:${Date.now()}`,
        type: 'appointment',
        pushChannelId: PATIENT_PUSH_CHANNEL,
        actionUrl: NOTIFICATION_URLS.chat(aid),
        title: 'Consultation Mode Change Request',
        body: `Dr. ${appointment.doctor_name} requested to switch your consultation to ${targetModeDisplay}. Please open chat to confirm.`,
        metadata: {
          aid,
          kind: 'mode_change_request',
          target_mode: targetMode,
        },
      }).catch((err) => console.warn('[mode route] failed to notify patient:', err));

      return NextResponse.json({
        success: true,
        status: 'requested',
        message: `Mode change request sent to patient. Mode will update only after patient confirmation.`,
        currentMode: appointment.mode,
        chatMessage: msg,
      });
    }

    if (isPatient) {
      // Patient confirmed or initiated the change
      if (action !== 'confirm' && action !== 'change') {
        return NextResponse.json({
          success: false,
          error: 'Invalid action. Patient must explicitly confirm mode change.',
        }, { status: 400 });
      }

      // Update the appointment mode in DB
      await sql`
        UPDATE appointments
        SET mode = ${targetMode}, updated_at = NOW()
        WHERE aid = ${aid}
      `;

      const confirmedMessage = `ðŸ”„ Patient confirmed consultation mode change: Consultation is now ${targetModeDisplay}.`;

      const [msg] = await sql`
        INSERT INTO appointment_messages (aid, sender_uid, sender_role, content, created_at)
        VALUES (${aid}, ${user.uid}, 'patient', ${confirmedMessage}, NOW())
        RETURNING message_id, aid, sender_uid, sender_role, content, created_at
      `;

      // Notify doctor that patient confirmed mode change
      await notifyOnce({
        uid: appointment.doctor_uid,
        eventKey: `mode_confirmed:${aid}:${targetMode}:${Date.now()}`,
        type: 'appointment',
        pushChannelId: DOCTOR_PUSH_CHANNEL,
        actionUrl: NOTIFICATION_URLS.doctorChat(aid),
        title: 'Consultation Mode Confirmed',
        body: `${appointment.patient_name} confirmed consultation mode: ${targetModeDisplay}.`,
        metadata: {
          aid,
          kind: 'mode_change_confirmed',
          new_mode: targetMode,
        },
      }).catch((err) => console.warn('[mode route] failed to notify doctor:', err));

      return NextResponse.json({
        success: true,
        status: 'confirmed',
        mode: targetMode,
        message: `Consultation mode successfully updated to ${targetModeDisplay}.`,
        chatMessage: msg,
      });
    }

    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 403 });
  } catch (err: any) {
    console.error('[mode route] error:', err);
    return NextResponse.json({ success: false, error: err.message || 'Internal server error' }, { status: 500 });
  }
}
