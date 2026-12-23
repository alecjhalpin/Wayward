# Wayward artwork

The supplied 2172 × 724 PNG is preserved byte for byte in [build/wayward-source.png](../build/wayward-source.png). The original has a white background. The transparent exports keep the white wolf and remove the surrounding matte. No new logo was drawn. The source is a raster image, so the 1024 px app icon scales the original emblem.

- [Full horizontal logo](../build/wayward-logo.png) and [dark background version](../build/wayward-logo-dark.png)
- [Standalone emblem](../build/wayward-emblem.png) and [dark background version](../build/wayward-emblem-dark.png)
- [Wordmark](../build/wayward-wordmark.png)

The dark variant keeps the original emblem colors with a fine white edge and light lettering for contrast. The sampled colors below are the most frequent RGB triplets in each color family. The artwork contains slight variations.

| Color | sRGB |
|---|---|
| Midnight navy | `#001439` |
| Wordmark | `#000D20` |
| Cyan | `#07D8F2` |
| Coral | `#FE5343` |
| White | `#FEFEFE` |

Run `npm run icons -w apps/desktop` after dependency installation on macOS to regenerate the checked-in application, tray and web graphics from the transparent PNGs. The Electron renderer uses the same SVG templates at each size. Windows packaging also derives its own multi-resolution ICO from `build/icon.png`. The macOS generator uses Apple's `iconutil`. The initial ICNS was assembled from PNG representations in Linux. Verify it on macOS before signing.

The original upstream screenshots and icons are archived unchanged in [upstream-assets](upstream-assets/) for provenance. They are excluded from application and website assets.
