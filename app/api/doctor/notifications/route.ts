import { NextResponse } from 'next/server';
import sql from '@/lib/db';
import { requireDoctor } from '@/lib/authz';
import { dispatchNotificationPush, DOCTOR_PUSH_CHANNEL, type NotificationRow } from '@/lib/shared/notifications/inApp';

export const dynamic = 'force-dynamic';
export const maxDuration = 30;

export async function GET() {
    try {
        const auth = await requireDoctor();
        if (!auth.ok) return auth.response;

        // Sync today's overdue/pending patient adherence alerts in one idempotent SQL statement
        try {
            const todayStr = new Date().toISOString().split('T')[0];
            const inserted = await sql`
                WITH due_doses AS (
                    SELECT DISTINCT ON (pt.pid, ma.medicine_name)
                        pt.pid,
                        u.name AS patient_name,
                        CASE WHEN u.profile_image_url LIKE 'data:%' AND LENGTH(u.profile_image_url) > 2048 THEN NULL ELSE u.profile_image_url END AS patient_image,
                        ma.medicine_name,
                        ma.scheduled_time
                    FROM medication_adherence ma
                    JOIN prescriptions pr ON ma.prescription_id = pr.prescription_id
                    JOIN patients pt ON ma.pid = pt.pid
                    JOIN users u ON pt.uid = u.uid
                    WHERE pr.did = ${auth.data.did}
                      AND ma.scheduled_date = ${todayStr}
                      AND (ma.is_taken IS FALSE OR ma.is_taken IS NULL)
                    ORDER BY pt.pid, ma.medicine_name, ma.scheduled_time ASC
                    LIMIT 5
                )
                INSERT INTO notifications (uid, title, body, type, action_url, is_read, metadata)
                SELECT
                    ${auth.data.uid},
                    'Patient Medication Reminder: ' || COALESCE(patient_name, 'Patient'),
                    COALESCE(patient_name, 'Your patient') || ' has a scheduled dose of ' || medicine_name || ' at ' || LEFT(scheduled_time::text, 5) || '.',
                    'reminder',
                    '/dashboard/notifications',
                    false,
                    jsonb_build_object(
                        'image_url', patient_image,
                        'avatar_url', patient_image,
                        'patient_name', COALESCE(patient_name, 'Patient'),
                        'pid', pid,
                        'push_channel', ${DOCTOR_PUSH_CHANNEL}::text,
                        'event_key', 'doctor:reminder:' || pid::text || ':' || ${todayStr} || ':' || medicine_name
                    )
                FROM due_doses
                ON CONFLICT (uid, ((metadata ->> 'event_key')))
                    WHERE metadata ? 'event_key'
                DO NOTHING
                RETURNING *
            `;
            for (const row of inserted as unknown as NotificationRow[]) {
                await dispatchNotificationPush(row, DOCTOR_PUSH_CHANNEL).catch((pushErr) => {
                    console.warn('[doctor/notifications] reminder push failed:', pushErr instanceof Error ? pushErr.message : pushErr);
                });
            }
        } catch (doseErr) {
            console.error('Failed to sync doctor medication alerts:', doseErr);
        }

        let notifications = await sql`
            SELECT * FROM notifications
            WHERE uid = ${auth.data.uid}
            ORDER BY created_at DESC
            LIMIT 50
        `;

        if (!notifications || notifications.length === 0) {
            // Seed initial notifications for doctor so the page shows real updates
            await sql`
                INSERT INTO notifications (uid, title, body, type, is_read)
                VALUES 
                    (${auth.data.uid}, 'Welcome to Doctor Portal', 'Your practice workspace is active. You can manage consultations, view patient history, and create digital prescriptions.', 'general', false),
                    (${auth.data.uid}, 'Appointments System Active', 'New patient appointment requests and queue notifications will appear here.', 'general', false)
            `;
            notifications = await sql`
                SELECT * FROM notifications
                WHERE uid = ${auth.data.uid}
                ORDER BY created_at DESC
                LIMIT 50
            `;
        }

        // Resolve the patient name/avatar referenced by the page of notifications
        // with two batched queries. The previous implementation queried once (or
        // more) per notification — up to ~300 sequential queries for 50 rows —
        // which saturated the 5-connection pool and made every other route wait
        // ~60s. Batched lookups keep the whole request to a couple of queries.
        const items: any[] = notifications || [];
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

        const parseMeta = (n: any) => {
            let meta = n.metadata;
            if (typeof meta === 'string') {
                try { meta = JSON.parse(meta); } catch {}
            }
            if (typeof meta === 'string') {
                try { meta = JSON.parse(meta); } catch {}
            }
            return meta && typeof meta === 'object' ? meta : {};
        };

        const metas = new Map<any, any>();
        const aids = new Set<string>();
        const pids = new Set<string>();
        for (const n of items) {
            const meta = parseMeta(n);
            metas.set(n, meta);
            const aid = meta?.appointment_id || meta?.aid || null;
            const pid = meta?.pid || null;
            if (aid && UUID_RE.test(String(aid))) aids.add(String(aid));
            if (pid && UUID_RE.test(String(pid))) pids.add(String(pid));
        }

        type PatientInfo = { pid: string; patient_name: string | null; profile_image_url: string | null };
        const byAid = new Map<string, PatientInfo>();
        const byPid = new Map<string, PatientInfo>();

        if (aids.size > 0) {
            const rows: any[] = await sql`
                SELECT a.aid, p.pid, u.name AS patient_name, u.profile_image_url
                FROM appointments a
                JOIN patients p ON a.pid = p.pid
                JOIN users u ON p.uid = u.uid
                WHERE a.aid = ANY(${[...aids]}::uuid[]) AND a.did = ${auth.data.did}
            `;
            for (const row of rows) byAid.set(String(row.aid), row);
        }

        if (pids.size > 0) {
            const rows: any[] = await sql`
                SELECT p.pid, u.name AS patient_name, u.profile_image_url
                FROM patients p
                JOIN users u ON p.uid = u.uid
                WHERE p.pid = ANY(${[...pids]}::uuid[])
                  AND EXISTS (
                      SELECT 1 FROM appointments a
                      WHERE a.pid = p.pid AND a.did = ${auth.data.did}
                  )
            `;
            for (const row of rows) byPid.set(String(row.pid), row);
        }

        const enrichedNotifications = items.map((n: any) => {
            const meta = metas.get(n) || {};
            const appointmentId = meta?.appointment_id || meta?.aid || null;
            const patientId = meta?.pid || null;

            let imageUrl = meta?.image_url || meta?.avatar_url || n.image_url || null;
            let patientName = meta?.patient_name || n.patient_name || null;

            const matched =
                (appointmentId ? byAid.get(String(appointmentId)) : undefined) ||
                (patientId ? byPid.get(String(patientId)) : undefined);
            if (matched) {
                imageUrl = imageUrl || matched.profile_image_url || null;
                patientName = patientName || matched.patient_name;
            }

            return {
                ...n,
                image_url: imageUrl,
                avatar_url: imageUrl,
                patient_name: patientName,
            };
        });

        return NextResponse.json({
            success: true,
            notifications: enrichedNotifications || [],
        });
    } catch (error) {
        console.error('Error fetching doctor notifications:', error);
        return NextResponse.json({ error: 'Failed to fetch notifications' }, { status: 500 });
    }
}
