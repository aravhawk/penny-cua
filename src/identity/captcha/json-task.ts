import { z } from "zod";
import { sleep } from "../../util/time.js";
import { TYPICAL_COST_USD, type CaptchaKind, type CaptchaProvider, type CaptchaSolution, type CaptchaSolveOptions, type CaptchaTask } from "./types.js";

/** Shared shape of the CapSolver / 2Captcha v2 / Anti-Captcha createTask + getTaskResult JSON APIs. */
export interface JsonTaskSpec {
  name: string;
  baseUrl: string;
  apiKey: string;
  fetch: typeof fetch;
  /** Task type per captcha kind; kinds missing here are unsupported. */
  taskTypes: Partial<Record<CaptchaKind, string>>;
  /** Called between polls and in tests to avoid real waiting. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
}

const response = z
  .object({
    errorId: z.number().optional(),
    errorCode: z.string().optional(),
    errorDescription: z.string().optional(),
    taskId: z.union([z.string(), z.number()]).optional(),
    status: z.string().optional(),
    cost: z.union([z.string(), z.number()]).optional(),
    solution: z
      .object({
        gRecaptchaResponse: z.string().optional(),
        token: z.string().optional(),
        text: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();
type ProviderResponse = z.infer<typeof response>;

export class CaptchaProviderError extends Error {
  constructor(provider: string, message: string) {
    super(`${provider}: ${message}`);
    this.name = "CaptchaProviderError";
  }
}

/** Provider-specific task body. All three services share these field names. */
export function buildTaskBody(type: string, task: CaptchaTask): Record<string, unknown> {
  if (task.kind === "image") return { type, body: task.imageBase64 };
  return {
    type,
    websiteURL: task.websiteUrl,
    ...(task.kind === "funcaptcha" ? { websitePublicKey: task.websiteKey } : { websiteKey: task.websiteKey }),
    ...(task.kind === "recaptcha_v3" ? { pageAction: task.action ?? "verify", minScore: task.minScore ?? 0.7 } : {}),
    ...(task.kind === "turnstile" && task.action ? { metadata: { action: task.action } } : {}),
    ...(task.enterprise && (task.kind === "recaptcha_v2" || task.kind === "recaptcha_v3") ? { isEnterprise: true } : {}),
  };
}

export function createJsonTaskProvider(spec: JsonTaskSpec): CaptchaProvider {
  const wait = spec.sleep ?? sleep;
  const clock = spec.now ?? Date.now;
  const base = spec.baseUrl.replace(/\/+$/, "");

  async function call(path: string, body: Record<string, unknown>, signal?: AbortSignal): Promise<ProviderResponse> {
    const res = await spec.fetch(`${base}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ clientKey: spec.apiKey, ...body }),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) throw new CaptchaProviderError(spec.name, `HTTP ${res.status} from ${path}`);
    const parsed = response.safeParse(await res.json());
    if (!parsed.success) throw new CaptchaProviderError(spec.name, `unexpected response from ${path}`);
    if (parsed.data.errorId) {
      throw new CaptchaProviderError(spec.name, `${parsed.data.errorCode ?? "error"}: ${parsed.data.errorDescription ?? "request rejected"}`);
    }
    return parsed.data;
  }

  const toSolution = (r: ProviderResponse): CaptchaSolution => {
    const token = r.solution?.gRecaptchaResponse ?? r.solution?.token;
    const cost = r.cost === undefined ? undefined : Number(r.cost);
    return { ...(token ? { token } : {}), ...(r.solution?.text ? { text: r.solution.text } : {}), ...(cost !== undefined && Number.isFinite(cost) ? { costUsd: cost } : {}) };
  };

  return {
    name: spec.name,
    supports: (kind) => spec.taskTypes[kind] !== undefined,
    estimateCostUsd: (kind) => TYPICAL_COST_USD[kind],
    async solve(task: CaptchaTask, opts: CaptchaSolveOptions = {}): Promise<CaptchaSolution> {
      const type = spec.taskTypes[task.kind];
      if (!type) throw new CaptchaProviderError(spec.name, `does not support ${task.kind}`);
      if (task.kind === "image" ? !task.imageBase64 : !task.websiteKey) {
        throw new CaptchaProviderError(spec.name, task.kind === "image" ? "image data is required" : "site key is required");
      }
      const created = await call("createTask", { task: buildTaskBody(type, task) }, opts.signal);
      if (created.status === "ready" && created.solution) return toSolution(created);
      if (created.taskId === undefined) throw new CaptchaProviderError(spec.name, "no task id returned");
      const deadline = clock() + (opts.timeoutMs ?? 120_000);
      const pollMs = opts.pollMs ?? (task.kind === "image" ? 2000 : 4000);
      for (;;) {
        await wait(pollMs, opts.signal);
        const result = await call("getTaskResult", { taskId: created.taskId }, opts.signal);
        if (result.status === "ready") {
          const solution = toSolution(result);
          if (!solution.token && !solution.text) throw new CaptchaProviderError(spec.name, "solved but returned no token");
          return solution;
        }
        if (clock() >= deadline) throw new CaptchaProviderError(spec.name, "timed out waiting for a solution");
      }
    },
  };
}
