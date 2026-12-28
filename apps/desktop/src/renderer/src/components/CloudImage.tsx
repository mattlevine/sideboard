import { useState } from 'react';

/** `…@sha256:<64 hex>` as `sha256:<8 hex>…`; anything else as it is. */
export function shortImage(image: string): string {
  const digest = /sha256:([0-9a-f]{8})[0-9a-f]{56}$/.exec(image)?.[1];
  return digest ? `sha256:${digest}…` : image;
}

/** Settings → Cloud → Image: the digest, short enough for the card. A click copies the whole reference. */
export function CloudImage({ image }: { image: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="settings-link cloud-image"
      title={`${image}\nClick to copy`}
      onClick={() => void navigator.clipboard.writeText(image).then(() => setCopied(true))}
      onBlur={() => setCopied(false)}
      onMouseLeave={() => setCopied(false)}
    >
      {copied ? 'Copied' : shortImage(image)}
    </button>
  );
}
