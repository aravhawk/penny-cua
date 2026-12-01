import { z } from "zod";
import type { RunnerContext, ToolDefinition } from "../types.js";
import { errorMessage } from "../util/errors.js";
import { createCaptchaProvider } from "./captcha/index.js";
import { detectScript, parseDetections, type CaptchaDetection } from "./captcha/detect.js";
import { buildInjectionScript } from "./captcha/inject.js";
import { CAPTCHA_KINDS, type CaptchaKind, type CaptchaProvider } from "./captcha/types.js";
import { resolveDeps, type IdentityDeps } from "./deps.js";
import { currentHost } from "./page.js";
import { defineTool, errorResult, textResult } from "./tool.js";

const GUIDANCE: Record<CaptchaKind, string> = {
  recaptcha_v2: "Click the 'I'm not a robot' checkbox. If an image grid appears, take a screenshot, click every tile that matches the prompt, then click Verify.",
  recaptcha_v3: "reCAPTCHA v3 has nothing to click. Submit the form normally; if the site rejects it, call solve_captcha again.",
  hcaptcha: "Click the hCaptcha checkbox. If a challenge appears, take a screenshot, answer it, then click Verify.",
  turnstile: "Wait about 5 seconds for the Turnstile box to complete by itself, or click it once.",
  funcaptcha: "Start the puzzle, take a screenshot, and follow the on-screen instruction (usually rotate or pick an image).",
  image: "Take a screenshot, read the characters, and type them into the captcha answer field.",
};

const IMAGE_SCRIPT = (selector: string): string => `(() => {
  const img = document.querySelector(${JSON.stringify(selector)});
  if (!img) return null;
  const c = document.createElement("canvas");
  c.width = img.naturalWidth || img.width;
  c.height = img.naturalHeight || img.height;
  c.getContext("2d").drawImage(img, 0, 0);
  try { return c.toDataURL("image/png").split(",")[1] || null; } catch (e) { return null; }
})()`;

/**
 * solve_captcha: a ladder from free to paid to human. What really works:
 * reCAPTCHA v2 / hCaptcha / Turnstile widgets and image-text captchas are usually solvable by a paid
 * provider with token injection; reCAPTCHA v3 and Enterprise often reject injected tokens; Cloudflare
 * full-page interstitials and Arkose puzzles generally need a person.
 */
