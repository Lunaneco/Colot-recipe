import { useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { createTubeFlow } from "../lib/tubePaint";
import { MAX_RECIPE_UNITS_PER_MATERIAL, MAX_STEPS_PER_COLOR, MAX_TOTAL_RECIPE_UNITS } from "../lib/savedColorSchema";
import { MATERIAL_COLORS, type PaintSize, type PaintStep, type PigmentId, type RecipeUnits } from "../lib/types";

function TubeBody() {
  return <><i className="tube-foil" /><i className="tube-crimp" /><i className="tube-nozzle" /></>;
}

type TubeControls = {
  size: PaintSize;
  recipe: RecipeUnits;
  steps: PaintStep[];
  surface: React.RefObject<HTMLCanvasElement | null>;
  activeMaterial?: string;
  onGrab: (material: PigmentId) => boolean;
  onPreview: (material: PigmentId, steps: PaintStep[], amount: number) => void;
  onRelease: (steps: PaintStep[], commit: boolean) => void;
};

export function usePaintTube({ size, recipe, steps, surface, activeMaterial, onGrab, onPreview, onRelease }: TubeControls) {
  const [held, setHeld] = useState(false);
  const ghost = useRef<HTMLSpanElement>(null);
  const drag = useRef<{
    id: number; x: number; y: number; startX: number; startY: number; touch: boolean;
    lifted: boolean; frame: number; flow: ReturnType<typeof createTubeFlow>;
    size: PaintSize; steps: PaintStep[]; material: PigmentId;
  } | null>(null);

  function end(commit: boolean) {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    cancelAnimationFrame(d.frame);
    setHeld(false);
    if (d.lifted) onRelease(d.flow.steps, commit);
  }

  useEffect(() => {
    // A keyboard edit or tool change invalidates this uncommitted preview.
    const d = drag.current;
    if (d?.lifted && (activeMaterial !== d.material || d.steps !== steps || d.size !== size)) end(false);
  });
  useEffect(() => () => {
    if (drag.current) cancelAnimationFrame(drag.current.frame);
  }, []);

  function advance(time: number, release = false) {
    const d = drag.current;
    const canvas = surface.current;
    if (!d || !canvas) return;
    const x = d.x, y = d.y - (d.touch ? 24 : 0);
    const element = ghost.current;
    if (element) element.style.transform = `translate3d(${x}px,${y}px,0)`;
    const rect = canvas.getBoundingClientRect();
    const hit = document.elementFromPoint(x, y);
    const overCanvas = x >= rect.left && y >= rect.top && x < rect.right && y < rect.bottom &&
      canvas.parentElement?.contains(hit) && !hit?.closest("button");
    const before = d.flow.amount;
    d.flow.update(overCanvas ? { x: (x - rect.left) / rect.width, y: (y - rect.top) / rect.height } : undefined, time, release);
    if (element) element.dataset.squeezing = String(Boolean(overCanvas));
    if (d.flow.amount !== before) onPreview(d.material, d.flow.steps, d.flow.amount);
  }

  function frame(time: number) {
    if (!drag.current?.lifted) return;
    advance(time);
    drag.current.frame = requestAnimationFrame(frame);
  }

  function grip(material: PigmentId): React.HTMLAttributes<HTMLButtonElement> {
    return {
      onPointerDown(event) {
        if (!event.isPrimary || event.button !== 0 || drag.current) return;
        const total = Object.values(recipe).reduce((a,b) => a + b, 0);
        drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY,
          startX: event.clientX, startY: event.clientY, touch: event.pointerType === "touch",
          lifted: false, frame: 0, size, steps, material,
          flow: createTubeFlow(material, size, Math.min(MAX_RECIPE_UNITS_PER_MATERIAL - recipe[material],
            MAX_TOTAL_RECIPE_UNITS - total), MAX_STEPS_PER_COLOR - steps.length) };
        event.currentTarget.setPointerCapture(event.pointerId);
      },
      onPointerMove(event) {
        const d = drag.current;
        if (!d || event.pointerId !== d.id) return;
        d.x = event.clientX; d.y = event.clientY;
        if (d.lifted || Math.hypot(d.x - d.startX, d.y - d.startY) < 5) return;
        if (!onGrab(material)) { end(false); return; }
        d.lifted = true;
        setHeld(true);
        d.frame = requestAnimationFrame(frame);
      },
      onPointerUp(event) {
        const d = drag.current;
        if (!d || d.id !== event.pointerId) return;
        if (d.lifted) {
          d.x = event.clientX; d.y = event.clientY;
          advance(performance.now(), true);
        }
        end(true);
      },
      onLostPointerCapture(event) { if (drag.current?.id === event.pointerId) end(false); },
      onPointerCancel(event) { if (drag.current?.id === event.pointerId) end(false); },
      onContextMenu(event) { event.preventDefault(); },
    };
  }
  return { grip, held, ghost };
}

export function PaintTube({ material }: { material: PigmentId }) {
  return <span className="tube-grip" style={{"--tube-ink": MATERIAL_COLORS[material]} as CSSProperties}>
    <span className="tube-body tube-body--dock"><TubeBody /></span>
  </span>;
}

export function HeldTube({ material, outletRef }: { material: PigmentId; outletRef: React.RefObject<HTMLSpanElement | null> }) {
  return createPortal(<span ref={outletRef} aria-hidden="true" className="tube-in-hand"
    style={{"--tube-ink": MATERIAL_COLORS[material]} as CSSProperties}>
    <span className="tube-body"><TubeBody /></span>
  </span>, document.body);
}
