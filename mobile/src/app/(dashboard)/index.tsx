import React, { useState, useEffect } from 'react';
import { View, Text, ScrollView, ActivityIndicator, TouchableOpacity, StyleSheet, Image, Linking, RefreshControl, TextInput } from 'react-native';
import { Image as ExpoImage } from 'expo-image';
import { Calendar, Video, MapPin, Check, User, RefreshCw, FileText, ChevronRight, X, MessageSquare, Bell, ArrowRight, Users, Pill, Wallet, Search } from 'lucide-react-native';
import { BrandHeaderPattern } from '@/components/BrandHeaderPattern';
import { SwipeAction } from '@/components/SwipeAction';
import { TranslatedText } from '@/components/TranslatedText';
import { MarkdownText } from '@/components/MarkdownText';
import { NameText } from '@/components/NameText';
import { MiniCalendar } from '@/components/MiniCalendar';
import { MobileOfflineQueuePanel } from '@/components/MobileOfflineQueuePanel';
import { useDoctorIdentity, useDoctorAppointments, useDoctorProfile, useDoctorFinance, useDoctorNotifications } from '@/hooks/queries/doctorQueries';
import { useUpdateAppointmentStatus, useChangeAppointmentMode } from '@/hooks/mutations/doctorMutations';
import { useRouter, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useAuth } from '@clerk/expo';
import { useQueryClient } from '@tanstack/react-query';
import { COLORS, FONTS } from '@/constants/theme';
import { useCall } from '@/components/CallProvider';
import { getApiBaseUrl } from '@/lib/fetchWithAuth';
import { unregisterPushNotifications } from '@/lib/pushNotifications';

function PatientAvatar({ uri }: { uri?: string }) {
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
  }, [uri]);

  if (!uri || failed) {
    return <User size={22} color={COLORS.primary} />;
  }

  return (
    <ExpoImage
      source={{ uri }}
      style={styles.avatarImage}
      contentFit="cover"
      cachePolicy={uri.startsWith('data:') ? 'none' : 'memory-disk'}
      onError={() => setFailed(true)}
    />
  );
}

