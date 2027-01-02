// Estimate the undrawn prefix in negative scroll coordinates. A fixed block
// height keeps a long rendered reply from stretching every earlier gap.
const blockHeight = 100

function weight(distance: number) {
  // The fixed hit areas already compress the differences. Keep ordinary
  // gaps distinct and limit the influence of a single very long answer.
  return Math.max(0, distance) ** 0.8
}

// Only the space left after CSS sizes the buttons is shared between gaps.
export function railWeights(messages: readonly { index: number }[], rows: readonly { top: number }[], hidden: number, height: number): number[] {
  const weights: number[] = []
  let previous = -hidden * blockHeight
  for (let i = 0; i < messages.length; i++) {
    const top = rows[i]!.top
    const position = Number.isFinite(top) ? top : (messages[i]!.index - hidden) * blockHeight
    weights.push(weight(position - previous))
    previous = position
  }
  weights.push(weight(height - previous))
  // At most four typical gaps for an outlier. Exclude it from the mean.
  if (weights.length > 2) {
    let largest = 0, second = 0, total = 0
    for (let i = 0; i < weights.length; i++) {
      total += weights[i]!
      if (weights[i]! > weights[largest]!) {
        second = weights[largest]!
        largest = i
      } else if (i) second = Math.max(second, weights[i]!)
    }
    const rest = total - weights[largest]!
    if (rest > 0) weights[largest] = Math.min(weights[largest]!, Math.max(second, 4 * rest / (weights.length - 1)))
  }
  return weights
}
