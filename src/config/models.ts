/**
 * Models too large and expensive to be a default or an escalation target. penny-cua runs on small,
 * cheap models (DeepSeek V4.1 Flash drives, GLM-5.3 Flash looks and takes over when stuck), so
 * the helper and escalation models are refused when they name one of these. Haiku and Luna are
 * allowed only when configured on purpose (Haiku needs Command Code's GOAT plan).
 */
const LARGE = /(sonnet|opus|fable|astra|(^|[-/])sol($|[-.])|gpt-5\.5|-pro($|[-.])|-max($|[-.])|glm-5\.[123]($|-fast)|kimi-k3|qwen4|mimo-v2\.6-pro|minimax-m3($|\.))/i;

export function isLargeModel(model: string): boolean {
  return LARGE.test(model);
}
