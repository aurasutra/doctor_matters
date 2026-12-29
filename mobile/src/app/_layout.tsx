import '@/lib/cryptoPolyfill';
import { configureDoseNotifications, subscribeToDoseNotificationTaps } from '@/lib/doseNotifications';
import { registerPushNotifications, subscribeToPushReceived, subscribeToPushTokenChanges } from '@/lib/pushNotifications';
import { toMobileNotificationHref } from '@/lib/notificationRoute';
import { isExpoGo } from '@/lib/notificationChannels';
import { useFonts, DMSans_400Regular, DMSans_500Medium, DMSans_600SemiBold, DMSans_700Bold } from '@expo-google-fonts/dm-sans';
import { DMSerifDisplay_400Regular } from '@expo-google-fonts/dm-serif-display';
import { ClerkProvider, useAuth } from '@clerk/expo';
import { Slot, useRouter, useSegments } from 'expo-router';
import * as SecureStore from 'expo-secure-store';
import * as SplashScreen from 'expo-splash-screen';
import * as SystemUI from 'expo-system-ui';
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Platform, StatusBar, Text, View, AppState } from 'react-native';
import { StatusBar as ExpoStatusBar } from 'expo-status-bar';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import Toast from 'react-native-toast-message';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { LanguageProvider } from '@/lib/LanguageContext';
import { NotificationProvider } from '@/lib/NotificationContext';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { CallProvider } from '@/components/CallProvider';
import AnimatedSplash from '@/components/AnimatedSplash';
import { COLORS } from '@/constants/theme';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      retry: (failureCount, error: any) => {
        // Do not retry 401, 403, or ROLE_MISMATCH errors
        if (error?.status === 401 || error?.status === 403 || error?.code === 'ROLE_MISMATCH') {
          return false;
        }
        return failureCount < 2;
      },
      refetchOnWindowFocus: false,
    },
    mutations: {
      retry: false,
    },
  },
});

const tokenCache = {
  async getToken(key: string) {
    try {
      return await SecureStore.getItemAsync(key);
    } catch (err) {
      return null;
    }
  },
  async saveToken(key: string, value: string) {
    try {
      return await SecureStore.setItemAsync(key, value);
    } catch (err) {
      return;
    }
  },
};

const publishableKey = process.env.EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY;

SystemUI.setBackgroundColorAsync('#F2F1F0').catch(() => {});
if (!isExpoGo) SplashScreen.setOptions({ duration: 0, fade: false });

function GlobalStatusBar({ hideOverlay }: { hideOverlay?: boolean }) {
  const insets = useSafeAreaInsets();
  return (
    <>
      <ExpoStatusBar style="light" />
      {!hideOverlay && insets.top > 0 && (
        <View
          pointerEvents="none"
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: insets.top,
            backgroundColor: COLORS.primary,
            zIndex: 9999,
            elevation: 9999,
          }}
        />
      )}
    </>
  );
}

