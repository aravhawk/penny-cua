export type CaptchaKind = "recaptcha_v2" | "recaptcha_v3" | "hcaptcha" | "turnstile" | "funcaptcha" | "image";

export const CAPTCHA_KINDS: readonly CaptchaKind[] = ["recaptcha_v2", "recaptcha_v3", "hcaptcha", "turnstile", "funcaptcha", "image"];

export interface CaptchaTask {
  kind: CaptchaKind;
  websiteUrl: string;
  /** Site key (public key for funcaptcha). Not needed for image captchas. */
  websiteKey?: string;
  /** reCAPTCHA v3 action. */
  action?: string;
  minScore?: number;
  enterprise?: boolean;
  /** base64 image (no data: prefix) for kind=image. */
  imageBase64?: string;
}

export interface CaptchaSolution {
  /** Response token for widget captchas. */
  token?: string;
  /** Recognised text for image captchas. */
  text?: string;
  /** Cost the provider reported, if any. */
  costUsd?: number;
}

export interface CaptchaSolveOptions {
  timeoutMs?: number;
  pollMs?: number;
  signal?: AbortSignal;
}

/** A paid third-party solving service. Implementations never log the API key. */
export interface CaptchaProvider {
  readonly name: string;
  supports(kind: CaptchaKind): boolean;
  /** Typical price of one solve, used to enforce the spend cap before paying. */
  estimateCostUsd(kind: CaptchaKind): number;
  solve(task: CaptchaTask, opts?: CaptchaSolveOptions): Promise<CaptchaSolution>;
}

/** Rough public list prices (USD per solve); only used for the pre-flight spend cap. */
export const TYPICAL_COST_USD: Record<CaptchaKind, number> = {
  recaptcha_v2: 0.003,
  recaptcha_v3: 0.003,
  hcaptcha: 0.003,
  turnstile: 0.003,
  funcaptcha: 0.004,
  image: 0.001,
};
