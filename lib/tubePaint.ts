import type { PaintSize, PaintStep, PigmentId } from "./types";

export type TubePoint = { x: number; y: number };

// A metered eighth keeps the material quantities exactly representable in
// saved recipes. The flow rate is measured in time, independent of input Hz.
const TICK_MS = 64;
const PORTION = 1 / 8;
export const isRecipeQuantity = (amount: number) => Number.isSafeInteger(amount * 8);

export function createTubeFlow(material: PigmentId, size: PaintSize, capacity: number, slots: number) {
  const steps: PaintStep[] = [];
  const start = new Date().toISOString();
  const prefix = typeof crypto.randomUUID === "function" ? crypto.randomUUID() : String(Math.random());
  let amount = 0;
  let last: TubePoint | undefined;
  let lastTime = 0;
  let outlet: TubePoint | undefined;
  let nextTick = 0;
  let canStretchTip = false;

  function deposit(from: TubePoint, to: TubePoint) {
    canStretchTip = false;
    if (amount + PORTION > capacity) return;
    const tail = steps.at(-1);
    if (tail?.tubeFrom && tail.x === to.x && tail.y === to.y &&
      tail.tubeFrom.x === to.x && tail.tubeFrom.y === to.y &&
      from.x === to.x && from.y === to.y) {
      steps[steps.length - 1] = { ...tail, amount: tail.amount! + PORTION };
    } else {
      if (steps.length >= slots) return;
      steps.push({ id: prefix + "-" + steps.length, material, size, ...to, tubeFrom: from,
        amount: PORTION, createdAt: start });
    }
    amount += PORTION;
    canStretchTip = true;
  }

  return {
    get amount() { return amount; },
    get steps() { return steps; },
    update(point: TubePoint | undefined, time: number, release = false) {
      if (!point) { last = undefined; return; }
      if (!last || !outlet) {
        deposit(point, point);
        outlet = point;
        nextTick = time + TICK_MS;
      } else {
        // A suspended tab must not empty its tube on the next frame.
        nextTick = Math.max(nextTick, time - 3 * TICK_MS);
        while (nextTick <= time) {
          const t = Math.max(0, Math.min(1, (nextTick - lastTime) / Math.max(1, time - lastTime)));
          const next = { x: last.x + (point.x - last.x) * t, y: last.y + (point.y - last.y) * t };
          deposit(outlet, next);
          outlet = next;
          nextTick += TICK_MS;
        }
      }
      // Pull the last metered portion out to the nozzle on lift-off. A tiny
      // final movement must not dispense an extra full portion of pigment.
      if (release && canStretchTip && outlet && (point.x !== outlet.x || point.y !== outlet.y)) {
        const tail = steps[steps.length - 1];
        if (tail.amount === PORTION) {
          steps[steps.length - 1] = { ...tail, ...point };
        } else if (steps.length < slots) {
          // Stationary ticks share one mound. Only its most recent portion
          // follows the nozzle, so the rest stays where it was squeezed.
          steps[steps.length - 1] = { ...tail, amount: tail.amount! - PORTION };
          steps.push({ ...tail, ...point, tubeFrom: outlet, amount: PORTION, id: prefix + "-" + steps.length });
        }
      }
      last = point;
      lastTime = time;
    },
  };
}

const nozzleRadius = { small: 21, medium: 31, large: 43 };
const kernels = new WeakMap<PaintStep, { key: string; sx: number; sy: number; vx: number; vy: number; length2: number; length: number; radius: number; density: number }>();

/** One outlet profile swept along a segment. Averaging the profile along
 * the path keeps its area integral (πr²/2) independent of segment length. */
export function tubeKernel(step: PaintStep, width: number, height: number, spread: number) {
  const key = width + ":" + height + ":" + spread;
  const cached = kernels.get(step);
  if (cached?.key === key) return cached;
  const from = step.tubeFrom!;
  const vx = (step.x - from.x) * width, vy = (step.y - from.y) * height;
  const length2 = vx * vx + vy * vy;
  const length = Math.sqrt(length2);
  const opening = nozzleRadius[step.size];
  const radius = opening * Math.cbrt((step.amount ?? PORTION) / .25) * spread /
    Math.min(1.65, Math.sqrt(1 + length / (3 * opening)));
  const density = (Math.PI * 76 ** 2 / 2.55) / (Math.PI * radius ** 2 / 2);
  const kernel = { key, sx: from.x * width, sy: from.y * height, vx, vy, length2, length, radius, density };
  kernels.set(step, kernel);
  return kernel;
}


/** Integrate a circular nozzle over its path. Two consecutive segments
 * meet as one ribbon, instead of overlapping their end caps as two beads. */
export function tubeContribution(k: ReturnType<typeof tubeKernel>, x: number, y: number) {
  const px = x - k.sx, py = y - k.sy;
  const r2 = k.radius * k.radius;
  if (k.length < 1e-5) return k.density * Math.max(0, 1 - (px * px + py * py) / r2);
  const along = (px * k.vx + py * k.vy) / k.length;
  const across = (py * k.vx - px * k.vy) / k.length;
  const profile = 1 - across * across / r2;
  if (profile <= 0) return 0;
  const reach = k.radius * Math.sqrt(profile);
  const lo = Math.max(-along, -reach), hi = Math.min(k.length - along, reach);
  if (hi <= lo) return 0;
  return k.density * (hi - lo) / k.length * (profile - (lo * lo + lo * hi + hi * hi) / (3 * r2));
}
