// Where the "No" button of a Yes/No question goes, given where "Yes" was
// placed. Positions and sizes are shares of the page, from its top left.

type Rect = { height: number; width: number; x: number; y: number };

// How far right of "Yes" the "No" button goes, as a share of the page width:
// about an inch on a Letter or A4 page, room for a word between them.
export const YES_NO_GAP = 0.16;

/**
 * Beside "Yes" when there is room to the right, else just below it, else
 * just above it, so the two buttons never cover each other.
 */
export function placeNoButton(yes: Rect): { x: number; y: number } {
  if (yes.x + YES_NO_GAP + yes.width <= 1) {
    return { x: yes.x + YES_NO_GAP, y: yes.y };
  }

  const step = yes.height * 1.6;

  if (yes.y + step + yes.height <= 1) {
    return { x: yes.x, y: yes.y + step };
  }

  return { x: yes.x, y: Math.max(0, yes.y - step) };
}
