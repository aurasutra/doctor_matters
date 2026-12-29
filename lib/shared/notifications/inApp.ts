import sql from '@/lib/db';
import { getPushReceipts, hasPushTokens, removeInvalidTokens, sendPushToUid } from './push';

export const PATIENT_PUSH_CHANNEL = 'patient-updates-v2';
export const DOCTOR_PUSH_CHANNEL = 'doctor-updates-v2';

export type NotificationType =
    | 'appointment'
    | 'prescription'
    | 'payment'
    | 'general'
    | 'reminder'
    | 'review';

export interface NotificationMetadata {
    event_key?: string;
    image_url?: string | null;
    avatar_url?: string | null;
    doctor_name?: string | null;
    patient_name?: string | null;
    did?: string | null;
    pid?: string | null;
    aid?: string | null;
    appointment_id?: string | null;
    prescription_id?: string | null;
    call_session_id?: string | null;
    refund_id?: string | null;
    message_id?: string | null;
    sender_role?: string | null;
    media_url?: string | null;
    [key: string]: unknown;
}

export interface CreateNotificationInput {
    uid: string;
    title: string;
    body: string;
    type: NotificationType;
    actionUrl?: string | null;
    metadata?: NotificationMetadata;
    eventKey: string;
    push?: boolean;
    pushChannelId?: string;
}

export interface NotificationRow {
    notification_id: string;
    uid: string;
    title: string;
    body: string;
    type: string;
    is_read: boolean;
    action_url: string | null;
    metadata: NotificationMetadata | null;
    created_at: string | Date;
    read_at: string | Date | null;
}

export const NOTIFICATION_URLS = {
    dashboard: '/dashboard',
    appointments: '/dashboard/appointments',
    prescriptions: '/dashboard/prescriptions',
    medications: '/dashboard/medications',
    notifications: '/dashboard/notifications',
    profile: '/dashboard/profile',
    videoCall: (aid: string) => `/dashboard/video-call/${aid}`,
    chat: (aid: string) => `/dashboard/chat/${aid}`,
    doctorChat: (aid: string) => `/chat/${aid}`,
} as const;

const PUSH_DISPATCHED_AT_KEY = 'push_dispatched_at';
const PUSH_CLAIM_TOKEN_KEY = 'push_claim_token';
const PUSH_DELIVERED_AT_KEY = 'push_delivered_at';
const PUSH_ATTEMPTS_KEY = 'push_attempts';
const PUSH_LAST_ERROR_KEY = 'push_last_error';
const PUSH_TICKETS_KEY = 'push_tickets';
const PUSH_MAX_ATTEMPTS = 5;
const PUSH_RETRY_COOLDOWN_MINUTES = 5;

function summarizePushError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error ?? 'unknown error');
    return raw.replace(/((?:Expo|Exponent)PushToken)\[[^\]]+\]/g, 'push-token').slice(0, 400);
}

async function resolveDefaultPushChannel(uid: string): Promise<string> {
    try {
        const rows = await sql`SELECT 1 FROM doctors WHERE uid = ${uid} LIMIT 1`;
        return rows.length > 0 ? DOCTOR_PUSH_CHANNEL : PATIENT_PUSH_CHANNEL;
    } catch {
        return PATIENT_PUSH_CHANNEL;
    }
}

async function pruneReceiptTokens(notification: NotificationRow): Promise<void> {
    const meta = notification.metadata || {};
    const refs = Array.isArray(meta.push_tickets)
        ? (meta.push_tickets as Array<{ id?: string; token?: string }>)
        : [];
    const ticketIds = refs
        .map((r) => (r && typeof r.id === 'string' ? r.id : ''))
        .filter(Boolean)
        .slice(0, 100);
    if (ticketIds.length === 0) return;

    try {
        const result = await Promise.race([
            getPushReceipts(ticketIds),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
        ]);
        const receipts = (result as any)?.data;
        if (!receipts || typeof receipts !== 'object') return;

        const deadIds = new Set<string>();
        for (const id of ticketIds) {
            const receipt = receipts[id];
            if (receipt?.status === 'error' && receipt?.details?.error === 'DeviceNotRegistered') {
                deadIds.add(id);
            }
        }
        if (deadIds.size === 0) return;

        const deadTokens = Array.from(new Set(
            refs
                .filter((r) => r && r.id && deadIds.has(r.id) && typeof r.token === 'string')
                .map((r) => r.token as string),
        ));
        await removeInvalidTokens(deadTokens);
    } catch (error) {
        console.warn('[notifications] receipt token pruning skipped:', error instanceof Error ? error.message : error);
    }
}

