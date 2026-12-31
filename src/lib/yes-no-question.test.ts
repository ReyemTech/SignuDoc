import assert from "node:assert/strict";
import test from "node:test";

import { placeNoButton, YES_NO_GAP } from "./yes-no-question.ts";

const size = { height: 0.023, width: 0.03 };

function overlaps(
  a: { x: number; y: number },
  b: { x: number; y: number },
): boolean {
  return (
    a.x < b.x + size.width &&
    b.x < a.x + size.width &&
    a.y < b.y + size.height &&
    b.y < a.y + size.height
  );
}

test("No goes beside Yes when there is room to the right", () => {
  const yes = { ...size, x: 0.2, y: 0.3 };

  assert.deepEqual(placeNoButton(yes), { x: 0.2 + YES_NO_GAP, y: 0.3 });
});

test("No goes below Yes near the right edge", () => {
  const yes = { ...size, x: 0.95, y: 0.3 };
  const no = placeNoButton(yes);

  assert.equal(no.x, 0.95);
  assert.ok(no.y > yes.y);
  assert.ok(no.y + size.height <= 1);
  assert.equal(overlaps(yes, no), false);
});

test("No goes above Yes in the bottom-right corner, never on top of it", () => {
  const yes = { ...size, x: 0.97, y: 0.977 };
  const no = placeNoButton(yes);

  assert.equal(no.x, 0.97);
  assert.ok(no.y < yes.y);
  assert.ok(no.y >= 0);
  assert.equal(overlaps(yes, no), false);
});
