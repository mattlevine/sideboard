import { useEffect, useState } from 'react';
import { AppState, Pressable, Text, View } from 'react-native';
import { cancelCloudEnroll, dismissCloudOffer, onPhoneCloudChange, pendingCloudEnrollCommand, phoneCloudView, refreshPhoneCloud, requestCloudEnroll, type PhoneCloudRow, type PhoneCloudView } from './phone-cloud';
import { PhoneCloudAsks } from './phone-cloud-asks-view';
import { PhoneCloudNew } from './phone-cloud-new-view';
import { phoneCloudOffer } from './phone-cloud-view';
import { styles } from './styles';

/** While a screen shows the cloud, how often it lists the hosts and catches up. */
const REFRESH_MS = 15_000;

/**
 * The relay's cloud hosts and this phone's saved view of its own, kept current
 * while mounted: the saved list is what survives the Mac going off, so it is
 * refreshed while the Mac is still on.
 */
export function usePhoneCloud(relayUrl: string, sessionTokens: string[]): { hosts: PhoneCloudRow[] | null; view: PhoneCloudView; looked: boolean } {
  const tokens = sessionTokens.join(',');
  const [hosts, setHosts] = useState<PhoneCloudRow[] | null>(null);
  const [view, setView] = useState<PhoneCloudView>(phoneCloudView);
  /** A look has come back: until then "not reachable" is not known. */
  const [looked, setLooked] = useState(false);
  useEffect(() => onPhoneCloudChange(() => setView(phoneCloudView())), []);
  useEffect(() => {
    if (!relayUrl || sessionTokens.length === 0) return;
    let mounted = true;
    const pass = () => {
      // In the background the session stays closed (phone-cloud-asks-view.tsx).
      if (AppState.currentState === 'background') return;
      void refreshPhoneCloud(relayUrl, sessionTokens).then((next) => {
        if (!mounted) return;
        setHosts(next);
        setLooked(true);
        setView(phoneCloudView());
      });
    };
    pass();
    const timer = setInterval(pass, REFRESH_MS);
    return () => {
      mounted = false;
      clearInterval(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relayUrl, tokens]);
  return { hosts, view, looked };
}

/**
 * Top of Needs you on a connected Mac: the offer to add this phone to the
 * cloud while that Mac is on to sign it (§25.7), or the changed-key or removed
 * notice; then the cloud's asks.
 */
export function PhoneCloudHome({ relayUrl, sessionTokens, onSend, onOpen }: { relayUrl: string; sessionTokens: string[]; onSend: (command: object) => void; onOpen?: (chatId: string) => void }) {
  const { hosts, view } = usePhoneCloud(relayUrl, sessionTokens);
  const offer = phoneCloudOffer(hosts ?? [], view);
  const hostId = hosts?.find((h) => h.ownerBound)?.deviceId;
  return (
    <>
      {offer ? (
        <View style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>Your cloud</Text>
            <Text style={styles.hint}>{offer.text}</Text>
          </View>
          {offer.action ? (
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                requestCloudEnroll();
                // This Mac is connected: ask it now, not at the next open.
                void pendingCloudEnrollCommand().then((command) => command && onSend(command));
              }}
            >
              <Text style={styles.link}>{offer.action}</Text>
            </Pressable>
          ) : null}
          {offer.cancelable ? (
            <Pressable accessibilityRole="button" onPress={cancelCloudEnroll}>
              <Text style={styles.hint}>Cancel</Text>
            </Pressable>
          ) : null}
          {offer.dismissable && hostId ? (
            <Pressable accessibilityRole="button" onPress={() => dismissCloudOffer(hostId)}>
              <Text style={styles.hint}>Not now</Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
      <PhoneCloudAsks relayUrl={relayUrl} sessionTokens={sessionTokens} {...(onOpen ? { onOpen } : {})} />
      <PhoneCloudNew relayUrl={relayUrl} sessionTokens={sessionTokens} view={view} />
    </>
  );
}
