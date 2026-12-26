import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import WebView from 'react-native-webview';
import { docMarkdown, staticDocPage, type CloudDoc } from '../../packages/core/src/cloud/cloud-docs';
import { MarkdownText } from './markdown';
import { palette, styles } from './styles';

/**
 * A document a chat presented, read from its saved transcript
 * (docs/system/self-hosted-cloud.md §26.1). Nothing in it runs: HTML and SVG
 * with JavaScript off, a policy that loads nothing, and no navigation.
 */
export function CloudDocSheet({ doc, onClose }: { doc: CloudDoc; onClose: () => void }) {
  return (
    <Modal visible animationType="slide" onRequestClose={onClose}>
      <View style={local.screen}>
        <View style={local.head}>
          <Pressable accessibilityRole="button" onPress={onClose} hitSlop={8}>
            <Text style={styles.link}>Close</Text>
          </Pressable>
          <Text style={local.title} numberOfLines={1}>
            {doc.title}
          </Text>
        </View>
        {doc.type === 'html' || doc.type === 'svg' ? (
          // Every origin is listed so that the check below decides: an unlisted one would open in the browser.
          <WebView originWhitelist={['*']} source={{ html: staticDocPage(doc.content) }} javaScriptEnabled={false} onShouldStartLoadWithRequest={(request) => request.url === 'about:blank'} style={local.web} />
        ) : (
          <ScrollView contentContainerStyle={local.body}>
            <MarkdownText text={docMarkdown(doc)} remoteImages={false} diagrams={false} />
          </ScrollView>
        )}
      </View>
    </Modal>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1, backgroundColor: palette.bg, paddingTop: 54 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingBottom: 8 },
  title: { flex: 1, color: palette.text, fontSize: 16, fontWeight: '600' },
  body: { padding: 16 },
  web: { flex: 1 },
});
