import { Platform } from 'react-native';
import Constants from 'expo-constants';
import * as Device from 'expo-device';
import type { DevicePushToken } from 'expo-notifications';
import { ensureNotificationPermission } from './doseNotifications';
import { fetchWithAuth } from './fetchWithAuth';
import { ensurePushChannel, isExpoGo } from './notificationChannels';

type NotificationsModule = typeof import('expo-notifications');

let Notifications: NotificationsModule | null = null;
try {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  Notifications = require('expo-notifications');
} catch (error) {
  console.warn('[pushNotifications] expo-notifications unavailable', error);
}

async function projectId(): Promise<string | undefined> {
  return (
    Constants.expoConfig?.extra?.eas?.projectId ||
    (Constants as any).easConfig?.projectId ||
    undefined
  );
}

let foregroundHandlerInstalled = false;
let activeChatAid: string | null = null;

export function setActiveChatId(aid: string | null | undefined): void {
  activeChatAid = aid ? String(aid) : null;
}

export function getActiveChatId(): string | null {
  return activeChatAid;
}

function ensureForegroundHandler(notifications: NotificationsModule): void {
  if (foregroundHandlerInstalled) return;
  foregroundHandlerInstalled = true;
  notifications.setNotificationHandler({
    handleNotification: async (notification) => {
      const content = notification?.request?.content;
      const data = (content?.data || {}) as Record<string, any>;
      const itemUrl = typeof data.url === 'string' ? data.url : '';
      const itemAid = data.aid || data.appointment_id || null;
      if (
        activeChatAid &&
        ((itemUrl && itemUrl.includes(`/chat/${activeChatAid}`)) ||
          ((data.kind === 'chat' || data.type === 'chat') && itemAid != null && String(itemAid) === activeChatAid))
      ) {
        return {
          shouldShowBanner: false,
          shouldShowList: false,
          shouldPlaySound: false,
          shouldSetBadge: true,
        };
      }
      return {
        shouldShowBanner: true,
        shouldShowList: true,
        shouldPlaySound: true,
        shouldSetBadge: true,
      };
    },
  });
}

if (Notifications) {
  ensureForegroundHandler(Notifications);
}

export async function showChatMessageNotification(input: {
  aid: string;
  title: string;
  body: string;
  url: string;
}): Promise<void> {
  const notifications = Notifications;
  if (!notifications) return;
  ensureForegroundHandler(notifications);
  try {
    await notifications.scheduleNotificationAsync({
      content: {
        title: input.title,
        body: input.body,
        sound: 'default',
        data: { url: input.url, kind: 'chat', aid: input.aid },
      },
      trigger: null,
    });
  } catch (error) {
    console.warn('[pushNotifications] chat notification display failed', error);
  }
}

async function savePushToken(
  token: string,
  getToken: () => Promise<string | null>,
): Promise<void> {
  const response = await fetchWithAuth('/api/doctor/push-tokens', getToken, {
    method: 'POST',
    body: JSON.stringify({
      token,
      platform: Platform.OS,
      device_name: Device.modelName || null,
    }),
  });

  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`Doctor push token registration failed (${response.status}): ${body}`);
  }
}

// Resolves the Expo push token and stores it against the signed-in doctor.
// `devicePushToken` is only passed when re-registering from the native token
// listener: it lets us skip getDevicePushTokenAsync, which would emit the same
// listener again and loop indefinitely.
async function registerExpoToken(
  getToken: () => Promise<string | null>,
  devicePushToken?: DevicePushToken,
): Promise<void> {
  const notifications = Notifications;
  if (!notifications || !Device.isDevice) return;

  ensureForegroundHandler(notifications);

  if (Platform.OS === 'android' && isExpoGo) return;

  const granted = await ensureNotificationPermission();
  if (!granted) return;

  await ensurePushChannel(notifications);

  const project = await projectId();
  const expoPushToken = await notifications.getExpoPushTokenAsync({
    ...(project ? { projectId: project } : {}),
    ...(devicePushToken ? { devicePushToken } : {}),
  });

  if (!expoPushToken?.data) return;

  await savePushToken(expoPushToken.data, getToken);
}

export async function registerPushNotifications(
  getToken: () => Promise<string | null>,
): Promise<void> {
  try {
    await registerExpoToken(getToken);
  } catch (error) {
    console.warn('[pushNotifications] doctor registration skipped', error);
  }
}

export function subscribeToPushReceived(onReceived: () => void): () => void {
  const notifications = Notifications;
  if (!notifications) return () => {};
  const subscription = notifications.addNotificationReceivedListener(() => {
    onReceived();
  });
  return () => subscription.remove();
}

export function subscribeToPushTokenChanges(
  getToken: () => Promise<string | null>,
): () => void {
  const notifications = Notifications;
  if (!notifications) return () => {};
  if (Platform.OS === 'android' && isExpoGo) return () => {};

  // This listener fires with the *native* FCM/APNs token, not the Expo push
  // token. Saving it directly always failed backend validation, so refresh the
  // Expo token derived from it instead.
  const subscription = notifications.addPushTokenListener((devicePushToken) => {
    void registerExpoToken(getToken, devicePushToken).catch((error) => {
      console.warn('[pushNotifications] doctor token refresh failed', error);
    });
  });

  return () => subscription.remove();
}

export async function unregisterPushNotifications(
  getToken: () => Promise<string | null>,
): Promise<void> {
  const notifications = Notifications;
  if (!notifications) return;
  if (Platform.OS === 'android' && isExpoGo) return;

  try {
    const project = await projectId();
    const expoPushToken = await notifications.getExpoPushTokenAsync({
      ...(project ? { projectId: project } : {}),
    });
    if (expoPushToken?.data) {
      await fetchWithAuth('/api/doctor/push-tokens', getToken, {
        method: 'DELETE',
        body: JSON.stringify({ token: expoPushToken.data }),
      }).catch(() => {});
    }
  } catch {
    // non-fatal cleanup
  }
}
