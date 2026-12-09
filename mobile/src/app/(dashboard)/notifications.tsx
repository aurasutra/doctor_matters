import React, { useState, useCallback } from 'react';
import { View, Text, ScrollView, StyleSheet, TouchableOpacity, ActivityIndicator, Image, RefreshControl, StatusBar } from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { Bell, CheckCircle2, CheckCheck, ChevronLeft } from 'lucide-react-native';
import { fetchWithAuth } from '../../lib/fetchWithAuth';
import { toMobileNotificationHref } from '../../lib/notificationRoute';
import { useRouter, useFocusEffect } from 'expo-router';
import { useAuth } from '@clerk/expo';
import { COLORS, FONTS } from '@/constants/theme';
import { HeaderTitle } from '@/components/HeaderOptions';

const formatTime = (value?: string | null) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const diffMs = Date.now() - date.getTime();
  const minutes = Math.floor(diffMs / 60000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d ago`;
  const isCurrentYear = date.getFullYear() === new Date().getFullYear();
  return date.toLocaleDateString(undefined, isCurrentYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
};

const parseMetadata = (notification: any): Record<string, any> => {
  let meta = notification?.metadata;
  if (typeof meta === 'string') {
    try {
      meta = JSON.parse(meta);
    } catch {
      meta = null;
    }
  }
  return meta && typeof meta === 'object' ? meta : {};
};

const getNotificationImage = (notification: any, meta: Record<string, any>) => {
  if (!notification) return null;
  return notification.image_url || meta.image_url || meta.avatar_url || null;
};

export default function NotificationsPage() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { getToken } = useAuth();

  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [notifications, setNotifications] = useState<any[]>([]);
  const [failedImages, setFailedImages] = useState<Record<string, boolean>>({});
  const unreadCount = notifications.filter(n => !n.is_read).length;

  const fetchNotifications = useCallback(async () => {
    try {
      const response = await fetchWithAuth('/api/doctor/notifications', getToken);
      const data = await response.json();
      if (data.success) {
        setNotifications(data.notifications || []);
      }
    } catch (err) {
      console.error('Failed to load notifications:', err);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [getToken]);

  useFocusEffect(
    useCallback(() => {
      void fetchNotifications();
    }, [fetchNotifications])
  );

  const markAsRead = useCallback(
    async (notification_id: string | null = null, markAll: boolean = false) => {
      setNotifications(prev =>
        prev.map(n =>
          markAll || n.notification_id === notification_id ? { ...n, is_read: true } : n
        )
      );

      try {
        await fetchWithAuth('/api/doctor/notifications/read', getToken, {
          method: 'PATCH',
          body: JSON.stringify({ notification_id, markAll }),
        });
      } catch (err) {
        console.error('Failed to mark notification as read:', err);
        void fetchNotifications();
      }
    },
    [getToken, fetchNotifications]
  );

  const handleOpenNotification = useCallback(
    (notification: any, meta: Record<string, any>) => {
      if (!notification.is_read) {
        void markAsRead(notification.notification_id);
      }

      const href = toMobileNotificationHref(notification.action_url || meta.action_url, meta);
      if (href && href !== '/(dashboard)/notifications') {
        router.push(href);
      }
    },
    [markAsRead, router]
  );

  if (loading) {
    return (
      <SafeAreaView style={styles.container} edges={['bottom', 'left', 'right']}>
        <StatusBar barStyle="light-content" backgroundColor={COLORS.primary} animated />
        {insets.top > 0 && <View style={{ height: insets.top, backgroundColor: COLORS.primary }} />}
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={COLORS.primary} />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container} edges={['bottom', 'left', 'right']}>
      <StatusBar barStyle="light-content" backgroundColor={COLORS.primary} animated />
      {insets.top > 0 && <View style={{ height: insets.top, backgroundColor: COLORS.primary }} />}

      <View style={styles.navHeader}>
        <TouchableOpacity
          onPress={() => {
            if (router.canGoBack()) router.back();
            else router.push('/');
          }}
          style={styles.headerBack}
          activeOpacity={0.7}
        >
          <ChevronLeft size={20} color={COLORS.white} />
        </TouchableOpacity>
        <HeaderTitle title="Notifications" />
        <View style={styles.headerPlaceholder} />
      </View>

      <View style={styles.subHeaderBar}>
        <Text style={styles.subHeaderTitle}>All notifications</Text>
        {notifications.length > 0 && (
          <TouchableOpacity
            onPress={() => void markAsRead(null, true)}
            disabled={unreadCount === 0}
            style={[styles.markAllButton, unreadCount === 0 && { opacity: 0.45 }]}
            activeOpacity={0.7}
          >
            <CheckCheck size={16} color={COLORS.primary} style={{ marginRight: 5 }} />
            <Text style={styles.markAllButtonText}>Mark all as read</Text>
          </TouchableOpacity>
        )}
      </View>

      <ScrollView
        contentContainerStyle={styles.scrollContent}
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              void fetchNotifications();
            }}
            colors={[COLORS.primary]}
          />
        }
      >
        {notifications.length === 0 ? (
          <View style={styles.emptyState}>
            <Bell size={32} color={COLORS.primary} />
            <Text style={styles.emptyTitle}>All caught up!</Text>
            <Text style={styles.emptySubtitle}>You have no new notifications.</Text>
          </View>
        ) : (
          notifications.map(notification => {
            const meta = parseMetadata(notification);
            const notifImage = getNotificationImage(notification, meta);
            const showRemoteImage = Boolean(
              notifImage && !failedImages[String(notification.notification_id)]
            );

            return (
              <TouchableOpacity
                key={notification.notification_id}
                style={[styles.notificationCard, !notification.is_read && styles.unreadCard]}
                onPress={() => handleOpenNotification(notification, meta)}
                activeOpacity={0.85}
              >
                <View style={styles.avatarContainer}>
                  {showRemoteImage ? (
                    <Image
                      source={{ uri: notifImage }}
                      style={styles.avatar}
                      onError={() =>
                        setFailedImages(prev => ({
                          ...prev,
                          [String(notification.notification_id)]: true,
                        }))
                      }
                    />
                  ) : (
                    <View style={styles.avatarPlaceholder}>
                      <Image
                        source={require('../../../assets/images/app-icon-square.png')}
                        style={styles.logoWatermark}
                        resizeMode="cover"
                      />
                    </View>
                  )}
                </View>

                <View style={styles.notificationContent}>
                  <Text
                    style={[styles.notificationTitle, !notification.is_read && styles.unreadText]}
                    numberOfLines={1}
                  >
                    {notification.title || 'Notification'}
                  </Text>
                  <Text style={styles.notificationMessage} numberOfLines={2}>
                    {notification.body || notification.message || 'No details provided'}
                  </Text>
                </View>

                <View style={styles.rightSide}>
                  <Text style={styles.notificationTime}>{formatTime(notification.created_at)}</Text>
                  <View style={styles.statusIcon}>
                    {notification.is_read ? (
                      <CheckCircle2 size={18} color={COLORS.primary} />
                    ) : (
                      <View style={styles.unreadDot} />
                    )}
                  </View>
                </View>
              </TouchableOpacity>
            );
          })
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.background },
  loadingContainer: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  navHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: COLORS.primary,
    paddingHorizontal: 16,
    paddingVertical: 10,
  },
  headerBack: {
    width: 38,
    height: 38,
    borderRadius: 19,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.35)',
    backgroundColor: 'rgba(255,255,255,0.15)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerPlaceholder: {
    width: 38,
  },
  subHeaderBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 4,
  },
  subHeaderTitle: {
    fontSize: 14,
    fontFamily: FONTS.medium,
    color: COLORS.gray,
  },
  markAllButton: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: 4,
    paddingHorizontal: 8,
    borderRadius: 8,
  },
  markAllButtonText: {
    color: COLORS.primary,
    fontSize: 13,
    fontFamily: FONTS.bold,
  },
  scrollContent: { paddingHorizontal: 16, paddingTop: 10, paddingBottom: 120 },
  emptyState: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    marginTop: 16,
    borderWidth: 1,
    borderColor: COLORS.lightGray,
    borderRadius: 16,
    backgroundColor: COLORS.white,
  },
  emptyTitle: {
    fontSize: 18,
    fontFamily: FONTS.bold,
    color: COLORS.text,
    marginTop: 12,
    marginBottom: 4,
  },
  emptySubtitle: {
    fontSize: 14,
    color: COLORS.gray,
    fontFamily: FONTS.regular,
    textAlign: 'center',
  },
  notificationCard: {
    flexDirection: 'row',
    backgroundColor: COLORS.white,
    paddingVertical: 14,
    paddingHorizontal: 14,
    marginBottom: 12,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: '#94A3B8',
    alignItems: 'center',
  },
  unreadCard: {
    backgroundColor: COLORS.primaryLight,
    borderColor: '#7AA6E6',
  },
  avatarContainer: { marginRight: 12 },
  avatar: { width: 48, height: 48, borderRadius: 24, backgroundColor: COLORS.lightGray },
  avatarPlaceholder: {
    width: 54,
    height: 54,
    borderRadius: 27,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: '#DCE7FA',
  },
  logoWatermark: {
    width: 56,
    height: 56,
  },
  notificationContent: { flex: 1, justifyContent: 'center', paddingRight: 10 },
  notificationTitle: {
    fontSize: 15,
    fontFamily: FONTS.medium,
    color: COLORS.text,
    marginBottom: 3,
  },
  unreadText: { fontFamily: FONTS.bold },
  notificationMessage: {
    fontSize: 13,
    color: COLORS.gray,
    fontFamily: FONTS.regular,
    lineHeight: 18,
  },
  rightSide: { alignItems: 'flex-end', justifyContent: 'space-between', height: 48 },
  notificationTime: {
    fontSize: 11,
    color: COLORS.gray,
    fontFamily: FONTS.regular,
  },
  statusIcon: { marginTop: 'auto', marginBottom: 2 },
  unreadDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: COLORS.primary },
});
