/** Ids and worktree slugs for GitHub stack layers. */
import type { PrStack, PrStackLayer } from '../types/thread.js';

export function stackIdFrom(stack: PrStack): string | null {
  if (stack.stackNumber != null) return `gh-stack-${stack.stackNumber}`;
  // Stable fallback when GitHub has not assigned a stack number yet.
  const key = stack.layers.map((l) => l.branchName).join('|');
  if (!key) return null;
  return `gh-stack-local-${hashShort(key)}`;
}

function hashShort(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h).toString(36);
}

function sanitizeSlugPart(name: string): string {
  return name
    .trim()
    .replace(/^refs\/heads\//, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'layer';
}

export function layerSlug(stackId: string, layer: PrStackLayer): string {
  const stackPart = stackId.replace(/^gh-stack-/, 's');
  return sanitizeSlugPart(`${stackPart}-L${layer.position}-${layer.branchName}`);
}