export function createCaptchaTools(ctx: RunnerContext, rawDeps: IdentityDeps = {}): ToolDefinition[] {
  const deps = resolveDeps(rawDeps);
  const cfg = ctx.config.captcha;
  let builtinUsed = 0;
  let spentUsd = 0;
  let providers: Promise<CaptchaProvider[]> | undefined;

  const loadProviders = (): Promise<CaptchaProvider[]> => {
    providers ??= rawDeps.captchaProviders
      ? Promise.resolve(rawDeps.captchaProviders)
      : Promise.all(
          cfg.providers.map((p) =>
            createCaptchaProvider(p, { vault: ctx.vault, fetch: deps.fetch, sleep: deps.sleep, now: deps.now }).catch((err: unknown) => {
              ctx.log("warn", `captcha provider ${p.kind} unavailable: ${errorMessage(err)}`);
              return undefined;
            }),
          ),
        ).then((list) => list.filter((p): p is CaptchaProvider => p !== undefined));
    return providers;
  };

  const solveCaptcha = defineTool(ctx, {
    name: "solve_captcha",
    description:
      "Handle a captcha on the current page. First call(s) tell you how to try it yourself; if that fails, call again (escalate=true to skip ahead) and it uses a paid solver, then asks a person. Never type captcha tokens yourself.",
    input: {
      kind: z.enum(CAPTCHA_KINDS as [string, ...string[]]).optional().describe("Only if detection finds nothing."),
      site_key: z.string().optional(),
      url: z.string().optional().describe("Page URL if different from the current one."),
      action: z.string().optional().describe("reCAPTCHA v3 action name, if known."),
      image_selector: z.string().optional().describe("For image captchas: selector of the <img>."),
      answer_selector: z.string().optional().describe("For image captchas: input to type the answer into."),
      escalate: z.boolean().optional().describe("Skip your own attempts; your visual attempt already failed."),
    },
    async run(args) {
      const page = parseDetections(await ctx.browser.evalJs(detectScript).catch(() => undefined));
      const pageUrl = args.url ?? (page.url || (await ctx.browser.url().catch(() => "")));
      const wanted = args.kind as CaptchaKind | undefined;
      const detected: CaptchaDetection | undefined = page.detections.find((d) => !wanted || d.kind === wanted);
      const kind = wanted ?? detected?.kind;
      if (!kind) return textResult("No captcha detected on this page. If you can see one, call solve_captcha again with kind set (recaptcha_v2, hcaptcha, turnstile, funcaptcha, image).", { stage: "none" });
      const siteKey = args.site_key ?? detected?.siteKey;
      const host = (await currentHost(ctx.browser)) ?? "this site";

      if (!args.escalate && builtinUsed < cfg.builtinAttempts) {
        builtinUsed += 1;
        return textResult(
          `Captcha: ${kind}${detected?.interstitial ? " (full-page challenge)" : ""}. Your attempt ${builtinUsed} of ${cfg.builtinAttempts}: ${GUIDANCE[kind]} If it still blocks you, call solve_captcha again.`,
          { stage: "builtin", kind, attempt: builtinUsed },
        );
      }

      const notes: string[] = [];
      if (kind === "image" || !detected?.interstitial) {
        for (const provider of await loadProviders()) {
          if (!provider.supports(kind)) continue;
          const estimate = provider.estimateCostUsd(kind);
          if (cfg.maxSpendUsd !== undefined && spentUsd + estimate > cfg.maxSpendUsd) {
            notes.push(`${provider.name}: skipped, captcha spend cap of $${cfg.maxSpendUsd} reached`);
            continue;
          }
          try {
            let imageBase64: string | undefined;
            const imageSelector = args.image_selector ?? detected?.imageSelector;
            if (kind === "image") {
              const data = imageSelector ? await ctx.browser.evalJs(IMAGE_SCRIPT(imageSelector)) : undefined;
              if (typeof data !== "string") {
                notes.push("image captcha: could not read the image from the page (cross-origin or missing selector); pass image_selector");
                break;
              }
              imageBase64 = data;
            } else if (!siteKey) {
              notes.push("no site key found; pass site_key");
              break;
            }
            const solution = await provider.solve({
              kind,
              websiteUrl: pageUrl,
              ...(siteKey ? { websiteKey: siteKey } : {}),
              ...(args.action ?? detected?.action ? { action: (args.action ?? detected?.action) as string } : {}),
              ...(detected?.enterprise ? { enterprise: true } : {}),
              ...(imageBase64 ? { imageBase64 } : {}),
            });
            spentUsd += solution.costUsd ?? estimate;
            if (kind === "image") {
              const answerSelector = args.answer_selector ?? detected?.answerSelector;
              if (!solution.text || !answerSelector) return textResult(`Solved by ${provider.name} but no answer field was given; pass answer_selector and call again.`, { stage: "provider" });
              await ctx.browser.fill(answerSelector, solution.text);
              return textResult(`Image captcha solved by ${provider.name} and typed into the answer field. Submit the form.`, { stage: "provider", provider: provider.name });
            }
            if (!solution.token) throw new Error("provider returned no token");
            const injected = (await ctx.browser.evalJs(buildInjectionScript(kind as Exclude<CaptchaKind, "image">, solution.token))) as { fields?: number; callbacks?: number } | undefined;
            const fields = injected?.fields ?? 0;
            const callbacks = injected?.callbacks ?? 0;
            ctx.log("info", `captcha ${kind} solved by ${provider.name} (cost ~$${(solution.costUsd ?? estimate).toFixed(4)}, spent $${spentUsd.toFixed(4)})`);
            return textResult(
              `Captcha solved by ${provider.name}; token injected (${fields} response field(s), ${callbacks} callback(s)).${fields + callbacks === 0 ? " Warning: the page had no field to receive it; try submitting anyway." : ""} Submit the form now.`,
              { stage: "provider", provider: provider.name, fields, callbacks },
            );
          } catch (err) {
            notes.push(`${provider.name}: ${errorMessage(err)}`);
          }
        }
      } else {
        notes.push("full-page Cloudflare challenge: tokens cannot be injected");
      }

      if (cfg.hitlFallback && ctx.headless) {
        notes.push("the browser runs headless, so a person cannot solve it by hand");
      } else if (cfg.hitlFallback) {
        try {
          const answer = await ctx.ask({
            kind: "approval",
            prompt: `A ${kind} captcha is blocking progress on ${host}. Please solve it in the browser window, then answer "done". Answer "cannot" if you cannot.`,
            includeScreenshot: true,
          });
          if (answer.value === "done") return textResult("A person solved the captcha. Continue the task.", { stage: "human" });
          notes.push("a person could not solve it");
        } catch (err) {
          notes.push(`no human answer: ${errorMessage(err)}`);
        }
      }
      return errorResult(`Captcha not solved. ${notes.join("; ") || "No solver is configured and human fallback is off."} Report the blocker in your final result instead of retrying.`);
    },
  });

  return [solveCaptcha];
}