function sanitizeMetadataUrl(val: unknown): string | null | undefined {
    if (val === undefined) return undefined;
    if (val === null) return null;
    if (typeof val !== 'string') return null;
    const trimmed = val.trim();
    if (!trimmed || trimmed.startsWith('data:')) return null;
    return trimmed;
}

export async function createNotificationOnce(
    db: any,
    input: CreateNotificationInput,
): Promise<{ notification: NotificationRow | null; created: boolean }> {
    const rawMeta = input.metadata || {};
    const metadata: NotificationMetadata = {
        ...rawMeta,
        ...(rawMeta.image_url !== undefined ? { image_url: sanitizeMetadataUrl(rawMeta.image_url) } : {}),
        ...(rawMeta.avatar_url !== undefined ? { avatar_url: sanitizeMetadataUrl(rawMeta.avatar_url) } : {}),
        ...(rawMeta.media_url !== undefined ? { media_url: sanitizeMetadataUrl(rawMeta.media_url) } : {}),
        ...(input.pushChannelId ? { push_channel: input.pushChannelId } : {}),
        event_key: input.eventKey,
    };

    const rows = await db`
        INSERT INTO notifications (uid, title, body, type, action_url, metadata)
        VALUES (
            ${input.uid},
            ${input.title},
            ${input.body},
            ${input.type},
            ${input.actionUrl || null},
            ${metadata}
        )
        ON CONFLICT (uid, ((metadata ->> 'event_key')))
            WHERE metadata ? 'event_key'
        DO NOTHING
        RETURNING *
    `;

    const createdNotification = (rows[0] as NotificationRow | undefined) || null;
    if (createdNotification) return { notification: createdNotification, created: true };

    // A GET/reconciliation can create the row before the event producer sends
    // the push. Return the existing row so notifyOnce can still dispatch it.
    const existing = await db`
        SELECT *
        FROM notifications
        WHERE uid = ${input.uid}
          AND metadata ->> 'event_key' = ${input.eventKey}
        ORDER BY created_at DESC
        LIMIT 1
    `;
    return {
        notification: (existing[0] as NotificationRow | undefined) || null,
        created: false,
    };
}

async function claimPushDispatch(
    db: any,
    notificationId: string,
    channelId?: string,
): Promise<{ notification: NotificationRow; claimToken: string } | null> {
    const claimToken = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const rows = await db`
        UPDATE notifications
        SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object(
            ${PUSH_DISPATCHED_AT_KEY}::text, ${new Date().toISOString()}::text,
            ${PUSH_CLAIM_TOKEN_KEY}::text, ${claimToken}::text,
            ${PUSH_ATTEMPTS_KEY}::text,
                (COALESCE((metadata ->> ${PUSH_ATTEMPTS_KEY}::text)::int, 0) + 1)::text
        ) || CASE WHEN ${channelId ?? null}::text IS NOT NULL
            THEN jsonb_build_object('push_channel', ${channelId ?? null}::text)
            ELSE '{}'::jsonb END
        WHERE notification_id = ${notificationId}
          AND COALESCE(metadata ->> ${PUSH_DELIVERED_AT_KEY}::text, '') = ''
          AND COALESCE((metadata ->> ${PUSH_ATTEMPTS_KEY}::text)::int, 0) < ${PUSH_MAX_ATTEMPTS}
          AND COALESCE(
                (NULLIF(metadata ->> ${PUSH_DISPATCHED_AT_KEY}::text, ''))::timestamptz,
                'epoch'::timestamptz
              ) < NOW() - make_interval(mins => ${PUSH_RETRY_COOLDOWN_MINUTES}::int)
        RETURNING *
    `;

    const notification = rows[0] as NotificationRow | undefined;
    return notification ? { notification, claimToken } : null;
}

