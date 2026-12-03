export const SCOUT_MODEL = '@cf/meta/llama-4-scout-17b-16e-instruct'
export const GEMMA_MODEL = '@cf/google/gemma-4-26b-a4b-it'

// Neurons per million input and output tokens.
const TOKEN_RATES = {
  [SCOUT_MODEL]: [24_545, 77_273],
  [GEMMA_MODEL]: [9_091, 27_273],
}

function neuronCost(model, input, output) {
  const [inputRate, outputRate] = TOKEN_RATES[model]
  return (input * inputRate + output * outputRate) / 1_000_000
}

// What one model call is expected to cost, allowing for image tokens, the longest accepted note and
// photo descriptions.
export function estimateCall(model, stage, photoCount) {
  if (stage === 'vision') return neuronCost(model, 6144, 90)
  if (stage === 'rewrite') return neuronCost(model, 1024, 180)
  return neuronCost(model, 2048 + photoCount * 384, 1400)
}

// Held when a stage starts: the photo batch, one story call, or one rewrite.
export function stageEstimate(stage, model, photoCount) {
  const calls = stage === 'vision' ? photoCount : 1
  return Math.ceil(calls * estimateCall(model, stage, photoCount))
}

export function firstStageEstimate(kind, photoCount) {
  return kind === 'rewrite'
    ? stageEstimate('rewrite', SCOUT_MODEL, 0)
    : stageEstimate('vision', SCOUT_MODEL, photoCount)
}

// What must still fit in the site budget before a request is accepted: every stage that could run.
export function requestEstimate(kind, photoCount) {
  if (kind === 'rewrite') return Math.ceil(estimateCall(SCOUT_MODEL, 'rewrite', 0))
  return Math.ceil(
    photoCount * estimateCall(SCOUT_MODEL, 'vision', photoCount)
    + estimateCall(SCOUT_MODEL, 'story', photoCount)
    + estimateCall(GEMMA_MODEL, 'story', photoCount),
  )
}

// Cost of one attempted call. Usage that is missing, malformed or zero/zero is not trusted, so that
// call keeps its estimate.
export function callCost(model, stage, photoCount, usage) {
  const input = usage?.prompt_tokens
  const output = usage?.completion_tokens
  const usable = Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0
    && input + output > 0
  return usable ? neuronCost(model, input, output) : estimateCall(model, stage, photoCount)
}
