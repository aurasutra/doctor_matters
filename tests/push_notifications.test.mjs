import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function loadTsCompiler() {
  const candidates = [
    path.join(repoRoot, 'node_modules/typescript'),
    'D:/doctor_matters/node_modules/typescript',
  ];
  for (const candidate of candidates) {
    try {
      const ts = require(candidate);
      const major = Number(String(ts.version).split('.')[0]);
      if (major >= 5 && major < 7) return ts;
    } catch {}
  }
  throw new Error('A TypeScript 5.x/6.x compiler is required for transpileModule');
}

const ts = loadTsCompiler();
const realFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error('Network fetch is disabled in unit tests');
};
test.after(() => {
  globalThis.fetch = realFetch;
});

function loadTsModule(entryFile, mocks) {
  const cache = new Map();
  function load(absPath) {
    const key = path.resolve(absPath);
    if (cache.has(key)) return cache.get(key).exports;
    const source = fs.readFileSync(key, 'utf8');
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
      },
      fileName: key,
    });
    const mod = { exports: {} };
    cache.set(key, mod);
    const localRequire = (spec) => {
      if (Object.prototype.hasOwnProperty.call(mocks, spec)) return mocks[spec];
      if (spec.startsWith('.')) {
        const base = path.resolve(path.dirname(key), spec);
        for (const cand of [base + '.ts', base, path.join(base, 'index.ts')]) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile() && cand.endsWith('.ts')) {
            return load(cand);
          }
        }
      }
      return require(spec);
    };
    const fn = new Function('require', 'module', 'exports', '__filename', '__dirname', outputText);
    fn(localRequire, mod, mod.exports, key, path.dirname(key));
    return mod.exports;
  }
  return load(entryFile);
}

function paramAtMarker(text, marker) {
  const pos = text.indexOf(marker);
  if (pos < 0) throw new Error('SQL marker not found: ' + marker);
  return text.slice(0, pos).split('?').length - 1;
}

