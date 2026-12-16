import { useRef, useState, type ComponentPropsWithoutRef, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import type { MixerRecipe } from "../lib/types";

type RecipeSwatchButtonProps = Omit<ComponentPropsWithoutRef<"button">, "color"> & {
  color: MixerRecipe;
  onPlace: (color: MixerRecipe, clientX: number, clientY: number) => void;
};

export function RecipeSwatchButton({ color, onPlace, onClick, ...props }: RecipeSwatchButtonProps) {
  const start = useRef<{ id: number; x: number; y: number; color: MixerRecipe } | null>(null);
  const dragged = useRef(false);
  const [ghost, setGhost] = useState<{ x: number; y: number; hex: string }>();

  function cancel() {
    start.current = null;
    setGhost(undefined);
  }

  return (
    <>
      <button
        {...props}
        type="button"
        onPointerDown={(event) => {
          if (!event.isPrimary || event.button !== 0 || props.disabled) return;
          dragged.current = false;
          start.current = { id: event.pointerId, x: event.clientX, y: event.clientY, color };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const source = start.current;
          if (!source || source.id !== event.pointerId) return;
          if (!dragged.current && Math.hypot(event.clientX - source.x, event.clientY - source.y) < 6) return;
          dragged.current = true;
          setGhost({ x: event.clientX, y: event.clientY, hex: source.color.mixed.hex });
        }}
        onPointerUp={(event) => {
          const source = start.current;
          if (!source || source.id !== event.pointerId) return;
          cancel();
          if (dragged.current) onPlace(source.color, event.clientX, event.clientY);
        }}
        onLostPointerCapture={(event) => {
          if (start.current?.id === event.pointerId) cancel();
        }}
        onPointerCancel={(event) => {
          if (start.current?.id === event.pointerId) cancel();
        }}
        onContextMenu={(event) => event.preventDefault()}
        onClick={(event) => {
          // Pointer capture sends a click to the source even when dropped outside.
          if (!dragged.current || event.detail === 0) onClick?.(event);
        }}
      />
      {ghost && createPortal(
        <span
          className="palette-in-hand"
          aria-hidden="true"
          style={{ left: ghost.x, top: ghost.y }}
          data-squeezing="true"
        >
          <span className="paint-swatch pigment-palette" style={{ "--paint-color": ghost.hex } as CSSProperties} />
        </span>,
        document.body,
      )}
    </>
  );
}
