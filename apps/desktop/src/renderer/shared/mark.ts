/**
 * Kelpie's mark, "Speak": a speech bubble with a dog's two pricked ears, and
 * three voice bars cut out of it. It reads at 16 px and as a template image.
 * Parts are separate shapes so the HUD can animate them (the ears perk and the
 * bars follow the voice while listening; the bubble tilts while thinking).
 *
 * Keep the geometry in step with scripts/render-icons.mjs.
 */

let seq = 0;

export const EAR_LEFT = 'M6.2 14.4 L7.6 1.9 C7.7 1.1 8.6 0.8 9.1 1.4 L15 11.2 Z';
export const EAR_RIGHT = 'M25.8 14.4 L24.4 1.9 C24.3 1.1 23.4 0.8 22.9 1.4 L17 11.2 Z';
export const BUBBLE =
  'M11.6 11 H20.4 C24.8 11 28 14.2 28 18.4 C28 22.6 24.8 25.8 20.4 25.8 H13 L7.8 29.8 C7.2 30.2 6.5 29.8 6.6 29.1 L7.3 25 C5.1 23.6 4 21.2 4 18.4 C4 14.2 7.2 11 11.6 11 Z';
/** The voice bars, cut out of the bubble: short, tall, short. */
export const BARS = [
  { x: 10.9, y: 16.2, width: 2.6, height: 4.4 },
  { x: 14.7, y: 14.4, width: 2.6, height: 8 },
  { x: 18.5, y: 16.2, width: 2.6, height: 4.4 },
] as const;

export function markSvg(className = 'mark-svg'): string {
  seq += 1;
  const id = `km${seq}`;
  const bars = BARS.map((b, i) => `<rect class="bar bar-${i + 1}" x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" rx="1.3" fill="#000"/>`).join('');
  return `<svg class="${className}" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
  <defs>
    <mask id="${id}" maskUnits="userSpaceOnUse" x="-2" y="-2" width="36" height="36">
      <rect x="-2" y="-2" width="36" height="36" fill="#fff"/>
      ${bars}
    </mask>
  </defs>
  <g class="head" mask="url(#${id})">
    <path class="ear ear-l" d="${EAR_LEFT}"/>
    <path class="ear ear-r" d="${EAR_RIGHT}"/>
    <path class="face" d="${BUBBLE}"/>
  </g>
</svg>`;
}

export const CHECK_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false"><circle class="ring" cx="16" cy="16" r="13"/><path class="tick" d="M10 16.6 L14.2 20.6 L22.2 11.8"/></svg>`;
export const CROSS_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false"><circle class="ring" cx="16" cy="16" r="13"/><path class="tick" d="M11.5 11.5 L20.5 20.5 M20.5 11.5 L11.5 20.5"/></svg>`;
export const ALERT_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false"><circle class="ring" cx="16" cy="16" r="13"/><path class="tick" d="M16 9.5 V17.5"/><circle cx="16" cy="22" r="1.4" class="dot"/></svg>`;
export const PAUSE_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false"><circle class="ring" cx="16" cy="16" r="13"/><path class="tick" d="M13 11 V21 M19 11 V21"/></svg>`;