export default function AppointmentsScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const navBarHeight = 96 + Math.max(insets.bottom, 16);
  const [refreshing, setRefreshing] = useState(false);
  const { focusAid } = useLocalSearchParams<{ focusAid?: string }>();
  const [activeTab, setActiveTab] = useState('pending');
  const [searchQuery, setSearchQuery] = useState('');
  const [startingAid, setStartingAid] = useState<string | null>(null);
  const { session, startCall } = useCall();

  const { getToken, userId, signOut } = useAuth();
  const { data: identity, isLoading: isIdentityLoading, error: identityError } = useDoctorIdentity(getToken);
  const uid = identity?.uid || userId;
  const { data: aptsData, isLoading: isAptsLoading, error: aptsError, refetch: refetchApts } = useDoctorAppointments(uid, getToken, false);
  const { data: profile, refetch: refetchProfile } = useDoctorProfile(uid, getToken);
  const { data: finance, refetch: refetchFinance } = useDoctorFinance(uid, getToken);
  const { data: notifData } = useDoctorNotifications(getToken);
  const unreadNotifs = notifData?.unreadCount ?? aptsData?.pending?.length ?? 0;
  const queryClient = useQueryClient();

  const hasFocusedOnceRef = React.useRef(false);
  const lastFocusInvalidateRef = React.useRef(0);

  useFocusEffect(
    React.useCallback(() => {
      if (!hasFocusedOnceRef.current) {
        hasFocusedOnceRef.current = true;
        return;
      }
      if (uid && Date.now() - lastFocusInvalidateRef.current > 15_000) {
        lastFocusInvalidateRef.current = Date.now();
        queryClient.invalidateQueries({ queryKey: ['doctorAppointments'] });
        queryClient.invalidateQueries({ queryKey: ['doctorNotifications'] });
      }
    }, [uid, queryClient])
  );
  const updateStatus = useUpdateAppointmentStatus();
  const changeMode = useChangeAppointmentMode();

  useEffect(() => {
    if (!focusAid || !aptsData) return;
    const order = ['pending', 'confirmed', 'today', 'completed', 'cancelled'] as const;
    const hit = order.find((t) =>
      (aptsData[t] as any[]).some((a) => String(a?.aid ?? a?.id ?? a?._id ?? '') === String(focusAid))
    );
    if (hit && hit !== activeTab) {
      queueMicrotask(() => setActiveTab(hit));
    }
    router.setParams({ focusAid: undefined } as any);
  }, [focusAid, aptsData, activeTab, router]);

  const handleStartCall = async (aid: string, pid?: string) => {
    if (startingAid) return;
    if (session?.aid === aid && session.status === 'active') {
      router.push({ pathname: '/video-call', params: { aid, pid } });
      return;
    }
    setStartingAid(aid);
    const started = await startCall(aid);
    setStartingAid(null);
    if (started) router.push({ pathname: '/video-call', params: { aid, pid } });
  };

  const isWrongRole = (identityError as any)?.code === 'ROLE_MISMATCH';
  if (isWrongRole) {
    return (
      <SafeAreaView style={styles.container} edges={['left', 'right']}>
        {insets.top > 0 && <View style={{ height: insets.top, backgroundColor: COLORS.primary }} />}
        <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', padding: 8, gap: 12 }}>
          <User size={48} color={COLORS.error} />
          <Text style={{ color: COLORS.text, fontSize: 18, fontFamily: FONTS.bold, fontWeight: '700', textAlign: 'center' }}>
            This is a patient account
          </Text>
          <Text style={{ color: COLORS.gray, fontSize: 14, fontFamily: FONTS.regular, fontWeight: '400', textAlign: 'center', lineHeight: 20 }}>
            You are signed in as a patient. Please use the patient app to book and join consultations.
          </Text>
          <TouchableOpacity
            style={styles.primaryBtn}
            onPress={() => {
              void (async () => {
                await unregisterPushNotifications(getToken).catch(() => {});
                await signOut();
              })();
            }}
          >
            <Text style={styles.primaryBtnText}>Sign out</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  if (identityError && !aptsData) {
    return (
      <SafeAreaView style={styles.container} edges={['left', 'right']}>
        {insets.top > 0 && <View style={{ height: insets.top, backgroundColor: COLORS.primary }} />}
        <View style={styles.emptyState}>
          <User size={48} color={COLORS.error} />
          <Text style={styles.emptyText}><TranslatedText>Failed to load doctor profile</TranslatedText></Text>
          <Text style={styles.errorDetail}>{String((identityError as any)?.message || 'Could not load doctor identity')}</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={() => refetchApts()}>
            <RefreshCw size={16} color={COLORS.white} />
            <Text style={styles.primaryBtnText}><TranslatedText>Retry</TranslatedText></Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const isLoading = (!aptsData && !aptsError && !identityError && (isIdentityLoading || isAptsLoading));
  if (isLoading) return (
    <SafeAreaView style={styles.container} edges={['left', 'right']}>
      {insets.top > 0 && <View style={{ height: insets.top, backgroundColor: COLORS.primary }} />}
      <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center', gap: 12 }}>
        <ActivityIndicator size='large' color={COLORS.primary} />
        <Text style={{ color: COLORS.gray, fontSize: 14, fontFamily: FONTS.medium }}>
          <TranslatedText>Loading appointments...</TranslatedText>
        </Text>
      </View>
    </SafeAreaView>
  );

  if (!aptsData) {
    return (
      <SafeAreaView style={styles.container} edges={['left', 'right']}>
        {insets.top > 0 && <View style={{ height: insets.top, backgroundColor: COLORS.primary }} />}
        <View style={styles.emptyState}>
          <Calendar size={48} color={COLORS.error} />
          <Text style={styles.emptyText}>
            <TranslatedText>Could not load appointments</TranslatedText>
          </Text>
          <Text style={styles.errorDetail}>
            {String((aptsError as any)?.message || 'Unknown error')}
          </Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={() => refetchApts()}>
            <RefreshCw size={16} color={COLORS.white} />
            <Text style={styles.primaryBtnText}><TranslatedText>Retry</TranslatedText></Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const isPendingStatus = (status: any) =>
    ['scheduled', 'booked', 'pending', 'requested', 'awaiting', 'awaiting_confirmation', 'new'].includes(
      String(status || '').trim().toLowerCase()
    );
  const aptDate = (apt: any) => {
    const d = String(apt?.scheduled_date ?? apt?.scheduledDate ?? apt?.date ?? '').slice(0, 10);
    if (!d) return '';
    try { return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).format(new Date(d)); } catch { return d; }
  };
  const aptTime = (apt: any) => {
    const t = String(apt?.scheduled_time ?? apt?.scheduledTime ?? apt?.time ?? '').slice(0, 5);
    if (!t || !t.includes(':')) return t;
    const [h, m] = t.split(':');
    const hd = parseInt(h, 10);
    const ampm = hd >= 12 ? 'PM' : 'AM';
    const hr12 = hd % 12 || 12;
    return hr12 + ':' + m + ' ' + ampm;
  };
  const aptComplaint = (apt: any) =>
    apt?.complaint_description ?? apt?.chief_complaint ?? apt?.complaint ?? apt?.symptoms ?? '';
  const aptKey = (apt: any, index: number) => String(apt?.aid ?? apt?.id ?? apt?._id ?? index);
  const aptPatientName = (apt: any) =>
    apt?.patient?.user?.name ?? apt?.patient?.name ?? apt?.patientName ?? apt?.user?.name ?? undefined;
  const aptPatientImage = (apt: any) => {
    const raw =
      apt?.patient?.user?.profileImageUrl ??
      apt?.patient?.user?.profile_image_url ??
      apt?.patient?.profileImageUrl ??
      apt?.patient?.profile_image_url ??
      apt?.patient_avatar ??
      apt?.patient_image ??
      apt?.user?.profileImageUrl ??
      apt?.user?.profile_image_url ??
      '';
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    return trimmed || undefined;
  };

  const isInClinicMode = (apt: any) =>
    ['offline', 'clinic', 'in-person', 'in_person'].includes(String(apt?.mode || '').toLowerCase());

  const clinicLocation = profile?.doctor?.clinicLocation ?? null;
  const clinicAddress = [
    profile?.doctor?.address_line1,
    profile?.doctor?.city,
    profile?.doctor?.state,
    profile?.doctor?.postal_code,
  ].filter(Boolean).join(', ');
  const hasClinicLocation =
    (clinicLocation?.latitude != null && clinicLocation?.longitude != null) || !!clinicAddress;

  const openClinicMap = () => {
    if (clinicLocation?.latitude != null && clinicLocation?.longitude != null) {
      Linking.openURL(
        `https://www.google.com/maps/search/?api=1&query=${clinicLocation.latitude},${clinicLocation.longitude}`
      ).catch(() => {});
    } else if (clinicAddress) {
      Linking.openURL(
        `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(clinicAddress)}`
      ).catch(() => {});
    }
  };

  const tabs = [
    { id: 'pending', label: 'Pending', count: aptsData.pending.length },
    { id: 'confirmed', label: 'Confirmed', count: aptsData.confirmed.length },
    { id: 'today', label: 'Today', count: aptsData.today.length },
    { id: 'completed', label: 'Completed', count: aptsData.completed.length },
    { id: 'cancelled', label: 'Cancelled', count: aptsData.cancelled.length },
  ];

  const currentAppointments = (aptsData as any)[activeTab] || [];
  const normalizedSearch = searchQuery.trim().toLowerCase();
  const allAppointments = Array.from(
    new Map(
      [
        ...aptsData.pending,
        ...aptsData.confirmed,
        ...aptsData.today,
        ...aptsData.completed,
        ...aptsData.cancelled,
      ]
        .filter(Boolean)
        .map((apt: any, index: number) => [aptKey(apt, index), apt])
    ).values()
  ) as any[];
  const searchResults = normalizedSearch
    ? allAppointments.filter((apt) => {
        const name = String(aptPatientName(apt) || 'Patient').toLowerCase();
        const complaint = String(aptComplaint(apt) || '').toLowerCase();
        const status = String(apt?.status || '').toLowerCase();
        const mode = String(apt?.mode || '').toLowerCase();
        const dateStr = String(aptDate(apt) || '').toLowerCase();
        return (
          name.includes(normalizedSearch) ||
          complaint.includes(normalizedSearch) ||
          status.includes(normalizedSearch) ||
          mode.includes(normalizedSearch) ||
          dateStr.includes(normalizedSearch)
        );
      })
    : [];
  const displayedAppointments = normalizedSearch ? searchResults : currentAppointments;
  // The directory badge must reflect people, not appointments. A single patient
  // can have many consultations, which previously inflated this count.
  const uniquePatientCount = new Set(
    allAppointments
      .map((apt: any) => apt?.patient?.uid || apt?.patient?.pid || apt?.pid)
      .filter(Boolean)
  ).size;
  const doctorName = profile?.user?.name || identity?.name || 'Doctor';
  const profileImage = profile?.user?.profile_image_url || profile?.doctor?.profile_image_url || '';
  const specialization = profile?.doctor?.specialization?.[0] || 'Ayurveda Specialist';

  const getStatusConfig = (status: string) => {
    switch (String(status || '').toLowerCase()) {
      case 'confirmed':
        return {
          bg: '#EFF6FF',
          border: '#DBEAFE',
          text: '#3B66C4',
          dot: '#3B82F6',
          label: 'Confirmed',
        };
      case 'in_progress':
        return {
          bg: '#EEF3FB',
          border: '#DBEAFE',
          text: '#3B66C4',
          dot: '#5C85D9',
          label: 'In Progress',
        };
      case 'completed':
        return {
          bg: '#F3F4F6',
          border: '#E5E7EB',
          text: '#6B7280',
          dot: '#94A3B8',
          label: 'Completed',
        };
      case 'cancelled':
        return {
          bg: '#FEF2F2',
          border: '#FECACA',
          text: '#DC2626',
          dot: '#EF4444',
          label: 'Cancelled',
        };
      case 'pending':
      default:
        return {
          bg: '#FFFBEB',
          border: '#FDE68A',
          text: '#D97706',
          dot: '#F59E0B',
          label: 'Pending',
        };
    }
  };

  return (
    <SafeAreaView style={styles.container} edges={['left', 'right']}>
      {insets.top > 0 && <View style={{ height: insets.top, backgroundColor: COLORS.primary }} />}
      <ScrollView 
        contentContainerStyle={[styles.content, { paddingBottom: navBarHeight }]}
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        refreshControl={
          <RefreshControl 
            refreshing={refreshing} 
            onRefresh={async () => {
              setRefreshing(true);
              try {
                await Promise.all([refetchApts(), refetchProfile?.(), refetchFinance?.()]);
              } finally {
                setRefreshing(false);
              }
            }} 
            colors={[COLORS.primary]} 
            tintColor={COLORS.primary} 
          />
        }>
        
        <View style={styles.hero}>
          <BrandHeaderPattern />
          <View style={styles.heroTopRow}>
            <View style={styles.headerTextContainer}>
              <View style={styles.greetingRow}>
                <Text style={styles.emoji}>{"\uD83D\uDC4B"}</Text>
                <Text style={styles.greeting}>
                  Hello, <Text style={styles.name}>{doctorName.split(' ')[0]}</Text>
                </Text>
              </View>
              <Text style={styles.subtitle}>
                {(!specialization || specialization.toLowerCase().includes('general medicine'))
                  ? 'Ready for consultations'
                  : specialization}
              </Text>
            </View>

            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
              <TouchableOpacity
                style={styles.heroIconButton}
                onPress={() => router.push('/notifications' as any)}
                activeOpacity={0.7}
                accessibilityLabel={"Notifications, " + unreadNotifs + " unread"}
              >
                <Bell size={24} color={COLORS.white} />
                {unreadNotifs > 0 && (
                  <View style={styles.notificationBadge}>
                    <Text style={styles.notificationBadgeText}>
                      {unreadNotifs > 99 ? '99+' : unreadNotifs}
                    </Text>
                  </View>
                )}
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.heroIconButton, { marginLeft: 8 }]}
                onPress={() => router.push('/profile' as any)}
                activeOpacity={0.8}
                accessibilityLabel="Doctor Profile"
              >
                {profileImage ? (
                  <Image source={{ uri: profileImage }} style={styles.heroAvatar} />
                ) : (
                  <User size={24} color={COLORS.white} />
                )}
              </TouchableOpacity>
            </View>
          </View>

          <View style={styles.searchContainer}>
            <Search size={20} color={COLORS.gray} style={styles.searchIcon} />
            <TextInput
              style={styles.searchInput}
              placeholder="Search patients or concerns..."
              placeholderTextColor={COLORS.gray}
              value={searchQuery}
              onChangeText={setSearchQuery}
              returnKeyType="search"
              autoCapitalize="none"
              autoCorrect={false}
            />
            {searchQuery.length > 0 && (
              <TouchableOpacity
                onPress={() => setSearchQuery('')}
                style={styles.searchClearButton}
                accessibilityLabel="Clear search"
              >
                <X size={16} color={COLORS.gray} />
              </TouchableOpacity>
            )}
          </View>
        </View>


        {!normalizedSearch && (
          <>
            {/* Doctor Banner with Embedded In-Clinic OPD Queue */}
            <View style={styles.bannerWrapper}>
              <TouchableOpacity
                style={[styles.bannerCard, { marginBottom: 0, borderWidth: 0, shadowOpacity: 0, elevation: 0 }]}
                onPress={() => setActiveTab('today')}
                activeOpacity={0.9}
              >
                <View style={styles.bannerGlow} />
                <View style={styles.bannerLeftCol}>
                  <View style={styles.bannerBadge}>
                    <View style={styles.bannerBadgeDot} />
                    <Text style={styles.bannerBadgeText}>TODAY&apos;S CLINIC</Text>
                  </View>
                  <Text style={styles.bannerHeadline}>Patient Care{'\n'}&amp; OPD Queue</Text>
                  <Text style={styles.bannerSubtext}>
                    {aptsData.today.length} scheduled today • {aptsData.pending.length} pending
                  </Text>
                  <View style={styles.bannerCta}>
                    <Text style={styles.bannerCtaText}>View Queue</Text>
                    <ArrowRight size={14} color="#FFFFFF" style={{ marginLeft: 5 }} />
                  </View>
                </View>

                <View style={styles.bannerRightCol}>
                  <View style={styles.bannerDoctorCircleBg} />
                  <Image
                    source={require('../../../assets/images/indian_patient_banner.png')}
                    style={styles.bannerDoctorPhoto}
                    resizeMode="contain"
                  />
                </View>
              </TouchableOpacity>

              <View style={styles.bannerOpdInner}>
                <MobileOfflineQueuePanel
                  embedded
                  getToken={getToken}
                  onQueueChanged={() => {
                    void refetchApts();
                    void refetchFinance();
                  }}
                />
              </View>
            </View>

            <View style={styles.overviewCard}>
              <View style={styles.overviewTopRow}>
                <View>
                  <Text style={styles.overviewEyebrow}>TODAY&apos;S OVERVIEW</Text>
                  <Text style={styles.overviewDate}>
                    {new Date().toLocaleDateString('en-IN', {
                      weekday: 'short',
                      day: 'numeric',
                      month: 'short',
                    })}
                  </Text>
                </View>
                <TouchableOpacity style={styles.overviewCta} onPress={() => setActiveTab('today')} activeOpacity={0.75}>
                  <Text style={styles.overviewCtaText}>View Queue</Text>
                  <ChevronRight size={14} color={COLORS.primary} />
                </TouchableOpacity>
              </View>

              <View style={styles.overviewMetrics}>
                <View style={styles.overviewMetric}>
                  <Text style={[styles.overviewMetricValue, { color: '#D97706' }]}>{aptsData.pending.length}</Text>
                  <Text style={styles.overviewMetricLabel}>Pending</Text>
                </View>
                <View style={styles.overviewDivider} />
                <View style={styles.overviewMetric}>
                  <Text style={[styles.overviewMetricValue, { color: COLORS.primary }]}>{aptsData.today.length}</Text>
                  <Text style={styles.overviewMetricLabel}>Today</Text>
                </View>
                <View style={styles.overviewDivider} />
                <View style={styles.overviewMetric}>
                  <Text style={styles.overviewMetricValue}>{aptsData.completed.length}</Text>
                  <Text style={styles.overviewMetricLabel}>Completed</Text>
                </View>
              </View>
            </View>

            {/* Quick Links Section */}
            <View style={styles.section}>
              <View style={styles.sectionHeader}>
                <View>
                  <Text style={styles.sectionTitle}><TranslatedText>Quick Actions</TranslatedText></Text>
                  <Text style={styles.sectionSubtitle}><TranslatedText>Everything you need for your practice</TranslatedText></Text>
                </View>
              </View>

              <View style={styles.quickActionsCard}>
                <TouchableOpacity
                  style={styles.quickActionRow}
                  onPress={() => setActiveTab('today')}
                  activeOpacity={0.65}
                >
                  <View style={[styles.quickActionIcon, { backgroundColor: COLORS.secondary }]}>
                    <Calendar size={20} color={COLORS.primary} />
                  </View>
                  <View style={styles.quickActionContent}>
                    <Text style={styles.quickActionTitle}><TranslatedText>Today&apos;s Visits</TranslatedText></Text>
                    <Text style={styles.quickActionSubtitle}><TranslatedText>Appointments queue</TranslatedText></Text>
                  </View>
                  <View style={styles.quickActionBadge}>
                    <Text style={styles.quickActionBadgeText}>{aptsData.today.length}</Text>
                  </View>
                  <ChevronRight size={18} color="#9CA3AF" />
                </TouchableOpacity>

                <View style={styles.quickActionDivider} />

                <TouchableOpacity
                  style={styles.quickActionRow}
                  onPress={() => router.push('/patients')}
                  activeOpacity={0.65}
                >
                  <View style={[styles.quickActionIcon, { backgroundColor: COLORS.secondary }]}>
                    <Users size={20} color={COLORS.primary} />
                  </View>
                  <View style={styles.quickActionContent}>
                    <Text style={styles.quickActionTitle}><TranslatedText>Patients Directory</TranslatedText></Text>
                    <Text style={styles.quickActionSubtitle}><TranslatedText>History & records</TranslatedText></Text>
                  </View>
                  <View style={styles.quickActionBadge}>
                    <Text style={styles.quickActionBadgeText}>
                      {uniquePatientCount}
                    </Text>
                  </View>
                  <ChevronRight size={18} color="#9CA3AF" />
                </TouchableOpacity>

                <View style={styles.quickActionDivider} />

                <TouchableOpacity
                  style={styles.quickActionRow}
                  onPress={() => router.push('/prescriptions/new')}
                  activeOpacity={0.65}
                >
                  <View style={[styles.quickActionIcon, { backgroundColor: COLORS.secondary }]}>
                    <Pill size={20} color={COLORS.primary} />
                  </View>
                  <View style={styles.quickActionContent}>
                    <Text style={styles.quickActionTitle}><TranslatedText>Create Prescription</TranslatedText></Text>
                    <Text style={styles.quickActionSubtitle}><TranslatedText>AI & manual Rx</TranslatedText></Text>
                  </View>
                  <View style={styles.quickActionBadge}>
                    <Text style={styles.quickActionBadgeText}>New</Text>
                  </View>
                  <ChevronRight size={18} color="#9CA3AF" />
                </TouchableOpacity>

                <View style={styles.quickActionDivider} />

                <TouchableOpacity
                  style={styles.quickActionRow}
                  onPress={() => router.push('/finance')}
                  activeOpacity={0.65}
                >
                  <View style={[styles.quickActionIcon, { backgroundColor: COLORS.secondary }]}>
                    <Wallet size={20} color={COLORS.primary} />
                  </View>
                  <View style={styles.quickActionContent}>
                    <Text style={styles.quickActionTitle}><TranslatedText>Finance & Earnings</TranslatedText></Text>
                    <Text style={styles.quickActionSubtitle}><TranslatedText>Payouts & wallet</TranslatedText></Text>
                  </View>
                  <View style={styles.quickActionBadge}>
                    <Text style={styles.quickActionBadgeText} numberOfLines={1}>
                      ₹{finance?.totalEarnings || 0}
                    </Text>
                  </View>
                  <ChevronRight size={18} color="#9CA3AF" />
                </TouchableOpacity>
              </View>
            </View>
          </>
        )}

        {/* Consultations Header & Tabs */}
        <View style={styles.tabsSection}>
          <View style={styles.sectionHeader}>
            <View style={styles.queueHeaderText}>
              <Text style={styles.sectionTitle}>
                {normalizedSearch ? (
                  <TranslatedText>Search Results ({searchResults.length})</TranslatedText>
                ) : (
                  <TranslatedText>Appointments &amp; Queue</TranslatedText>
                )}
              </Text>
              <Text style={styles.sectionSubtitle}>
                {normalizedSearch
                  ? 'Matching patients and consultations'
                  : `${currentAppointments.length} ${activeTab === 'today' ? 'scheduled today' : `in ${activeTab}`}`}
              </Text>
            </View>
          </View>
          {!normalizedSearch && (
            <View style={styles.tabsContainer}>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingRight: 16 }}>
                {tabs.map((tab) => (
                  <TouchableOpacity
                    key={tab.id}
                    onPress={() => setActiveTab(tab.id)}
                    style={[styles.tab, activeTab === tab.id && styles.activeTab]}
                    activeOpacity={0.7}
                    hitSlop={{ top: 8, bottom: 8, left: 4, right: 4 }}
                  >
                    <Text style={[styles.tabText, activeTab === tab.id && styles.activeTabText]}>
                      <TranslatedText>{tab.label}</TranslatedText>
                    </Text>
                    {tab.count >= 0 && (
                      <View
                        style={[styles.badge, activeTab === tab.id ? styles.activeBadge : styles.inactiveBadge]}
                        pointerEvents="none"
                      >
                        <Text style={[styles.badgeText, activeTab === tab.id ? styles.activeBadgeText : styles.inactiveBadgeText]}>{tab.count}</Text>
                      </View>
                    )}
                  </TouchableOpacity>
                ))}
              </ScrollView>
            </View>
          )}
        </View>

      {displayedAppointments.length === 0 ? (
        <View style={styles.emptyState}>
          <View style={styles.emptyIconCircle}>
            <Calendar size={28} color={COLORS.primary} />
          </View>
          <Text style={styles.emptyText}>
            {normalizedSearch ? (
              <TranslatedText>No patients match your search</TranslatedText>
            ) : (
              <TranslatedText>No appointments in this category</TranslatedText>
            )}
          </Text>
          <Text style={styles.emptySubtitle}>
            {normalizedSearch
              ? 'Try a different name or concern.'
              : 'New consultations will appear here automatically.'}
          </Text>
        </View>
      ) : (
        <View style={styles.list}>
          {displayedAppointments.map((apt: any, index: number) => {
            const callAvailable = apt.call_available ?? apt.callAvailable;
            const hasVideo = (apt.mode === 'online' || apt.mode === 'video') && (apt.status === 'confirmed' || apt.status === 'in_progress') && callAvailable;
            const hasCompleteVisit = (apt.mode === 'offline' || apt.mode === 'clinic' || apt.mode === 'in-person' || apt.mode === 'in_person') && (apt.status === 'confirmed' || apt.status === 'in_progress');
            const hasMap = isInClinicMode(apt) && apt.status !== 'cancelled' && hasClinicLocation;
            const canConfirm = isPendingStatus(apt.status) || aptsData.pending.includes(apt);
            const canChat = apt.status === 'confirmed' || apt.status === 'in_progress';
            const canSwitchMode = apt.status !== 'completed' && apt.status !== 'cancelled';
            const canPrescribe = apt.status === 'completed' || (apt.status === 'in_progress' && (apt.mode === 'online' || apt.mode === 'video'));
            const canCancel = apt.status === 'confirmed' || isPendingStatus(apt.status);
            const isOnlineMode = apt.mode === 'online' || apt.mode === 'video';
            // Online: requires video call to be completed/ended (call_ended_at set or call duration logged)
            const hasEndedCall = !!(
              apt.call_ended_at ||
              apt.end_time ||
              (typeof apt.call_duration_minutes === 'number' && apt.call_duration_minutes > 0) ||
              (typeof apt.duration_minutes === 'number' && apt.duration_minutes > 0)
            );
            const canComplete = isOnlineMode && apt.status === 'in_progress' && hasEndedCall;

            const statusConfig = getStatusConfig(apt.status);

            return (
              <View key={aptKey(apt, index)} style={styles.card}>
                <View style={styles.cardHeader}>
                  <View style={styles.avatar}>
                    {aptPatientImage(apt) ? (
                      <ExpoImage
                        source={{ uri: aptPatientImage(apt) }}
                        style={styles.avatarImage}
                        contentFit="cover"
                        cachePolicy="memory-disk"
                      />
                    ) : (
                      <User size={22} color={COLORS.primary} />
                    )}
                  </View>
                  <View style={styles.cardInfo}>
                    <NameText name={aptPatientName(apt)} fallback="Patient" style={styles.patientName} />
                    <View style={styles.appointmentTimeRow}>
                      <Calendar size={12} color="rgba(255, 255, 255, 0.88)" />
                      <Text style={styles.appointmentTimeText}>{aptDate(apt)} • {aptTime(apt)}</Text>
                    </View>
                  </View>
                  <View style={[styles.statusBadge, { backgroundColor: statusConfig.bg, borderColor: statusConfig.border }]}>
                    <View style={[styles.statusDot, { backgroundColor: statusConfig.dot }]} />
                    <Text style={[styles.statusText, { color: statusConfig.text }]}>
                      <TranslatedText>{statusConfig.label}</TranslatedText>
                    </Text>
                  </View>
                </View>

                <View style={styles.cardBody}>
                  <View style={styles.consultTypeRow}>
                    {isOnlineMode ? (
                      <Video size={14} color={COLORS.primary} />
                    ) : (
                      <MapPin size={14} color={COLORS.primary} />
                    )}
                    <Text style={styles.consultTypeText}>
                      <TranslatedText>{isOnlineMode ? 'Video Consultation' : 'In-Clinic Consultation'}</TranslatedText>
                    </Text>
                  </View>

                  {/* Complaint Box */}
                {aptComplaint(apt) ? (
                  <View style={styles.complaintBox}>
                    <View style={styles.complaintHeader}>
                      <Text style={styles.complaintLabel}>
                        <TranslatedText>PATIENT&apos;S COMPLAINT</TranslatedText>
                      </Text>
                    </View>
                    <MarkdownText style={styles.complaintText}>
                      {String(Array.isArray(aptComplaint(apt)) ? aptComplaint(apt).join(', ') : aptComplaint(apt))}
                    </MarkdownText>
                  </View>
                ) : null}

                {/* Primary Action Button */}
                {hasVideo && (
                  <TouchableOpacity 
                    style={[styles.mainActionBtn, startingAid === String(apt.aid ?? apt.id ?? apt._id) && { opacity: 0.7 }]}
                    disabled={Boolean(startingAid)}
                    onPress={() => { void handleStartCall(String(apt.aid ?? apt.id ?? apt._id ?? ''), String(apt.pid ?? apt.patient_id ?? apt.patientId ?? '')); }}
                    activeOpacity={0.8}
                  >
                    <View style={styles.mainActionIconBg}>
                      {startingAid === String(apt.aid ?? apt.id ?? apt._id) ? (
                        <ActivityIndicator size="small" color={COLORS.white} />
                      ) : (
                        <Video size={20} color={COLORS.white} />
                      )}
                    </View>
                    <View style={styles.mainActionTextContainer}>
                      <Text style={styles.mainActionTitle}>
                        <TranslatedText>{apt.status === 'in_progress' ? 'Rejoin Call' : 'Join Video Call'}</TranslatedText>
                      </Text>
                      <Text style={styles.mainActionSubtitle}><TranslatedText>Continue video consultation</TranslatedText></Text>
                    </View>
                    <ChevronRight size={20} color={COLORS.white} />
                  </TouchableOpacity>
                )}

                {hasCompleteVisit && (
                  <SwipeAction
                    label="Swipe right to mark as completed"
                    completeLabel="Consultation Completed"
                    isPending={updateStatus.isPending && updateStatus.variables?.aid === (apt.aid ?? apt.id ?? apt._id)}
                    onConfirm={async () => {
                      await updateStatus.mutateAsync({
                        aid: apt.aid ?? apt.id ?? apt._id,
                        status: 'completed',
                        uid: uid || '',
                        token: getToken,
                      });
                      setActiveTab('completed');
                    }}
                  />
                )}

                {canConfirm && (
                  <SwipeAction
                    label="Swipe right to confirm appointment"
                    isPending={updateStatus.isPending && updateStatus.variables?.aid === (apt.aid ?? apt.id ?? apt._id)}
                    onConfirm={async () => {
                      await updateStatus.mutateAsync({
                        aid: apt.aid ?? apt.id ?? apt._id,
                        status: 'confirmed',
                        uid: uid || '',
                        token: getToken,
                      });
                      setActiveTab('confirmed');
                    }}
                  />
                )}

                {/* Quick Actions */}
                {(canChat || canSwitchMode || canPrescribe || hasMap || canCancel) && (
                  <View style={styles.quickActionsContainer}>
                    <Text style={styles.quickActionsLabel}><TranslatedText>QUICK ACTIONS</TranslatedText></Text>
                    <ScrollView
                      horizontal
                      showsHorizontalScrollIndicator={false}
                      contentContainerStyle={styles.quickActionsRow}
                    >
                      {canChat && (
                        <TouchableOpacity
                          style={styles.chatActionBtn}
                          activeOpacity={0.7}
                          onPress={() => router.push({ 
                            pathname: '/chat/[aid]', 
                            params: { 
                              aid: apt.aid ?? apt.id ?? apt._id, 
                              pid: apt.pid ?? apt.patient_id ?? apt.patientId,
                              status: apt.status || 'confirmed',
                              patientName: aptPatientName(apt) || 'Patient',
                              patientImage: aptPatientImage(apt) || ''
                            } 
                          })}
                        >
                          <MessageSquare size={14} color="#059669" />
                          <Text style={styles.chatActionText}>
                            <TranslatedText>Chat</TranslatedText>
                          </Text>
                          {Number(apt.unread_messages_count || apt.unreadMessagesCount || 0) > 0 && (
                            <View style={styles.unreadBadge}>
                              <Text style={styles.unreadBadgeText}>
                                {(apt.unread_messages_count || apt.unreadMessagesCount) > 99 ? '99+' : (apt.unread_messages_count || apt.unreadMessagesCount)}
                              </Text>
                            </View>
                          )}
                        </TouchableOpacity>
                      )}

                      {canSwitchMode && (
                        <TouchableOpacity 
                          style={styles.switchModeActionBtn} 
                          activeOpacity={0.7}
                          onPress={() => changeMode.mutate({ aid: apt.aid ?? apt.id ?? apt._id, mode: apt.mode === 'online' ? 'offline' : 'online', uid: uid || '', token: getToken })}
                        >
                          <RefreshCw size={14} color="#2563EB" />
                          <Text style={styles.switchModeActionText}>
                            <TranslatedText>Switch Mode</TranslatedText>
                          </Text>
                        </TouchableOpacity>
                      )}

                      {canPrescribe && (
                        <TouchableOpacity 
                          style={styles.prescribeActionBtn} 
                          activeOpacity={0.7}
                          onPress={() => router.push({ pathname: '/prescriptions/new', params: { pid: apt.pid ?? apt.patient_id ?? apt.patientId, aid: apt.aid ?? apt.id ?? apt._id, ...(apt.status === 'in_progress' ? { ai: '1' } : {}) } })}
                        >
                          <FileText size={14} color="#6D28D9" />
                          <Text style={styles.prescribeActionText}>
                            <TranslatedText>Prescription</TranslatedText>
                          </Text>
                        </TouchableOpacity>
                      )}

                      {hasMap && (
                        <TouchableOpacity 
                          style={styles.mapActionBtn} 
                          activeOpacity={0.7}
                          onPress={openClinicMap}
                        >
                          <MapPin size={14} color="#B45309" />
                          <Text style={styles.mapActionText}>
                            <TranslatedText>Map</TranslatedText>
                          </Text>
                        </TouchableOpacity>
                      )}

                      {canCancel && (
                        <TouchableOpacity 
                          style={styles.cancelActionBtn} 
                          activeOpacity={0.7}
                          onPress={() => {
                            const runCancel = () =>
                              updateStatus.mutate(
                                { aid: apt.aid ?? apt.id ?? apt._id, status: 'cancelled', uid: uid || '', token: getToken },
                                { onSuccess: () => setActiveTab('cancelled') },
                              );
                            if (Platform.OS === 'web') {
                              runCancel();
                            } else {
                              Alert.alert(
                                'Cancel Appointment',
                                'Cancel this appointment? If the patient already paid, a full refund request will be created.',
                                [
                                  { text: 'Keep', style: 'cancel' },
                                  { text: 'Cancel Appointment', style: 'destructive', onPress: runCancel },
                                ],
                              );
                            }
                          }}
                        >
                          <X size={14} color="#DC2626" />
                          <Text style={styles.cancelActionText}>
                            <TranslatedText>Cancel</TranslatedText>
                          </Text>
                        </TouchableOpacity>
                      )}
                    </ScrollView>
                  </View>
                )}

                {apt.status === 'cancelled' && (apt.refund_requested || apt.refund_status) && (
                  <View style={{ paddingHorizontal: 14, paddingBottom: 10, flexDirection: 'row', alignItems: 'center' }}>
                    <View style={{
                      paddingHorizontal: 10,
                      paddingVertical: 4,
                      borderRadius: 999,
                      backgroundColor:
                        apt.refund_status === 'processed' ? '#ECFDF5' :
                        apt.refund_status === 'rejected' ? '#FEF2F2' :
                        apt.refund_status === 'approved' ? '#EFF6FF' : '#FFFBEB',
                      borderWidth: 1,
                      borderColor:
                        apt.refund_status === 'processed' ? '#A7F3D0' :
                        apt.refund_status === 'rejected' ? '#FECACA' :
                        apt.refund_status === 'approved' ? '#BFDBFE' : '#FDE68A',
                    }}>
                      <Text style={{
                        fontSize: 11,
                        fontWeight: '700',
                        color:
                          apt.refund_status === 'processed' ? '#047857' :
                          apt.refund_status === 'rejected' ? '#B91C1C' :
                          apt.refund_status === 'approved' ? '#1D4ED8' : '#B45309',
                      }}>
                        {apt.refund_status === 'processed'
                          ? `Refunded${apt.refund_amount ? ` ₹${Number(apt.refund_amount).toFixed(0)}` : ''}`
                          : apt.refund_status === 'approved'
                            ? 'Refund Approved'
                            : apt.refund_status === 'rejected'
                              ? 'Refund Rejected'
                              : 'Refund Pending'}
                      </Text>
                    </View>
                  </View>
                )}

                {/* Bottom Complete Action */}
                {canComplete && (
                  <TouchableOpacity
                    style={styles.bottomCompleteBtn}
                    disabled={updateStatus.isPending && updateStatus.variables?.aid === (apt.aid ?? apt.id ?? apt._id)}
                    onPress={() => updateStatus.mutate(
                      { aid: apt.aid ?? apt.id ?? apt._id, status: 'completed', uid: uid || '', token: getToken },
                      { onSuccess: () => setActiveTab('completed') }
                    )}
                    activeOpacity={0.8}
                  >
                    <View style={styles.bottomCompleteIconBg}>
                      <Check size={18} color="#FFFFFF" strokeWidth={2.5} />
                    </View>
                    <View style={styles.bottomCompleteTextContainer}>
                      <Text style={styles.bottomCompleteTitle}>
                        {updateStatus.isPending && updateStatus.variables?.aid === (apt.aid ?? apt.id ?? apt._id)
                          ? 'Marking...'
                          : 'Mark as Completed'}
                      </Text>
                      <Text style={styles.bottomCompleteSubtitle}><TranslatedText>End this consultation</TranslatedText></Text>
                    </View>
                  </TouchableOpacity>
                )}
                </View>
              </View>
            );
          })}
        </View>
      )}

        <View style={styles.sidebar}>
          <View style={styles.sectionHeader}>
            <View>
              <Text style={styles.sectionTitle}>Schedule</Text>
              <Text style={styles.sectionSubtitle}>Your month at a glance</Text>
            </View>
          </View>
          <MiniCalendar appointments={[...aptsData.pending, ...aptsData.confirmed, ...aptsData.today]} />
        </View>
        <View style={styles.footerImageContainer}>
          <Image 
            source={require('../../../assets/images/Proudly_Made_in_India_Skyline.png')} 
            style={styles.footerImage} 
            resizeMode="cover" 
          />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  content: {
    paddingHorizontal: 16,
    paddingTop: 0,
  },
  hero: {
    backgroundColor: COLORS.primary,
    marginHorizontal: -16,
    marginBottom: 14,
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 20,
    borderBottomLeftRadius: 24,
    borderBottomRightRadius: 24,
    overflow: 'hidden',
  },
  heroTopRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
  },
  headerTextContainer: { flex: 1, paddingRight: 12 },
  greetingRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 0 },
  emoji: { fontSize: 20, marginRight: 8 },
  greeting: { fontSize: 20, fontFamily: FONTS.semiBold, color: COLORS.white, lineHeight: 24 },
  name: { fontFamily: FONTS.bold, color: COLORS.white },
  subtitle: { fontSize: 13, fontFamily: FONTS.regular, color: 'rgba(255,255,255,0.85)', lineHeight: 18, marginTop: 3 },
  heroIconButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.35)',
    backgroundColor: 'rgba(255,255,255,0.15)',
    alignItems: 'center',
    justifyContent: 'center',
    position: 'relative',
  },
  heroAvatar: { width: 36, height: 36, borderRadius: 18 },
  notificationBadge: {
    position: 'absolute',
    top: -5,
    right: -5,
    backgroundColor: '#EF4444',
    minWidth: 18,
    height: 18,
    borderRadius: 9,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 4,
    borderWidth: 2,
    borderColor: COLORS.primary,
    elevation: 3,
  },
  notificationBadgeText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontFamily: FONTS.bold,
  },

  searchContainer: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.white,
    borderRadius: 12,
    paddingHorizontal: 16,
    height: 52,
    marginTop: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.08,
    shadowRadius: 10,
    elevation: 3,
  },
  searchIcon: { marginRight: 12 },
  searchInput: {
    flex: 1,
    fontFamily: FONTS.regular,
    fontSize: 14,
    color: COLORS.text,
    paddingVertical: 0,
    height: 48,
  },
  searchClearButton: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#F3F4F6',
  },

  bannerWrapper: {
    borderRadius: 24,
    backgroundColor: '#EAF0FB',
    marginBottom: 16,
    borderWidth: 1,
    borderColor: '#DCE7F7',
    overflow: 'hidden',
    shadowColor: '#1E293B',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.05,
    shadowRadius: 12,
    elevation: 2,
  },
  bannerOpdInner: {
    paddingHorizontal: 12,
    paddingBottom: 12,
  },
  bannerCard: {
    borderRadius: 24,
    backgroundColor: '#EAF0FB',
    marginBottom: 16,
    flexDirection: 'row',
    alignItems: 'center',
    paddingLeft: 18,
    paddingRight: 8,
    paddingVertical: 16,
    overflow: 'hidden',
    position: 'relative',
    borderWidth: 1,
    borderColor: '#DCE7F7',
    shadowColor: '#1E293B',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.05,
    shadowRadius: 12,
    elevation: 2,
  },
  bannerGlow: {
    position: 'absolute',
    width: 140,
    height: 140,
    borderRadius: 70,
    backgroundColor: 'rgba(255,255,255,0.38)',
    top: -64,
    left: -52,
  },
  bannerLeftCol: {
    flex: 1,
    paddingRight: 14,
    zIndex: 2,
    justifyContent: 'center',
  },
  bannerBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    backgroundColor: COLORS.white,
    borderRadius: 999,
    paddingHorizontal: 9,
    paddingVertical: 5,
    marginBottom: 10,
  },
  bannerBadgeDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
    backgroundColor: COLORS.primary,
  },
  bannerBadgeText: {
    fontSize: 9.5,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.primary,
    letterSpacing: 0.8,
  },
  bannerHeadline: {
    fontSize: 20,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.text,
    lineHeight: 25,
    marginBottom: 6,
  },
  bannerSubtext: {
    fontSize: 12.5,
    fontFamily: FONTS.medium,
    fontWeight: '500',
    color: '#5B6B82',
    lineHeight: 18,
    marginBottom: 13,
  },
  bannerCta: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    backgroundColor: COLORS.primary,
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: 12,
    shadowColor: COLORS.primary,
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.2,
    shadowRadius: 5,
    elevation: 2,
  },
  bannerCtaText: {
    color: COLORS.white,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    fontSize: 12.5,
  },
  bannerRightCol: {
    position: 'absolute',
    right: 4,
    bottom: 0,
    width: 144,
    height: 164,
    alignItems: 'center',
    justifyContent: 'flex-end',
  },
  bannerDoctorCircleBg: {
    position: 'absolute',
    width: 126,
    height: 126,
    borderRadius: 63,
    backgroundColor: 'rgba(255,255,255,0.72)',
    borderWidth: 5,
    borderColor: 'rgba(255,255,255,0.55)',
    bottom: 12,
    right: 8,
  },
  bannerDoctorPhoto: {
    width: 136,
    height: 158,
    zIndex: 2,
  },

  overviewCard: {
    backgroundColor: COLORS.white,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: COLORS.lightGray,
    padding: 16,
    marginBottom: 16,
  },
  overviewTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  overviewEyebrow: {
    fontSize: 10,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.gray,
    letterSpacing: 0.8,
  },
  overviewDate: {
    marginTop: 2,
    fontSize: 16,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.text,
  },
  overviewCta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    backgroundColor: COLORS.secondary,
    borderRadius: 999,
    paddingHorizontal: 12,
    paddingVertical: 7,
  },
  overviewCtaText: {
    fontSize: 11.5,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.primary,
  },
  overviewMetrics: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  overviewMetric: {
    flex: 1,
    alignItems: 'center',
  },
  overviewMetricValue: {
    fontSize: 22,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.text,
  },
  overviewMetricLabel: {
    marginTop: 2,
    fontSize: 10.5,
    fontFamily: FONTS.medium,
    fontWeight: '500',
    color: COLORS.gray,
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  overviewDivider: {
    width: 1,
    height: 34,
    backgroundColor: COLORS.lightGray,
  },

  section: { marginBottom: 16 },
  tabsSection: { marginBottom: 12 },
  sectionHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 },
  sectionTitle: { fontSize: 18.5, fontFamily: FONTS.bold, fontWeight: '700', color: COLORS.text },
  sectionSubtitle: { marginTop: 2, fontSize: 11.5, fontFamily: FONTS.regular, color: COLORS.gray },
  queueHeaderText: { flex: 1 },

  quickActionsCard: {
    backgroundColor: COLORS.white,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: COLORS.lightGray,
    overflow: 'hidden',
    shadowColor: '#1E293B',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.03,
    shadowRadius: 8,
    elevation: 1,
  },
  quickActionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 12,
    gap: 12,
  },
  quickActionIcon: {
    width: 42,
    height: 42,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickActionContent: {
    flex: 1,
  },
  quickActionTitle: {
    fontSize: 14.5,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.text,
  },
  quickActionSubtitle: {
    marginTop: 2,
    fontSize: 11.5,
    fontFamily: FONTS.medium,
    fontWeight: '500',
    color: COLORS.gray,
  },
  quickActionBadge: {
    minWidth: 28,
    maxWidth: 76,
    height: 26,
    borderRadius: 999,
    backgroundColor: '#F3F4F6',
    paddingHorizontal: 8,
    alignItems: 'center',
    justifyContent: 'center',
  },
  quickActionBadgeText: {
    fontSize: 11,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.primary,
  },
  quickActionDivider: {
    height: 1,
    marginLeft: 68,
    backgroundColor: '#F3F4F6',
  },

  tabsContainer: { flexDirection: 'row', marginTop: 2, marginBottom: 2, minHeight: 38 },
  tab: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    height: 34,
    paddingHorizontal: 14,
    marginRight: 8,
    borderRadius: 17,
    backgroundColor: COLORS.white,
    borderWidth: 1,
    borderColor: COLORS.lightGray,
  },
  activeTab: { backgroundColor: COLORS.primary, borderColor: COLORS.primary },
  tabText: { fontSize: 12.5, fontFamily: FONTS.semiBold, fontWeight: '600', color: COLORS.gray },
  activeTabText: { color: COLORS.white },
  badge: {
    padding: 0,
    width: 18,
    height: 18,
    borderRadius: 9,
    marginLeft: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  activeBadge: { backgroundColor: 'rgba(255,255,255,0.28)' },
  inactiveBadge: {
    backgroundColor: COLORS.secondary,
  },
  badgeText: { fontSize: 10, fontFamily: FONTS.bold, fontWeight: '700', textAlign: 'center', includeFontPadding: false },
  activeBadgeText: {
    color: COLORS.white,
  },
  inactiveBadgeText: {
    color: COLORS.primary,
  },
  emptyState: {
    padding: 32,
    alignItems: 'center',
    backgroundColor: COLORS.surface,
    borderRadius: 20,
    borderWidth: 1,
    borderColor: COLORS.lightGray,
  },
  emptyIconCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: COLORS.secondary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyText: {
    marginTop: 12,
    color: COLORS.text,
    fontFamily: FONTS.semiBold,
    fontWeight: '600',
    fontSize: 15,
    textAlign: 'center',
  },
  emptySubtitle: {
    marginTop: 4,
    color: COLORS.gray,
    fontFamily: FONTS.regular,
    fontSize: 12,
    lineHeight: 18,
    textAlign: 'center',
  },
  errorDetail: {
    marginTop: 8,
    marginBottom: 20,
    color: COLORS.gray,
    fontFamily: FONTS.medium, fontWeight: '500',
    fontSize: 13,
    textAlign: 'center',
  },
  list: {
    gap: 12,
  },
  card: {
    backgroundColor: COLORS.white,
    borderRadius: 24,
    borderWidth: 1,
    borderColor: '#E8EDF5',
    shadowColor: '#1E293B',
    shadowOffset: { width: 0, height: 6 },
    shadowOpacity: 0.05,
    shadowRadius: 18,
    elevation: 2,
  },
  cardHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 14,
    backgroundColor: '#6F94E0',
    borderBottomWidth: 1,
    borderBottomColor: '#6F94E0',
    borderTopLeftRadius: 23,
    borderTopRightRadius: 23,
  },
  cardBody: {
    padding: 16,
    paddingTop: 14,
  },
  avatar: {
    width: 50,
    height: 50,
    borderRadius: 25,
    backgroundColor: COLORS.white,
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 12,
    borderWidth: 2,
    borderColor: 'rgba(255, 255, 255, 0.85)',
    overflow: 'hidden',
  },
  avatarImage: {
    width: '100%',
    height: '100%',
  },
  cardInfo: {
    flex: 1,
    marginRight: 8,
  },
  patientName: {
    fontSize: 16.5,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.white,
  },
  appointmentTimeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: 4,
  },
  appointmentTimeText: {
    fontSize: 11.5,
    color: 'rgba(255, 255, 255, 0.88)',
    fontFamily: FONTS.medium,
    fontWeight: '500',
  },
  consultTypeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginBottom: 12,
  },
  consultTypeText: {
    fontSize: 12,
    color: '#4B5563',
    fontFamily: FONTS.semiBold,
    fontWeight: '600',
  },
  statusBadge: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderRadius: 999,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    alignSelf: 'flex-start',
  },
  statusDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  statusText: {
    fontSize: 10,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  complaintBox: {
    backgroundColor: '#F7F9FC',
    padding: 13,
    borderRadius: 16,
    marginBottom: 14,
    borderWidth: 1,
    borderColor: '#EDF2F7',
  },
  complaintHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 7,
  },
  complaintIconContainer: {
    width: 24,
    height: 24,
    borderRadius: 8,
    backgroundColor: COLORS.white,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 7,
  },
  complaintLabel: {
    fontSize: 10,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.gray,
    letterSpacing: 0.6,
  },
  complaintText: {
    fontSize: 13.5,
    fontFamily: FONTS.regular,
    fontWeight: '400',
    color: '#334155',
    lineHeight: 19,
  },
  mainActionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.primary,
    paddingVertical: 13,
    paddingHorizontal: 14,
    borderRadius: 18,
    marginBottom: 12,
    shadowColor: COLORS.primary,
    shadowOpacity: 0.16,
    shadowRadius: 10,
    shadowOffset: { width: 0, height: 4 },
    elevation: 2,
  },
  mainActionIconBg: {
    width: 38,
    height: 38,
    borderRadius: 19,
    backgroundColor: 'rgba(255,255,255,0.22)',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  mainActionTextContainer: {
    flex: 1,
  },
  mainActionTitle: {
    color: '#FFFFFF',
    fontFamily: FONTS.bold,
    fontWeight: '700',
    fontSize: 15,
    marginBottom: 2,
  },
  mainActionSubtitle: {
    color: 'rgba(255,255,255,0.85)',
    fontFamily: FONTS.medium,
    fontWeight: '500',
    fontSize: 12,
  },
  quickActionsContainer: {
    marginTop: 2,
    paddingTop: 12,
    borderTopWidth: 1,
    borderTopColor: '#F1F4F8',
  },
  quickActionsLabel: {
    fontSize: 10,
    fontFamily: FONTS.bold,
    fontWeight: '700',
    color: COLORS.gray,
    letterSpacing: 0.8,
    marginBottom: 8,
    textTransform: 'uppercase',
  },
  quickActionsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingRight: 4,
  },
  chatActionBtn: {
    height: 38,
    paddingHorizontal: 13,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#ECFDF5',
    borderWidth: 1,
    borderColor: '#A7F3D0',
    gap: 6,
  },
  chatActionText: {
    color: '#059669',
    fontSize: 12,
    fontFamily: FONTS.bold,
    fontWeight: '600',
  },
  unreadBadge: {
    backgroundColor: '#EF4444',
    borderRadius: 9,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    marginLeft: 2,
  },
  unreadBadgeText: {
    color: '#FFFFFF',
    fontSize: 10,
    fontFamily: FONTS.bold,
    fontWeight: '700',
  },
  switchModeActionBtn: {
    height: 38,
    paddingHorizontal: 13,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#EFF6FF',
    borderWidth: 1,
    borderColor: '#BFDBFE',
    gap: 6,
  },
  switchModeActionText: {
    color: '#2563EB',
    fontSize: 12,
    fontFamily: FONTS.bold,
    fontWeight: '600',
  },
  prescribeActionBtn: {
    height: 38,
    paddingHorizontal: 13,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#F5F3FF',
    borderWidth: 1,
    borderColor: '#DDD6FE',
    gap: 6,
  },
  prescribeActionText: {
    color: '#6D28D9',
    fontSize: 12,
    fontFamily: FONTS.bold,
    fontWeight: '600',
  },
  mapActionBtn: {
    height: 38,
    paddingHorizontal: 13,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFBEB',
    borderWidth: 1,
    borderColor: '#FDE68A',
    gap: 6,
  },
  mapActionText: {
    color: '#B45309',
    fontSize: 12,
    fontFamily: FONTS.bold,
    fontWeight: '600',
  },
  cancelActionBtn: {
    height: 38,
    paddingHorizontal: 13,
    borderRadius: 999,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    gap: 6,
  },
  cancelActionText: {
    color: '#DC2626',
    fontSize: 12,
    fontFamily: FONTS.bold,
    fontWeight: '600',
  },
  bottomCompleteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: '#5C85D9',
    padding: 13,
    borderRadius: 18,
    marginTop: 12,
    shadowColor: '#5C85D9',
    shadowOpacity: 0.18,
    shadowRadius: 8,
    shadowOffset: { width: 0, height: 3 },
    elevation: 2,
  },
  bottomCompleteIconBg: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: 'rgba(255,255,255,0.25)',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 10,
  },
  bottomCompleteTextContainer: {
    alignItems: 'center',
  },
  bottomCompleteTitle: {
    color: '#FFFFFF',
    fontFamily: FONTS.bold,
    fontWeight: '700',
    fontSize: 15,
    marginBottom: 2,
    textAlign: 'center',
  },
  bottomCompleteSubtitle: {
    color: 'rgba(255,255,255,0.85)',
    fontFamily: FONTS.medium,
    fontWeight: '500',
    fontSize: 12,
    textAlign: 'center',
  },
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  primaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: 1,
    minWidth: '47%',
    backgroundColor: COLORS.primary,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    gap: 6, minHeight: 52 },
  primaryBtnText: {
    color: COLORS.white,
    fontFamily: FONTS.bold, fontWeight: '700',
    fontSize: 15,
  },
  secondaryBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: 1,
    minWidth: '47%',
    backgroundColor: COLORS.surface,
    borderWidth: 1,
    borderColor: COLORS.lightGray,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    gap: 6, minHeight: 52 },
  secondaryBtnText: {
    color: COLORS.text,
    fontFamily: FONTS.bold, fontWeight: '700',
    fontSize: 15,
  },
  cancelBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: 1,
    minWidth: '47%',
    backgroundColor: '#FEF2F2',
    borderWidth: 1,
    borderColor: '#FECACA',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    gap: 6, minHeight: 52 },
  cancelBtnText: {
    color: COLORS.error,
    fontFamily: FONTS.bold, fontWeight: '700',
    fontSize: 15,
  },
  videoCallBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: 1,
    minWidth: '47%',
    backgroundColor: COLORS.primary,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    gap: 6, minHeight: 52 },
  videoCallBtnText: {
    color: COLORS.white,
    fontFamily: FONTS.bold, fontWeight: '700',
    fontSize: 15,
  },
  prescriptionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: 1,
    minWidth: '47%',
    backgroundColor: COLORS.primary,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    gap: 6, minHeight: 52 },
  prescriptionBtnText: {
    color: COLORS.white,
    fontFamily: FONTS.bold, fontWeight: '700',
    fontSize: 15,
  },
  completeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    flexGrow: 1,
    minWidth: '47%',
    backgroundColor: COLORS.completeBtnBg,
    borderWidth: 1,
    borderColor: COLORS.completeBtnBorder,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderRadius: 12,
    gap: 6,
    minHeight: 52,
  },
  completeBtnText: {
    color: COLORS.completeBtnText,
    fontFamily: FONTS.bold, fontWeight: '700',
    fontSize: 14,
  },
  sidebar: {
    marginTop: 14,
  },
  footerImageContainer: {
    marginTop: 10,
    marginBottom: 0,
    width: '100%',
    alignSelf: 'center',
    aspectRatio: 0.95,
    borderRadius: 24,
    overflow: 'hidden',
  },
  footerImage: {
    width: '100%',
    height: '100%',
    borderRadius: 24,
  },
});


