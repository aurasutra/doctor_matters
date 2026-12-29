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
  const rawUrl = (typeof url === 'string' && url.trim())
    ? url.trim()
    : (typeof data?.url === 'string' && data.url.trim())
      ? data.url.trim()
      : (typeof data?.action_url === 'string' && data.action_url.trim())
        ? data.action_url.trim()
        : '';

  const videoAidFromUrl = rawUrl.match(/\/video-call\/([^/?#]+)/)?.[1] || null;
  if (
    type === 'video_call' ||
    kind === 'video_call' ||
    event === 'ringing' ||
    event === 'active' ||
    Boolean(videoAidFromUrl)
  ) {
    const rawAid = videoAidFromUrl || aid;
    if (rawAid) {
      let decodedAid = String(rawAid);
      try { decodedAid = decodeURIComponent(String(rawAid)); } catch {}
      return `/video-call?aid=${encodeURIComponent(decodedAid)}` as Href;
    }
    return '/(dashboard)' as Href;
  }

  const chatAidFromUrl = rawUrl.match(/\/chat\/([^/?#]+)/)?.[1] || null;
  if (chatAidFromUrl || ((kind === 'chat' || type === 'chat' || kind === 'mode_change_request') && aid)) {
    const rawAid = chatAidFromUrl || aid;
    if (rawAid) {
      let decodedAid = String(rawAid);
      try { decodedAid = decodeURIComponent(String(rawAid)); } catch {}
      return `/chat/${encodeURIComponent(decodedAid)}` as Href;
    }
    return '/(dashboard)' as Href;
  }

  if (type === 'prescription') {
    return '/(dashboard)/prescriptions' as Href;
  }

  if (type === 'payment' || type === 'wallet' || type === 'payout' || type === 'refund') {
    return '/(dashboard)/finance' as Href;
  }

  if (!rawUrl) {
    return '/(dashboard)' as Href;
  }

  if (rawUrl === '/dashboard' || rawUrl === '/dashboard/' || rawUrl === '/') {
    return '/(dashboard)' as Href;
  }

  const withoutDashboard = rawUrl.startsWith('/dashboard')
    ? rawUrl.slice('/dashboard'.length)
    : rawUrl;

  const path = withoutDashboard.startsWith('/')
    ? withoutDashboard
    : `/${withoutDashboard}`;

  if (path === '/appointments' || path.startsWith('/appointments/')) {
    return '/(dashboard)' as Href;
  }

  if (path === '/notifications' || path.startsWith('/notifications/')) {
    if (type === 'appointment' && aid) return '/(dashboard)' as Href;
    return '/(dashboard)/notifications' as Href;
  }

  if (path === '/prescriptions' || path.startsWith('/prescriptions/')) {
    return '/(dashboard)/prescriptions' as Href;
  }

  if (path === '/finance' || path.startsWith('/finance/') || path === '/transactions' || path.startsWith('/transactions/')) {
    return '/(dashboard)/finance' as Href;
  }

  if (path === '/profile' || path.startsWith('/profile/')) {
    return '/(dashboard)/profile' as Href;
  }

  const knownRoot = path.split('/').filter(Boolean)[0];
  const allowedRoots = new Set([
    'explore',
    'finance',
    'notifications',
    'patients',
    'prescriptions',
    'profile',
  ]);
  if (knownRoot && allowedRoots.has(knownRoot)) {
    return `/(dashboard)${path}` as Href;
  }

  return '/(dashboard)' as Href;
}
