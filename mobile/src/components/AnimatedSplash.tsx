import { useEffect, useRef, useState } from 'react';
import { Animated, Platform, StyleSheet, UIManager } from 'react-native';
import { ErrorBoundary } from '@/components/ErrorBoundary';

function getLottieView(): any {
  if (Platform.OS === 'web') return null;
  try {
    const hasNativeView =
      typeof UIManager.getViewManagerConfig === 'function' &&
      Boolean(UIManager.getViewManagerConfig('LottieAnimationView'));
    if (!hasNativeView) return null;
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require('lottie-react-native');
    return mod?.default ?? mod ?? null;
  } catch {
    return null;
  }
}

function SplashFailureFallback({ onFail }: { onFail: () => void }) {
  useEffect(() => {
    onFail();
  }, []);
  return null;
}

export default function AnimatedSplash({ onDone }: { onDone: () => void }) {
  const [opacity] = useState(() => new Animated.Value(1));
  const [LottieView] = useState(() => getLottieView());
  const finished = useRef(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  const finish = () => {
    if (finished.current) return;
    finished.current = true;
    Animated.timing(opacity, { toValue: 0, duration: 200, useNativeDriver: true }).start(() =>
      onDoneRef.current()
    );
  };
  const finishRef = useRef(finish);
  finishRef.current = finish;

  useEffect(() => {
    if (!LottieView) {
      finished.current = true;
      onDoneRef.current();
      return;
    }
    const t = setTimeout(() => finishRef.current(), 4500);
    return () => clearTimeout(t);
  }, [LottieView]);

  if (!LottieView) return null;

  return (
    <ErrorBoundary fallback={<SplashFailureFallback onFail={() => finishRef.current()} />}>
      <Animated.View style={[styles.container, { opacity }]} pointerEvents="box-none">
        <LottieView
          source={require('../../assets/aurasutra_sarthi_splash.json')}
          autoPlay
          loop={false}
          resizeMode="contain"
          renderMode="AUTOMATIC"
          onAnimationFinish={finish}
          onAnimationFailure={finish}
          style={styles.animation}
        />
      </Animated.View>
    </ErrorBoundary>
  );
}

const styles = StyleSheet.create({
  container: { ...StyleSheet.absoluteFill, backgroundColor: '#EEF3FB', zIndex: 10 },
  animation: { width: '100%', height: '100%' },
});
