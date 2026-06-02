import React, { useEffect, useCallback, useState, useRef } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Animated,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView } from 'react-native-safe-area-context';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useFocusEffect } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import type { RootStackParamList } from '../navigation/AppNavigator';
import { Button } from '../components/Button';
import { colors } from '../theme/colors';
import { API_BASE_URL } from '../api/client';

import Voice, { SpeechResultsEvent, SpeechErrorEvent } from '@react-native-voice/voice';
import * as Speech from 'expo-speech';

// Frontend connects to /ws/alerts/ — the AlertsConsumer endpoint
const BACKEND_WS_URL = API_BASE_URL
  .replace('http://', 'ws://')
  .replace('https://', 'wss://') + '/ws/alerts/';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'CameraAssistance'>;
};

export function VideoAssistanceScreen({ navigation }: Props) {
  const [permission, requestPermission] = useCameraPermissions();
  const [isAssistanceActive, setIsAssistanceActive] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [pulseAnim] = useState(new Animated.Value(1));
  const [connectionStatus, setConnectionStatus] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle');
  const [lastAlert, setLastAlert] = useState('');
  const [noAlertReceivedFallback, setNoAlertReceivedFallback] = useState(false);
  const alertFadeAnim = useRef(new Animated.Value(0)).current;

  // Refs
  const cameraRef = useRef<CameraView>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const isActiveRef = useRef(false);
  const frameLoopRef = useRef<any>(null);
  const reconnectTimerRef = useRef<any>(null);
  const startAssistanceRef = useRef<any>(null);
  const isVoiceListeningRef = useRef(false);
  const isCapturingRef = useRef(false);
  const sessionIdRef = useRef<string | null>(null);
  const alertWatchdogRef = useRef<any>(null);

  // These two flags gate the frame loop — BOTH must be true before captures begin
  const isCameraHardwareReadyRef = useRef(false); // set by onCameraReady callback
  const isSessionReadyRef = useRef(false);        // set when server sends session handshake

  // Tracks whether verifyCamera is already running so we don't start it twice
  const isVerifyingRef = useRef(false);

  // Flips to false synchronously when the component unmounts — used to suppress
  // errors from in-flight takePictureAsync() calls that complete after unmount
  const isMountedRef = useRef(true);

  // Flip isMountedRef synchronously on unmount — this is what protects against
  // in-flight takePictureAsync() completing after the camera has already unmounted
  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (permission && !permission.granted && permission.canAskAgain) {
      requestPermission();
    }
  }, [permission, requestPermission]);

  const resetAlertWatchdog = useCallback(() => {
    if (alertWatchdogRef.current) {
      clearTimeout(alertWatchdogRef.current);
    }
    setNoAlertReceivedFallback(false);

    if (isActiveRef.current) {
      alertWatchdogRef.current = setTimeout(() => {
        if (isActiveRef.current) {
          setNoAlertReceivedFallback(true);
        }
      }, 10000); // 10 seconds
    }
  }, []);

  // Stop everything cleanly
  const stopAssistance = useCallback(() => {
    // 1. Flip the guard ref FIRST — any in-flight tick checks this immediately
    //    after its awaited takePictureAsync() resolves, so it won't touch state
    isActiveRef.current = false;

    // NOTE: intentionally NOT resetting isCameraHardwareReadyRef here.
    // The CameraView stays mounted across start/stop cycles, so onCameraReady
    // will NOT re-fire. Keeping the verified state means a subsequent START
    // can proceed immediately without re-running the verification loop.
    isSessionReadyRef.current = false;
    isVerifyingRef.current = false;
    isCapturingRef.current = false;
    sessionIdRef.current = null;
    setIsAssistanceActive(false);

    // 2. Clear the interval — no new ticks will fire after this
    if (frameLoopRef.current) {
      clearInterval(frameLoopRef.current);
      frameLoopRef.current = null;
    }
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (alertWatchdogRef.current) {
      clearTimeout(alertWatchdogRef.current);
      alertWatchdogRef.current = null;
    }
    setNoAlertReceivedFallback(false);

    // 3. Null out all WS handlers before closing to prevent onclose from
    //    triggering a reconnect or state updates on an unmounting component
    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.onopen = null;
      wsRef.current.onmessage = null;
      try { wsRef.current.close(); } catch (e) { console.warn('WS close error:', e); }
      wsRef.current = null;
    }

    Speech.stop();
    setConnectionStatus('idle');
    setLastAlert('');
  }, []);

  const goBack = useCallback(() => {
    // Always stop (clears interval + flips isActiveRef) BEFORE navigating away.
    // Without this, the frame loop keeps firing during the unmount transition and
    // takePictureAsync() races with the camera tearing down.
    stopAssistance();
    navigation.goBack();
  }, [navigation, stopAssistance]);

  // Pulse animation for mic indicator
  useEffect(() => {
    if (isListening && !isAssistanceActive) {
      const loop = Animated.loop(
        Animated.sequence([
          Animated.timing(pulseAnim, { toValue: 1.3, duration: 800, useNativeDriver: true }),
          Animated.timing(pulseAnim, { toValue: 1, duration: 800, useNativeDriver: true }),
        ])
      );
      loop.start();
      return () => loop.stop();
    } else {
      pulseAnim.setValue(1);
    }
  }, [isListening, isAssistanceActive, pulseAnim]);

  // Alert handler
  const handleAlertReceived = useCallback((message: string) => {
    setLastAlert(message);
    Speech.stop();
    Speech.speak(message, { language: 'en', rate: 1.0 });
    alertFadeAnim.setValue(0);
    Animated.timing(alertFadeAnim, { toValue: 1, duration: 200, useNativeDriver: true }).start();
  }, [alertFadeAnim]);

  // Frame loop — only runs after verifyCamera confirms captures are working
  const startFrameLoop = useCallback(() => {
    if (frameLoopRef.current) {
      clearInterval(frameLoopRef.current);
      frameLoopRef.current = null;
    }
    isCapturingRef.current = false;

    // Give the camera hardware a brief settle period after the verification
    // test capture. Without this, the very first interval tick (t=0ms) often
    // hits the camera while it's still in a transient state, causing
    // "Failed to capture image" errors even though verification succeeded.
    const SETTLE_DELAY_MS = 600;
    const MAX_CONSECUTIVE_ERRORS = 5; // stop the loop if camera is truly broken
    let consecutiveErrors = 0;

    console.log(`[Camera] Frame loop starting in ${SETTLE_DELAY_MS}ms (settle delay)...`);

    setTimeout(() => {
      if (!isActiveRef.current) {
        console.log('[Camera] Frame loop cancelled — assistance stopped during settle delay');
        return;
      }
      console.log('[Camera] Frame loop started');

      frameLoopRef.current = setInterval(async () => {
        if (isCapturingRef.current) return;
        if (!sessionIdRef.current || !wsRef.current || wsRef.current.readyState !== WebSocket.OPEN) return;
        if (!isMountedRef.current || !isActiveRef.current || !cameraRef.current) return;

        isCapturingRef.current = true;
        try {
          const photo = await cameraRef.current.takePictureAsync({
            quality: 0.6,
            base64: true,
            skipProcessing: true,
          });

          // Component may have unmounted while takePictureAsync was in-flight.
          // Check again before touching any state or sending over the socket.
          if (!isMountedRef.current || !isActiveRef.current) return;

          // Reset error counter on any successful capture
          consecutiveErrors = 0;
          if (photo?.base64 && wsRef.current?.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({
              type: 'frame',
              image: photo.base64,
              session_id: sessionIdRef.current,
            }));
          }
        } catch (e) {
          // Suppress the expected "Failed to capture image" error that fires when
          // the camera unmounts mid-capture. Only log real errors.
          if (!isMountedRef.current) return;

          consecutiveErrors += 1;
          console.warn(`[Camera] Capture error (${consecutiveErrors}/${MAX_CONSECUTIVE_ERRORS}):`, e);
          if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
            console.error('[Camera] Too many consecutive capture errors — stopping frame loop. Please restart assistance.');
            clearInterval(frameLoopRef.current);
            frameLoopRef.current = null;
          }
        } finally {
          isCapturingRef.current = false;
        }
      }, 500);
    }, SETTLE_DELAY_MS);
  }, []);

  /**
   * verifyCamera — runs eagerly as soon as onCameraReady fires (before START is pressed).
   *
   * The root bug was that verifyCamera checked isActiveRef.current on every loop
   * iteration, causing it to abort immediately since the user hadn't pressed START yet.
   *
   * Fix: verification is now completely decoupled from isActiveRef. It runs as soon
   * as the camera mounts, stores the result in isCameraHardwareReadyRef, and the
   * frame loop only starts once BOTH gates are true:
   *   • isCameraHardwareReadyRef.current === true  (set here, eagerly)
   *   • isSessionReadyRef.current === true         (set when WS session handshake arrives)
   *
   * This means by the time the user presses START and the WS session is established,
   * the camera is already confirmed working — no delay, no abort.
   */
  const verifyCamera = useCallback(async () => {
    const MAX_ATTEMPTS = 20;   // up to 10 seconds total (20 × 500ms)
    const RETRY_INTERVAL = 500;

    if (isVerifyingRef.current) {
      console.log('[Camera] Verification already in progress — skipping');
      return;
    }
    // If already verified from a previous start/stop cycle, no need to re-run
    if (isCameraHardwareReadyRef.current) {
      console.log('[Camera] Camera already verified — skipping');
      return;
    }

    isVerifyingRef.current = true;
    console.log('[Camera] Starting camera verification (eager, pre-START)...');

    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      // NOTE: intentionally NOT checking isActiveRef.current here.
      // Verification runs before START is pressed so isActiveRef is still false.
      // We verify eagerly so the result is ready the moment the user taps START.

      if (!cameraRef.current) {
        await new Promise(r => setTimeout(r, RETRY_INTERVAL));
        continue;
      }

      try {
        // Attempt a real test capture — if this succeeds, the camera is truly ready
        await cameraRef.current.takePictureAsync({
          quality: 0.1,        // lowest quality — this frame is discarded
          base64: false,       // don't need data, just confirming it works
          skipProcessing: true,
        });
        console.log(`[Camera] Verification succeeded on attempt ${attempt} — hardware ready`);
        isCameraHardwareReadyRef.current = true;
        isVerifyingRef.current = false;

        // If START was already pressed and WS session is ready, kick off the loop now.
        // (Rare: user pressed START before onCameraReady verification finished)
        if (isActiveRef.current && isSessionReadyRef.current) {
          console.log('[Camera] Both gates open — starting frame loop immediately');
          startFrameLoop();
        } else {
          console.log('[Camera] Hardware verified — waiting for START + WS session...');
        }
        return;
      } catch (e) {
        console.log(`[Camera] Verification attempt ${attempt}/${MAX_ATTEMPTS} failed — retrying in ${RETRY_INTERVAL}ms`);
        await new Promise(r => setTimeout(r, RETRY_INTERVAL));
      }
    }

    console.warn('[Camera] Verification failed after all attempts — camera may be unavailable');
    isVerifyingRef.current = false;
  }, [startFrameLoop]);

  // Called by CameraView when the camera component mounts
  const handleCameraReady = useCallback(() => {
    console.log('[Camera] onCameraReady fired — starting hardware verification');
    // Don't set isCameraHardwareReadyRef here — verifyCamera sets it only after
    // a real capture succeeds, which is the reliable readiness signal
    verifyCamera();
  }, [verifyCamera]);

  // WebSocket connection with reconnect
  const connectWebSocket = useCallback(() => {
    if (!isActiveRef.current) return;

    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    setConnectionStatus('connecting');
    const ws = new WebSocket(BACKEND_WS_URL);
    wsRef.current = ws;

    ws.onopen = () => {
      if (!isActiveRef.current) { ws.onclose = null; ws.close(); return; }
      console.log('[WS] Socket open, waiting for session handshake...');
    };

    ws.onmessage = (event) => {
      if (!isActiveRef.current) return;

      let parsed: any = null;
      try {
        parsed = JSON.parse(event.data);
        console.log('[WS MESSAGE]', parsed);
      } catch (e) {
        console.warn('[WS] Non-JSON message received:', event.data);
        return;
      }

      if (parsed.type === 'session' && parsed.session_id) {
        sessionIdRef.current = parsed.session_id;
        isSessionReadyRef.current = true;
        setConnectionStatus('connected');
        console.log('[WS] Session established:', parsed.session_id);

        resetAlertWatchdog();

        // Camera verification runs eagerly on mount (before START is pressed).
        // By the time we reach here, isCameraHardwareReadyRef is almost always
        // already true. The fallback branch handles the rare case where the user
        // pressed START extremely quickly before the first test capture completed.
        if (isCameraHardwareReadyRef.current) {
          console.log('[WS] Session established + camera verified — starting frame loop');
          startFrameLoop();
        } else {
          console.log('[WS] Session established — waiting for camera verification...');
        }
        return;
      }

      if (parsed.type === 'alert' && parsed.message && parsed.message.trim() !== '') {
        resetAlertWatchdog();
        handleAlertReceived(parsed.message);
        return;
      }

      if (parsed.type === 'error') {
        console.warn('[WS] Server error:', parsed.message);
      }
    };

    ws.onerror = (e) => {
      console.warn('[WS] WebSocket error:', e);
      setConnectionStatus('error');
    };

    ws.onclose = () => {
      wsRef.current = null;
      sessionIdRef.current = null;
      isSessionReadyRef.current = false;
      if (isActiveRef.current) {
        setConnectionStatus('error');
        if (!reconnectTimerRef.current) {
          reconnectTimerRef.current = setTimeout(() => {
            reconnectTimerRef.current = null;
            connectWebSocket();
          }, 3000);
        }
      } else {
        setConnectionStatus('idle');
      }
    };
  }, [handleAlertReceived, startFrameLoop]);



  const onStartAssistance = useCallback(async () => {
    if (isAssistanceActive || isActiveRef.current) return;

    isActiveRef.current = true;
    setIsAssistanceActive(true);

    try {
      await Voice.stop();
      isVoiceListeningRef.current = false;
      setIsListening(false);
    } catch (e) {
      console.warn('Voice stop error:', e);
    }

    Speech.speak('Assistant starting. I am now scanning your surroundings.', { language: 'en' });
    connectWebSocket();
  }, [isAssistanceActive, connectWebSocket]);

  startAssistanceRef.current = onStartAssistance;

  useEffect(() => {
    return () => { stopAssistance(); };
  }, [stopAssistance]);

  useFocusEffect(
    useCallback(() => {
      let isActive = true;

      const onSpeechResults = (e: SpeechResultsEvent) => {
        if (!isActive || isActiveRef.current) return;
        const textResults = e.value || [];
        const detected = textResults.some((text) => {
          const normalized = text.trim().toLowerCase();
          return normalized.includes('start') || normalized.includes('ابدأ');
        });
        if (detected && startAssistanceRef.current) {
          startAssistanceRef.current();
        }
      };

      const onSpeechError = (e: SpeechErrorEvent) => {
        isVoiceListeningRef.current = false;
        setIsListening(false);
        if (isActive && !isActiveRef.current) {
          setTimeout(() => { startListening(); }, 1000);
        }
      };

      const onSpeechEnd = () => {
        isVoiceListeningRef.current = false;
        setIsListening(false);
        if (isActive && !isActiveRef.current) {
          setTimeout(() => { startListening(); }, 1000);
        }
      };

      const startListening = async () => {
        if (!isActive || isActiveRef.current || isVoiceListeningRef.current) return;
        isVoiceListeningRef.current = true;
        setIsListening(true);
        try {
          await Voice.start('en-US');
        } catch (e) {
          console.warn('Voice start error:', e);
          isVoiceListeningRef.current = false;
          setIsListening(false);
        }
      };

      Voice.onSpeechResults = onSpeechResults;
      Voice.onSpeechPartialResults = onSpeechResults;
      Voice.onSpeechError = onSpeechError;
      Voice.onSpeechEnd = onSpeechEnd;

      if (!isActiveRef.current) { startListening(); }

      return () => {
        isActive = false;
        isVoiceListeningRef.current = false;
        Voice.destroy()
          .then(() => Voice.removeAllListeners())
          .catch((e) => console.warn('Voice destroy error:', e));
        setIsListening(false);
      };
    }, [isAssistanceActive])
  );

  if (!permission) {
    return (
      <SafeAreaView style={styles.safe} edges={['top']}>
        <View style={styles.centered}>
          <ActivityIndicator size="large" color={colors.white} />
        </View>
      </SafeAreaView>
    );
  }

  if (!permission.granted) {
    return (
      <SafeAreaView style={styles.safe} edges={['top']}>
        <View style={styles.header}>
          <TouchableOpacity style={styles.closeButton} onPress={goBack}>
            <Ionicons name="close" size={24} color={colors.white} />
          </TouchableOpacity>
        </View>
        <View style={styles.centered}>
          <Text style={styles.messageText}>
            We need your permission to show the camera feed.
          </Text>
          <Button title="Grant camera access" onPress={requestPermission} style={styles.permissionButton} />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <CameraView
        ref={cameraRef}
        style={StyleSheet.absoluteFill}
        facing="back"
        onCameraReady={handleCameraReady}
      />
      <View style={styles.headerAbsolute}>
        <TouchableOpacity style={styles.closeButton} onPress={goBack}>
          <Ionicons name="close" size={24} color={colors.white} />
        </TouchableOpacity>
      </View>

      {isAssistanceActive ? (
        <View pointerEvents="none" style={styles.aiOverlay}>
          <View style={[styles.aiBox, { top: '20%', left: '12%' }]} />
          <View style={[styles.aiBox, { top: '45%', left: '28%', width: 140 }]} />
          <Text style={styles.aiLabel}>AI assist overlay active</Text>

          <View style={styles.statusBadge}>
            <View
              style={[
                styles.statusDot,
                {
                  backgroundColor:
                    connectionStatus === 'connected' ? '#4CD964' :
                    connectionStatus === 'connecting' ? '#FFCC00' :
                    connectionStatus === 'error' ? '#FF3B30' : '#8E8E93',
                },
              ]}
            />
            <Text style={styles.statusText}>
              {connectionStatus === 'connected' ? 'Streaming' :
               connectionStatus === 'connecting' ? 'Connecting...' :
               connectionStatus === 'error' ? 'Connection Error' : 'Idle'}
            </Text>
          </View>

          {noAlertReceivedFallback ? (
            <View style={[styles.alertBanner, { borderLeftColor: '#FF3B30' }]}>
              <Text style={styles.alertText}>No AI response received</Text>
            </View>
          ) : lastAlert !== '' ? (
            <Animated.View style={[styles.alertBanner, { opacity: alertFadeAnim }]}>
              <Text style={styles.alertText}>{lastAlert}</Text>
            </Animated.View>
          ) : null}
        </View>
      ) : (
        <View style={styles.bottomOverlay}>
          <View style={styles.listeningIndicator}>
            <Animated.View style={{ transform: [{ scale: pulseAnim }] }}>
              <Ionicons name="mic" size={20} color="#FF3B30" />
            </Animated.View>
            <Text style={styles.listeningText}>Listening for 'Start'...</Text>
          </View>
          <TouchableOpacity
            style={styles.startButton}
            onPress={onStartAssistance}
            accessibilityLabel="Start Assistance"
            accessibilityHint="Activates the AI camera to detect objects"
            activeOpacity={0.8}
          >
            <Text style={styles.startButtonText}>START</Text>
          </TouchableOpacity>
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.primaryDark },
  headerAbsolute: { position: 'absolute', top: 50, right: 20, zIndex: 10 },
  header: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 16,
  },
  closeButton: {
    width: 44, height: 44, borderRadius: 12,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center', justifyContent: 'center',
  },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 },
  messageText: { fontSize: 16, color: colors.white, textAlign: 'center', marginTop: 16 },
  permissionButton: { marginTop: 24, minWidth: 200 },
  aiOverlay: { ...StyleSheet.absoluteFillObject, justifyContent: 'flex-end', padding: 16, zIndex: 5 },
  aiBox: { position: 'absolute', width: 120, height: 60, borderWidth: 2, borderColor: '#00E5FF', borderRadius: 8 },
  aiLabel: {
    alignSelf: 'flex-start', paddingHorizontal: 10, paddingVertical: 6,
    borderRadius: 8, backgroundColor: 'rgba(16,20,42,0.75)', color: colors.white, fontWeight: '600',
  },
  bottomOverlay: { position: 'absolute', bottom: 50, left: 0, right: 0, alignItems: 'center', zIndex: 10 },
  listeningIndicator: {
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.65)',
    paddingHorizontal: 16, paddingVertical: 8, borderRadius: 20, marginBottom: 24,
  },
  listeningText: { color: '#FFF', marginLeft: 8, fontSize: 14, fontWeight: '500' },
  startButton: {
    width: 100, height: 100, borderRadius: 50, backgroundColor: '#007AFF',
    alignItems: 'center', justifyContent: 'center',
    shadowColor: '#000', shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3, shadowRadius: 4.65, elevation: 8,
    borderWidth: 4, borderColor: 'rgba(255,255,255,0.3)',
  },
  startButtonText: { color: '#FFF', fontSize: 22, fontWeight: 'bold' },
  statusBadge: {
    position: 'absolute', top: 50, left: 20,
    flexDirection: 'row', alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.6)',
    paddingHorizontal: 12, paddingVertical: 6, borderRadius: 16,
  },
  statusDot: { width: 8, height: 8, borderRadius: 4, marginRight: 6 },
  statusText: { color: '#FFF', fontSize: 12, fontWeight: '600' },
  alertBanner: {
    position: 'absolute', bottom: 40, left: 20, right: 20,
    backgroundColor: 'rgba(16, 20, 42, 0.85)',
    borderLeftWidth: 4, borderLeftColor: '#00E5FF', borderRadius: 8,
    paddingHorizontal: 16, paddingVertical: 12,
    shadowColor: '#000', shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25, shadowRadius: 3.84, elevation: 5,
  },
  alertText: { color: '#FFF', fontSize: 18, fontWeight: 'bold' },
});