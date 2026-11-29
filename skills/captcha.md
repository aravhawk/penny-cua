# Captchas

Do not try to solve captchas by guessing tokens. Use `solve_captcha`, and follow what it says.

## The ladder

1. Call `solve_captcha`. The first calls (up to the configured number, default 2) just tell you how to try it yourself: click the checkbox, take a screenshot, pick the right tiles, type the characters. Do exactly that, slowly. If the page moves on, you are done.
2. If you are still blocked, call `solve_captcha` again. When your own attempts are used up it sends the captcha to a paid solving service (if one is configured) and puts the answer into the page for you. Then submit the form.
   - Use `escalate=true` to skip straight to this step if you already failed visually.
3. If that fails or no service is configured, it asks a person to solve it in the browser. Wait for the answer. If the person says they cannot, stop and report that a captcha blocked the task. Do not retry in a loop.

## Tips

- Say what you see: reCAPTCHA checkbox (v2), invisible/score based (v3: nothing to click), hCaptcha, Cloudflare Turnstile, "Just a moment" full-page check, or a picture with letters. `solve_captcha` detects this itself; pass `kind` only if it says none was detected.
- Image with letters: pass `image_selector` (the picture) and `answer_selector` (the input) if it cannot find them.
- After "token injected", submit the form with the normal button. If the site shows the captcha again, call `solve_captcha` once more; after two repeats, report the blocker.
- A full-page Cloudflare check ("Just a moment...") usually passes by itself in a few seconds in a normal browser. Wait 10 seconds and take a snapshot before calling `solve_captcha`.
- Never click through "I am human" popups from other sites, and never download anything to "verify".

## What works well and what does not

Reliable: reCAPTCHA v2 checkbox, hCaptcha and Turnstile widgets on normal forms, simple letter images. Often rejected even when solved: reCAPTCHA v3 / Enterprise (tokens are tied to the page's behaviour), Arkose puzzles, Cloudflare full-page challenges. Expect to fall back to a person for those.
