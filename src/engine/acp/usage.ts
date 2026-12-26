import type { AgentConfig } from "../../config/schema.js";
import { EMPTY_USAGE, type Usage } from "../../types.js";

type Pricing = AgentConfig["pricing"];

export interface UsageUpdateInput {
  used: number;
  size?: number;
  cost?: { amount: number; currency: string } | null;
}

interface TokenCounts {
  input: number;
  output: number;
  cached: number;
}

const CHARS_PER_TOKEN = 4;

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readTokens(raw: unknown): TokenCounts | undefined {
  if (!isRecord(raw)) return undefined;
  const input = num(raw["inputTokens"] ?? raw["input_tokens"] ?? raw["promptTokens"]);
  const output = num(raw["outputTokens"] ?? raw["output_tokens"] ?? raw["completionTokens"]);
  if (input === undefined && output === undefined) return undefined;
  const cached = num(raw["cachedReadTokens"] ?? raw["cacheReadTokens"] ?? raw["cachedTokens"] ?? raw["cache_read_input_tokens"]) ?? 0;
  return { input: input ?? 0, output: output ?? 0, cached: Math.min(cached, input ?? 0) };
}

/**
 * Accumulates token and cost figures for one task from whatever the agent reports:
 * `usage_update.cost` (cumulative USD, preferred), per-turn token counts in the prompt response
 * (`_meta.usage` first, then `usage`), and as a last resort an estimate from context size and
 * output length priced with `AgentConfig.pricing`.
 */
export class UsageMeter {
  private reported: TokenCounts = { input: 0, output: 0, cached: 0 };
  private lastPrompt: TokenCounts | undefined;
  private hasReportedTokens = false;
  private contextInput = 0;
  private outputChars = 0;
  private agentCostUsd: number | undefined;
  private lastCostUsd = 0;
  private steps = 0;
  private toolCalls = 0;
  private turns = 0;
  private extraActions = 0;
  private readonly running = new Set<string>();
  private readonly models: Record<string, number> = {};
  private visionCalls = 0;
  private escalations = 0;
  private extraCostUsd = 0;
  private cumulativeSessionCost: number | undefined;

  constructor(
    private readonly pricing?: Pricing,
    private readonly costBaselineUsd = 0,
  ) {}

  /** Count one tool call (= one step). A call that starts while none is running begins a new turn. */
  toolCall(id?: string, model?: string): number {
    if (model) this.models[model] = (this.models[model] ?? 0) + 1;
    if (this.running.size === 0) this.turns += 1;
    if (id !== undefined) this.running.add(id);
    this.toolCalls += 1;
    this.steps += 1;
    return this.steps;
  }

  /** A tool call finished, so the next one starts a new turn. */
  toolDone(id: string): void {
    this.running.delete(id);
  }

  /** One vision helper call, with the dollars it cost when the helper's agent reported them. Returns the USD added. */
  visionCall(costUsd = 0): number {
    this.visionCalls += 1;
    this.extraCostUsd += Math.max(0, costUsd);
    return this.advance();
  }

  escalated(): void {
    this.escalations += 1;
  }

  /** Actions a batch call ran beyond the call itself. */
  addActions(extra: number): void {
    this.extraActions += Math.max(0, extra);
  }

  agentText(chars: number): void {
    this.outputChars += chars;
  }

  /** Apply a `usage_update`. Returns the USD added to the task's cost by this update. */
  usageUpdate(update: UsageUpdateInput): number {
    const used = num(update.used);
    if (used !== undefined) this.contextInput += used;
    const cost = update.cost;
    if (cost && num(cost.amount) !== undefined && cost.currency.toUpperCase() === "USD") {
      this.cumulativeSessionCost = cost.amount;
      this.agentCostUsd = Math.max(0, cost.amount - this.costBaselineUsd);
    }
    return this.advance();
  }

  /** Read the latest prompt's token counts from _meta.usage or usage. */
  promptResponse(response: unknown): number {
    this.lastPrompt = undefined;
    if (!isRecord(response)) return 0;
    const meta = isRecord(response["_meta"]) ? response["_meta"] : {};
    const tokens = readTokens(meta["usage"]) ?? readTokens(response["usage"]);
    if (tokens) {
      this.lastPrompt = tokens;
      this.hasReportedTokens = true;
      this.reported = {
        input: this.reported.input + tokens.input,
        output: this.reported.output + tokens.output,
        cached: this.reported.cached + tokens.cached,
      };
    }
    return this.advance();
  }

  /** Tokens the agent reported for the latest prompt (input includes cached), if it reported any. */
  get lastPromptTokens(): TokenCounts | undefined {
    return this.lastPrompt;
  }

  /** Cumulative cost the agent reported for its session, for resume baselines. */
  get sessionCostUsd(): number | undefined {
    return this.cumulativeSessionCost;
  }

  /** True once any usage signal (tokens or cost) has been seen, so budgets can be enforced. */
  get hasSignal(): boolean {
    return this.hasReportedTokens || this.agentCostUsd !== undefined || this.contextInput > 0;
  }

  get usage(): Usage {
    const tokens = this.tokens();
    const { costUsd, costSource } = this.cost(tokens);
    const cached = Math.min(tokens.cached, tokens.input);
    return {
      ...EMPTY_USAGE,
      inputTokens: tokens.input - cached,
      outputTokens: tokens.output,
      cachedTokens: cached,
      totalTokens: tokens.input + tokens.output,
      costUsd,
      costSource,
      steps: this.steps,
      toolCalls: this.toolCalls,
      turns: this.turns,
      actions: this.toolCalls + this.extraActions,
      models: { ...this.models },
      visionCalls: this.visionCalls,
      escalations: this.escalations,
    };
  }

  private tokens(): TokenCounts {
    if (this.hasReportedTokens) return this.reported;
    return { input: this.contextInput, output: Math.round(this.outputChars / CHARS_PER_TOKEN), cached: 0 };
  }

  private cost(tokens: TokenCounts): Pick<Usage, "costUsd" | "costSource"> {
    if (this.agentCostUsd !== undefined) return { costUsd: this.agentCostUsd + this.extraCostUsd, costSource: "agent" };
    const pricing = this.pricing;
    if (!pricing || tokens.input + tokens.output === 0) return this.extraCostUsd > 0 ? { costUsd: this.extraCostUsd, costSource: "agent" } : { costUsd: 0, costSource: "unknown" };
    const cached = Math.min(tokens.cached, tokens.input);
    const cachedRate = pricing.cachedPerMTok ?? pricing.inputPerMTok;
    const usd = ((tokens.input - cached) * pricing.inputPerMTok + cached * cachedRate + tokens.output * pricing.outputPerMTok) / 1_000_000;
    return { costUsd: usd + this.extraCostUsd, costSource: "estimated" };
  }

  private advance(): number {
    const current = this.cost(this.tokens()).costUsd;
    const delta = Math.max(0, current - this.lastCostUsd);
    this.lastCostUsd = Math.max(current, this.lastCostUsd);
    return delta;
  }
}
