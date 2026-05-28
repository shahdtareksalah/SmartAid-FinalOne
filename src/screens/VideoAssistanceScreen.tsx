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

// Voice and Speech
import Voice, { SpeechResultsEvent, SpeechErrorEvent } from '@react-native-voice/voice';
import * as Speech from 'expo-speech';

const BACKEND_WS_URL = API_BASE_URL
  .replace('http://', 'ws://')
  .replace('https://', 'wss://') + '/ws/alerts';

type Props = {
  navigation: NativeStackNavigationProp<RootStackParamList, 'CameraAssistance'>;
};

export function VideoAssistanceScreen({ navigation }: Props) {
  const [permission, requestPermission] = useCameraPermissions();
  const [isAssistanceActive, setIsAssistanceActive] = useState(false);
  const [isListening, setIsListening] = useState(false);
  const [pulseAnim] = useState(new Animated.Value(1));

  // New State & Animation State
  const [connectionStatus, setConnectionStatus] = useState<'idle' | 'connecting' | 'connected' | 'error'>('idle');
  const [lastAlert, setLastAlert] = useState('');
  const alertFadeAnim = useRef(new Animated.Value(0)).current;

  // Refs
  const cameraRef = useRef<CameraView>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const isActiveRef = useRef(false);
  const frameLoopRef = useRef<any>(null);
  const reconnectTimerRef = useRef<any>(null);
  const startTimerRef = useRef<any>(null);
  const startAssistanceRef = useRef<any>(null);
  const isVoiceListeningRef = useRef(false);

  useEffect(() => {
    // Automatically request camera permissions as soon as it loads if not already granted
    if (permission && !permission.granted && permission.canAskAgain) {
      requestPermission();
    }
  }, [permission, requestPermission]);

  const goBack = useCallback(() => {
    navigation.goBack();
  }, [navigation]);

  // Pulsating animation for the listening indicator
  useEffect(() => {
    if (isListening && !isAssistanceActive) {
      const loop = Animated.loop(
        Animated.sequence([
          Animated.timing(pulseAnim, {
            toValue: 1.3,
            duration: 800,
            useNativeDriver: true,
          }),
          Animated.timing(pulseAnim, {
            toValue: 1,
            duration: 800,
            useNativeDriver: true,
          }),
        ])
      );
      loop.start();
      return () => loop.stop();
    } else {
      pulseAnim.setValue(1);
    }
  }, [isListening, isAssistanceActive, pulseAnim]);

  // Alert Handler: Speeds up Text to Speech & Animates the banner
  const handleAlertReceived = useCallback((message: string) => {
    setLastAlert(message);
    Speech.stop();
    Speech.speak(message, { language: 'en', rate: 1.0 });

    alertFadeAnim.setValue(0);
    Animated.timing(alertFadeAnim, {
      toValue: 1,
      duration: 200,
      useNativeDriver: true,
    }).start();
  }, [alertFadeAnim]);

  // WebSocket Connection Logic with Reconnect capability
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
      if (!isActiveRef.current) {
        ws.onclose = null;
        ws.close();
        return;
      }
      setConnectionStatus('connected');
    };

    ws.onmessage = (event) => {
      if (!isActiveRef.current) return;
      let message = '';
      try {
        const parsed = JSON.parse(event.data);
        if (parsed && parsed.type === 'alert' && parsed.message) {
          message = parsed.message;
        } else if (typeof event.data === 'string') {
          message = event.data;
        }
      } catch (e) {
        if (typeof event.data === 'string') {
          message = event.data;
        }
      }

      if (message) {
        handleAlertReceived(message);
      }
    };

    ws.onerror = (e) => {
      console.warn('WebSocket error:', e);
      setConnectionStatus('error');
    };

    ws.onclose = () => {
      wsRef.current = null;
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
  }, [handleAlertReceived]);

  // Frame Capture Interval Loop
  const startFrameLoop = useCallback(() => {
    if (frameLoopRef.current) {
      clearInterval(frameLoopRef.current);
      frameLoopRef.current = null;
    }

    frameLoopRef.current = setInterval(async () => {
      if (!isActiveRef.current || !cameraRef.current) return;

      try {
        const photo = await cameraRef.current.takePictureAsync({
          quality: 0.3,
          base64: true,
          skipProcessing: true,
        });

        if (photo && photo.base64 && wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          wsRef.current.send(
            JSON.stringify({
              type: 'frame',
              image: photo.base64,
            })
          );
        }
      } catch (e) {
        console.warn('Frame capture or send error:', e);
      }
    }, 250);
  }, []);

  // Gracefully stop all assistance subsystems
  const stopAssistance = useCallback(() => {
    isActiveRef.current = false;
    setIsAssistanceActive(false);

    if (startTimerRef.current) {
      clearTimeout(startTimerRef.current);
      startTimerRef.current = null;
    }

    if (frameLoopRef.current) {
      clearInterval(frameLoopRef.current);
      frameLoopRef.current = null;
    }

    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }

    if (wsRef.current) {
      wsRef.current.onclose = null;
      wsRef.current.onerror = null;
      wsRef.current.onopen = null;
      wsRef.current.onmessage = null;
      try {
        wsRef.current.close();
      } catch (e) {
        console.warn('Error closing ws:', e);
      }
      wsRef.current = null;
    }

    Speech.stop();
    setConnectionStatus('idle');
    setLastAlert('');
  }, []);

  // Initiate real-time AI assistance
  const onStartAssistance = useCallback(async () => {
    if (isAssistanceActive || isActiveRef.current) return;

    // Set active immediately to prevent duplicate triggers
    isActiveRef.current = true;
    setIsAssistanceActive(true);

    try {
      await Voice.stop();
      isVoiceListeningRef.current = false;
      setIsListening(false);
    } catch (e) {
      console.warn('Voice stop error:', e);
    }

    Speech.speak("Assistant starting. I am now scanning your surroundings.", {
      language: 'en',
    });

    connectWebSocket();

    if (startTimerRef.current) {
      clearTimeout(startTimerRef.current);
    }
    startTimerRef.current = setTimeout(() => {
      startTimerRef.current = null;
      startFrameLoop();
    }, 1000);
  }, [isAssistanceActive, connectWebSocket, startFrameLoop]);

  // Sync startAssistanceRef with onStartAssistance synchronously during render
  startAssistanceRef.current = onStartAssistance;

  // Separate effect for component unmounting cleanup
  useEffect(() => {
    return () => {
      stopAssistance();
    };
  }, [stopAssistance]);

  useFocusEffect(
    useCallback(() => {
      let isActive = true;

      const onSpeechResults = (e: SpeechResultsEvent) => {
        if (!isActive || isActiveRef.current) return;
        const textResults = e.value || [];
        console.log('Voice results recognized:', textResults);
        const detected = textResults.some((text) => {
          const normalized = text.trim().toLowerCase();
          return normalized.includes('start') || normalized.includes('ابدأ');
        });
        if (detected) {
          console.log('Voice command keyword matched, triggering startAssistance...');
          if (startAssistanceRef.current) {
            startAssistanceRef.current();
          } else {
            console.warn('startAssistanceRef.current is not initialized');
          }
        }
      };

      const onSpeechError = (e: SpeechErrorEvent) => {
        console.warn('Voice recognition error:', e.error);
        isVoiceListeningRef.current = false;
        setIsListening(false);
        // Restart listening if there's a timeout/error and we are not active yet, with a 1-second delay to prevent rapid restart loops
        if (isActive && !isActiveRef.current) {
          setTimeout(() => {
            startListening();
          }, 1000);
        }
      };

      const onSpeechEnd = () => {
        isVoiceListeningRef.current = false;
        setIsListening(false);
        // Restart listening to keep it active, with a 1-second delay to prevent rapid restart loops
        if (isActive && !isActiveRef.current) {
          setTimeout(() => {
            startListening();
          }, 1000);
        }
      };

      const startListening = async () => {
        if (!isActive || isActiveRef.current || isVoiceListeningRef.current) return;
        isVoiceListeningRef.current = true;
        setIsListening(true);
        try {
          console.log('Voice listening started...');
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

      if (!isActiveRef.current) {
        startListening();
      }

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
          <Button
            title="Grant camera access"
            onPress={requestPermission}
            style={styles.permissionButton}
          />
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe} edges={['top']}>
      <CameraView ref={cameraRef} style={StyleSheet.absoluteFill} facing="back" />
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

          {/* Connection status badge */}
          <View style={styles.statusBadge}>
            <View
              style={[
                styles.statusDot,
                {
                  backgroundColor:
                    connectionStatus === 'connected'
                      ? '#4CD964'
                      : connectionStatus === 'connecting'
                      ? '#FFCC00'
                      : connectionStatus === 'error'
                      ? '#FF3B30'
                      : '#8E8E93',
                },
              ]}
            />
            <Text style={styles.statusText}>
              {connectionStatus === 'connected'
                ? 'Streaming'
                : connectionStatus === 'connecting'
                ? 'Connecting...'
                : connectionStatus === 'error'
                ? 'Connection Error'
                : 'Idle'}
            </Text>
          </View>

          {/* Alert banner */}
          {lastAlert !== '' && (
            <Animated.View style={[styles.alertBanner, { opacity: alertFadeAnim }]}>
              <Text style={styles.alertText}>{lastAlert}</Text>
            </Animated.View>
          )}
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
  safe: {
    flex: 1,
    backgroundColor: colors.primaryDark,
  },
  headerAbsolute: {
    position: 'absolute',
    top: 50,
    right: 20,
    zIndex: 10,
  },
  header: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    paddingHorizontal: 20,
    paddingVertical: 16,
  },
  closeButton: {
    width: 44,
    height: 44,
    borderRadius: 12,
    backgroundColor: 'rgba(0,0,0,0.5)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  centered: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 32,
  },
  messageText: {
    fontSize: 16,
    color: colors.white,
    textAlign: 'center',
    marginTop: 16,
  },
  permissionButton: {
    marginTop: 24,
    minWidth: 200,
  },
  aiOverlay: {
    ...StyleSheet.absoluteFillObject,
    justifyContent: 'flex-end',
    padding: 16,
    zIndex: 5,
  },
  aiBox: {
    position: 'absolute',
    width: 120,
    height: 60,
    borderWidth: 2,
    borderColor: '#00E5FF',
    borderRadius: 8,
  },
  aiLabel: {
    alignSelf: 'flex-start',
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    backgroundColor: 'rgba(16,20,42,0.75)',
    color: colors.white,
    fontWeight: '600',
  },
  bottomOverlay: {
    position: 'absolute',
    bottom: 50,
    left: 0,
    right: 0,
    alignItems: 'center',
    zIndex: 10,
  },
  listeningIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.65)',
    paddingHorizontal: 16,
    paddingVertical: 8,
    borderRadius: 20,
    marginBottom: 24,
  },
  listeningText: {
    color: '#FFF',
    marginLeft: 8,
    fontSize: 14,
    fontWeight: '500',
  },
  startButton: {
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: '#007AFF',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: {
      width: 0,
      height: 4,
    },
    shadowOpacity: 0.3,
    shadowRadius: 4.65,
    elevation: 8,
    borderWidth: 4,
    borderColor: 'rgba(255,255,255,0.3)',
  },
  startButtonText: {
    color: '#FFF',
    fontSize: 22,
    fontWeight: 'bold',
  },
  statusBadge: {
    position: 'absolute',
    top: 50,
    left: 20,
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.6)',
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 16,
  },
  statusDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    marginRight: 6,
  },
  statusText: {
    color: '#FFF',
    fontSize: 12,
    fontWeight: '600',
  },
  alertBanner: {
    position: 'absolute',
    bottom: 40,
    left: 20,
    right: 20,
    backgroundColor: 'rgba(16, 20, 42, 0.85)',
    borderLeftWidth: 4,
    borderLeftColor: '#00E5FF',
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.25,
    shadowRadius: 3.84,
    elevation: 5,
  },
  alertText: {
    color: '#FFF',
    fontSize: 18,
    fontWeight: 'bold',
  },
});
