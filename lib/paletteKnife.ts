import { MATERIAL_IDS } from "./types";

const channels = MATERIAL_IDS.length;
const waterChannel = MATERIAL_IDS.indexOf("water");
const bladeLength = 54; // semi-axes in palette pixels
const bladeWidth = 21;
const adheredFilm = .025;
const dryPush = .48;
const wetPush = .78;

type Grid = { columns: number; rows: number; dx: number; dy: number; amounts: Float64Array };
type Position = { x: number; y: number };

/** Let the steep side of a ridge settle into the neighbouring cell.
 * A shallow slope supports itself; water lowers that threshold. */
function settleEdge(grid: Grid, a: number, b: number, spacing: number, pressure: number) {
  const { amounts } = grid;
  let left = 0, right = 0;
  for (let p = 0; p < channels; p++) {
    left += amounts[a + p];
    right += amounts[b + p];
  }
  const high = left >= right ? a : b;
  const low = high === a ? b : a;
  const height = Math.max(left, right);
  if (!height) return;
  const water = amounts[high + waterChannel] / height;
  const excess = Math.abs(left - right) - spacing * (.06 - .04 * water);
  if (excess <= 0) return;
  const fraction = pressure * excess / height;
  for (let p = 0; p < channels; p++) {
    const flow = amounts[high + p] * fraction;
    amounts[high + p] -= flow;
    amounts[low + p] += flow;
  }
}

/** Push a mound along the blade, leaving an adhered film. Material is moved
 * between grid cells, so a stroke cannot add paint or carry it into the air. */
export function pushPaletteKnife(grid: Grid, path: readonly Position[]) {
  const { columns, rows, dx, dy, amounts } = grid;
  const mixture = new Float64Array(channels);
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const vx = b.x - a.x, vy = b.y - a.y;
    const length = Math.hypot(vx, vy);
    if (length === 0) continue;
    const ux = vx / length, uy = vy / length;
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    const rx = Math.hypot(bladeLength * ux, bladeWidth * uy);
    const ry = Math.hypot(bladeLength * uy, bladeWidth * ux);
    const x0 = Math.max(0, Math.floor((cx - rx) / dx));
    const x1 = Math.min(columns - 1, Math.floor((cx + rx) / dx));
    const y0 = Math.max(0, Math.floor((cy - ry) / dy));
    const y1 = Math.min(rows - 1, Math.floor((cy + ry) / dy));
    if (x0 > x1 || y0 > y1) continue;

    // Traverse from the leading edge so freshly pushed paint is visited
    // only on the next substep. All channels travel together.
    const sx = vx >= 0 ? 1 : -1, sy = vy >= 0 ? 1 : -1;
    const contacts = [];
    let total = 0;
    mixture.fill(0);
    for (let y = sy > 0 ? y1 : y0; y >= y0 && y <= y1; y -= sy) {
      for (let x = sx > 0 ? x1 : x0; x >= x0 && x <= x1; x -= sx) {
        const px = (x + .5) * dx - cx, py = (y + .5) * dy - cy;
        const r2 = ((px * ux + py * uy) / bladeLength) ** 2 +
          ((py * ux - px * uy) / bladeWidth) ** 2;
        if (r2 >= 1) continue;
        const offset = (y * columns + x) * channels;
        let height = 0;
        for (let p = 0; p < channels; p++) height += amounts[offset + p];
        if (!height) continue;
        const water = amounts[offset + waterChannel] / height;
        const contact = 1 - r2 * r2;
        const moving = Math.max(0, 1 - adheredFilm * (1 - water) / height);
        const push = contact * moving * (dryPush + (wetPush - dryPush) * water);
        const tx = Math.min(1, Math.abs(vx) * push / dx);
        const ty = Math.min(1, Math.abs(vy) * push / dy);
        const nx = Math.max(0, Math.min(columns - 1, x + sx));
        const ny = Math.max(0, Math.min(rows - 1, y + sy));
        const across = (y * columns + nx) * channels;
        const along = (ny * columns + x) * channels;
        const diagonal = (ny * columns + nx) * channels;
        for (let p = 0; p < channels; p++) {
          const q = amounts[offset + p];
          amounts[offset + p] = q * (1 - tx) * (1 - ty);
          amounts[across + p] += q * tx * (1 - ty);
          amounts[along + p] += q * (1 - tx) * ty;
          amounts[diagonal + p] += q * tx * ty;
        }
        contacts.push({ offset, contact });
      }
    }
    // Relax each pair once, confined to the blade contact area.
    const pressure = .16 * (1 - Math.exp(-length / Math.min(dx, dy)));
    for (const { offset, contact } of contacts) {
      const cell = offset / channels;
      if (cell % columns < columns - 1) settleEdge(grid, offset, offset + channels, dx, pressure * contact);
      if (cell < (rows - 1) * columns) settleEdge(grid, offset, offset + columns * channels, dy, pressure * contact);
    }
    // Exchange composition under the blade without flattening the ridge.
    // Use the same weights for withdrawal and return to conserve each colour.
    for (const { offset, contact } of contacts) {
      for (let p = 0; p < channels; p++) {
        const q = amounts[offset + p] * contact;
        mixture[p] += q;
        total += q;
      }
    }
    if (!total) continue;
    const exchange = 1 - Math.exp(-length / bladeLength * .65);
    for (const { offset, contact } of contacts) {
      let height = 0;
      for (let p = 0; p < channels; p++) height += amounts[offset + p];
      for (let p = 0; p < channels; p++) {
        amounts[offset + p] += (height * mixture[p] / total - amounts[offset + p]) * contact * exchange;
      }
    }
  }
}
