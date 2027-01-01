# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [semantic versioning](https://semver.org/). Syncloom is a public preview until 1.0.

## [0.7.0] - 2027-01-01

### Fixed
- Large downloads in Safari no longer fail at the end: the file is streamed into an ordinary download through a service worker (`static/download-sw.js`) instead of being built inside the page. Firefox uses the same route. Collecting on disk or in memory remains the fallback.

## [0.6.2] - 2027-01-01

### Changed
- Downloads fetch 16 parts of a file at once instead of 8.

## [0.6.1] - 2027-01-01

### Added
- The share dialog shows running downloads of a public link with their progress.
- Downloads in the signed-in app show their progress, speed and time left, can be cancelled and keep running while you browse.

### Fixed
- Large downloads in Safari and Firefox no longer reload the page at the end without saving anything: the file is collected on disk in the browser's private storage instead of in memory. If there is not enough room, the page says so before downloading.

## [0.6.0] - 2026-12-31

### Changed
- Version 0.6.0, built with core 0.6.0.

## [0.5.0] - 2026-12-31

### Added
- A `.app` folder is shown as one app and downloads as a zip with permissions and links.
- Inviting someone gives a ready-to-send message with a link that fills in the invite code.
- Documents and developer files packed by the Mac app appear as one item and download as a zip.

## [0.4.2] - 2026-12-31

### Fixed
- The Trash page opens quickly when it holds many items.
- "Empty trash" no longer stops at an item that was removed together with its folder.

## [0.4.0] - 2026-12-31

### Added
- Passkeys for enrollment and sign-in.
- Public links show download progress, speed and time left.

### Changed
- Downloads fetch several chunks at once and retry failed ones; large public-link downloads go straight to disk where the browser supports it.
- Touch screens: one tap opens a folder or file; rename and move are in the menu (also in grid view).
- Names are unique within a folder.

### Fixed
- Retrying an interrupted upload no longer adds a second file.

## [0.2.0] - 2026-12-15

### Added
- The installed version is visible: a "Syncloom x.y.z" link in the sidebar and an About card in Settings with the web app and server versions. It turns amber when they differ, which points at a stale web image.
- Sharing with other users uses the post-quantum hybrid (X25519 + ML-KEM-768) key box. Accounts from before publish their key on the next sign-in.
- Browser test for the Share dialog layout in Chromium, WebKit and Firefox.

### Fixed
- Public links with a future expiry read "expires just now". They now read "expires in 3 days" (or "expired").

## [0.1.1] - 2026-11-02

### Fixed
- A long public link no longer widens the Share dialog beyond the window. Dialog content can shrink, and the link is cut with an ellipsis next to the Copy button.
- Downloads (own files and public links) are handed to the browser with a type derived from the extension and a link attached to the page, so Safari and Firefox keep the decrypted name and extension.

## [0.1.0] - 2026-11-02

First public preview.

### Added
- Browser app on SvelteKit: sign-up and sign-in with TOTP and security keys, file browser, upload, preview, download, trash and versions.
- Key/value editor, shares and public links, settings and admin pages.
- Encryption runs locally through the WebAssembly build of the core. Live updates over gRPC-Web.
- Real-browser test suite (Playwright).
