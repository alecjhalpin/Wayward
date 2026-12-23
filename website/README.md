# Wayward static website

The product page, examples, copy and landscape illustration are original. The logo and favicon come from the [approved artwork](../docs/ARTWORK.md). There are no external scripts, fonts, analytics, APIs or build dependencies. The playback example is an illustration. It never accesses the microphone or desktop.

## Preview and hosting

Run `python3 -m http.server 3000 --bind 127.0.0.1 --directory website` from the repository root and open http://127.0.0.1:3000. To prepare a free static host, use the contents of this directory as the web root. All local paths are relative, including when mounted under a subdirectory.

## Downloads

The Windows buttons in [index.html](index.html) link directly to the [v0.1.0 installer](https://github.com/alecjhalpin/Wayward/releases/download/v0.1.0/Wayward-Setup-0.1.0-x64.exe) on [GitHub Releases](https://github.com/alecjhalpin/Wayward/releases/tag/v0.1.0). These links work with JavaScript disabled. When updating the version, change both download URLs, the release notes, the checksum URL and the version in the installation section together. Verify downloads in a signed-out session. Only link signed Mac builds after notarization.
