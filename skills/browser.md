# Browsing
- Work from accessibility snapshots, not screenshots. Take a snapshot, act on the @refs it lists (for example @e12), and re-snapshot only after the page changed (navigation, dialog, new content). Refs go stale after navigation.
- Prefer compact or interactive-only snapshots and single-value getters over full-page dumps.
- Use a direct URL when you know it; skip search engines for known sites. Dismiss cookie banners with one click.
- Screenshots or vision only when the snapshot cannot answer: canvas, maps, captcha, unlabeled icon buttons. For evidence use `take_screenshot_artifact` instead of looking at images.
- Fill every field of a form, submit once, then confirm success from the next snapshot. Do not resubmit blindly.
- Stay in one tab and close popups. Wait by re-snapshotting, never by sleeping in a loop.
- Downloads land in the task downloads folder automatically; name the files in your summary.
