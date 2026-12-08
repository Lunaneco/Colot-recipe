import { mixPigmentVectorRgb, type RGBColor } from "./colorScience";

// The unlit face of a mound uses the same masstone as the recipe chip.
// Cache by composition, not thickness: the same paint can form a tall peak
// and a low ribbon without changing its intrinsic colour.
const colours = new Map<string, RGBColor>();
const pureColours: RGBColor[] = [];
export function pasteColour(amounts: number[], mass: number) {
  // Pure material occupies most pixels of a freshly extruded strand.
  let pure = -1;
  for (let i = 0; i < amounts.length; i++) {
    if (amounts[i] === mass) { pure = i; break; }
  }
  if (pure >= 0) {
    const known = pureColours[pure];
    if (known) return known;
    return pureColours[pure] = mixPigmentVectorRgb(amounts);
  }
  const recipe = amounts.map(value => Math.round(2048 * Math.sqrt(value / mass)));
  const key = recipe.join(":");
  let colour = colours.get(key);
  if (!colour) {
    colour = mixPigmentVectorRgb(recipe.map(v => v * v));
    if (colours.size >= 8192) colours.clear();
    colours.set(key, colour);
  }
  return colour;
}

/** Light the surface from the same upper-left softbox as the recipe chip.
 * Input heights and pixel spacing are in palette units, independent of DPR.
 * Lateral gradients make the reflection follow the actual folded or smeared
 * paint, including the ribbon between neighbouring deposits. */
export function lightPaste(pixels: ImageData, heights: Float32Array, x0: number, x1: number,
  y0: number, y1: number, pixelWidth: number, pixelHeight: number) {
  const { width, height, data } = pixels;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const i = y * width + x;
    if (heights[i] <= 0) continue;
    const dx = (heights[x < width - 1 ? i + 1 : i] - heights[x ? i - 1 : i]) / (2 * pixelWidth);
    const dy = (heights[y < height - 1 ? i + width : i] - heights[y ? i - width : i]) / (2 * pixelHeight);
    const inv = 1 / Math.hypot(dx, dy, 1);
    const nx = -dx * inv, ny = -dy * inv, nz = inv;
    // A large rectangular window gives a long glint on a bead and an oval
    // glint on a mound. Its length is tilted like the chip's painted glint.
    const lx = nx + .27, ly = ny + .39;
    const u = lx * .96 - ly * .28, v = lx * .28 + ly * .96;
    const window = 8 * u * u + 46 * v * v;
    const alignment = Math.min(1, (nx * nx + ny * ny) / .0144);
    const glint = alignment * (.32 * Math.max(0, Math.min(1, (1 - window) * 6)) +
      .31 * Math.exp(-17 * u * u - 25 * v * v));

    const facing = -nx * .48 - ny * .66 + nz * .58;
    const diffuse = .73 + .27 * Math.min(1.12, Math.max(-.40, facing) / .58);
    const strength = Math.min(1, heights[i] / 2.5);
    const offset = i * 4;
    for (let c = 0; c < 3; c++) {
      const base = data[offset + c];
      const lit = base * diffuse;
      data[offset + c] = base + strength * (lit + (255 - lit) * glint - base);
    }
  }
}
