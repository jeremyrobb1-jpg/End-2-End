/**
 * A skill's description is written for an assistant deciding when to use it, so it can run long.
 * Lists show people the short version: at most two sentences, and never more than about 180 characters.
 */
export function brief(description: string, limit = 180): string {
  const text = description.replace(/\s+/g, ' ').trim();
  // A sentence ends at a full stop, question mark or exclamation mark that is followed by a space. "(.pptx)" is not an ending.
  const sentences = text.split(/(?<=[.!?])\s+/);
  let out = sentences[0] ?? '';
  const second = sentences[1];
  if (second && out.length + 1 + second.length <= limit) out = `${out} ${second}`;
  if (out.length <= limit) return out;
  const cut = out.slice(0, limit);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), 60)).replace(/[,;:]$/, '')}…`;
}
