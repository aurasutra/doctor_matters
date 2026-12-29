import React, { useState, useEffect, useRef, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  FlatList,
  KeyboardAvoidingView,
  Platform,
  ActivityIndicator,
  Image,
  Keyboard,
  Modal,
  TouchableWithoutFeedback,
  Alert,
  StatusBar,
  AppState,
} from 'react-native';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { useLocalSearchParams, useRouter, useFocusEffect, Stack } from 'expo-router';
import { useAuth } from '@clerk/expo';
import { useQueryClient } from '@tanstack/react-query';
import {
  Send,
  Video,
  MessageSquare,
  AlertCircle,
  CheckCheck,
  User,
  Phone,
  RefreshCw,
  ChevronRight,
  ShieldCheck,
  AlertTriangle,
  X,
} from 'lucide-react-native';
import { fetchWithAuth } from '@/lib/fetchWithAuth';
import { getActiveChatId, setActiveChatId, showChatMessageNotification } from '@/lib/pushNotifications';
import { useDoctorIdentity, useDoctorProfile } from '@/hooks/queries/doctorQueries';
import { COLORS, FONTS } from '@/constants/theme';
import { useCall } from '@/components/CallProvider';

const BRAND_BLUE = '#5C85D9';
const BRAND_BLUE_LIGHT = '#EEF3FB';

const QUICK_TAGS = [
  'Hello! I am reviewing your chart now',
  'Please join the video call whenever you are ready',
  'Could you share when these symptoms started?',
  'Your prescription has been updated',
];

interface ChatMessage {
  message_id: string;
  aid: string;
  sender_uid: string;
  sender_role: 'patient' | 'doctor';
  sender_name?: string;
  sender_image?: string | null;
  content: string;
  media_url?: string | null;
  created_at: string;
  read_at?: string | null;
  status?: 'sending' | 'sent' | 'failed';
}

