# LiquidCloud

A Spotify-style look for [SoundCloud](https://soundcloud.com): a grid player bar with the progress under the controls, the SF Pro font, a background that takes its colours from the cover, and synced lyrics.

## Userscript (any browser)

1. Install [Tampermonkey](https://www.tampermonkey.net/).
2. Open **[LiquidCloud 8.66](https://raw.githubusercontent.com/Cagiest/LiquidCloud/58ce3531ea4c7a75d4a09b2045da5b320227ff9f/liquidcloud.user.js)** and press **Install**.
3. Open soundcloud.com.

Updates come through Tampermonkey the usual way: it checks this repository for a newer version (once a day by
default) and you can see every change in the commit history. To update straight away: Tampermonkey's menu →
**Utilities** → **Check for userscript updates**. Tampermonkey asks you again whenever a new version needs new
permissions.

The install link points to the verified build commit because GitHub's branch-based raw URL may serve an older
cached version shortly after a push. The installed userscript still checks the `main` branch for later updates.

Optional: paste your own Spicy Lyrics key in the script's settings for word-by-word lyrics. Keys stay in your browser.

## Also in this repository

- `app/`: the Windows desktop app (WebView2), see `app/README.md`.
- `ios/`: the iPhone app (SwiftUI), built by GitHub Actions.
- `dev/`: the development loader and server used while working on the script.

## Download

Ready-to-run builds are on the [Releases](../../releases) page:

- **LiquidCloud.exe**: the Windows desktop app. Portable, nothing to install.
- **LiquidCloud.ipa**: the iPhone app, unsigned. Install it with Sideloadly or AltStore using your Apple ID.

## License

MIT. See [LICENSE](LICENSE).