function createInAppHarness() {
  const rows = new Map();
  const doctorsUids = new Set();
  const hasTokensUids = new Set();
  let seq = 0;

  const state = {
    pushCalls: [],
    removedTokens: [],
    receiptsCalls: [],
    sendImpl: null,
    receiptsImpl: null,
  };

  async function mockSql(strings, ...values) {
    const text = strings.join(' ? ').replace(/\s+/g, ' ').trim();

    if (text.startsWith('SELECT 1 FROM doctors WHERE uid = ')) {
      return doctorsUids.has(values[0]) ? [{ found: 1 }] : [];
    }

    if (text.startsWith('INSERT INTO notifications')) {
      const [uid, title, body, type, actionUrl, metadata] = values;
      for (const r of rows.values()) {
        if (r.uid === uid && r.metadata?.event_key === metadata?.event_key) return [];
      }
      const row = {
        notification_id: 'notif-' + (++seq),
        uid,
        title,
        body,
        type,
        is_read: false,
        action_url: actionUrl,
        metadata: structuredClone(metadata),
        created_at: new Date().toISOString(),
        read_at: null,
      };
      rows.set(row.notification_id, row);
      return [structuredClone(row)];
    }

    if (text.startsWith('SELECT * FROM notifications') && text.includes('metadata ->>')) {
      const [uid, eventKey] = values;
      for (const r of rows.values()) {
        if (r.uid === uid && r.metadata?.event_key === eventKey) return [structuredClone(r)];
      }
      return [];
    }

    if (text.startsWith('UPDATE notifications') && text.includes('RETURNING *')) {
      const notificationId = values[paramAtMarker(text, 'WHERE notification_id = ')];
      const claimToken = values[values.indexOf('push_claim_token') + 1];
      const nowIso = values[values.indexOf('push_dispatched_at') + 1];
      const channelId = values[paramAtMarker(text, "'push_channel', ")];
      const r = rows.get(notificationId);
      if (!r) return [];
      const meta = r.metadata || {};
      if (meta.push_delivered_at) return [];
      if (Number(meta.push_attempts || 0) >= 5) return [];
      if (meta.push_dispatched_at) {
        const elapsed = Date.now() - new Date(meta.push_dispatched_at).getTime();
        if (elapsed < 5 * 60 * 1000) return [];
      }
      meta.push_dispatched_at = nowIso;
      meta.push_claim_token = claimToken;
      meta.push_attempts = String(Number(meta.push_attempts || 0) + 1);
      if (channelId !== null && channelId !== undefined) meta.push_channel = channelId;
      r.metadata = meta;
      return [structuredClone(r)];
    }

    if (text.startsWith('UPDATE notifications') && values.includes('push_tickets')) {
      const notificationId = values[paramAtMarker(text, 'WHERE notification_id = ')];
      const claimToken = values[values.length - 1];
      const deliveredIso = values[values.indexOf('push_delivered_at') + 1];
      const ticketsJson = values[values.indexOf('push_tickets') + 1];
      const r = rows.get(notificationId);
      if (r && r.metadata?.push_claim_token === claimToken) {
        const meta = { ...r.metadata };
        delete meta.push_claim_token;
        delete meta.push_last_error;
        meta.push_delivered_at = deliveredIso;
        meta.push_tickets = JSON.parse(ticketsJson);
        r.metadata = meta;
      }
      return [];
    }

    if (text.startsWith('UPDATE notifications') && values.includes('push_last_error')) {
      const notificationId = values[paramAtMarker(text, 'WHERE notification_id = ')];
      const claimToken = values[values.length - 1];
      const errorSummary = values[values.indexOf('push_last_error') + 1];
      const r = rows.get(notificationId);
      if (r && r.metadata?.push_claim_token === claimToken) {
        const meta = { ...r.metadata };
        delete meta.push_claim_token;
        meta.push_last_error = errorSummary;
        r.metadata = meta;
      }
      return [];
    }

    if (text.startsWith('UPDATE notifications') && values.includes('push_claim_token')) {
      const notificationId = values[paramAtMarker(text, 'WHERE notification_id = ')];
      const claimToken = values[values.length - 1];
      const r = rows.get(notificationId);
      if (r && r.metadata?.push_claim_token === claimToken) {
        const meta = { ...r.metadata };
        delete meta.push_claim_token;
        r.metadata = meta;
      }
      return [];
    }

    if (text.startsWith('SELECT *') && text.includes('push_tickets')) {
      const uid = values[0];
      return [...rows.values()]
        .filter((r) => r.uid === uid && Array.isArray(r.metadata?.push_tickets))
        .slice(0, 2)
        .map((r) => structuredClone(r));
    }

    if (text.startsWith('SELECT *') && text.includes('push_delivered_at')) {
      const uid = values[0];
      return [...rows.values()]
        .filter((r) => r.uid === uid && r.metadata?.event_key && !r.metadata?.push_delivered_at)
        .map((r) => structuredClone(r));
    }

    throw new Error('Unexpected SQL in inApp test: ' + text);
  }

  const pushMock = {
    __esModule: true,
    hasPushTokens: async (uid) => hasTokensUids.has(uid),
    sendPushToUid: async (uid, msg) => {
      state.pushCalls.push({ uid, msg });
      if (state.sendImpl) return state.sendImpl(uid, msg);
      return [{ id: 'ticket-' + state.pushCalls.length, status: 'ok', token: 'ExponentPushToken[tok-' + state.pushCalls.length + ']' }];
    },
    getPushReceipts: async (ids) => {
      state.receiptsCalls.push(ids);
      if (state.receiptsImpl) return state.receiptsImpl(ids);
      return { data: {} };
    },
    removeInvalidTokens: async (tokens) => {
      state.removedTokens.push(tokens);
    },
  };

  const mod = loadTsModule(path.join(repoRoot, 'lib/shared/notifications/inApp.ts'), {
    '@/lib/db': { __esModule: true, default: mockSql },
    './push': pushMock,
  });

  return {
    ...mod,
    rows,
    doctorsUids,
    hasTokensUids,
    state,
    stored: (id) => rows.get(id),
  };
}

