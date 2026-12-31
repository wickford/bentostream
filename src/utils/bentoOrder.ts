/**
 * Swaps the positions of two channels in the Bento multi-view order.
 * Returns the original array reference if either channel is missing or identical.
 */
export function swapStreams(
  channels: string[],
  fromChannel: string,
  toChannel: string
): string[] {
  if (fromChannel === toChannel) return channels;
  const fromIdx = channels.indexOf(fromChannel);
  const toIdx = channels.indexOf(toChannel);
  if (fromIdx === -1 || toIdx === -1) return channels;
  const next = [...channels];
  [next[fromIdx], next[toIdx]] = [next[toIdx], next[fromIdx]];
  return next;
}

/**
 * Shifts a channel one slot earlier (-1) or later (+1) in the Bento grid.
 * Returns the original array reference if the move would go out of bounds.
 */
export function moveStreamByOffset(
  channels: string[],
  channel: string,
  delta: -1 | 1
): string[] {
  const idx = channels.indexOf(channel);
  if (idx === -1) return channels;
  const targetIdx = idx + delta;
  if (targetIdx < 0 || targetIdx >= channels.length) return channels;
  const next = [...channels];
  [next[idx], next[targetIdx]] = [next[targetIdx], next[idx]];
  return next;
}
