import type { MermaidConfig } from 'mermaid';

/**
 * Diagrams are agent-written. `strict` sanitizes HTML labels and turns off click
 * callbacks. Links (`click … href`, `<a>` in a label) still render; the window's
 * navigation guard (main/navigation-guard.ts) opens them in the system browser.
 */
export function mermaidConfig(theme: 'light' | 'dark'): MermaidConfig {
  return {
    startOnLoad: false,
    // Mermaid's own palettes: calm greys on light, its dark set on dark.
    theme: theme === 'dark' ? 'dark' : 'neutral',
    securityLevel: 'strict',
    fontFamily: 'inherit',
    suppressErrorRendering: true,
    flowchart: {
      useMaxWidth: true,
      htmlLabels: true,
    },
    sequence: {
      useMaxWidth: true,
    },
    gitGraph: {
      useMaxWidth: true,
    },
  };
}
