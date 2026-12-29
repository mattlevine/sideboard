import { useEffect, useState } from 'react';
import { consentScopeText, consentVerificationText } from '../../packages/core/src/cloud/client/assistants';
import { AppState, Linking, Pressable, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { CloudMcpAsk } from '../../packages/core/src/cloud/client/mcp-asks';
import { closePhoneCloud, onPhoneCloudCleared, onPhoneCloudEnrolled, openPhoneCloudSession } from './phone-cloud';
import { openTurnAsks } from '../../packages/core/src/cloud/client/turn-asks';
import { dismissedAlertStore } from './phone-cloud-alerts';
import { PhoneCloudAlerts } from './phone-cloud-alerts-view';
import { PHONE_ASK_REFRESH_MS, PHONE_ASK_RETRY, PhoneAskFeed, phoneAskRows } from './phone-cloud-asks';
import { PhoneCloudTurnAsks } from './phone-cloud-turn-asks-view';
import { PhoneCloudUnsent } from './phone-cloud-unsent-view';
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
/** One list for every feed: a new relay or desktop list makes a new one. */
const dismissedAlerts = dismissedAlertStore(AsyncStorage);
/** Every change of the running feed's asks, whichever feed it is (a new relay or desktop list replaces it). */
const counters = new Set<(count: number) => void>();

/**
 * How many cards wait on the person, or are there to read. One another device
 * answered is shown, not counted. Used only to not read "Nothing needs you".
 */
function waiting(f: PhoneAskFeed | null): number {
  if (!f) return 0;
  const a = f.assistants();
  return f.current().length + openTurnAsks(f.turns()).length + f.unsent().length + f.signIns().length + a.consents.length + a.writes.length + f.alerts().length;
}

function feedFor(relayUrl: string, sessionTokens: string[]): PhoneAskFeed {
  const key = `${relayUrl}\n${sessionTokens.join(',')}`;
  if (!feed || key !== feedKey) {
    feed?.stop();
    feedKey = key;
    feed = new PhoneAskFeed(() => openPhoneCloudSession(relayUrl, sessionTokens), PHONE_ASK_REFRESH_MS, PHONE_ASK_RETRY, dismissedAlerts);
    feed.subscribe(() => {
      for (const count of counters) count(waiting(feed));
    });
    if (AppState.currentState !== 'background') void feed.start();
  }
  if (!appStateHooked) {
    appStateHooked = true;
    // Just added to the cloud host: connect now rather than at the next retry.
    onPhoneCloudEnrolled(() => void feed?.restartIfRunning());
    // The saved list was deleted: the feed lets go of its old session. With no Mac paired, it stops for good.
    onPhoneCloudCleared((why) => {
      if (why === 'cleared') return void feed?.restartIfRunning();
      feed?.stop();
      feed = null;
      feedKey = '';
      for (const count of counters) count(0);
    });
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
  const [count, setCount] = useState(() => waiting(feed));
  useEffect(() => {
    setCount(waiting(feed));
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
export function PhoneCloudAsks({ relayUrl, sessionTokens, onOpen }: { relayUrl: string; sessionTokens: string[]; onOpen?: (chatId: string) => void }) {
  const { asks, feed: current } = usePhoneCloudAsks(relayUrl, sessionTokens);
  const [busy, setBusy] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [picked, setPicked] = useState<Record<string, string>>({});
  const assistants = current?.assistants() ?? { consents: [], writes: [] };
  const signIns = current?.signIns() ?? [];
  const turns = current?.turns() ?? [];
  const unsent = current?.unsent() ?? [];
  const alerts = current?.alerts() ?? [];
  if (asks.length === 0 && turns.length === 0 && unsent.length === 0 && signIns.length === 0 && assistants.consents.length === 0 && assistants.writes.length === 0 && alerts.length === 0) return null;
  const run = (askId: string, p: Promise<{ ok: boolean; message: string }>) => {
    setBusy(askId);
    void p
      .then((result) => {
        if (!result.ok) setNotes((prev) => ({ ...prev, [askId]: result.message }));
      })
      .finally(() => setBusy(null));
  };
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
      <PhoneCloudTurnAsks feed={current} {...(onOpen ? { onOpen } : {})} />
      {unsent.map((item) => (
        <View key={item.opId} style={styles.row}>
          <View style={styles.rowMain}>
            <PhoneCloudUnsent item={item} relayUrl={relayUrl} sessionTokens={sessionTokens} onDone={() => void current?.refreshNow()} {...(onOpen ? { onOpen } : {})} />
          </View>
        </View>
      ))}
      {signIns.map((ask) => (
        <View key={ask.askId} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>{ask.title}</Text>
            <Text style={styles.hint}>{ask.detail}</Text>
            {ask.code ? (
              <Text selectable style={styles.rowTitle}>
                {ask.code}
              </Text>
            ) : null}
            {ask.url ? (
              <Pressable accessibilityRole="link" style={styles.option} onPress={() => void Linking.openURL(ask.url!)}>
                <Text style={styles.optionLabel}>Open the page</Text>
              </Pressable>
            ) : null}
          </View>
        </View>
      ))}
      {phoneAskRows(asks).map((row) => (
        <View key={row.askId} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>{row.title}</Text>
            {row.detail ? <Text style={styles.optionDesc}>{row.detail}</Text> : null}
            <Text style={styles.hint}>{row.meta}</Text>
            {notes[row.askId] ? <Text style={styles.error}>{notes[row.askId]}</Text> : null}
            <Pressable accessibilityRole="button" style={styles.option} disabled={busy === row.askId} onPress={() => answer(row.askId, 'allow')}>
              <Text style={styles.optionLabel}>{busy === row.askId ? 'Sending…' : (row.approveLabel ?? 'Allow')}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.option} disabled={busy === row.askId} onPress={() => answer(row.askId, 'deny')}>
              <Text style={styles.optionLabel}>Deny</Text>
            </Pressable>
          </View>
        </View>
      ))}
      {assistants.consents.map((c) => (
        <View key={c.askId} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>Allow an assistant to use your cloud?</Text>
            <Text style={styles.hint}>Pick the code your browser shows:</Text>
            {c.codes.map((code) => (
              <Pressable
                key={code}
                accessibilityRole="radio"
                accessibilityState={{ checked: picked[c.askId] === code }}
                style={[styles.option, picked[c.askId] === code ? styles.optionPicked : null]}
                onPress={() => setPicked((prev) => ({ ...prev, [c.askId]: code }))}
              >
                <Text style={styles.optionLabel}>{code}</Text>
              </Pressable>
            ))}
            <Text style={styles.hint}>Returns to: {c.redirectHost}</Text>
            <Text style={styles.hint}>{consentVerificationText(c)}</Text>
            <Text style={styles.hint}>Calls itself “{c.clientName}” (self-reported)</Text>
            <Text style={styles.hint}>
              {consentScopeText(c.scopes)} · {c.projectNames.join(', ')}
            </Text>
            {notes[c.askId] ? <Text style={styles.error}>{notes[c.askId]}</Text> : null}
            <Pressable
              accessibilityRole="button"
              style={styles.option}
              disabled={busy === c.askId || !picked[c.askId]}
              onPress={() => current && run(c.askId, current.answerConsent(c.askId, 'allow', picked[c.askId] ?? null))}
            >
              <Text style={styles.optionLabel}>{busy === c.askId ? 'Sending…' : picked[c.askId] ? 'Allow' : 'Pick the code first'}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.option} disabled={busy === c.askId} onPress={() => current && run(c.askId, current.answerConsent(c.askId, 'deny', null))}>
              <Text style={styles.optionLabel}>Deny</Text>
            </Pressable>
          </View>
        </View>
      ))}
      {assistants.writes.map((w) => (
        <View key={w.askId} style={styles.row}>
          <View style={styles.rowMain}>
            <Text style={styles.rowTitle}>{w.title}</Text>
            {w.detail ? <Text style={styles.optionDesc}>{w.detail}</Text> : null}
            <Text style={styles.hint}>Cloud workspace {w.workspace} · asked by an assistant</Text>
            {notes[w.askId] ? <Text style={styles.error}>{notes[w.askId]}</Text> : null}
            <Pressable accessibilityRole="button" style={styles.option} disabled={busy === w.askId} onPress={() => current && run(w.askId, current.answerWrite(w.askId, 'allow'))}>
              <Text style={styles.optionLabel}>{busy === w.askId ? 'Sending…' : w.kind === 'merge' ? 'Approve merge' : 'Archive'}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" style={styles.option} disabled={busy === w.askId} onPress={() => current && run(w.askId, current.answerWrite(w.askId, 'deny'))}>
              <Text style={styles.optionLabel}>Deny</Text>
            </Pressable>
          </View>
        </View>
      ))}
      {/* Last: what needs an answer comes first. */}
      <PhoneCloudAlerts alerts={alerts} onDismiss={(id) => current?.dismissAlert(id)} />
    </View>
  );
}
