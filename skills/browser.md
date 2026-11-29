# Browsing
- Work from snapshots, not screenshots. Snapshot after navigating, then act on the @refs (for example @e12). Refs go stale after navigation.
- Keep snapshots small: `interactive: true` when you only need to click or fill, `selector` for one region, `delta: true` to see only what changed after an action. `read` returns an article as text; `get_text` returns one element.
- To extract data (titles, prices, a table), prefer `eval` with a short script that returns just those values, or `read`, over snapshotting the whole page.
- Use a direct URL when you know it. Dismiss a cookie banner with one click.
- Fill every field, submit once, confirm from the next snapshot. Do not resubmit blindly.
- Wait with `wait_for_text` or `wait_for_load`, not by polling.
- Use `take_screenshot_artifact` for evidence instead of looking at images.
