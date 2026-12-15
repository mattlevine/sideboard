import { useEffect, useState } from 'react';
import { AppState, Pressable, Text, View } from 'react-native';
import type { CloudMcpAsk } from '../../packages/core/src/cloud/client/mcp-asks';
import { closePhoneCloud, hydratePhoneCloud, onPhoneCloudEnrolled, openPhoneCloudSession } from './phone-cloud';
import { PhoneAskFeed, phoneAskRows } from './phone-cloud-asks';
import { styles } from './styles';

/**
 * `mcp-write` asks on the phone (docs/system/self-hosted-cloud.md §2.6, S3):
 * one feed for the whole app, started by the first screen that shows it and
 * kept running while the app is in the foreground, so a card arrives on the
 * Needs you list within seconds. In the background it stops and the cloud
 * session closes; coming back reconnects, which fetches the open cards again.
 */

let feed: PhoneAskFeed | null = null;
let feedKey = '';
let appStateHooked = false;
/** Every change of the running feed's asks, whichever feed it is (a new relay or desktop list replaces it). */
const counters = new Set<(count: number) => void>();

function feedFor(relayUrl: string, sessionTokens: string[]): PhoneAskFeed {
  const key = `${relayUrl}\n${sessionTokens.join(',')}`;
  if (!feed || key !== feedKey) {
    feed?.stop();
    feedKey = key;
    feed = new PhoneAskFeed(async () => {
      await hydratePhoneCloud();
      return openPhoneCloudSession(relayUrl, sessionTokens);
    });
    feed.subscribe((asks) => {
      for (const count of counters) count(asks.length);
    });
    if (AppState.currentState !== 'background') void feed.start();
  }
  if (!appStateHooked) {
    appStateHooked = true;
    // Just added to the cloud host: connect now rather than at the next retry.
    onPhoneCloudEnrolled(() => void feed?.restartIfRunning());
    AppState.addEventListener('change', (state) => {
      if (state === 'active') void feed?.start();
      else if (state === 'background') {
        feed?.stop();
        closePhoneCloud();
      }
    });
  }
  return feed;
}

/** The open asks, kept current while mounted. Empty when this phone is not on a cloud host. */
export function usePhoneCloudAsks(relayUrl: string, sessionTokens: string[]): { asks: CloudMcpAsk[]; feed: PhoneAskFeed | null } {
  const tokens = sessionTokens.join(',');
  const [asks, setAsks] = useState<CloudMcpAsk[]>(() => feed?.current() ?? []);
  const [current, setCurrent] = useState<PhoneAskFeed | null>(feed);
  useEffect(() => {
    if (!relayUrl || sessionTokens.length === 0) return;
    const f = feedFor(relayUrl, sessionTokens);
    setCurrent(f);
    setAsks(f.current());
    return f.subscribe(setAsks);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [relayUrl, tokens]);
  return { asks, feed: current };
}

/** How many asks are open (for "Nothing needs you"), from whichever feed is running. */
export function usePhoneCloudAskCount(): number {
  const [count, setCount] = useState(() => feed?.current().length ?? 0);
  useEffect(() => {
    setCount(feed?.current().length ?? 0);
    counters.add(setCount);
    return () => void counters.delete(setCount);
  }, []);
  return count;
}

/**
 * The cards, each "Allow `<tool>` on `<server>`?" with the arguments and the
 * workspace, and Allow / Deny. The answer is signed with this phone's
 * keychain key over the exact call; nothing else approves it.
 */
export function PhoneCloudAsks({ relayUrl, sessionTokens }: { relayUrl: string; sessionTokens: string[] }) {
  const { asks, feed: current } = usePhoneCloudAsks(relayUrl, sessionTokens);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  if (asks.length === 0) return null;
  const answer = (askId: string, decision: 'allow' | 'deny') => {
    if (!current || busy) return;
    setBusy(askId);
    void current
      .answer(askId, decision)
      .then((result) => {
        if (!result.ok) setNotes((prev) => ({ ...prev, [askId]: result.message }));
      })
      .finally(() => setBusy(null));
  };
  return (
    <View>
      {phoneAskRows(asks).map((row) => (
        <View key={row.askId} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>{row.title}</Text>
            {row.detail ? <Text style={styles.optionDesc}>{row.detail}</Text> : null}
            <Text style={styles.hint}>{row.meta}</Text>
            {notes[row.askId] ? <Text style={styles.error}>{notes[row.askId]}</Text> : null}
            <Pressable accessibilityRole="button" style={styles.option} disabled={busy === row.askId} onPress={() => answer(row.askId, 'allow')}>
              <Text style={styles.optionLabel}>{busy === row.askId ? 'Sending…' : 'Allow'}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.option} disabled={busy === row.askId} onPress={() => answer(row.askId, 'deny')}>
              <Text style={styles.optionLabel}>Deny</Text>
            </Pressable>
          </View>
        </View>
      ))}
    </View>
  );
}
