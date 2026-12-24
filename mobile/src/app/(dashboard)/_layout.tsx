import BottomNav from '@/components/BottomNav';
import { Tabs, useRouter } from 'expo-router';
import { StatusBar as ExpoStatusBar } from 'expo-status-bar';
import { Home, Users, Pill, Wallet, User } from 'lucide-react-native';
import { Platform, StatusBar } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { COLORS } from '@/constants/theme';
import { getHeaderOptions } from '@/components/HeaderOptions';


export default function TabLayout() {
  const insets = useSafeAreaInsets();
  const router = useRouter();
  
  return (
    <>
    <ExpoStatusBar style="light" />
    {Platform.OS === 'android' && (
      <StatusBar barStyle="light-content" />
    )}
    <Tabs 
      screenOptions={{
        ...getHeaderOptions(router),
        headerStatusBarHeight: insets.top,
        headerShown: true,
        tabBarActiveTintColor: COLORS.primary, // Text color when active
        tabBarInactiveTintColor: COLORS.gray,
        tabBarStyle: { 
          display: 'none',
          },
        tabBarItemStyle: {
          paddingVertical: 4,
        },
        tabBarLabelStyle: {
          fontSize: 11,
          fontWeight: 'bold',
          marginTop: 4,
        },
      }}>
      <Tabs.Screen
        name="index"
        options={{
          title: 'Home',
          headerShown: false,
          tabBarIcon: ({ color, size, focused }) => (
            <Home color={focused ? COLORS.primary : color} size={size - 2} strokeWidth={focused ? 3 : 2} />
          ),
          tabBarLabel: 'Home',
        }}
      />
      <Tabs.Screen
        name="patients"
        options={{
          title: 'Patients',
          headerShown: false,
          tabBarIcon: ({ color, size, focused }) => (
            <Users color={focused ? COLORS.primary : color} size={size - 2} strokeWidth={focused ? 3 : 2} />
          ),
          tabBarLabel: 'Patients',
        }}
      />
      <Tabs.Screen
        name="prescriptions"
        options={{
          title: 'Rx',
          headerShown: false,
          tabBarIcon: ({ color, size, focused }) => (
            <Pill color={focused ? COLORS.primary : color} size={size - 2} strokeWidth={focused ? 3 : 2} />
          ),
          tabBarLabel: 'Rx',
        }}
      />
      <Tabs.Screen
        name="finance"
        options={{
          title: 'Wallet',
          headerShown: false,
          tabBarIcon: ({ color, size, focused }) => (
            <Wallet color={focused ? COLORS.primary : color} size={size - 2} strokeWidth={focused ? 3 : 2} />
          ),
          tabBarLabel: 'Wallet',
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: 'Profile',
          headerShown: true,
          tabBarIcon: ({ color, size, focused }) => (
            <User color={focused ? COLORS.primary : color} size={size - 2} strokeWidth={focused ? 3 : 2} />
          ),
          tabBarLabel: 'Profile',
        }}
      />
      {/* Hide internal routes from tabs */}
      <Tabs.Screen 
        name="notifications" 
        options={{ 
          href: null, 
          headerShown: false,
        }} 
      />
      <Tabs.Screen name="explore" options={{ href: null }} />
    </Tabs>
      <BottomNav />
    </>
  );
}