async function releasePushDispatch(
    db: any,
    notificationId: string,
    claimToken: string,
    errorSummary?: string,
): Promise<void> {
    try {
        if (errorSummary) {
            await db`
                UPDATE notifications
                SET metadata = (COALESCE(metadata, '{}'::jsonb) - ${PUSH_CLAIM_TOKEN_KEY}::text)
                    || jsonb_build_object(${PUSH_LAST_ERROR_KEY}::text, ${errorSummary}::text)
                WHERE notification_id = ${notificationId}
                  AND metadata ->> ${PUSH_CLAIM_TOKEN_KEY}::text = ${claimToken}
            `;
            return;
        }
        await db`
            UPDATE notifications
            SET metadata = COALESCE(metadata, '{}'::jsonb)
                - ${PUSH_CLAIM_TOKEN_KEY}::text
            WHERE notification_id = ${notificationId}
              AND metadata ->> ${PUSH_CLAIM_TOKEN_KEY}::text = ${claimToken}
        `;
    } catch (error) {
        console.error('[notifications] failed to release push claim:', error);
    }
}

async function markPushDelivered(
    db: any,
    notificationId: string,
    claimToken: string,
    tickets: Array<{ id?: string; token?: string }> = [],
): Promise<void> {
    try {
        const ticketRefs = tickets
            .filter((t) => t && typeof t.id === 'string')
            .slice(0, 100)
            .map((t) => ({ id: t.id, ...(t.token ? { token: t.token } : {}) }));
        await db`
            UPDATE notifications
            SET metadata = (COALESCE(metadata, '{}'::jsonb)
                - ${PUSH_CLAIM_TOKEN_KEY}::text
                - ${PUSH_LAST_ERROR_KEY}::text)
                || jsonb_build_object(
                    ${PUSH_DELIVERED_AT_KEY}::text, ${new Date().toISOString()}::text,
                    ${PUSH_TICKETS_KEY}::text, ${JSON.stringify(ticketRefs)}::jsonb
                )
            WHERE notification_id = ${notificationId}
              AND metadata ->> ${PUSH_CLAIM_TOKEN_KEY}::text = ${claimToken}
        `;
    } catch (error) {
        console.error('[notifications] failed to mark push delivered:', error);
    }
}

export async function dispatchNotificationPush(
    notification: NotificationRow,
    channelId?: string,
): Promise<void> {
    const metadata = notification.metadata || {};
    const metaChannel = typeof metadata.push_channel === 'string' && metadata.push_channel.trim()
        ? metadata.push_channel.trim()
        : undefined;
    const resolvedChannel = channelId || metaChannel || await resolveDefaultPushChannel(notification.uid);

    // Do not consume the one-shot push claim before the recipient has a
    // registered device. Notifications raised before first token registration
    // must stay eligible for a later retry instead of being marked dispatched.
    if (!(await hasPushTokens(notification.uid))) return;

    const claimed = await claimPushDispatch(sql, notification.notification_id, resolvedChannel);
    if (!claimed) return;

    const claimedMetadata = claimed.notification.metadata || {};
    const aidValue = claimedMetadata.aid || claimedMetadata.appointment_id || null;
    const isCallSignal = resolvedChannel === 'calls'
        || claimedMetadata.kind === 'video_call'
        || claimedMetadata.event === 'ringing'
        || claimedMetadata.event === 'active';
    const fallbackUrlByType: Record<string, string> = {
        appointment: NOTIFICATION_URLS.appointments,
        prescription: NOTIFICATION_URLS.prescriptions,
        reminder: NOTIFICATION_URLS.medications,
    };
    const url = (isCallSignal && aidValue)
        ? NOTIFICATION_URLS.videoCall(String(aidValue))
        : claimed.notification.action_url
            || fallbackUrlByType[claimed.notification.type]
            || NOTIFICATION_URLS.notifications;
    const imageUrl = typeof claimedMetadata.image_url === 'string'
        ? claimedMetadata.image_url
        : typeof claimedMetadata.media_url === 'string'
            ? claimedMetadata.media_url
            : undefined;
    try {
        const tickets = await sendPushToUid(claimed.notification.uid, {
            title: claimed.notification.title,
            body: claimed.notification.body,
            channelId: resolvedChannel,
            imageUrl,
            data: {
                url,
                notification_id: claimed.notification.notification_id,
                type: isCallSignal ? 'video_call' : claimed.notification.type,
                kind: typeof claimedMetadata.kind === 'string'
                    ? claimedMetadata.kind
                    : (isCallSignal ? 'video_call' : null),
                event: typeof claimedMetadata.event === 'string' ? claimedMetadata.event : null,
                aid: aidValue,
                event_key: claimedMetadata.event_key || null,
            },
        });
        const delivered = tickets.some((ticket) => ticket.status === 'ok');
        if (!delivered) {
            const failed = tickets.find((ticket) => ticket.status !== 'ok');
            const reason = failed
                ? String(failed.details?.error || failed.message || 'Expo push ticket error')
                : 'Expo push did not accept any device token';
            throw new Error(reason);
        }
        await markPushDelivered(sql, notification.notification_id, claimed.claimToken, tickets);
    } catch (error) {
        await releasePushDispatch(sql, notification.notification_id, claimed.claimToken, summarizePushError(error));
        throw error;
    }
}

