import sql from '@/lib/db';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_RECEIPTS_URL = 'https://exp.host/--/api/v2/push/getReceipts';
const PUSH_CHUNK_SIZE = 100;
const PUSH_TIMEOUT_MS = 10000;
const PUSH_MAX_ATTEMPTS = 3;

export interface PushMessage {
    title: string;
    body: string;
    data?: Record<string, unknown>;
    sound?: 'default' | null;
    channelId?: string;
    icon?: string;
    color?: string;
    imageUrl?: string;
}

export interface ExpoTicket {
    status?: 'ok' | 'error';
    id?: string;
    message?: string;
    token?: string;
    details?: {
        error?: string;
        [key: string]: unknown;
    };
}

function isExpoPushToken(token: string): boolean {
    return /^(Exponent|Expo)PushToken\[[^\]]+\]$/.test(token);
}

function normalizeImageUrl(value?: string): string | null {
    if (!value) return null;
    try {
        const url = new URL(value.trim());
        if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
        return url.toString();
    } catch {
        return null;
    }
}

function withServiceAuth(headers: Record<string, string>): Record<string, string> {
    const accessToken = process.env.EXPO_ACCESS_TOKEN;
    if (!accessToken) return headers;
    return { ...headers, Authorization: `Bearer ${accessToken}` };
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function isTransientStatus(status: number): boolean {
    return status === 429 || status >= 500;
}

function retryDelay(response: Response | null, attempt: number): number {
    const header = response?.headers.get('retry-after');
    const seconds = header ? Number(header) : NaN;
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 10000);
    return 400 * Math.pow(2, attempt);
}

export async function removeInvalidTokens(tokens: string[]): Promise<void> {
    if (tokens.length === 0) return;
    try {
        await sql`DELETE FROM push_tokens WHERE token = ANY(${tokens})`;
    } catch (error) {
        console.error('[push] failed to delete invalid tokens:', error);
    }
}

async function sendChunk(tokens: string[], message: PushMessage): Promise<ExpoTicket[]> {
    const imageUrl = normalizeImageUrl(message.imageUrl);
    const payload = tokens.map((to) => ({
        to,
        title: message.title,
        body: message.body,
        sound: message.sound === null ? null : (message.sound || 'default'),
        priority: 'high',
        icon: message.icon || 'notification_icon',
        color: message.color || (message.channelId?.includes('doctor') ? '#208aef' : '#048256'),
        ...(message.channelId ? { channelId: message.channelId } : {}),
        ...(imageUrl ? { richContent: { image: imageUrl } } : {}),
        data: message.data || {},
    }));

    let lastError: unknown;
    for (let attempt = 0; attempt < PUSH_MAX_ATTEMPTS; attempt++) {
        try {
            const response = await fetch(EXPO_PUSH_URL, {
                method: 'POST',
                headers: withServiceAuth({
                    Accept: 'application/json',
                    'Content-Type': 'application/json',
                }),
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(PUSH_TIMEOUT_MS),
            });

            if (!response.ok) {
                const result: any = await response.json().catch(() => null);
                const error = new Error(result?.errors?.[0]?.message || `Expo push HTTP ${response.status}`);
                if (isTransientStatus(response.status) && attempt < PUSH_MAX_ATTEMPTS - 1) {
                    await sleep(retryDelay(response, attempt));
                    continue;
                }
                throw error;
            }

            const result: any = await response.json().catch(() => null);
            if (!result || (result.data === undefined && result.errors?.length)) {
                throw new Error(result?.errors?.[0]?.message || 'Expo push returned an unreadable response');
            }

            const tickets: ExpoTicket[] = Array.isArray(result.data)
                ? result.data
                : result.data
                    ? [result.data]
                    : [];

            const invalid = tickets
                .map((ticket, index) =>
                    ticket.status === 'error' && ticket.details?.error === 'DeviceNotRegistered'
                        ? tokens[index]
                        : null,
                )
                .filter((token): token is string => Boolean(token));

            await removeInvalidTokens(invalid);

            const fatal = tickets.find(
                (ticket) => ticket.status === 'error' && ticket.details?.error !== 'DeviceNotRegistered',
            );
            if (fatal) {
                console.error('[push] Expo rejected notification:', fatal);
            }

            return tickets;
        } catch (error) {
            lastError = error;
            if (attempt < PUSH_MAX_ATTEMPTS - 1) {
                await sleep(retryDelay(null, attempt));
            }
        }
    }

    throw lastError;
}

export async function sendPushToTokens(tokens: string[], message: PushMessage): Promise<ExpoTicket[]> {
    const validTokens = Array.from(new Set(tokens.filter(isExpoPushToken)));
    if (validTokens.length === 0) return [];

    const tickets: ExpoTicket[] = [];
    const errors: unknown[] = [];
    for (let index = 0; index < validTokens.length; index += PUSH_CHUNK_SIZE) {
        const chunk = validTokens.slice(index, index + PUSH_CHUNK_SIZE);
        try {
            const chunkTickets = await sendChunk(chunk, message);
            tickets.push(...chunkTickets.map((ticket, i) =>
                ticket && typeof ticket === 'object'
                    ? { ...ticket, token: chunk[i] }
                    : { status: 'error' as const, message: 'Invalid Expo ticket', token: chunk[i] },
            ));
        } catch (error) {
            errors.push(error);
            console.error('[push] Expo send failed:', error);
        }
    }

    if (errors.length > 0) throw errors[0];
    return tickets;
}

export async function hasPushTokens(uid: string): Promise<boolean> {
    if (!uid) return false;
    const rows = await sql<{ token: string }[]>`
        SELECT token
        FROM push_tokens
        WHERE uid = ${uid}
        LIMIT 1
    `;
    return rows.length > 0;
}

export async function sendPushToUid(uid: string, message: PushMessage): Promise<ExpoTicket[]> {
    if (!uid) return [];
    const rows = await sql<{ token: string }[]>`
        SELECT token
        FROM push_tokens
        WHERE uid = ${uid}
    `;
    return await sendPushToTokens(rows.map((row) => row.token), message);
}

export async function getPushReceipts(ticketIds: string[]): Promise<any> {
    if (ticketIds.length === 0) return null;
    try {
        const response = await fetch(EXPO_RECEIPTS_URL, {
            method: 'POST',
            headers: withServiceAuth({
                Accept: 'application/json',
                'Content-Type': 'application/json',
            }),
            body: JSON.stringify({ ids: ticketIds }),
            signal: AbortSignal.timeout(5000),
        });
        return await response.json();
    } catch (error) {
        console.error('[push] failed to load receipts:', error);
        return null;
    }
}