function loadDoctorRoute() {
  return loadTsModule(path.join(repoRoot, 'mobile/src/lib/notificationRoute.ts'), {});
}

test('doctor notificationRoute maps call, chat, and dashboard deep links to real mobile routes', () => {
  const { toMobileNotificationHref: href } = loadDoctorRoute();

  assert.equal(href('/dashboard/video-call/AID-123', { type: 'appointment', url: '/dashboard/video-call/AID-123', aid: 'AID-123', event: 'ringing' }), '/video-call?aid=AID-123');
  assert.equal(href(null, { type: 'video_call', aid: 'AID-77' }), '/video-call?aid=AID-77');
  assert.equal(href(null, { type: 'appointment', event: 'active', appointment_id: 'AID-78' }), '/video-call?aid=AID-78');
  assert.equal(href('/video-call/AID-9', null), '/video-call?aid=AID-9');
  assert.equal(href(null, { event: 'ringing' }), '/(dashboard)');

  assert.equal(href(null, { kind: 'chat', aid: 'AID-5' }), '/chat/AID-5');
  assert.equal(href(null, { type: 'chat', appointment_id: 'AID-6' }), '/chat/AID-6');
  assert.equal(href('/dashboard/chat/AID%204', { type: 'appointment' }), '/chat/AID%204');
  assert.equal(href(null, { kind: 'chat' }), '/(dashboard)');

  assert.equal(href(null, { type: 'prescription' }), '/(dashboard)/prescriptions');
  assert.equal(href(null, { type: 'payment' }), '/(dashboard)/finance');
  assert.equal(href('/dashboard/finance', { type: 'general' }), '/(dashboard)/finance');
  assert.equal(href('/dashboard/transactions', { type: 'general' }), '/(dashboard)/finance');

  assert.equal(href('/dashboard/appointments', { type: 'appointment' }), '/(dashboard)');
  assert.equal(href('/dashboard/notifications', { type: 'appointment', aid: 'AID-1' }), '/(dashboard)');
  assert.equal(href('/dashboard/notifications', { type: 'general' }), '/(dashboard)/notifications');
  assert.equal(href('/dashboard/prescriptions', { type: 'general' }), '/(dashboard)/prescriptions');
  assert.equal(href('/dashboard/patients/PAT-1', { type: 'general' }), '/(dashboard)/patients/PAT-1');
  assert.equal(href(null, { type: 'general', url: '/dashboard/explore' }), '/(dashboard)/explore');
  assert.equal(href('/dashboard/unknown-screen', { type: 'general' }), '/(dashboard)');
  assert.equal(href(null, { type: 'appointment' }), '/(dashboard)');
  assert.equal(href(null, null), '/(dashboard)');
});

