/** Modified for Wayward. Use the generated app mark, preserving the animated voice meter while listening. */
export function markSvg(className = 'mark-svg'): string {
  return `<svg class="${className}" viewBox="0 0 32 32" aria-hidden="true" focusable="false">
  <image class="head" href="../assets/mark.png" width="32" height="32"/>
  <g class="meter" display="none" fill="currentColor">
    <rect class="bar bar-1" x="3.25" y="10.5" width="6.5" height="11" rx="3.25"/>
    <rect class="bar bar-2" x="12.75" y="6" width="6.5" height="20" rx="3.25"/>
    <rect class="bar bar-3" x="22.25" y="10.5" width="6.5" height="11" rx="3.25"/>
  </g>
</svg>`;
}

export const CHECK_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false"><circle class="ring" cx="16" cy="16" r="13"/><path class="tick" d="M10 16.6 L14.2 20.6 L22.2 11.8"/></svg>`;
export const CROSS_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false"><circle class="ring" cx="16" cy="16" r="13"/><path class="tick" d="M11.5 11.5 L20.5 20.5 M20.5 11.5 L11.5 20.5"/></svg>`;
export const ALERT_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false"><circle class="ring" cx="16" cy="16" r="13"/><path class="tick" d="M16 9.5 V17.5"/><circle cx="16" cy="22" r="1.4" class="dot"/></svg>`;
export const PAUSE_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true" focusable="false"><circle class="ring" cx="16" cy="16" r="13"/><path class="tick" d="M13 11 V21 M19 11 V21"/></svg>`;