export default function DoctorAppointmentChatScreen() {
  const insets = useSafeAreaInsets();
  const { aid, pid, status: routeStatus, patientName: routePatientName, patientImage: routePatientImage } = useLocalSearchParams<{
    aid?: string;
    pid?: string;
    status?: string;
    patientName?: string;
    patientImage?: string;
  }>();
  const router = useRouter();
  const { getToken, userId } = useAuth();
  const { data: identity } = useDoctorIdentity(getToken);
  const { data: profile } = useDoctorProfile(identity?.uid || userId || null, getToken);
  const queryClient = useQueryClient();
  const { session, startCall } = useCall();
  const [startingCall, setStartingCall] = useState(false);
  const optimisticSeqRef = useRef(0);

  const isConfirmedStatus = (s?: string) => {
    const val = String(s || '').trim().toLowerCase();
    return ['confirmed', 'in_progress', 'completed', 'scheduled', 'booked', 'requested'].includes(val) && val !== 'cancelled';
  };

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [sending, setSending] = useState(false);
  const [inputContent, setInputContent] = useState('');
  const [appointmentInfo, setAppointmentInfo] = useState<any>(() => ({
    aid: aid || '',
    pid: pid || '',
    status: routeStatus || 'confirmed',
    patient_name: routePatientName || 'Patient',
    patient_avatar: routePatientImage || '',
    doctor_avatar: '',
  }));
  const [canChat, setCanChat] = useState<boolean>(() => isConfirmedStatus(routeStatus));
  const [statusMessage, setStatusMessage] = useState('');
  const [isKeyboardVisible, setIsKeyboardVisible] = useState(false);

  const [isCallSheetVisible, setIsCallSheetVisible] = useState(false);
  const [modeStep, setModeStep] = useState<'menu' | 'request_mode'>('menu');
  const [requestingMode, setRequestingMode] = useState(false);
  const [modeTarget, setModeTarget] = useState<'online' | 'offline'>('offline');

  const currentMode: 'online' | 'offline' = (appointmentInfo?.mode === 'offline' || appointmentInfo?.mode === 'in_person') ? 'offline' : 'online';
  const isVideoConsultation = Boolean(
    appointmentInfo && (appointmentInfo.mode === 'online' || appointmentInfo.mode === 'video')
  );

  const handleRequestModeChange = async (target: 'online' | 'offline') => {
    if (!aid || !getToken || requestingMode) return;
    setRequestingMode(true);
    try {
      const res = await fetchWithAuth(`/api/appointments/${aid}/mode`, getToken, {
        method: 'POST',
        body: JSON.stringify({ action: 'request', targetMode: target }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setIsCallSheetVisible(false);
        setModeStep('menu');
        Alert.alert(
          'Request Sent',
          `Mode change request sent to the patient. Per clinical policy, consultation mode will update once confirmed by the patient.`
        );
        void fetchMessages(false);
      } else {
        Alert.alert('Error', data?.error || 'Failed to send mode change request.');
      }
    } catch (err: any) {
      Alert.alert('Error', err.message || 'Network error.');
    } finally {
      setRequestingMode(false);
    }
  };

  useEffect(() => {
    const showSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
      () => setIsKeyboardVisible(true)
    );
    const hideSub = Keyboard.addListener(
      Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
      () => setIsKeyboardVisible(false)
    );
    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, []);

  const flatListRef = useRef<FlatList>(null);
  const pollTimerRef = useRef<any>(null);
  const notifiedMessageIdsRef = useRef<Set<string>>(new Set());
  const fetchingRef = useRef(false);

  const doctorPhoto =
    appointmentInfo?.doctor_avatar ||
    profile?.user?.profile_image_url ||
    profile?.doctor?.profile_image_url ||
    '';

  const patientName = appointmentInfo?.patient_name || appointmentInfo?.patientName || routePatientName || 'Patient';
  const patientPhoto =
    appointmentInfo?.patient_avatar ||
    appointmentInfo?.patientAvatarUrl ||
    appointmentInfo?.patientImage ||
    routePatientImage ||
    '';

  const fetchMessages = useCallback(async (isInitial = false) => {
    if (!aid || !getToken) return;
    if (fetchingRef.current) return;
    fetchingRef.current = true;
    try {
      const res = await fetchWithAuth(`/api/appointments/${aid}/messages`, getToken);
      if (!res.ok) {
        // If server 404s before deploy finishes, preserve route confirmation state
        if (isConfirmedStatus(routeStatus)) {
          setCanChat(true);
        }
        return;
      }
      const text = await res.text();
      let data: any;
      try {
        data = JSON.parse(text);
      } catch (parseErr) {
        return;
      }
      if (data?.success) {
        const serverMessages: ChatMessage[] = data.messages || [];
        const freshIncoming = isInitial
          ? []
          : serverMessages.filter(
              (message) =>
                message.sender_role !== 'doctor' &&
                !notifiedMessageIdsRef.current.has(String(message.message_id))
            );
        if (isInitial) {
          for (const message of serverMessages) {
            notifiedMessageIdsRef.current.add(String(message.message_id));
          }
        }
        setMessages((prev) => {
          // Keep optimistic messages that haven't been reconciled yet
          const pendingOptimistic = prev.filter(
            (p) => (p.status === 'sending' || p.status === 'failed') && !serverMessages.some((s) => s.message_id === p.message_id || (s.content === p.content && Math.abs(new Date(s.created_at).getTime() - new Date(p.created_at).getTime()) < 10000))
          );
          return [...serverMessages, ...pendingOptimistic];
        });

        if (data.appointment) {
          setAppointmentInfo((prev: any) => ({ ...prev, ...data.appointment }));
        }
        const effectiveCanChat = typeof data.canChat === 'boolean' 
          ? data.canChat 
          : isConfirmedStatus(data.appointmentStatus || routeStatus);
        setCanChat(effectiveCanChat);
        if (!effectiveCanChat) {
          setStatusMessage(
            `Chat unlocks when the appointment is confirmed (Current Status: ${data.appointmentStatus || 'pending'}).`
          );
        }
        if (isInitial) {
          queryClient.invalidateQueries({ queryKey: ['doctorAppointments'] });
          queryClient.invalidateQueries({ queryKey: ['doctorNotifications'] });
        }
        if (freshIncoming.length > 0) {
          queryClient.invalidateQueries({ queryKey: ['doctorNotifications'] });
        }
        for (const message of freshIncoming) {
          notifiedMessageIdsRef.current.add(String(message.message_id));
          if (AppState.currentState !== 'active' || getActiveChatId() !== String(aid)) {
            void showChatMessageNotification({
              aid: String(aid),
              title: String(message.sender_name || patientName || 'New message'),
              body: message.content ? message.content.slice(0, 140) : 'Sent an attachment',
              url: `/chat/${aid}`,
            });
          }
        }
      }
    } catch (err) {
      console.warn('Failed to fetch messages:', err);
      if (isConfirmedStatus(routeStatus)) {
        setCanChat(true);
      }
    } finally {
      fetchingRef.current = false;
      if (isInitial) setLoading(false);
    }
  }, [aid, getToken, queryClient, routeStatus]);

  useFocusEffect(
    useCallback(() => {
      setActiveChatId(aid ? String(aid) : null);
      return () => setActiveChatId(null);
    }, [aid])
  );

  useEffect(() => {
    setMessages([]);
    setAppointmentInfo(null);
    setCanChat(isConfirmedStatus(routeStatus));
    setStatusMessage('');
    setInputContent('');
    notifiedMessageIdsRef.current.clear();
    fetchingRef.current = false;
  }, [aid, routeStatus]);

  useEffect(() => {
    void fetchMessages(true);
    pollTimerRef.current = setInterval(() => {
      void fetchMessages(false);
    }, 4000);
    return () => {
      if (pollTimerRef.current) clearInterval(pollTimerRef.current);
      queryClient.invalidateQueries({ queryKey: ['doctorAppointments'] });
      queryClient.invalidateQueries({ queryKey: ['doctorNotifications'] });
    };
  }, [fetchMessages, queryClient]);

  const handleSend = async (textToSend?: string) => {
    const text = (textToSend || inputContent).trim();
    if (!text || !aid || !getToken) return;

    // Clear input right away
    setInputContent('');

    // Instant optimistic message - displayed IMMEDIATELY without delay
    const tempId = 'temp_' + (optimisticSeqRef.current += 1);
    const optimisticMessage: ChatMessage = {
      message_id: tempId,
      aid: String(aid),
      sender_uid: identity?.uid || userId || 'me',
      sender_role: 'doctor',
      sender_name: identity?.name || 'Dr. ' + ((identity as any)?.last_name || 'Doctor'),
      sender_image: doctorPhoto,
      content: text,
      created_at: new Date().toISOString(),
      status: 'sending',
    };

    setMessages((prev) => [...prev, optimisticMessage]);

    // Instantly scroll down so the message is visible on screen right away
    requestAnimationFrame(() => {
      flatListRef.current?.scrollToEnd({ animated: true });
    });

    try {
      const res = await fetchWithAuth(`/api/appointments/${aid}/messages`, getToken, {
        method: 'POST',
        body: JSON.stringify({ content: text }),
      });

      if (!res.ok) {
        console.warn(`[Chat] Send response status ${res.status}`);
        setMessages((prev) =>
          prev.map((m) =>
            m.message_id === tempId ? { ...m, status: 'failed' } : m
          )
        );
        return;
      }

      const rawText = await res.text();
      let data: any;
      try {
        data = JSON.parse(rawText);
      } catch {
        data = null;
      }

      if (data?.success && data.message) {
        setMessages((prev) =>
          prev.map((m) => (m.message_id === tempId ? { ...data.message, status: 'sent' } : m))
        );
      } else {
        setMessages((prev) =>
          prev.map((m) => (m.message_id === tempId ? { ...m, status: 'failed' } : m))
        );
        void fetchMessages(false);
      }
    } catch (err) {
      console.warn('Failed to send message:', err);
      setMessages((prev) =>
        prev.map((m) => (m.message_id === tempId ? { ...m, status: 'failed' } : m))
      );
    } finally {
      requestAnimationFrame(() => {
        flatListRef.current?.scrollToEnd({ animated: true });
      });
    }
  };

  const handleRetry = (message: ChatMessage) => {
    setMessages((prev) => prev.filter((m) => m.message_id !== message.message_id));
    void handleSend(message.content);
  };

  const handleStartCall = async () => {
    if (!aid || startingCall) return;
    if (!isVideoConsultation) {
      Alert.alert('Video consultation required', 'Switch this appointment to Online Video first.');
      return;
    }
    if (session?.aid === String(aid) && session.status === 'active') {
      router.push({
        pathname: '/video-call',
        params: { aid: String(aid), pid: String(pid || appointmentInfo?.pid || '') },
      });
      return;
    }
    setStartingCall(true);
    const started = await startCall(String(aid));
    setStartingCall(false);
    if (started) {
      router.push({
        pathname: '/video-call',
        params: { aid: String(aid), pid: String(pid || appointmentInfo?.pid || '') },
      });
    }
  };

  const renderMessage = ({ item }: { item: ChatMessage }) => {
    const isMe = item.sender_role === 'doctor';
    const isRead = !!item.read_at;
    const isSending = item.status === 'sending';
    const timeFormatted = item.created_at
      ? new Date(item.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';

    // Sender profile image: doctor profile for doctor messages, patient profile for patient messages
    const rowAvatarUri = isMe
      ? (item.sender_image || doctorPhoto)
      : (item.sender_image || patientPhoto);

    return (
      <View
        style={[
          styles.messageRow,
          isMe ? styles.messageRowRight : styles.messageRowLeft,
        ]}
      >
        {/* Patient Profile Picture on Left */}
        {!isMe && (
          <View style={styles.messageAvatarWrapperLeft}>
            {rowAvatarUri ? (
              <Image source={{ uri: rowAvatarUri }} style={styles.messageRowAvatar} />
            ) : null}
          </View>
        )}

        <TouchableOpacity
          style={[
            styles.bubble,
            isMe ? styles.bubbleDoctor : styles.bubblePatient,
          ]}
          activeOpacity={item.status === 'failed' ? 0.8 : 1}
          disabled={item.status !== 'failed'}
          onPress={item.status === 'failed' ? () => handleRetry(item) : undefined}
        >
          {!isMe && (
            <Text style={styles.patientSenderTitle}>
              {item.sender_name || patientName || 'Patient'}
            </Text>
          )}

          <Text
            style={[
              styles.bubbleText,
              isMe ? styles.bubbleTextDoctor : styles.bubbleTextPatient,
            ]}
          >
            {item.content}
          </Text>

          <View style={styles.bubbleMeta}>
            <Text
              style={[
                styles.bubbleTime,
                isMe ? styles.bubbleTimeDoctor : styles.bubbleTimePatient,
              ]}
            >
              {timeFormatted}
            </Text>
            {item.status === 'failed' && (
              <Text style={[styles.bubbleTime, styles.retryText]}>Not sent · Tap to retry</Text>
            )}
            {isMe && (
              <CheckCheck
                size={14}
                color={item.status === 'failed' ? '#EF4444' : isRead ? '#38BDF8' : 'rgba(255, 255, 255, 0.7)'}
                style={{ marginLeft: 4, opacity: isSending ? 0.5 : 1 }}
              />
            )}
          </View>
        </TouchableOpacity>

        {/* Doctor Profile Picture on Right */}
        {isMe && (
          <View style={styles.messageAvatarWrapperRight}>
            {rowAvatarUri ? (
              <Image source={{ uri: rowAvatarUri }} style={styles.messageRowAvatar} />
            ) : null}
          </View>
        )}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container} edges={['left', 'right']}>
      <StatusBar barStyle="light-content" animated />
      {insets.top > 0 && <View style={{ height: insets.top, backgroundColor: BRAND_BLUE }} />}
      <Stack.Screen options={{ headerShown: false }} />

      {/* Header with Patient Profile, Name, Status and Call Action */}
      <View style={styles.header}>
        {/* Profile Icon (top-left) */}
        <View style={styles.avatarContainer} accessibilityLabel="Profile">
          {patientPhoto ? (
            <Image source={{ uri: patientPhoto }} style={styles.headerAvatar} />
          ) : (
            <View style={styles.patientAvatarPlaceholder}>
              <User size={22} color={BRAND_BLUE} />
            </View>
          )}
          <View
            style={[
              styles.avatarStatusBadge,
              { backgroundColor: canChat ? '#5C85D9' : '#F59E0B' },
            ]}
          />
        </View>

        <View style={styles.headerPatientInfo}>
          <Text style={styles.headerName} numberOfLines={1}>
            {patientName}
          </Text>
          <View style={styles.onlineBadgeRow}>
            <Text style={styles.onlineStatusText}>
              {appointmentInfo?.appointmentStatus === 'in_progress' || appointmentInfo?.status === 'in_progress' ? 'In Progress' : canChat ? 'Consultation Confirmed' : 'Waiting Confirmation'}
            </Text>
          </View>
        </View>

        <TouchableOpacity
          style={[styles.callActionButton, startingCall && { opacity: 0.7 }]}
          onPress={() => {
            if (!isVideoConsultation) {
              setModeTarget('online');
              setModeStep('request_mode');
            } else {
              setModeStep('menu');
            }
            setIsCallSheetVisible(true);
          }}
          activeOpacity={0.8}
          accessibilityLabel={isVideoConsultation ? 'Consultation and Call Options' : 'Switch to Video Consultation'}
          disabled={startingCall}
        >
          {startingCall ? (
            <ActivityIndicator size="small" color="#FFFFFF" />
          ) : isVideoConsultation ? (
            <Phone size={16} color="#FFFFFF" />
          ) : (
            <RefreshCw size={16} color="#FFFFFF" />
          )}
          <Text style={styles.callActionText}>
            {isVideoConsultation
              ? (session?.aid === String(aid) && session.status === 'active' ? 'Rejoin' : 'Call')
              : 'Switch Mode'}
          </Text>
        </TouchableOpacity>
      </View>

      {/* Appointment Status Warning if Chat is locked */}
      {!canChat && !loading && (
        <View style={styles.bannerLocked}>
          <AlertCircle size={16} color="#B45309" style={{ marginRight: 8 }} />
          <Text style={styles.bannerLockedText}>
            {statusMessage || 'Chat is locked until appointment is confirmed.'}
          </Text>
        </View>
      )}

      {/* Message Feed with universal cross-platform keyboard avoidance */}
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? insets.top : 0}
      >
        {loading ? (
          <View style={styles.loadingContainer}>
            <ActivityIndicator size="large" color={BRAND_BLUE} />
            <Text style={styles.loadingText}>Connecting to patient chat...</Text>
          </View>
        ) : (
          <View style={{ flex: 1 }}>
            <FlatList
              ref={flatListRef}
              data={messages}
              keyExtractor={(item) => item.message_id}
              renderItem={renderMessage}
              contentContainerStyle={styles.listContent}
              keyboardShouldPersistTaps="handled"
              onContentSizeChange={() => flatListRef.current?.scrollToEnd({ animated: true })}
              onLayout={() => flatListRef.current?.scrollToEnd({ animated: false })}
              ListEmptyComponent={
                <View style={styles.emptyState}>
                  <View style={styles.emptyIconCircle}>
                    <MessageSquare size={28} color={BRAND_BLUE} />
                  </View>
                  <Text style={styles.emptyTitle}>Direct Patient Chat</Text>
                  <Text style={styles.emptySubtitle}>
                    You and the patient can coordinate timing, discuss symptoms, or share updates here ahead of the call.
                  </Text>
                </View>
              }
            />

            {/* Quick Tag Recommendations */}
            {canChat && (
              <View style={styles.quickTagsContainer}>
                <FlatList
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  data={QUICK_TAGS}
                  keyExtractor={(tag) => tag}
                  contentContainerStyle={{ paddingHorizontal: 16, gap: 8 }}
                  renderItem={({ item: tag }) => (
                    <TouchableOpacity
                      style={styles.quickTag}
                      onPress={() => handleSend(tag)}
                      activeOpacity={0.7}
                    >
                      <Text style={styles.quickTagText}>{tag}</Text>
                    </TouchableOpacity>
                  )}
                />
              </View>
            )}

            {/* Input Bar */}
            <View
              style={[
                styles.inputBar,
                {
                  paddingBottom: isKeyboardVisible
                    ? 8
                    : insets.bottom > 0
                    ? insets.bottom + 4
                    : 10,
                },
              ]}
            >
              <TextInput
                style={styles.textInput}
                placeholder={canChat ? 'Write a message to patient...' : 'Chat locked'}
                placeholderTextColor="#94A3B8"
                value={inputContent}
                onChangeText={setInputContent}
                editable={canChat}
                multiline
                maxLength={1000}
              />
              <TouchableOpacity
                style={[
                  styles.sendButton,
                  (!canChat || !inputContent.trim()) && styles.sendButtonDisabled,
                ]}
                onPress={() => handleSend()}
                disabled={!canChat || !inputContent.trim()}
                activeOpacity={0.8}
              >
                <Send size={18} color="#FFFFFF" />
              </TouchableOpacity>
            </View>
          </View>
        )}
      </KeyboardAvoidingView>

      {/* Rapido-Style Consultation & Call Bottom Sheet */}
      <Modal
        visible={isCallSheetVisible}
        transparent={true}
        animationType="slide"
        onRequestClose={() => setIsCallSheetVisible(false)}
      >
        <TouchableWithoutFeedback onPress={() => setIsCallSheetVisible(false)}>
          <View style={styles.modalBackdrop}>
            <TouchableWithoutFeedback onPress={(e) => e.stopPropagation()}>
              <View style={[styles.rapidoSheetContainer, { paddingBottom: Math.max(insets.bottom, 16) + 16 }]}>
                {/* Drag Handle Bar */}
                <View style={styles.rapidoGrabHandle} />

                {modeStep === 'menu' ? (
                  <>
                    {/* Header */}
                    <View style={styles.rapidoHeaderRow}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.rapidoSheetTitle}>Consultation Options</Text>
                        <Text style={styles.rapidoSheetSubtitle}>
                          {patientName || 'Patient'}
                        </Text>
                      </View>
                      <View
                        style={[
                          styles.rapidoModeBadge,
                          {
                            backgroundColor:
                              currentMode === 'online' ? '#EEF3FB' : '#F3F4F6',
                          },
                        ]}
                      >
                        <View
                          style={[
                            styles.rapidoModeDot,
                            {
                              backgroundColor:
                                currentMode === 'online' ? '#5C85D9' : '#94A3B8',
                            },
                          ]}
                        />
                        <Text
                          style={[
                            styles.rapidoModeText,
                            {
                              color:
                                currentMode === 'online' ? '#3B66C4' : '#6B7280',
                            },
                          ]}
                        >
                          {currentMode === 'online'
                            ? 'Online Video'
                            : 'In-Clinic (Offline)'}
                        </Text>
                      </View>
                    </View>

                    {isVideoConsultation ? (
                      <TouchableOpacity
                        style={styles.rapidoOptionCard}
                        onPress={() => {
                          setIsCallSheetVisible(false);
                          void handleStartCall();
                        }}
                        activeOpacity={0.7}
                      >
                        <View
                          style={[
                            styles.rapidoOptionIconCircle,
                            { backgroundColor: '#EEF3FB' },
                          ]}
                        >
                          <Video size={20} color={BRAND_BLUE} />
                        </View>
                        <View style={{ flex: 1 }}>
                          <Text style={styles.rapidoOptionTitle}>
                            {session?.aid === String(aid) && session.status === 'active'
                              ? 'Rejoin Video Call'
                              : 'Call Patient'}
                          </Text>
                          <Text style={styles.rapidoOptionSubtitle}>
                            Start instant video/audio consultation with patient
                          </Text>
                        </View>
                        <ChevronRight size={18} color="#94A3B8" />
                      </TouchableOpacity>
                    ) : null}

                    {/* Option 2: Change Consultation */}
                    <TouchableOpacity
                      style={styles.rapidoOptionCard}
                      onPress={() => {
                        setModeTarget(currentMode === 'online' ? 'offline' : 'online');
                        setModeStep('request_mode');
                      }}
                      activeOpacity={0.7}
                    >
                      <View
                        style={[
                          styles.rapidoOptionIconCircle,
                          { backgroundColor: '#FEF3C7' },
                        ]}
                      >
                        <RefreshCw size={20} color="#D97706" />
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.rapidoOptionTitle}>Change Consultation</Text>
                        <Text style={styles.rapidoOptionSubtitle}>
                          Request switch to{' '}
                          {currentMode === 'online'
                            ? 'In-Clinic (Offline)'
                            : 'Online Video'}
                        </Text>
                      </View>
                      <ChevronRight size={18} color="#94A3B8" />
                    </TouchableOpacity>

                    {/* Option 3: Cancel */}
                    <TouchableOpacity
                      style={styles.rapidoCancelButton}
                      onPress={() => setIsCallSheetVisible(false)}
                      activeOpacity={0.8}
                    >
                      <Text style={styles.rapidoCancelButtonText}>Cancel</Text>
                    </TouchableOpacity>
                  </>
                ) : (
                  /* Mode Request Step (Enforces Patient Confirmation) */
                  <View style={styles.confirmationStepContainer}>
                    <View style={styles.confirmationIconCircle}>
                      <ShieldCheck size={32} color={BRAND_BLUE} />
                    </View>
                    <Text style={styles.confirmationHeading}>
                      Change Consultation Mode
                    </Text>
                    <Text style={styles.confirmationPrompt}>
                      Request switching consultation from{' '}
                      <Text style={{ fontFamily: FONTS.bold, color: COLORS.text }}>
                        {currentMode === 'online' ? 'Online Video' : 'In-Clinic'}
                      </Text>{' '}
                      to{' '}
                      <Text style={{ fontFamily: FONTS.bold, color: BRAND_BLUE }}>
                        {modeTarget === 'online' ? 'Online Video' : 'In-Clinic (Offline)'}
                      </Text>
                      ?
                    </Text>

                    <View style={styles.confirmationNoticeBox}>
                      <AlertTriangle size={18} color="#B45309" style={{ marginTop: 2, marginRight: 8 }} />
                      <Text style={styles.confirmationNoticeText}>
                        Patient Confirmation Required: In accordance with clinical care rules, the consultation mode will NOT be changed until confirmed by the patient.
                      </Text>
                    </View>

                    <TouchableOpacity
                      style={styles.confirmActionButton}
                      onPress={() => void handleRequestModeChange(modeTarget)}
                      disabled={requestingMode}
                      activeOpacity={0.8}
                    >
                      {requestingMode ? (
                        <ActivityIndicator size="small" color="#FFFFFF" />
                      ) : (
                        <Text style={styles.confirmActionButtonText}>
                          Send Mode Request to Patient
                        </Text>
                      )}
                    </TouchableOpacity>

                    <TouchableOpacity
                      style={styles.keepModeButton}
                      onPress={() => setModeStep('menu')}
                      disabled={requestingMode}
                    >
                      <Text style={styles.keepModeButtonText}>Back</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>
            </TouchableWithoutFeedback>
          </View>
        </TouchableWithoutFeedback>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.background,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 12,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E5E7EB',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 2,
    elevation: 2,
  },
  avatarContainer: {
    position: 'relative',
    marginRight: 12,
  },
  headerAvatar: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: BRAND_BLUE_LIGHT,
  },
  patientAvatarPlaceholder: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: BRAND_BLUE_LIGHT,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#DBEAFE',
  },
  avatarInitials: {
    fontSize: 14,
    fontFamily: FONTS.bold,
    color: BRAND_BLUE,
    fontWeight: '700',
  },
  avatarStatusBadge: {
    position: 'absolute',
    bottom: 0,
    right: 0,
    width: 12,
    height: 12,
    borderRadius: 6,
    borderWidth: 2,
    borderColor: '#FFFFFF',
  },
  headerPatientInfo: {
    flex: 1,
  },
  headerName: {
    fontSize: 17.5,
    fontFamily: FONTS.bold,
    color: COLORS.text,
    fontWeight: '700',
  },
  onlineBadgeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: 2,
  },
  onlineStatusText: {
    fontSize: 12,
    fontFamily: FONTS.medium,
    color: '#6B7280',
  },
  callActionButton: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: BRAND_BLUE,
    paddingHorizontal: 14,
    borderRadius: 8,
    height: 36,
    gap: 6,
  },
  callActionText: {
    color: '#FFFFFF',
    fontSize: 13,
    fontFamily: FONTS.bold,
  },
  bannerLocked: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FEF3C7',
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#FDE68A',
  },
  bannerLockedText: {
    fontSize: 12,
    color: '#92400E',
    fontFamily: FONTS.medium,
    flex: 1,
  },
  loadingContainer: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  loadingText: {
    marginTop: 10,
    fontSize: 13,
    color: '#6B7280',
    fontFamily: FONTS.regular,
  },
  listContent: {
    paddingHorizontal: 16,
    paddingVertical: 16,
    flexGrow: 1,
  },
  emptyState: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 32,
    paddingVertical: 48,
  },
  emptyIconCircle: {
    width: 60,
    height: 60,
    borderRadius: 30,
    backgroundColor: BRAND_BLUE_LIGHT,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 12,
  },
  emptyTitle: {
    fontSize: 16,
    fontFamily: FONTS.bold,
    color: COLORS.text,
    fontWeight: '700',
  },
  emptySubtitle: {
    fontSize: 13,
    fontFamily: FONTS.regular,
    color: '#6B7280',
    textAlign: 'center',
    marginTop: 6,
    lineHeight: 18,
  },
  messageRow: {
    flexDirection: 'row',
    marginBottom: 12,
    alignItems: 'flex-end',
  },
  messageRowLeft: {
    justifyContent: 'flex-start',
  },
  messageRowRight: {
    justifyContent: 'flex-end',
  },
  bubble: {
    maxWidth: '80%',
    borderRadius: 18,
    paddingHorizontal: 14,
    paddingVertical: 10,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.05,
    shadowRadius: 3,
    elevation: 1,
  },
  bubbleDoctor: {
    backgroundColor: BRAND_BLUE,
    borderBottomRightRadius: 4,
  },
  bubblePatient: {
    backgroundColor: '#FFFFFF',
    borderBottomLeftRadius: 4,
    borderWidth: 1,
    borderColor: '#E5E7EB',
  },
  patientSenderTitle: {
    fontSize: 12.5,
    fontFamily: FONTS.bold,
    color: BRAND_BLUE,
    marginBottom: 4,
  },
  bubbleText: {
    fontSize: 14,
    fontFamily: FONTS.regular,
    lineHeight: 20,
  },
  bubbleTextDoctor: {
    color: '#FFFFFF',
  },
  bubbleTextPatient: {
    color: COLORS.text,
  },
  bubbleMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'flex-end',
    marginTop: 4,
  },
  bubbleTime: {
    fontSize: 10,
    fontFamily: FONTS.regular,
  },
  bubbleTimeDoctor: {
    color: 'rgba(255, 255, 255, 0.75)',
  },
  bubbleTimePatient: {
    color: '#6B7280',
  },
  retryText: {
    color: '#FCA5A5',
    marginRight: 6,
  },
  quickTagsContainer: {
    paddingVertical: 8,
    backgroundColor: COLORS.background,
  },
  quickTag: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#CBD5E1',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 16,
  },
  quickTagText: {
    fontSize: 12,
    fontFamily: FONTS.medium,
    color: COLORS.text,
  },
  inputBar: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingTop: 8,
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderTopColor: '#E5E7EB',
  },
  textInput: {
    flex: 1,
    minHeight: 40,
    maxHeight: 100,
    backgroundColor: '#F3F4F6',
    borderRadius: 20,
    paddingHorizontal: 16,
    paddingVertical: 10,
    fontSize: 14,
    fontFamily: FONTS.regular,
    color: COLORS.text,
    marginRight: 10,
  },
  sendButton: {
    width: 42,
    height: 42,
    borderRadius: 21,
    backgroundColor: BRAND_BLUE,
    justifyContent: 'center',
    alignItems: 'center',
  },
  sendButtonDisabled: {
    backgroundColor: '#CBD5E1',
  },
  messageAvatarWrapperLeft: {
    marginRight: 8,
    marginBottom: 4,
  },
  messageAvatarWrapperRight: {
    marginLeft: 8,
    marginBottom: 4,
  },
  messageRowAvatar: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#E5E7EB',
  },
  // Rapido Bottom Sheet Styles
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(0, 0, 0, 0.45)',
    justifyContent: 'flex-end',
  },
  rapidoSheetContainer: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: Platform.OS === 'ios' ? 36 : 24,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: -4 },
    shadowOpacity: 0.1,
    shadowRadius: 10,
    elevation: 8,
  },
  rapidoGrabHandle: {
    width: 44,
    height: 5,
    borderRadius: 3,
    backgroundColor: '#E5E7EB',
    alignSelf: 'center',
    marginBottom: 16,
  },
  rapidoHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 18,
  },
  rapidoSheetTitle: {
    fontSize: 18,
    fontFamily: FONTS.bold,
    color: '#030315',
  },
  rapidoSheetSubtitle: {
    fontSize: 13,
    fontFamily: FONTS.medium,
    color: '#6B7280',
    marginTop: 2,
  },
  rapidoModeBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 12,
  },
  rapidoModeDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
    marginRight: 6,
  },
  rapidoModeText: {
    fontSize: 12,
    fontFamily: FONTS.bold,
  },
  rapidoOptionCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.background,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    borderRadius: 16,
    padding: 14,
    marginBottom: 12,
  },
  rapidoOptionIconCircle: {
    width: 42,
    height: 42,
    borderRadius: 21,
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 14,
  },
  rapidoOptionTitle: {
    fontSize: 15,
    fontFamily: FONTS.bold,
    color: '#030315',
    marginBottom: 2,
  },
  rapidoOptionSubtitle: {
    fontSize: 12,
    fontFamily: FONTS.regular,
    color: '#6B7280',
  },
  rapidoCancelButton: {
    backgroundColor: '#F3F4F6',
    borderRadius: 16,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 4,
  },
  rapidoCancelButtonText: {
    fontSize: 15,
    fontFamily: FONTS.bold,
    color: '#6B7280',
  },
  confirmationStepContainer: {
    alignItems: 'center',
    paddingVertical: 8,
  },
  confirmationIconCircle: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: BRAND_BLUE_LIGHT,
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 12,
  },
  confirmationHeading: {
    fontSize: 18,
    fontFamily: FONTS.bold,
    color: '#030315',
    marginBottom: 6,
  },
  confirmationPrompt: {
    fontSize: 14,
    fontFamily: FONTS.regular,
    color: '#6B7280',
    textAlign: 'center',
    lineHeight: 20,
    marginBottom: 16,
  },
  confirmationNoticeBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    backgroundColor: '#FEF3C7',
    borderWidth: 1,
    borderColor: '#FDE68A',
    borderRadius: 12,
    padding: 12,
    marginBottom: 20,
    width: '100%',
  },
  confirmationNoticeText: {
    flex: 1,
    fontSize: 12,
    fontFamily: FONTS.medium,
    color: '#92400E',
    lineHeight: 18,
  },
  confirmActionButton: {
    backgroundColor: BRAND_BLUE,
    borderRadius: 16,
    paddingVertical: 14,
    width: '100%',
    alignItems: 'center',
    marginBottom: 10,
  },
  confirmActionButtonText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontFamily: FONTS.bold,
  },
  keepModeButton: {
    backgroundColor: '#F3F4F6',
    borderRadius: 16,
    paddingVertical: 12,
    width: '100%',
    alignItems: 'center',
  },
  keepModeButtonText: {
    color: '#6B7280',
    fontSize: 14,
    fontFamily: FONTS.medium,
  },
});