test('doctor doseNotifications ignores null cold-start/tap responses and rejected cold-start lookup', async () => {
  function runWithNotifications(Notifications) {
    const navigateCalls = [];
    const mod = loadTsModule(path.join(repoRoot, 'mobile/src/lib/doseNotifications.ts'), {
      'react-native': { Platform: { OS: 'android' } },
      './notificationChannels': { ensurePushChannel: async () => {}, isExpoGo: false },
      'expo-notifications': Notifications,
    });
    const unsubscribe = mod.subscribeToDoseNotificationTaps((url, data) => navigateCalls.push({ url, data }));
    return { navigateCalls, unsubscribe };
  }

  const removed = [];
  let liveListener = null;
  {
    const { navigateCalls, unsubscribe } = runWithNotifications({
      getLastNotificationResponseAsync: async () => null,
      clearLastNotificationResponseAsync: async () => { throw new Error('should not be called on null response'); },
      addNotificationResponseReceivedListener: (cb) => {
        liveListener = cb;
        return { remove: () => removed.push('one') };
      },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(navigateCalls.length, 0);
    liveListener(null);
    liveListener(undefined);
    assert.equal(navigateCalls.length, 0);
    unsubscribe();
    assert.deepEqual(removed, ['one']);
  }

  {
    const { navigateCalls } = runWithNotifications({
      getLastNotificationResponseAsync: async () => ({
        notification: { request: { content: { data: { url: '/medications', kind: 'dose' } } } },
      }),
      clearLastNotificationResponseAsync: async () => { throw new Error('simulated clear failure'); },
      addNotificationResponseReceivedListener: () => ({ remove: () => {} }),
    });
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(navigateCalls, [{ url: '/medications', data: { url: '/medications', kind: 'dose' } }]);
  }

  {
    const { navigateCalls } = runWithNotifications({
      getLastNotificationResponseAsync: async () => { throw new Error('native module unavailable'); },
      addNotificationResponseReceivedListener: () => ({ remove: () => {} }),
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(navigateCalls.length, 0);
  }
});

test('inApp resolves default push channel by recipient role and honors explicit channel', async () => {
  const h = createInAppHarness();
  h.doctorsUids.add('doc-user-1');
  h.hasTokensUids.add('doc-user-1').add('pat-user-1');

  await h.notifyOnce({ uid: 'doc-user-1', title: 'T', body: 'B', type: 'general', eventKey: 'e-doc' });
  await h.notifyOnce({ uid: 'pat-user-1', title: 'T', body: 'B', type: 'general', eventKey: 'e-pat' });
  await h.notifyOnce({ uid: 'doc-user-1', title: 'T', body: 'B', type: 'general', eventKey: 'e-doc-explicit', pushChannelId: h.PATIENT_PUSH_CHANNEL });

  assert.equal(h.state.pushCalls[0].msg.channelId, 'doctor-updates-v2');
  assert.equal(h.state.pushCalls[1].msg.channelId, 'patient-updates-v2');
  assert.equal(h.state.pushCalls[2].msg.channelId, 'patient-updates-v2');
});

test('inApp non-call notifications with aid never fall back to video-call URLs', async () => {
  const h = createInAppHarness();
  h.hasTokensUids.add('u1');

  const cases = [
    ['appointment', '/dashboard/appointments'],
    ['prescription', '/dashboard/prescriptions'],
    ['reminder', '/dashboard/medications'],
    ['general', '/dashboard/notifications'],
    ['payment', '/dashboard/notifications'],
  ];
  for (const [type, expectedUrl] of cases) {
    await h.notifyOnce({ uid: 'u1', title: 'T', body: 'B', type, eventKey: 'noncall-' + type, metadata: { aid: 'AID-123' } });
    const call = h.state.pushCalls[h.state.pushCalls.length - 1];
    assert.equal(call.msg.data.url, expectedUrl, type + ' url');
    assert.equal(call.msg.data.type, type);
    assert.equal(call.msg.data.aid, 'AID-123');
    assert.ok(!call.msg.data.url.includes('video-call'));
  }

  await h.notifyOnce({
    uid: 'u1', title: 'Chat', body: 'Hi', type: 'general',
    actionUrl: '/dashboard/chat/AID-123', eventKey: 'noncall-explicit',
    metadata: { aid: 'AID-123', kind: 'chat' },
  });
  const explicitCall = h.state.pushCalls[h.state.pushCalls.length - 1];
  assert.equal(explicitCall.msg.data.url, '/dashboard/chat/AID-123');
  assert.equal(explicitCall.msg.data.kind, 'chat');
});

test('inApp call signals carry video_call payload and video-call deep link on calls channel', async () => {
  const h = createInAppHarness();
  h.hasTokensUids.add('u1');

  await h.notifyOnce({
    uid: 'u1', title: 'Incoming call', body: 'Dr calling', type: 'appointment',
    eventKey: 'call-1', pushChannelId: 'calls',
    metadata: { aid: 'AID-9', kind: 'video_call', event: 'ringing' },
  });
  const call = h.state.pushCalls[0];
  assert.equal(call.msg.channelId, 'calls');
  assert.equal(call.msg.data.url, '/dashboard/video-call/AID-9');
  assert.equal(call.msg.data.type, 'video_call');
  assert.equal(call.msg.data.kind, 'video_call');
  assert.equal(call.msg.data.event, 'ringing');
  assert.equal(call.msg.data.aid, 'AID-9');
});

test('inApp success bookkeeping sets delivery & tickets, dedupes event_key pushes', async () => {
  const h = createInAppHarness();
  h.hasTokensUids.add('u1');

  const first = await h.notifyOnce({ uid: 'u1', title: 'Booked', body: 'Confirmed', type: 'appointment', eventKey: 'appt-1', pushChannelId: h.PATIENT_PUSH_CHANNEL });
  assert.equal(first.created, true);
  const meta = h.stored(first.notification.notification_id).metadata;
  assert.ok(meta.push_delivered_at);
  assert.equal(meta.push_claim_token, undefined);
  assert.equal(meta.push_last_error, undefined);
  assert.equal(meta.push_channel, 'patient-updates-v2');
  assert.deepEqual(meta.push_tickets, [{ id: 'ticket-1', token: 'ExponentPushToken[tok-1]' }]);

  const second = await h.notifyOnce({ uid: 'u1', title: 'Booked', body: 'Confirmed', type: 'appointment', eventKey: 'appt-1', pushChannelId: h.PATIENT_PUSH_CHANNEL });
  assert.equal(second.created, false);
  assert.equal(second.notification.notification_id, first.notification.notification_id);
  assert.equal(h.state.pushCalls.length, 1, 'already delivered push must not be sent twice');
});

test('inApp failure stores push_last_error, clears claim, leaves undelivered, and masks tokens', async () => {
  const h = createInAppHarness();
  h.hasTokensUids.add('u1');

  h.state.sendImpl = async () => [{ status: 'error', message: 'Device not registered', details: { error: 'DeviceNotRegistered' } }];
  const failedTicketRow = await h.notifyOnce({ uid: 'u1', title: 'T', body: 'B', type: 'general', eventKey: 'fail-ticket' });
  const m1 = h.stored(failedTicketRow.notification.notification_id).metadata;
  assert.ok(m1.push_last_error.includes('DeviceNotRegistered'));
  assert.equal(m1.push_claim_token, undefined);
  assert.equal(m1.push_delivered_at, undefined);
  assert.equal(m1.push_attempts, '1');

  h.state.sendImpl = async () => { throw new Error('Invalid ExponentPushToken[SuperSecretToken123] rejected'); };
  const threwRow = {
    notification_id: 'manual-1', uid: 'u1', title: 'T', body: 'B', type: 'general',
    is_read: false, action_url: null, metadata: { event_key: 'manual-evt' }, created_at: new Date().toISOString(), read_at: null,
  };
  h.rows.set('manual-1', threwRow);
  await assert.rejects(() => h.dispatchNotificationPush(threwRow), /SuperSecretToken123/);
  const m2 = h.stored('manual-1').metadata;
  assert.ok(m2.push_last_error.includes('push-token'));
  assert.ok(!m2.push_last_error.includes('SuperSecretToken123'));
  assert.equal(m2.push_claim_token, undefined);
  assert.equal(m2.push_delivered_at, undefined);
});

test('inApp skips claim when recipient has no registered push tokens', async () => {
  const h = createInAppHarness();
  const created = await h.notifyOnce({ uid: 'u-no-tokens', title: 'T', body: 'B', type: 'general', eventKey: 'no-tokens' });
  assert.equal(created.created, true);
  assert.equal(h.state.pushCalls.length, 0);
  const meta = h.stored(created.notification.notification_id).metadata;
  assert.equal(meta.push_attempts, undefined);
  assert.equal(meta.push_dispatched_at, undefined);
  assert.equal(meta.push_delivered_at, undefined);
});

test('inApp flushPendingPushes prunes only DeviceNotRegistered receipt tokens', async () => {
  const h = createInAppHarness();
  h.rows.set('seed-1', {
    notification_id: 'seed-1', uid: 'u1', title: 'Old', body: 'B', type: 'general', is_read: true,
    action_url: null,
    metadata: {
      event_key: 'old-evt',
      push_delivered_at: new Date().toISOString(),
      push_tickets: [
        { id: 't-dead-1', token: 'ExponentPushToken[dead1]' },
        { id: 't-dead-2', token: 'ExponentPushToken[dead1]' },
        { id: 't-dead-3', token: 'ExponentPushToken[dead2]' },
        { id: 't-alive', token: 'ExponentPushToken[alive]' },
        { id: 't-rate', token: 'ExponentPushToken[rate]' },
      ],
    },
    created_at: new Date().toISOString(), read_at: null,
  });
  h.state.receiptsImpl = async () => ({
    data: {
      't-dead-1': { status: 'error', details: { error: 'DeviceNotRegistered' } },
      't-dead-2': { status: 'error', details: { error: 'DeviceNotRegistered' } },
      't-dead-3': { status: 'error', details: { error: 'DeviceNotRegistered' } },
      't-alive': { status: 'ok' },
      't-rate': { status: 'error', details: { error: 'MessageRateExceeded' } },
    },
  });

  await h.flushPendingPushes('u1');
  assert.equal(h.state.removedTokens.length, 1);
  assert.deepEqual([...h.state.removedTokens[0]].sort(), ['ExponentPushToken[dead1]', 'ExponentPushToken[dead2]']);
  assert.deepEqual(h.state.pushCalls, []);
});

test('doctor authz Bearer verifyToken failure falls back to Clerk auth() instead of returning 401', async () => {
  function buildAuthz({ verifyTokenImpl, authUserId }) {
    let authCalls = 0;
    const mod = loadTsModule(path.join(repoRoot, 'lib/authz.ts'), {
      '@clerk/nextjs/server': { __esModule: true, auth: async () => { authCalls++; return { userId: authUserId }; } },
      'next/server': { __esModule: true, NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) } },
      '@/lib/db': { __esModule: true, default: async () => [] },
      'next/headers': { __esModule: true, headers: async () => ({ get: (k) => (k.toLowerCase() === 'authorization' ? 'Bearer test.jwt.token' : null) }) },
      '@clerk/backend': { __esModule: true, verifyToken: verifyTokenImpl },
    });
    return { mod, authCallCount: () => authCalls };
  }

  {
    const { mod, authCallCount } = buildAuthz({
      verifyTokenImpl: async () => ({ sub: 'clerk_from_bearer' }),
      authUserId: 'clerk_from_cookie',
    });
    const res = await mod.requireClerkSession();
    assert.equal(res.ok, true);
    assert.equal(res.data.clerkId, 'clerk_from_bearer');
    assert.equal(authCallCount(), 0);
  }

  {
    const { mod } = buildAuthz({
      verifyTokenImpl: async () => { throw new Error('jwt expired'); },
      authUserId: 'clerk_from_auth_fallback',
    });
    const res = await mod.requireClerkSession();
    assert.equal(res.ok, true);
    assert.equal(res.data.clerkId, 'clerk_from_auth_fallback');
  }

  {
    const { mod } = buildAuthz({
      verifyTokenImpl: async () => { throw new Error('jwt expired'); },
      authUserId: null,
    });
    const res = await mod.requireClerkSession();
    assert.equal(res.ok, false);
    assert.equal(res.response.status, 401);
  }
});
