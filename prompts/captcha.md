# Captchas
Never guess tokens. Call `solve_captcha` and follow what it says.
1. The first calls (default 2) tell you how to try it yourself: click the checkbox, pick tiles, type the characters. Do that slowly; if the page moves on you are done.
2. Still blocked: call it again. It then sends the captcha to a paid solver (if configured) and puts the answer in the page; submit the form. `escalate=true` skips straight here.
3. If that fails and the browser has a window, it asks a person to solve it there (a headless browser skips this). If that does not happen or they cannot, stop and report that a captcha blocked the task.
It detects the kind itself; pass `kind` only if it finds none. For letter images pass `image_selector` and `answer_selector`. After "token injected", submit normally; if the captcha returns twice, report the blocker. A full-page "Just a moment" check usually passes alone: wait 10 s and snapshot first. reCAPTCHA v3/Enterprise, Arkose and full-page Cloudflare challenges are often rejected even when solved.