export async function notifyOnce(
    input: CreateNotificationInput,
): Promise<{ notification: NotificationRow | null; created: boolean }> {
    const result = await createNotificationOnce(sql, input);
    if (result.notification && input.push !== false) {
        try {
            await dispatchNotificationPush(result.notification, input.pushChannelId);
        } catch (error) {
            console.warn('[notifications] push dispatch failed, leaving row for retry:', error);
        }
    }
    return result;
}

// Notifications raised before a device registers its push token were left with
// no claim and no delivery. Flush the recent ones once a token becomes known.
export async function flushPendingPushes(uid: string, limit = 25): Promise<void> {
    try {
        const ticketed = await sql<NotificationRow[]>`
            SELECT *
            FROM notifications
            WHERE uid = ${uid}
              AND metadata ? 'push_tickets'
              AND created_at >= NOW() - interval '7 days'
            ORDER BY created_at DESC
            LIMIT 2
        `;
        for (const row of ticketed) {
            await pruneReceiptTokens(row);
        }
    } catch (receiptError) {
        console.warn('[notifications] receipt cleanup skipped:', receiptError instanceof Error ? receiptError.message : receiptError);
    }

    const rows = await sql<NotificationRow[]>`
        SELECT *
        FROM notifications
        WHERE uid = ${uid}
          AND metadata ? 'event_key'
          AND COALESCE(metadata ->> ${PUSH_DELIVERED_AT_KEY}::text, '') = ''
          AND COALESCE((metadata ->> ${PUSH_ATTEMPTS_KEY}::text)::int, 0) < ${PUSH_MAX_ATTEMPTS}
          AND COALESCE(
                (NULLIF(metadata ->> ${PUSH_DISPATCHED_AT_KEY}::text, ''))::timestamptz,
                'epoch'::timestamptz
              ) < NOW() - make_interval(mins => ${PUSH_RETRY_COOLDOWN_MINUTES}::int)
          AND created_at >= NOW() - interval '7 days'
        ORDER BY created_at ASC
        LIMIT ${limit}
    `;
    for (const notification of rows) {
        try {
            await dispatchNotificationPush(notification);
        } catch (error) {
            console.warn('[notifications] pending push flush failed:', error);
        }
    }
}

export async function notifyMany(
    inputs: CreateNotificationInput[],
): Promise<NotificationRow[]> {
    const created: NotificationRow[] = [];
    for (const input of inputs) {
        const result = await notifyOnce(input);
        if (result.notification) created.push(result.notification);
    }
    return created;
}
