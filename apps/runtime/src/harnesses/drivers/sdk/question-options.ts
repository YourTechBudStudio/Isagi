/**
 * Agents mark a recommended question option in its label ("Python (recommended)", "(Recommended) English"). The
 * marker becomes the option's `recommended` flag and leaves its label, so a client that tags recommended options does
 * not show the recommendation twice. Only the label shown changes: an option's `id` stays the agent's own text, which
 * is what the answer sent back must name.
 */
const marker = /[([]\s*recommended\s*[)\]]/i;
const leading = /^\s*[([]\s*recommended\s*[)\]]\s*[-–—:]?\s*/i;
const trailing = /\s*[-–—:]?\s*[([]\s*recommended\s*[)\]]\s*$/i;
const inner = /\s*[([]\s*recommended\s*[)\]]\s*/gi;

/** A question option's label without its recommendation marker, and whether it carried one. */
export function recommendedOptionLabel(label: string): {
  readonly label: string;
  readonly recommended: boolean;
} {
  if (!marker.test(label)) return { label, recommended: false };
  const stripped = label.replace(leading, '').replace(trailing, '').replace(inner, ' ').trim();
  return { label: stripped === '' ? label : stripped, recommended: true };
}
