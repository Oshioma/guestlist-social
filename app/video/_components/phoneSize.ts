import type { CSSProperties } from "react";

// Video previews are shown at real iPhone size: an iPhone screen is 390 px
// wide and 844 px tall (iPhone 12–16), so a 9:16 reel is 390 × 693, as it
// looks on a phone held up to the screen. Previews shrink to fit narrow
// windows and short screens, and keep their shape. The player's own
// full-screen button gives a bigger view.
const PHONE_W = 390;
const PHONE_H = 844;

function ratio(aspect: string): number {
  const [w, h] = aspect.split(":").map(Number);
  return w > 0 && h > 0 ? w / h : 9 / 16;
}

// Width and shape for a made reel ("9:16", "1:1", "16:9"). Portrait and
// square fit an upright phone; landscape fits a phone turned sideways.
export function phoneSize(aspect: string): CSSProperties {
  const r = ratio(aspect);
  const maxW = r > 1 ? PHONE_H : PHONE_W;
  return { width: `min(${maxW}px, 100%, calc(85vh * ${r.toFixed(4)}))`, aspectRatio: r };
}

// Limits for a picture or video whose shape isn't known: never larger than
// an upright phone screen.
export const PHONE_MAX: CSSProperties = { maxWidth: `min(${PHONE_W}px, 100%)`, maxHeight: `min(${PHONE_H}px, 85vh)` };
