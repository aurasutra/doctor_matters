import type { Href } from 'expo-router';

/**
 * Maps notification payloads (URLs or data types) to their matching mobile screens.
 */
export function toMobileNotificationHref(
  url?: string | null,
  data?: Record<string, any> | null,
): Href | null {
  const aid = data?.aid || data?.appointment_id || data?.appointmentId || null;
  const type = String(data?.type || '').toLowerCase();
  const kind = String(data?.kind || '').toLowerCase();
  const event = String(data?.event || '').toLowerCase();

  if ((type === 'video_call' || kind === 'video_call' || event === 'ringing' || event === 'active') && aid) {
    return `/video-call?aid=${encodeURIComponent(String(aid))}` as Href;
  }

  if (kind === 'chat' && aid) {
    return `/chat/${encodeURIComponent(String(aid))}` as Href;
  }

  if (type === 'prescription') {
    return '/(dashboard)/prescriptions' as Href;
  }

  if (type === 'payment' || type === 'wallet' || type === 'payout') {
    return '/(dashboard)/finance' as Href;
  }

  if (!url) {
    if (type === 'appointment' && aid) return '/(dashboard)' as Href;
    return '/(dashboard)' as Href;
  }

  const trimmed = url.trim();
  if (!trimmed) return '/(dashboard)' as Href;

  if (trimmed === '/dashboard' || trimmed === '/dashboard/') {
    return '/(dashboard)' as Href;
  }

  const withoutDashboard = trimmed.startsWith('/dashboard')
    ? trimmed.slice('/dashboard'.length)
    : trimmed;

  const path = withoutDashboard.startsWith('/')
    ? withoutDashboard
    : `/${withoutDashboard}`;

  if (path === '/appointments' || path.startsWith('/appointments/')) {
    return '/(dashboard)' as Href;
  }

  if (path === '/notifications' || path.startsWith('/notifications/')) {
    return '/(dashboard)/notifications' as Href;
  }

  const chatMatch = path.match(/^\/chat\/([^/?#]+)$/);
  if (chatMatch) {
    return `/chat/${encodeURIComponent(decodeURIComponent(chatMatch[1]))}` as Href;
  }

  const videoCallMatch = path.match(/^\/video-call\/([^/]+)$/);
  if (videoCallMatch) {
    return `/video-call?aid=${encodeURIComponent(decodeURIComponent(videoCallMatch[1]))}` as Href;
  }

  if (path === '/prescriptions' || path.startsWith('/prescriptions/')) {
    return '/(dashboard)/prescriptions' as Href;
  }

  if (path === '/finance' || path.startsWith('/finance/')) {
    return '/(dashboard)/finance' as Href;
  }

  return path as Href;
}
