import type { CSSProperties } from "react";
import { MATERIAL_COLORS, type SavedColor } from "../lib/types";

const primarySamples = [MATERIAL_COLORS.red, MATERIAL_COLORS.blue, MATERIAL_COLORS.yellow]
  .map((hex) => ({ hex, opacity: 1, captured: false }));

export function PaletteSamples({ colors }: { colors: SavedColor[] }) {
  const samples = colors.length
    ? colors.slice(0, 3).map((color) => ({
        hex: color.mixed.hex,
        opacity: color.capturedAppearance ? color.mixed.opacity : Math.max(0.48, color.mixed.opacity),
        captured: Boolean(color.capturedAppearance),
      }))
    : primarySamples;

  return (
    <span className="palette-samples" aria-hidden="true">
      {samples.map((sample, index) => (
        <i
          key={index}
          className={`paint-swatch ${sample.captured ? "is-captured" : ""}`}
          style={{ "--paint-color": sample.hex, opacity: sample.opacity } as CSSProperties}
        />
      ))}
    </span>
  );
}