function RootLayoutNav() {
  useEffect(() => {
    configureDoseNotifications().catch(() => {});
  }, []);

  const { isLoaded, isSignedIn, getToken } = useAuth();
  const segments = useSegments();
  const router = useRouter();

  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    void registerPushNotifications(getToken);
    return subscribeToPushTokenChanges(getToken);
  }, [getToken, isLoaded, isSignedIn]);

  // A doctor can finish provisioning after the first registration attempt, and
  // push tokens can rotate while the app is killed. Retry on every foreground
  // so push delivery recovers without a reinstall.
  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    const subscription = AppState.addEventListener('change', (state) => {
      if (state === 'active') void registerPushNotifications(getToken);
    });
    return () => subscription.remove();
  }, [getToken, isLoaded, isSignedIn]);

  useEffect(() => {
    return subscribeToPushReceived(() => {
      void queryClient.invalidateQueries({ queryKey: ['doctorNotifications'] });
      void queryClient.invalidateQueries({ queryKey: ['doctorAppointments'] });
    });
  }, []);

  // Hold cold-start taps until Clerk is loaded and signed in so the auth redirect
  // effect does not overwrite the destination route.
  const pendingTapRef = React.useRef<{ url: string; data?: Record<string, any>; at: number } | null>(null);
  const [tapVersion, setTapVersion] = useState(0);

  useEffect(() => {
    return subscribeToDoseNotificationTaps((url, data) => {
      pendingTapRef.current = { url, data, at: Date.now() };
      setTapVersion((n) => n + 1);
    });
  }, []);

  useEffect(() => {
    if (!isLoaded || !isSignedIn) return;
    const pending = pendingTapRef.current;
    if (!pending) return;
    pendingTapRef.current = null;
    if (Date.now() - pending.at > 15 * 60 * 1000) return;
    const href = toMobileNotificationHref(pending.url, pending.data);
    if (!href) return;
    const timer = setTimeout(() => {
      router.push(href as any);
    }, 200);
    return () => clearTimeout(timer);
  }, [isLoaded, isSignedIn, tapVersion, router]);

  // OTA: pick up published JS/asset updates on launch (no-op in dev / missing native module).
  useEffect(() => {
    if (__DEV__) return;
    const applyOtaUpdate = async () => {
      try {
        const Updates = require('expo-updates') as typeof import('expo-updates');
        if (!Updates.isEnabled) return;
        const update = await Updates.checkForUpdateAsync();
        if (update.isAvailable) {
          await Updates.fetchUpdateAsync();
          await Updates.reloadAsync();
        }
      } catch (e) {
        console.log('[OTA] update check failed', e);
      }
    };
    void applyOtaUpdate();
  }, []);

  useEffect(() => {
    if (!isLoaded) return;
    const seg = segments[0];
    const inDashboard = seg === '(dashboard)';
    // Signed-in users may only be parked on the auth/landing screens — redirect
    // them into the app from there. Every other top-level route (video-call,
    // admin/verify, ...) is a legitimate destination and must NOT be bounced
    // back to the dashboard the moment it mounts: doing that is what made
    // "Join Video Call" instantly return to the schedule with a different tab.
    const onAuthScreen = !seg || seg === 'onboarding' || seg === 'sign-in' || seg === 'sign-up' || seg === 'explore';
    if (isSignedIn && onAuthScreen) {
      router.replace('/(dashboard)');
    } else if (!isSignedIn && (inDashboard || (seg === 'video-call' || seg === 'chat'))) {
      router.replace('/sign-in');
    }
  }, [isSignedIn, isLoaded, segments]);

  if (!isLoaded) {
    return (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#F2F1F0' }}>
        <ActivityIndicator size="large" color={COLORS.primary} />
      </View>
    );
  }

  return <Slot />;
}

export default function RootLayout() {
  const [splashDone, setSplashDone] = useState(false);
  const [fontsLoaded, fontError] = useFonts({
    DMSans_400Regular,
    DMSans_500Medium,
    DMSans_600SemiBold,
    DMSans_700Bold,
    DMSerifDisplay_400Regular,
  });

  useEffect(() => {
    if (fontsLoaded || fontError) {
      SplashScreen.hideAsync().catch(() => {});
    }
  }, [fontsLoaded, fontError]);

  let content: React.ReactNode;

  if (!fontsLoaded && !fontError) {
    content = (
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#F2F1F0' }}>
        <ActivityIndicator size="large" color={COLORS.primary} />
      </View>
    );
  } else if (!publishableKey) {
    // Clerk publishable key is missing — this happens when the app is built
    // without EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY baked in (e.g. a production
    // EAS build where the secret was not set). Show a clear error rather than
    // rendering <Slot /> which would call useAuth() outside <ClerkProvider>
    // and crash with an opaque "useAuth can only be used within ClerkProvider" error.
    content = (
      <SafeAreaProvider>
        <GlobalStatusBar hideOverlay={!splashDone} />
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', backgroundColor: '#F2F1F0', padding: 32 }}>
          <Text style={{ fontSize: 18, fontWeight: '700', color: '#030315', marginBottom: 8, textAlign: 'center' }}>
            Configuration Error
          </Text>
          <Text style={{ fontSize: 14, color: '#6B7280', textAlign: 'center', lineHeight: 20 }}>
            Missing Clerk publishable key (EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY).{'\n\n'}
            Add this key to your EAS build secrets and rebuild the app.
          </Text>
        </View>
      </SafeAreaProvider>
    );
  } else {
    content = (
      <SafeAreaProvider>
        <ErrorBoundary>
          <QueryClientProvider client={queryClient}>
            <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>
              <NotificationProvider>
                <LanguageProvider>
                  <CallProvider>
                    <RootLayoutNav />
                  </CallProvider>
                </LanguageProvider>
              </NotificationProvider>
            </ClerkProvider>
          </QueryClientProvider>
          <Toast topOffset={50} />
        </ErrorBoundary>
        <GlobalStatusBar hideOverlay={!splashDone} />
      </SafeAreaProvider>
    );
  }

  return (
    <GestureHandlerRootView style={{ flex: 1, backgroundColor: '#F2F1F0' }}>
      {content}
      {!splashDone && <AnimatedSplash onDone={() => setSplashDone(true)} />}
    </GestureHandlerRootView>
  );
}
