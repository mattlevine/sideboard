import type React from 'react';
import { Alert, Pressable, SafeAreaView, ScrollView, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { Brand } from './phone-chrome';
import { desktopStatus } from './labels';
import { styles } from './styles';

type ListedDesktop = {
  deviceId: string;
  deviceLabel: string;
  sessionToken: string;
  online: boolean | null;
  expired: boolean;
  notify?: boolean;
};

export function PhoneDesktopsScreen<T extends ListedDesktop>({
  desktops,
  error,
  onChoose,
  onForget,
  onToggleNotify,
  onPair,
  pushSupported = true,
  cloud = null,
}: {
  desktops: T[];
  error: string | null;
  onChoose: (desktop: T) => void;
  onForget: (deviceId: string) => void;
  onToggleNotify: (deviceId: string) => void;
  onPair: () => void;
  pushSupported?: boolean;
  /** The self-hosted cloud host, under the Macs. */
  cloud?: React.ReactNode;
}) {
  function confirmForget(desktop: T) {
    Alert.alert(
      `Forget “${desktop.deviceLabel}”?`,
      'This phone removes the saved pairing. Pair again from Settings → Remote on that Mac.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Forget', style: 'destructive', onPress: () => onForget(desktop.deviceId) },
      ],
    );
  }

  return (
    <SafeAreaView style={styles.screen}>
      <StatusBar style="light" />
      <View style={styles.header}>
        <Brand />
        <Text style={styles.title}>Choose a desktop</Text>
        <Text style={styles.hint}>Pair a Mac from Settings → Remote on that Mac.</Text>
      </View>
      <ScrollView style={styles.transcript} contentContainerStyle={styles.listPad}>
        {desktops.map((desktop) => (
          <View key={desktop.sessionToken} style={styles.row}>
            <Pressable style={styles.rowMain} onPress={() => onChoose(desktop)}>
              <Text style={styles.rowTitle}>{desktop.deviceLabel}</Text>
              <View style={styles.statusRow}>
                <View
                  style={[
                    styles.dot,
                    desktop.online ? styles.dotOn : desktop.expired ? styles.dotWarn : styles.dotOff,
                  ]}
                />
                <Text style={styles.status}>{desktopStatus(desktop)}</Text>
              </View>
            </Pressable>
            {pushSupported ? (
              // A custom relay cannot send push messages, so there is nothing to turn on.
              <Pressable
                style={styles.ghost}
                accessibilityRole="button"
                accessibilityLabel={
                  desktop.notify === false ? `Alerts off for ${desktop.deviceLabel}` : `Alerts on for ${desktop.deviceLabel}`
                }
                onPress={() => onToggleNotify(desktop.deviceId)}
              >
                <Text style={styles.ghostText}>{desktop.notify === false ? 'Alerts off' : 'Alerts on'}</Text>
              </Pressable>
            ) : null}
            <Pressable
              style={styles.ghost}
              accessibilityRole="button"
              accessibilityLabel={`Forget ${desktop.deviceLabel}`}
              onPress={() => confirmForget(desktop)}
            >
              <Text style={styles.ghostText}>Forget</Text>
            </Pressable>
          </View>
        ))}
        {cloud}
      </ScrollView>
      {error ? <Text style={styles.error}>{error}</Text> : null}
      <View style={styles.footer}>
        {desktops.length > 0 ? (
          // Opening a Mac above is the main action. Pairing one more is the quiet one.
          <Pressable style={styles.historyButton} onPress={onPair} accessibilityRole="button">
            <Text style={styles.link}>Pair another Mac</Text>
          </Pressable>
        ) : (
          <Pressable style={styles.primary} onPress={onPair}>
            <Text style={styles.primaryText}>Pair a Mac</Text>
          </Pressable>
        )}
      </View>
    </SafeAreaView>
  );
}
