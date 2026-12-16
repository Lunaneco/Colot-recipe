"use client";

import {
  Check,
  Droplet,
  Eraser,
  HelpCircle,
  Pipette,
  Paintbrush,
  Redo2,
  Sparkles,
  Trash2,
  Undo2,
} from "lucide-react";
import type {
  CanvasTexture,
  PlaneGeometry,
  ShaderMaterial,
  WebGLRenderer,
} from "three";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  ExactPaint,
  MaterialId,
  MixedColorSnapshot,
  MixGesture,
  MixerRecipe,
  MixerTool,
  PaintSize,
  PaintStep,
  PaintShape,
  RecipeUnits,
  SavedColor,
} from "../lib/types";
import {
  MATERIAL_COLORS,
  MATERIAL_IDS,
  MATERIAL_LABELS,
  MATERIAL_REGISTRY,
  PIGMENT_IDS,
} from "../lib/types";
import {
  createSpatialMaterialSampler,
  paintDabSupportRadii,
  MAX_WATER_SPREAD,
  sampleSpatialPaint,
  scaleOpticalStack,
  type SpatialPaintSample,
} from "../lib/spatialMix";
import {
  appendStrokeSamples,
  beginStrokeSampling,
  finishStrokeSampling,
  MAX_MIXER_STROKE_POINTS,
  type StrokePoint,
  type StrokeSamplerState,
} from "../lib/strokeSampling";
import { mixPaintProportions, mixPaintProportionsFromRgb, hexToRgb } from "../lib/colorScience";
import { sharedPaintFilmCache, MIXING_PAPER_LINEAR, paletteFilmRgba, displayedPaletteRgb } from "../lib/paintFilm";
import { renderOpticalStackRgb } from "../lib/opticalStack";
import {
  primaryMaterialForRecipe,
} from "../lib/paintSteps";
import { PigmentPalette, HeldPalette, usePaintTube } from "./PaintTube";
import { pasteColour, lightPaste } from "../lib/paletteSurface";
import { RecipeInspector } from "./RecipeInspector";
import { RecipeSwatchButton } from "./RecipeSwatchButton";
import { SAVED_COLOR_DRAG_TYPE } from "./SavedPalette";

type MixerState = {
  recipe: RecipeUnits;
  steps: PaintStep[];
  mixGestures: MixGesture[];
  reopenedPaint?: ExactPaint;
  capturedBodyHex?: string;
  reopenedSample?: {x: number; y: number};
};

type MixingStudioProps = {
  state: MixerState;
  mixed: MixedColorSnapshot;
  selectedMaterial: MixerTool;
  size: PaintSize;
  detailed: boolean;
  canUndo: boolean;
  canRedo: boolean;
  announcement: string;
  recipeColors: SavedColor[];
  selectedRecipeColor?: MixerRecipe;
  onSelectMaterial: (material: MixerTool) => void;
  onSelectRecipeColor: (color: MixerRecipe) => void;
  onDropSavedColor: (id: string, x: number, y: number) => void;
  onSizeChange: (size: PaintSize) => void;
  onAdd: (
    material: MaterialId,
    size: PaintSize,
    x: number,
    y: number,
    placement?: PaintPlacement,
  ) => void;
  onStretchMaterial: (
    material: MaterialId,
    size: PaintSize,
    points: Array<{ x: number; y: number }>,
    originDeposit: number,
    waveSeed: number,
  ) => boolean;
  onAddRecipe: (
    color: MixerRecipe,
    size: PaintSize,
    x: number,
    y: number,
    placement?: PaintPlacement,
  ) => void;
  onStretchRecipe: (
    color: MixerRecipe,
    size: PaintSize,
    points: Array<{ x: number; y: number }>,
    originDeposit: number,
    waveSeed: number,
  ) => boolean;
  onErase: (x: number, y: number) => void;
  onMix: (gesture: Omit<MixGesture, "id" | "createdAt">) => void;
  onTubePaint: (steps: PaintStep[]) => void;
  onMixAll: () => void;
  onClear: () => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleDetailed: () => void;
  onHelp: () => void;
  onRegisterColor: (sample?: SpatialPaintSample) => void;
};

const CANVAS_WIDTH = 1100;
const DEFAULT_CANVAS_HEIGHT = 760;
const HOLD_THRESHOLD_MS = 320;
const HOLD_UNIT_INTERVAL_MS = 260;
const HOLD_MAX_DEPOSIT = 8;
const STRETCH_SPACING_FACTOR = 0.62;

type PaintPlacement = {
  deposit?: number;
  shape?: PaintShape;
  waveSeed?: number;
};

type HoldPreview = {
  x: number;
  y: number;
  deposit: number;
  color: string;
  seed: number;
  role: "pigment" | "water";
};

type ActivePointerSelection = {
  material: MixerTool;
  recipeColor?: MixerRecipe;
  size: PaintSize;
  previewColor?: string;
  water: boolean;
  eraser: boolean;
};

type LiveCanvasRequest = {
  selection: ActivePointerSelection;
  path: Array<{ x: number; y: number }>;
  originDeposit: number;
  waveSeed: number;
};

type PointerSample = Pick<
  PointerEvent,
  "clientX" | "clientY" | "pressure" | "pointerType" | "timeStamp"
>;

function collectPointerSamples(event: PointerEvent): PointerSample[] {
  if (typeof event.getCoalescedEvents === "function") {
    try {
      const samples = event.getCoalescedEvents();
      return samples.length > 0 ? samples : [event];
    } catch {
      // Older WebViews can expose this method without implementing it.
    }
  }
  return [event];
}

const sizeRadius: Record<PaintSize, number> = {
  small: 48,
  medium: 76,
  large: 108,
};

function holdDepositForDuration(durationMs: number) {
  if (durationMs < HOLD_THRESHOLD_MS) return 1;
  return Math.min(
    HOLD_MAX_DEPOSIT,
    2 +
      Math.floor(
        Math.max(0, durationMs - HOLD_THRESHOLD_MS) /
          HOLD_UNIT_INTERVAL_MS,
      ),
  );
}

function holdWaveAmplitude(deposit: number) {
  if (deposit <= 1) return 0;
  return Math.min(0.085, 0.028 + Math.max(0, deposit - 2) * 0.008);
}

function holdSpread(deposit: number) {
  if (deposit <= 1) return 1;
  return Math.min(1.3, 1.16 + Math.max(0, deposit - 2) * 0.024);
}

function holdClipPath(seed: number, deposit: number) {
  if (deposit <= 1) return "circle(50% at 50% 50%)";
  const amplitude = holdWaveAmplitude(deposit);
  const phase = seed * Math.PI * 2;
  const support = 1 + amplitude;
  const points = Array.from({ length: 36 }, (_, index) => {
    const angle = (index / 36) * Math.PI * 2;
    const wave =
      1 +
      amplitude *
        (0.68 * Math.sin(angle * 6 + phase) +
          0.32 * Math.sin(angle * 11 - phase * 0.73));
    const radius = (50 / support) * wave;
    return `${50 + Math.cos(angle) * radius}% ${50 + Math.sin(angle) * radius}%`;
  });
  return `polygon(${points.join(",")})`;
}

type MaterialButton = {
  id: MixerTool;
  label: string;
  shortcut: string;
};

const pigmentAndWaterButtons: MaterialButton[] = MATERIAL_IDS.map((id) => ({
  id,
  label: MATERIAL_REGISTRY[id].label,
  shortcut: MATERIAL_REGISTRY[id].shortcut,
}));

const toolButtons: MaterialButton[] = [
  { id: "brush", label: "ブラシ", shortcut: "H" },
  { id: "eraser", label: "消す", shortcut: "E" },
  { id: "picker", label: "スポイト", shortcut: "I" },
];

const materialHeading: Partial<Record<MixerTool, string>> = {
  brush: "ブラシで絵の具を混ぜる",
  picker: "色を調べたい場所を選ぶ",
  eraser: "消したい絵の具を選ぶ",
  water: "水を置いて絵の具を薄める",
};

const isMaterialTool = (tool: MixerTool): tool is MaterialId =>
  (MATERIAL_IDS as readonly MixerTool[]).includes(tool);

function recipePreviewForSelection(
  baseRecipe: RecipeUnits,
  selection: ActivePointerSelection,
  batchCount: number,
): RecipeUnits | undefined {
  if (!selection.recipeColor && !isMaterialTool(selection.material)) return undefined;
  const safeBatchCount = Math.max(1, Math.trunc(batchCount));
  return Object.fromEntries(
    MATERIAL_IDS.map((material) => {
      const perBatch = selection.recipeColor
        ? selection.recipeColor.recipe[material]
        : selection.material === material
          ? 1
          : 0;
      return [material, baseRecipe[material] + perBatch * safeBatchCount];
    }),
  ) as RecipeUnits;
}

function brushGesture(path: Array<{ x: number; y: number }>, height: number, duration: number, size: PaintSize) {
  let distance = 0;
  for (let i = 1; i < path.length; i++) {
    distance += Math.hypot((path[i].x - path[i - 1].x) * CANVAS_WIDTH,
      (path[i].y - path[i - 1].y) * height);
  }
  return { kind: "brush" as const, size, path, points: path.length, distance, speed: distance / Math.max(1, duration) };
}

function liveStepsForSelection(
  selection: ActivePointerSelection,
  path: ReadonlyArray<{ x: number; y: number }>,
  originDeposit: number,
  waveSeed: number,
): PaintStep[] {
  if (
    path.length === 0 ||
    selection.eraser ||
    selection.material === "picker"
  ) {
    return [];
  }
  const material = selection.recipeColor
    ? primaryMaterialForRecipe(selection.recipeColor.recipe)
    : isMaterialTool(selection.material)
      ? selection.material
      : undefined;
  if (!material) return [];

  const safeOriginDeposit = Math.min(
    HOLD_MAX_DEPOSIT,
    Math.max(1, Math.trunc(originDeposit)),
  );
  const safeWaveSeed = Number.isFinite(waveSeed)
    ? Math.min(1, Math.max(0, waveSeed))
    : 0;
  const recipe = selection.recipeColor?.recipe;
  const createdAt = "1970-01-01T00:00:00.000Z";
  const makeRecipe = () => (recipe ? { ...recipe } : undefined);

  return [
    {
      id: "live-preview-origin",
      material,
      recipe: makeRecipe(),
      deposit: safeOriginDeposit,
      shape: safeOriginDeposit > 1 ? "hold" : "tap",
      waveSeed: safeWaveSeed,
      size: selection.size,
      x: path[0].x,
      y: path[0].y,
      createdAt,
    },
    ...path.slice(1).map((point, index) => ({
      id: `live-preview-stroke-${index}`,
      material,
      recipe: makeRecipe(),
      shape: "stroke" as const,
      waveSeed:
        (safeWaveSeed + (index + 1) * 0.618_033_988_75) % 1,
      size: selection.size,
      x: point.x,
      y: point.y,
      createdAt,
    })),
  ];
}

function hashNoise(seed: number) {
  const value = Math.sin(seed * 12.9898) * 43758.5453;
  return value - Math.floor(value);
}

function hexToRgba(hex: string, alpha: number) {
  const value = hex.replace("#", "");
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

type SpatialFieldBuffer = {
  canvas: HTMLCanvasElement;
  context: CanvasRenderingContext2D;
  pixels: ImageData;
  heights: Float32Array;
  width: number;
  height: number;
};

const spatialFieldBuffers = new WeakMap<
  CanvasRenderingContext2D,
  SpatialFieldBuffer
>();

function drawSpatialMixField(
  context: CanvasRenderingContext2D,
  state: MixerState,
  canvasHeight: number,
) {
  if (state.steps.length === 0 && state.mixGestures.length === 0) return;
  // Evaluate physical film at source pixels. Upscaling RGB from a small field
  // averages neighbouring thin films instead of their material, changing a
  // sampled edge colour on re-expansion. Only the painted bounds need work.
  const fieldWidth = context.canvas.width;
  const fieldHeight = context.canvas.height;
  let minX = CANVAS_WIDTH, minY = canvasHeight, maxX = 0, maxY = 0;
  const include = (x: number, y: number, rx: number, ry = rx) => {
    minX = Math.min(minX, x - rx); minY = Math.min(minY, y - ry);
    maxX = Math.max(maxX, x + rx); maxY = Math.max(maxY, y + ry);
  };
  for (const step of state.steps) {
    const viewport = { width: CANVAS_WIDTH, height: canvasHeight };
    const pigment = paintDabSupportRadii(step, viewport, MAX_WATER_SPREAD);
    const water = paintDabSupportRadii(step, viewport, 1, "water");
    include(step.x * CANVAS_WIDTH, step.y * canvasHeight,
      Math.max(pigment.x, water.x) * CANVAS_WIDTH,
      Math.max(pigment.y, water.y) * canvasHeight);
  }
  for (const gesture of state.mixGestures) {
    if (gesture.kind === "all") include(CANVAS_WIDTH * .5, canvasHeight * .51, 235, 137);
    else for (const point of gesture.path ?? []) include(point.x * CANVAS_WIDTH, point.y * canvasHeight, 100);
  }
  const x0 = Math.max(0, Math.floor(minX / CANVAS_WIDTH * fieldWidth));
  const x1 = Math.min(fieldWidth - 1, Math.ceil(maxX / CANVAS_WIDTH * fieldWidth));
  const y0 = Math.max(0, Math.floor(minY / canvasHeight * fieldHeight));
  const y1 = Math.min(fieldHeight - 1, Math.ceil(maxY / canvasHeight * fieldHeight));
  let buffer = spatialFieldBuffers.get(context);
  if (
    !buffer ||
    buffer.width !== fieldWidth ||
    buffer.height !== fieldHeight
  ) {
    const field = buffer?.canvas ?? document.createElement("canvas");
    field.width = fieldWidth;
    field.height = fieldHeight;
    const fieldContext = field.getContext("2d");
    if (!fieldContext) return;
    buffer = {
      canvas: field,
      context: fieldContext,
      pixels: fieldContext.createImageData(fieldWidth, fieldHeight),
      heights: new Float32Array(fieldWidth * fieldHeight),
      width: fieldWidth,
      height: fieldHeight,
    };
    spatialFieldBuffers.set(context, buffer);
  } else {
    buffer.pixels.data.fill(0);
    buffer.heights.fill(0);
  }
  const { canvas: field, context: fieldContext, pixels, heights } = buffer;
  let hasPaste = false;
  // Restore a picked surface colour at the crown; its material composition
  // is still available for the next mixing operation.
  const measuredBody = state.reopenedPaint?.weights.water === 0 && state.capturedBodyHex
    ? hexToRgb(state.capturedBodyHex) : undefined;
  const sample = createSpatialMaterialSampler(state, {
    width: CANVAS_WIDTH,
    height: canvasHeight,
  });

  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      const sampledPixel = sample(
        (x + 0.5) / fieldWidth,
        (y + 0.5) / fieldHeight,
      );
      const offset = (y * fieldWidth + x) * 4;
      if (sampledPixel.coverage <= 0) {
        // Clear water has no coloured reflectance. Retain its footprint alpha
        // while leaving the white paper's displayed RGB exactly unchanged.
        if (sampledPixel.weights.water > 0) pixels.data.set(paletteFilmRgba(
          MIXING_PAPER_LINEAR, 1 - Math.exp(-sampledPixel.weights.water * .35),
        ), offset);
        continue;
      }
      const amounts = PIGMENT_IDS.map(p => sampledPixel.weights[p]);
      const mass = amounts.reduce((sum, value) => sum + value, 0);
      const concentration = mass / (mass + sampledPixel.weights.water * 1.45);
      // A bead of undiluted tube paint has an opaque body and a short,
      // anti-aliased edge. Water only affects the film where it was added.
      const body = sampledPixel.opticalStack ? 0 : concentration ** 2;
      const edge = Math.min(1, mass / .026);
      const pasteAlpha = edge * edge * (3 - 2 * edge);
      const paste = body > 0 ? measuredBody ?? pasteColour(amounts, mass) : undefined;
      if (body === 1 && paste) {
        pixels.data.set([paste.r, paste.g, paste.b, 255 * pasteAlpha], offset);
      } else {
        const film = sampledPixel.opticalStack
          ? renderOpticalStackRgb(sampledPixel.opticalStack, sampledPixel.opticalStackScale ?? 1, MIXING_PAPER_LINEAR)
          : sharedPaintFilmCache.over(amounts, mass * concentration ** .8, MIXING_PAPER_LINEAR);
        const rgba = paletteFilmRgba(film, sampledPixel.coverage * concentration);
        const filmWeight = (1 - body) * rgba[3], pasteWeight = body * pasteAlpha * 255;
        const alpha = filmWeight + pasteWeight;
        if (alpha > 0 && paste) {
          rgba[0] = (rgba[0] * filmWeight + paste.r * pasteWeight) / alpha;
          rgba[1] = (rgba[1] * filmWeight + paste.g * pasteWeight) / alpha;
          rgba[2] = (rgba[2] * filmWeight + paste.b * pasteWeight) / alpha;
        }
        rgba[3] = alpha;
        pixels.data.set(rgba, offset);
      }
      if (body > 0) {
        heights[offset / 4] = body * 30 * Math.log1p(2 * Math.sqrt(mass));
        hasPaste = true;
      }
    }
  }

  if (hasPaste) lightPaste(pixels, heights, x0, x1, y0, y1, CANVAS_WIDTH / fieldWidth, canvasHeight / fieldHeight);
  fieldContext.putImageData(pixels, 0, 0);
  context.save();
  context.imageSmoothingEnabled = true;
  context.globalCompositeOperation = "source-over";
  if (hasPaste) {
    const scale = fieldWidth / CANVAS_WIDTH;
    context.shadowColor = "rgba(51,35,24,.21)";
    context.shadowOffsetX = 1.6 * scale;
    context.shadowOffsetY = 4.5 * scale;
    context.shadowBlur = 6 * scale;
  }
  context.drawImage(field, 0, 0, fieldWidth, fieldHeight);
  context.restore();
}

function drawMixerState(
  canvas: HTMLCanvasElement,
  state: MixerState,
  canvasHeight: number,
) {
  const context = canvas.getContext("2d");
  if (!context) return;
  context.clearRect(0, 0, canvas.width, canvas.height);
  drawSpatialMixField(context, state, canvasHeight);
}

export function MixingStudio({
  state,
  mixed,
  selectedMaterial: baseTool,
  size,
  detailed,
  canUndo,
  canRedo,
  announcement,
  recipeColors,
  selectedRecipeColor,
  onSelectMaterial,
  onSelectRecipeColor,
  onDropSavedColor,
  onSizeChange,
  onAdd,
  onStretchMaterial,
  onAddRecipe,
  onStretchRecipe,
  onErase,
  onMix,
  onTubePaint,
  onMixAll,
  onClear,
  onUndo,
  onRedo,
  onToggleDetailed,
  onHelp,
  onRegisterColor,
}: MixingStudioProps) {
  const paintSurface = useRef<HTMLDivElement>(null);
  const paintCanvas = useRef<HTMLCanvasElement>(null);
  const glossCanvas = useRef<HTMLCanvasElement>(null);
  const gesturePreviewCanvas = useRef<HTMLCanvasElement>(null);
  const tubeActive = useRef(false);
  const textureRef = useRef<CanvasTexture | undefined>(undefined);
  const rendererRef = useRef<WebGLRenderer | undefined>(undefined);
  const shaderMaterialRef = useRef<ShaderMaterial | undefined>(undefined);
  const frameRef = useRef<number | undefined>(undefined);
  const renderRef = useRef<(() => void) | undefined>(undefined);
  const initializeGlossRef = useRef<(() => void) | undefined>(undefined);
  const webglLoadingRef = useRef(false);
  const pointerStroke = useRef<StrokeSamplerState | undefined>(undefined);
  const pendingSamplePoint = useRef<{ x: number; y: number } | undefined>(
    undefined,
  );
  const sampleFrameRef = useRef<number | undefined>(undefined);
  const gestureClearFrameRef = useRef<number | undefined>(undefined);
  const liveCanvasFrameRef = useRef<number | undefined>(undefined);
  const pendingLiveCanvasRef = useRef<LiveCanvasRequest | undefined>(
    undefined,
  );
  const lastLiveCanvasRequestRef = useRef<LiveCanvasRequest | undefined>(
    undefined,
  );
  const clearGesturePreviewRef = useRef<() => void>(() => undefined);
  const paintLiveCanvasPreviewRef = useRef<
    (request: LiveCanvasRequest) => void
  >(() => undefined);
  const authoritativeRedrawCompleteRef = useRef<() => void>(
    () => undefined,
  );
  const commitPreviewClearPendingRef = useRef(false);
  const holdFrameRef = useRef<number | undefined>(undefined);
  const holdStartedAtRef = useRef<number | undefined>(undefined);
  const holdDepositRef = useRef(1);
  const holdSeedRef = useRef(0);
  const stretching = useRef(false);
  const gestureCancelled = useRef(false);
  const stretchOriginDepositRef = useRef(1);
  const activePointerId = useRef<number | undefined>(undefined);
  const activePointerSelection = useRef<
    ActivePointerSelection | undefined
  >(undefined);
  const liveRecipeBaseRef = useRef<RecipeUnits | undefined>(undefined);
  const liveCanvasBaseRef = useRef<MixerState | undefined>(undefined);
  const authoritativeStateAtGestureStartRef = useRef<
    MixerState | undefined
  >(undefined);
  const [webglReady, setWebglReady] = useState(false);
  const [renderSize, setRenderSize] = useState({width: CANVAS_WIDTH, height: DEFAULT_CANVAS_HEIGHT});
  const [canvasHeight, setCanvasHeight] = useState(DEFAULT_CANVAS_HEIGHT);
  const [samplePoint, setSamplePoint] = useState<{ x: number; y: number }>();
  const [sampledPaint, setSampledPaint] = useState<SpatialPaintSample>();
  const [holdPreview, setHoldPreview] = useState<HoldPreview>();
  const [liveRecipePreview, setLiveRecipePreview] = useState<RecipeUnits>();
  const [liveCanvasPreviewActive, setLiveCanvasPreviewActive] =
    useState(false);
  // Every gesture must use the selected recipe, even if the last tool was the eyedropper.
  const selectedMaterial = selectedRecipeColor
    ? primaryMaterialForRecipe(selectedRecipeColor.recipe)
    : baseTool;
  const isBrush = !selectedRecipeColor && selectedMaterial === "brush";
  const isPicker = !selectedRecipeColor && selectedMaterial === "picker";
  const isWater = !selectedRecipeColor && selectedMaterial === "water";
  const isEraser = !selectedRecipeColor && selectedMaterial === "eraser";
  const activeSampledPaint =
    isPicker ? sampledPaint : undefined;
  const displayedRecipe = liveRecipePreview ?? state.recipe;
  const displayedMixed = useMemo(
    () => liveRecipePreview ? mixPaintProportions(liveRecipePreview) : mixed,
    [liveRecipePreview, mixed],
  );
  const pigmentUnits = useMemo(
    () =>
      PIGMENT_IDS.reduce(
        (total, material) => total + state.recipe[material],
        0,
      ),
    [state.recipe],
  );
  const recipeUnits = useMemo(
    () =>
      MATERIAL_IDS.reduce(
        (total, material) => total + state.recipe[material],
        0,
      ),
    [state.recipe],
  );
  const hasPaletteContent =
    recipeUnits > 0 ||
    state.steps.length > 0 ||
    state.mixGestures.length > 0;
  const sampleAnnouncement = useMemo(() => {
    if (!activeSampledPaint) return "";
    const ratio = PIGMENT_IDS
      .filter((material) => activeSampledPaint.pigmentRatio[material] > 0.0001)
      .map(
        (material) =>
          `${MATERIAL_LABELS[material]} ${(
            activeSampledPaint.pigmentRatio[material] * 100
          ).toFixed(1)}パーセント`,
      )
      .join("、");
    return ratio
      ? `スポイト結果。${activeSampledPaint.mixed.name}。${ratio}。`
      : activeSampledPaint.weights.water > 0.0001
        ? `スポイト結果。透明な水。水分量${Math.round(activeSampledPaint.waterRatio * 100)}パーセント。`
        : "スポイト結果。この場所には絵の具がありません。";
  }, [activeSampledPaint]);

  const updateLiveRecipePreview = useCallback(
    (selection: ActivePointerSelection, batchCount: number) => {
      const baseRecipe = liveRecipeBaseRef.current;
      if (!baseRecipe) return;
      setLiveRecipePreview(
        recipePreviewForSelection(baseRecipe, selection, batchCount),
      );
    },
    [],
  );

  const clearLiveRecipePreview = useCallback(() => {
    liveRecipeBaseRef.current = undefined;
    setLiveRecipePreview(undefined);
  }, []);

  useEffect(() => {
    const startedSelection = activePointerSelection.current;
    if (!startedSelection) return;
    const selectionIsUnchanged =
      startedSelection.material === selectedMaterial &&
      startedSelection.recipeColor === selectedRecipeColor &&
      startedSelection.size === size;
    if (!selectionIsUnchanged) {
      gestureCancelled.current = true;
      if (holdFrameRef.current) {
        window.cancelAnimationFrame(holdFrameRef.current);
        holdFrameRef.current = undefined;
      }
      holdStartedAtRef.current = undefined;
      holdDepositRef.current = 1;
      setHoldPreview(undefined);
      clearLiveRecipePreview();
      clearGesturePreviewRef.current();
    }
  }, [
    clearLiveRecipePreview,
    selectedMaterial,
    selectedRecipeColor,
    size,
  ]);

  useEffect(() => {
    if (
      !activePointerSelection.current ||
      !authoritativeStateAtGestureStartRef.current ||
      authoritativeStateAtGestureStartRef.current === state
    ) {
      return;
    }
    // Keyboard Undo/Redo or another authoritative edit can occur while a
    // pointer is still captured. Never commit a gesture built from the stale
    // palette over that newer state.
    gestureCancelled.current = true;
    if (holdFrameRef.current) {
      window.cancelAnimationFrame(holdFrameRef.current);
      holdFrameRef.current = undefined;
    }
    holdStartedAtRef.current = undefined;
    holdDepositRef.current = 1;
    setHoldPreview(undefined);
    clearLiveRecipePreview();
    clearGesturePreviewRef.current();
  }, [clearLiveRecipePreview, state]);

  useEffect(() => {
    const surface = paintSurface.current;
    if (!surface) return;
    const updateCanvasHeight = () => {
      const rect = surface.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const ratio = Math.min(3, window.devicePixelRatio || 1);
      const width = Math.max(1, Math.round(surface.clientWidth * ratio));
      const height = Math.max(1, Math.round(surface.clientHeight * ratio));
      setRenderSize(current => current.width === width && current.height === height ? current : {width, height});
      // Keep virtual material coordinates at the same aspect ratio as the
      // actual inner canvas, including short iPhone SE viewports.
      const nextHeight = Math.max(1,
        Math.round(CANVAS_WIDTH * surface.clientHeight / surface.clientWidth),
      );
      setCanvasHeight((current) =>
        Math.abs(current - nextHeight) > 2 ? nextHeight : current,
      );
    };
    updateCanvasHeight();
    const observer = new ResizeObserver(updateCanvasHeight);
    observer.observe(surface);
    return () => observer.disconnect();
  }, []);

  const updateTexture = useCallback(() => {
    if (textureRef.current) textureRef.current.needsUpdate = true;
    if (frameRef.current) window.cancelAnimationFrame(frameRef.current);
    frameRef.current = window.requestAnimationFrame(() => renderRef.current?.());
  }, []);

  const readRenderedPixel = useCallback(
    (point: { x: number; y: number }) => {
      const target = glossCanvas.current;
      const renderer = rendererRef.current;
      if (webglReady && target && renderer) {
        try {
          if (textureRef.current) textureRef.current.needsUpdate = true;
          renderRef.current?.();
          const context = renderer.getContext();
          if (!context.isContextLost()) {
            const pixel = new Uint8Array(4);
            const x = Math.max(
              0,
              Math.min(target.width - 1, Math.floor(point.x * target.width)),
            );
            const y = Math.max(
              0,
              Math.min(
                target.height - 1,
                target.height - 1 - Math.floor(point.y * target.height),
              ),
            );
            context.readPixels(
              x,
              y,
              1,
              1,
              context.RGBA,
              context.UNSIGNED_BYTE,
              pixel,
            );
            return pixel;
          }
        } catch {
          // Fall through to the visible 2D layer.
        }
      }

      const source = paintCanvas.current;
      const context = source?.getContext("2d", { willReadFrequently: true });
      if (!source || !context) return undefined;
      const x = Math.max(
        0,
        Math.min(source.width - 1, Math.floor(point.x * source.width)),
      );
      const y = Math.max(
        0,
        Math.min(source.height - 1, Math.floor(point.y * source.height)),
      );
      return context.getImageData(x, y, 1, 1).data;
    },
    [webglReady],
  );

  const captureSample = useCallback(
    (point: { x: number; y: number }) => {
      const source = paintCanvas.current;
      // The canvas sits inside the surface border and the screen samples a
      // raster pixel centre. Read its material at that same position, rather
      // than a nearby continuous coordinate on a steep overlap boundary.
      const sampledPoint = source ? {
        x: (Math.min(source.width - 1, Math.max(0, Math.floor(point.x * source.width))) + .5) / source.width,
        y: (Math.min(source.height - 1, Math.max(0, Math.floor(point.y * source.height))) + .5) / source.height,
      } : point;
      const sample = sampleSpatialPaint(
        state,
        sampledPoint.x,
        sampledPoint.y,
        undefined,
        { width: CANVAS_WIDTH, height: canvasHeight },
      );
      if (sample.opticalStack) sample.exactPaint.opticalStack = scaleOpticalStack(sample.opticalStack, sample.opticalStackScale ?? 1);
      const pixel = readRenderedPixel(sampledPoint);
      if (pixel && pixel[3] > 0 && (sample.coverage > 0 || sample.weights.water > 0)) {
        const rgb = displayedPaletteRgb(pixel);
        sample.mixed = {
          ...mixPaintProportionsFromRgb(sample.weights, rgb),
          // RGB already includes the paper visible through this film.
          opacity: 1,
        };
      }
      setSampledPaint(sample);
      return sample;
    },
    [canvasHeight, readRenderedPixel, state],
  );

  const captureSampleAt = useCallback(
    (point: { x: number; y: number }) => {
      setSamplePoint(point);
      return captureSample(point);
    },
    [captureSample],
  );

  const scheduleSampleAt = useCallback(
    (point: { x: number; y: number }) => {
      setSamplePoint(point);
      pendingSamplePoint.current = point;
      if (sampleFrameRef.current) return;
      sampleFrameRef.current = window.requestAnimationFrame(() => {
        sampleFrameRef.current = undefined;
        const pending = pendingSamplePoint.current;
        pendingSamplePoint.current = undefined;
        if (pending) captureSample(pending);
      });
    },
    [captureSample],
  );

  const clearSample = useCallback(() => {
    if (sampleFrameRef.current) {
      window.cancelAnimationFrame(sampleFrameRef.current);
      sampleFrameRef.current = undefined;
    }
    pendingSamplePoint.current = undefined;
    setSamplePoint(undefined);
    setSampledPaint(undefined);
  }, []);

  const redraw = useCallback(() => {
    const canvas = paintCanvas.current;
    if (!canvas) return;
    if (canvas.width !== renderSize.width || canvas.height !== renderSize.height) {
      canvas.width = renderSize.width; canvas.height = renderSize.height;
    }
    drawMixerState(canvas, state, canvasHeight);
    if (textureRef.current && textureRef.current.image !== canvas) {
      textureRef.current.image = canvas;
    }
    updateTexture();
    authoritativeRedrawCompleteRef.current();
  }, [canvasHeight, renderSize, state, updateTexture]);

  useEffect(() => {
    redraw();
  }, [redraw]);

  useEffect(() => {
    if (!state.reopenedSample) return;
    const point = state.reopenedSample;
    const frame = window.requestAnimationFrame(() => setSamplePoint(point));
    return () => window.cancelAnimationFrame(frame);
  }, [state.reopenedSample]);

  useEffect(() => {
    if (!isPicker || !samplePoint) return;
    const point = samplePoint;
    const frame = window.requestAnimationFrame(() => captureSample(point));
    return () => window.cancelAnimationFrame(frame);
  }, [captureSample, isPicker, samplePoint]);

  useEffect(
    () => () => {
      if (sampleFrameRef.current) {
        window.cancelAnimationFrame(sampleFrameRef.current);
      }
      if (holdFrameRef.current) {
        window.cancelAnimationFrame(holdFrameRef.current);
      }
      if (gestureClearFrameRef.current) {
        window.cancelAnimationFrame(gestureClearFrameRef.current);
      }
      if (liveCanvasFrameRef.current) {
        window.cancelAnimationFrame(liveCanvasFrameRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    const target = glossCanvas.current;
    const source = paintCanvas.current;
    if (!target || !source) return;

    let disposed = false;
    let renderer: WebGLRenderer | undefined;
    let material: ShaderMaterial | undefined;
    let geometry: PlaneGeometry | undefined;

    initializeGlossRef.current = () => {
      if (
        disposed ||
        rendererRef.current ||
        webglLoadingRef.current
      ) {
        return;
      }
      webglLoadingRef.current = true;
      void import("three")
        .then((THREE) => {
          if (disposed) return;
          try {
            renderer = new THREE.WebGLRenderer({
              canvas: target,
              alpha: true,
              antialias: false,
              depth: false,
              premultipliedAlpha: false,
              powerPreference: "low-power",
            });
            // The source canvas already renders above CSS-pixel resolution.
            // A second device-pixel scaling pass wastes memory on phones.
            renderer.setPixelRatio(1);
            renderer.setSize(source.width, source.height, false);
            rendererRef.current = renderer;

            const scene = new THREE.Scene();
            const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2);
            camera.position.z = 1;
            const texture = new THREE.CanvasTexture(source);
            texture.colorSpace = THREE.SRGBColorSpace;
            texture.minFilter = THREE.LinearFilter;
            textureRef.current = texture;
            geometry = new THREE.PlaneGeometry(2, 2);
            material = new THREE.ShaderMaterial({
              transparent: false,
              blending: THREE.NoBlending,
              depthWrite: false,
              uniforms: {
                paintMap: { value: texture },
                texel: {
                  value: new THREE.Vector2(
                    1 / source.width,
                    1 / source.height,
                  ),
                },
              },
              vertexShader: `
              varying vec2 vUv;
              void main() {
                vUv = uv;
                gl_Position = vec4(position, 1.0);
              }
            `,
              fragmentShader: `
              precision highp float;
              varying vec2 vUv;
              uniform sampler2D paintMap;
              uniform vec2 texel;
              void main() {
                vec4 base = texture2D(paintMap, vUv);
                if (base.a < .005) discard;
                // Paint colour and paper transmission are already resolved
                // by the spectral film renderer. Preserve those same bytes
                // for WebGL, 2D, live previews and saved/reopened samples.
                gl_FragColor = base;
                #include <colorspace_fragment>
              }
            `,
            });
            shaderMaterialRef.current = material;
            scene.add(new THREE.Mesh(geometry, material));
            renderRef.current = () => renderer?.render(scene, camera);
            texture.needsUpdate = true;
            renderRef.current();
            window.requestAnimationFrame(() => {
              if (!disposed) setWebglReady(true);
            });
          } catch {
            // Canvas 2D remains visible as the no-WebGL fallback.
          }
        })
        .finally(() => {
          webglLoadingRef.current = false;
        });
    };

    return () => {
      disposed = true;
      initializeGlossRef.current = undefined;
      if (frameRef.current) window.cancelAnimationFrame(frameRef.current);
      renderRef.current = undefined;
      textureRef.current?.dispose();
      material?.dispose();
      geometry?.dispose();
      renderer?.dispose();
      textureRef.current = undefined;
      shaderMaterialRef.current = undefined;
      rendererRef.current = undefined;
    };
  }, []);

  useEffect(() => {
    if (state.steps.length > 0) initializeGlossRef.current?.();
  }, [state.steps.length]);

  useEffect(() => {
    const renderer = rendererRef.current;
    if (!renderer) return;
    setWebglReady(false);
    renderer.setSize(renderSize.width, renderSize.height, false);
    const texel = shaderMaterialRef.current?.uniforms.texel?.value;
    if (texel && typeof texel.set === "function") {
      texel.set(1 / renderSize.width, 1 / renderSize.height);
    }
    if (frameRef.current) window.cancelAnimationFrame(frameRef.current);
    frameRef.current = window.requestAnimationFrame(() => {
      if (textureRef.current) textureRef.current.needsUpdate = true;
      renderRef.current?.();
      setWebglReady(true);
    });
  }, [renderSize]);

  const toNormalizedPoint = (
    sample: PointerSample,
    surfaceRect?: DOMRect,
  ): StrokePoint => {
    const rect =
      surfaceRect ?? paintCanvas.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) {
      return {
        x: 0,
        y: 0,
        time: sample.timeStamp,
        pressure: sample.pressure > 0 ? sample.pressure : 0.5,
      };
    }
    return {
      x: Math.max(0, Math.min(1, (sample.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (sample.clientY - rect.top) / rect.height)),
      time: sample.timeStamp,
      pressure: sample.pressure > 0 ? sample.pressure : 0.5,
    };
  };

  const finishGesturePreviewClear = () => {
    const canvas = gesturePreviewCanvas.current;
    const context = canvas?.getContext("2d");
    if (canvas && context) {
      context.clearRect(0, 0, canvas.width, canvas.height);
    }
    pendingLiveCanvasRef.current = undefined;
    lastLiveCanvasRequestRef.current = undefined;
    liveCanvasBaseRef.current = undefined;
    authoritativeStateAtGestureStartRef.current = undefined;
    commitPreviewClearPendingRef.current = false;
    const source = paintCanvas.current;
    if (textureRef.current && source) {
      textureRef.current.image = source;
      textureRef.current.needsUpdate = true;
      renderRef.current?.();
    }
    setLiveCanvasPreviewActive(false);
  };

  const clearGesturePreview = () => {
    if (gestureClearFrameRef.current) {
      window.cancelAnimationFrame(gestureClearFrameRef.current);
      gestureClearFrameRef.current = undefined;
    }
    if (liveCanvasFrameRef.current) {
      window.cancelAnimationFrame(liveCanvasFrameRef.current);
      liveCanvasFrameRef.current = undefined;
    }
    pendingLiveCanvasRef.current = undefined;
    finishGesturePreviewClear();
  };

  useEffect(() => {
    clearGesturePreviewRef.current = clearGesturePreview;
    authoritativeRedrawCompleteRef.current = () => {
      if (!commitPreviewClearPendingRef.current) return;
      if (gestureClearFrameRef.current) {
        window.cancelAnimationFrame(gestureClearFrameRef.current);
      }
      // updateTexture queued the WebGL render immediately before this
      // callback. Reveal the authoritative layers only after that render has
      // completed, rather than after an arbitrary fixed frame count.
      gestureClearFrameRef.current = window.requestAnimationFrame(() => {
        gestureClearFrameRef.current = undefined;
        if (commitPreviewClearPendingRef.current) {
          finishGesturePreviewClear();
        }
      });
    };
  });

  const clearGesturePreviewAfterCommit = () => {
    if (gestureClearFrameRef.current) {
      window.cancelAnimationFrame(gestureClearFrameRef.current);
    }
    if (liveCanvasFrameRef.current) {
      window.cancelAnimationFrame(liveCanvasFrameRef.current);
      liveCanvasFrameRef.current = undefined;
    }
    pendingLiveCanvasRef.current = undefined;
    commitPreviewClearPendingRef.current = true;
    // Keep the live paint visible until React has committed and redrawn the
    // authoritative canvas. The two-frame branch is only a fallback for a
    // rejected addition that produces no new authoritative state/redraw.
    gestureClearFrameRef.current = window.requestAnimationFrame(() => {
      gestureClearFrameRef.current = window.requestAnimationFrame(() => {
        gestureClearFrameRef.current = undefined;
        if (commitPreviewClearPendingRef.current) {
          finishGesturePreviewClear();
        }
      });
    });
  };

  const paintLiveCanvasPreview = (request: LiveCanvasRequest) => {
    const canvas = gesturePreviewCanvas.current;
    const baseState = liveCanvasBaseRef.current;
    if (!canvas || !baseState || request.path.length === 0) return;
    lastLiveCanvasRequestRef.current = {
      ...request,
      path: request.path.map(({ x, y }) => ({ x, y })),
    };
    let preview: MixerState;
    if (request.selection.material === "brush" && !request.selection.recipeColor) {
      if (request.path.length < 2 || !baseState.steps.length) return;
      const gesture = brushGesture(request.path, canvasHeight, 1, request.selection.size);
      preview = { ...baseState, mixGestures: [...baseState.mixGestures, {
        ...gesture, id: "live-brush", createdAt: "", stepIds: baseState.steps.map(step => step.id),
      }] };
    } else {
      const liveSteps = liveStepsForSelection(request.selection, request.path, request.originDeposit, request.waveSeed);
      if (!liveSteps.length) return;
      preview = { ...baseState, steps: [...baseState.steps, ...liveSteps] };
    }
    paintPreviewState(canvas, preview);
  };

  const paintPreviewState = (canvas: HTMLCanvasElement, preview: MixerState) => {
    drawMixerState(canvas, preview, canvasHeight);
    if (textureRef.current) {
      // Use the same wet-paint shader for the transient raster. Rendering it
      // synchronously keeps the very first contact visible without one frame
      // of stale gloss from the authoritative palette.
      textureRef.current.image = canvas;
      textureRef.current.needsUpdate = true;
      renderRef.current?.();
    }
    setLiveCanvasPreviewActive(true);
  };

  useEffect(() => {
    paintLiveCanvasPreviewRef.current = paintLiveCanvasPreview;
  });

  useEffect(() => {
    const lastRequest = lastLiveCanvasRequestRef.current;
    if (lastRequest) paintLiveCanvasPreviewRef.current(lastRequest);
  }, [renderSize]);

  const scheduleLiveCanvasPreview = (request: LiveCanvasRequest) => {
    pendingLiveCanvasRef.current = {
      ...request,
      path: request.path.map(({ x, y }) => ({ x, y })),
    };
    if (liveCanvasFrameRef.current) return;
    liveCanvasFrameRef.current = window.requestAnimationFrame(() => {
      liveCanvasFrameRef.current = undefined;
      const pending = pendingLiveCanvasRef.current;
      pendingLiveCanvasRef.current = undefined;
      if (pending) paintLiveCanvasPreviewRef.current(pending);
    });
  };

  const previewStretch = (path: readonly StrokePoint[]) => {
    const startedSelection = activePointerSelection.current;
    if (!startedSelection || path.length === 0) return;
    scheduleLiveCanvasPreview({
      selection: startedSelection,
      path: path.map(({ x, y }) => ({ x, y })),
      originDeposit: stretchOriginDepositRef.current,
      waveSeed: holdSeedRef.current,
    });
  };

  const stopHoldPreview = () => {
    if (holdFrameRef.current) {
      window.cancelAnimationFrame(holdFrameRef.current);
      holdFrameRef.current = undefined;
    }
    holdStartedAtRef.current = undefined;
    holdDepositRef.current = 1;
    setHoldPreview(undefined);
  };

  const startHoldPreview = (point: { x: number; y: number }) => {
    const startedSelection = activePointerSelection.current;
    if (
      !startedSelection ||
      (!startedSelection.recipeColor && startedSelection.material === "brush") ||
      startedSelection.material === "picker" ||
      startedSelection.eraser
    ) {
      return;
    }
    const role = startedSelection?.water ? "water" : "pigment";
    const color = startedSelection?.previewColor;
    if (!color) return;
    const previewStartedAt = performance.now();
    const seed = hashNoise(
      point.x * 997 + point.y * 619 + previewStartedAt * 0.001,
    );
    holdDepositRef.current = 1;
    holdSeedRef.current = seed;
    paintLiveCanvasPreview({
      selection: startedSelection,
      path: [point],
      originDeposit: 1,
      waveSeed: seed,
    });
    // Count hold time from the moment the first exact raster is available.
    // Dense colour-field calculation can take part of a frame on a phone and
    // must not silently turn a quick tap into a multi-unit long press.
    holdStartedAtRef.current = performance.now();
    setHoldPreview({
      x: point.x,
      y: point.y,
      deposit: 1,
      color,
      seed,
      role,
    });

    const update = () => {
      if (
        activePointerId.current === undefined ||
        stretching.current ||
        holdStartedAtRef.current === undefined
      ) {
        holdFrameRef.current = undefined;
        return;
      }
      const deposit = holdDepositForDuration(
        performance.now() - holdStartedAtRef.current,
      );
      if (deposit !== holdDepositRef.current) {
        holdDepositRef.current = deposit;
        updateLiveRecipePreview(startedSelection, deposit);
        paintLiveCanvasPreviewRef.current({
          selection: startedSelection,
          path: [point],
          originDeposit: deposit,
          waveSeed: seed,
        });
        setHoldPreview({
          x: point.x,
          y: point.y,
          deposit,
          color,
          seed,
          role,
        });
      }
      holdFrameRef.current = window.requestAnimationFrame(update);
    };
    holdFrameRef.current = window.requestAnimationFrame(update);
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest("button")) return;
    if (
      !event.isPrimary ||
      (event.pointerType === "mouse" && event.button !== 0)
    ) {
      return;
    }
    if (activePointerId.current !== undefined || tubeActive.current) return;
    clearGesturePreview();
    const startedSelection: ActivePointerSelection = {
      material: selectedMaterial,
      recipeColor: selectedRecipeColor,
      size,
      previewColor: selectedRecipeColor
        ? (selectedRecipeColor.capturedAppearance?.hex ??
          selectedRecipeColor.mixed.hex)
        : isMaterialTool(selectedMaterial)
          ? MATERIAL_COLORS[selectedMaterial]
          : undefined,
      water: isWater,
      eraser: isEraser,
    };
    activePointerId.current = event.pointerId;
    activePointerSelection.current = startedSelection;
    authoritativeStateAtGestureStartRef.current = state;
    if (
      startedSelection.material === "picker" ||
      startedSelection.eraser
    ) {
      clearLiveRecipePreview();
    } else {
      const baseRecipe = { ...state.recipe };
      liveRecipeBaseRef.current = baseRecipe;
      liveCanvasBaseRef.current = {
        recipe: baseRecipe,
        steps: state.steps,
        mixGestures: state.mixGestures,
      };
      setLiveRecipePreview(
        recipePreviewForSelection(baseRecipe, startedSelection, 1),
      );
    }
    event.currentTarget.setPointerCapture(event.pointerId);
    const surfaceRect =
      paintCanvas.current?.getBoundingClientRect() ??
      event.currentTarget.getBoundingClientRect();
    const point = toNormalizedPoint(event.nativeEvent, surfaceRect);
    pointerStroke.current = beginStrokeSampling(point);
    stretching.current = false;
    gestureCancelled.current = false;
    stretchOriginDepositRef.current = 1;
    if (startedSelection.material === "picker") {
      captureSampleAt({ x: point.x, y: point.y });
    } else {
      startHoldPreview(point);
    }
  };

  const strokeOptions = (selection: ActivePointerSelection) => {
    const brush = selection.material === "brush" && !selection.recipeColor;
    return {
      spacing: brush ? 8 : sizeRadius[selection.size] * STRETCH_SPACING_FACTOR,
      scaleX: CANVAS_WIDTH,
      scaleY: canvasHeight,
      maxPoints: brush ? 2000 : MAX_MIXER_STROKE_POINTS,
    };
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerId.current !== event.pointerId) return;
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    const startedSelection = activePointerSelection.current;
    const stroke = pointerStroke.current;
    if (!startedSelection || !stroke) return;
    const surfaceRect =
      paintCanvas.current?.getBoundingClientRect() ??
      event.currentTarget.getBoundingClientRect();
    const samples = collectPointerSamples(event.nativeEvent).map((sample) =>
      toNormalizedPoint(sample, surfaceRect),
    );
    const point = samples[samples.length - 1];
    if (startedSelection.material === "picker") {
      scheduleSampleAt({ x: point.x, y: point.y });
      return;
    }
    if (gestureCancelled.current) {
      return;
    }
    const origin = stroke.placements[0];
    const distancePixels = origin
      ? Math.hypot(
          (point.x - origin.x) * surfaceRect.width,
          (point.y - origin.y) * surfaceRect.height,
        )
      : 0;
    // Keep tiny finger jitter as a centred tap, but begin a real stroke as
    // soon as the user intentionally moves—no long-press wait.
    const dragThreshold = startedSelection.eraser
      ? event.pointerType === "touch"
        ? 10
        : 5
      : event.pointerType === "touch"
        ? 6
        : 3;
    if (!stretching.current && distancePixels < dragThreshold) return;

    if (!stretching.current) {
      const deposit =
        holdStartedAtRef.current === undefined
          ? 1
          : holdDepositForDuration(
              performance.now() - holdStartedAtRef.current,
            );
      if (startedSelection.eraser) {
        // Erasing remains a deliberate tap; pigments, saved recipes, and
        // water begin stretching immediately.
        gestureCancelled.current = true;
        stopHoldPreview();
        redraw();
        return;
      }
      stretchOriginDepositRef.current = deposit;
      stretching.current = true;
      stopHoldPreview();
    }

    const samplingOptions = strokeOptions(startedSelection);
    const appended = appendStrokeSamples(stroke, samples, samplingOptions);
    pointerStroke.current = appended.state;
    // Show the live tail immediately, even before it reaches the next fixed
    // placement. The authoritative state still uses fixed-distance samples,
    // and pointerup finalises the same tail with the same function.
    const preview = finishStrokeSampling(
      appended.state,
      point,
      samplingOptions,
    );
    previewStretch(preview.state.placements);
    updateLiveRecipePreview(
      startedSelection,
      stretchOriginDepositRef.current + preview.state.placements.length - 1,
    );
  };

  const handlePointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (activePointerId.current !== event.pointerId) return;
    const surfaceRect =
      paintCanvas.current?.getBoundingClientRect() ??
      event.currentTarget.getBoundingClientRect();
    const pointerUpSamples = collectPointerSamples(event.nativeEvent).map(
      (sample) => toNormalizedPoint(sample, surfaceRect),
    );
    const point = toNormalizedPoint(event.nativeEvent, surfaceRect);
    const stroke =
      pointerStroke.current ?? beginStrokeSampling(point);
    // A finger can drift a few pixels before pointerup without becoming a
    // drag. Keep a tap anchored to its first contact so the dab is centred
    // exactly where the user touched.
    const tapPoint = stroke.placements[0] ?? point;
    const holdDuration =
      holdStartedAtRef.current === undefined
        ? 0
        : performance.now() - holdStartedAtRef.current;
    const wasStretching = stretching.current;
    const wasCancelled = gestureCancelled.current;
    const deposit = wasStretching
      ? stretchOriginDepositRef.current
      : holdDepositForDuration(holdDuration);
    const placement: PaintPlacement =
      deposit > 1
        ? {
            deposit,
            shape: "hold",
            waveSeed: holdSeedRef.current,
          }
        : { shape: "tap" };
    const startedSelection = activePointerSelection.current;
    const selectionIsUnchanged =
      startedSelection !== undefined &&
      startedSelection.material === selectedMaterial &&
      startedSelection.recipeColor === selectedRecipeColor &&
      startedSelection.size === size;
    activePointerId.current = undefined;
    activePointerSelection.current = undefined;
    stopHoldPreview();
    clearLiveRecipePreview();
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }

    if (!selectionIsUnchanged || !startedSelection || wasCancelled) {
      clearGesturePreview();
      redraw();
    } else if (startedSelection.material === "picker") {
      clearGesturePreview();
      if (sampleFrameRef.current) {
        window.cancelAnimationFrame(sampleFrameRef.current);
        sampleFrameRef.current = undefined;
      }
      pendingSamplePoint.current = undefined;
      captureSampleAt({ x: point.x, y: point.y });
    } else if (wasStretching) {
      const samplingOptions = strokeOptions(startedSelection);
      const beforeEndpoint = appendStrokeSamples(
        stroke,
        pointerUpSamples,
        samplingOptions,
      );
      const finished = finishStrokeSampling(
        beforeEndpoint.state,
        point,
        samplingOptions,
      );
      const stretchPoints = finished.state.placements.map(
        ({ x, y }) => ({ x, y }),
      );
      // Coalesced pointer-up samples can add one last endpoint after the most
      // recent move frame. Render that exact final transient state before the
      // parent commit so the preview-to-authoritative handoff never jumps.
      paintLiveCanvasPreview({
        selection: startedSelection,
        path: stretchPoints,
        originDeposit: deposit,
        waveSeed: holdSeedRef.current,
      });
      const brush = startedSelection.material === "brush" && !startedSelection.recipeColor;
      let added = false;
      if (brush) {
        added = state.steps.length > 0 && stretchPoints.length >= 2;
        if (added) onMix(brushGesture(stretchPoints, canvasHeight, point.time - tapPoint.time, startedSelection.size));
      } else if (startedSelection.recipeColor) {
        added = onStretchRecipe(
            startedSelection.recipeColor,
            startedSelection.size,
            stretchPoints,
            deposit,
            holdSeedRef.current,
          );
      } else if (isMaterialTool(startedSelection.material)) {
        added = onStretchMaterial(
              startedSelection.material,
              startedSelection.size,
              stretchPoints,
              deposit,
              holdSeedRef.current,
            );
      }
      if (added) {
        clearGesturePreviewAfterCommit();
      } else {
        clearGesturePreview();
        redraw();
      }
    } else if (startedSelection.recipeColor) {
      // A release can cross the next long-press threshold between the last
      // animation frame and pointerup. Paint the exact final deposit before
      // committing so the visible and saved quantities never differ.
      paintLiveCanvasPreview({
        selection: startedSelection,
        path: [{ x: tapPoint.x, y: tapPoint.y }],
        originDeposit: deposit,
        waveSeed: holdSeedRef.current,
      });
      onAddRecipe(
        startedSelection.recipeColor,
        startedSelection.size,
        tapPoint.x,
        tapPoint.y,
        placement,
      );
      clearGesturePreviewAfterCommit();
    } else {
      if (startedSelection.eraser) {
        clearGesturePreview();
        onErase(tapPoint.x, tapPoint.y);
      } else if (isMaterialTool(startedSelection.material)) {
        paintLiveCanvasPreview({
          selection: startedSelection,
          path: [{ x: tapPoint.x, y: tapPoint.y }],
          originDeposit: deposit,
          waveSeed: holdSeedRef.current,
        });
        onAdd(
          startedSelection.material,
          startedSelection.size,
          tapPoint.x,
          tapPoint.y,
          placement,
        );
        clearGesturePreviewAfterCommit();
      } else {
        clearGesturePreview();
      }
    }
    pointerStroke.current = undefined;
    stretching.current = false;
    gestureCancelled.current = false;
    stretchOriginDepositRef.current = 1;
  };

  const tube = usePaintTube({
    size, recipe: state.recipe, steps: state.steps, surface: paintCanvas,
    activeMaterial: selectedRecipeColor ? undefined : selectedMaterial,
    onGrab: material => {
      if (tubeActive.current || activePointerId.current !== undefined) return false;
      clearGesturePreview();
      clearSample();
      tubeActive.current = true;
      onSelectMaterial(material);
      return true;
    },
    onPreview: (material, steps, amount) => {
      const canvas = gesturePreviewCanvas.current;
      if (!canvas || !tubeActive.current) return;
      setLiveRecipePreview({ ...state.recipe, [material]: state.recipe[material] + amount });
      paintPreviewState(canvas, { ...state, reopenedPaint: undefined, steps: [...state.steps, ...steps] });
    },
    onRelease: (steps, commit) => {
      tubeActive.current = false;
      clearLiveRecipePreview();
      if (commit && steps.length) {
        onTubePaint(steps);
        clearGesturePreviewAfterCommit();
      } else clearGesturePreview();
    },
  });

  function recipeDropPoint(clientX: number, clientY: number) {
    const canvas = paintCanvas.current;
    const hit = document.elementFromPoint(clientX, clientY);
    if (!canvas || !hit || !paintSurface.current?.contains(hit) || hit.closest("button")) return;
    if (tubeActive.current || activePointerId.current !== undefined) return;
    const rect = canvas.getBoundingClientRect();
    if (clientX < rect.left || clientX >= rect.right || clientY < rect.top || clientY >= rect.bottom) return;
    return { x: (clientX - rect.left) / rect.width, y: (clientY - rect.top) / rect.height };
  }

  function placeRecipe(color: MixerRecipe, clientX: number, clientY: number) {
    const point = recipeDropPoint(clientX, clientY);
    if (!point) return;
    clearSample();
    onAddRecipe(color, size, point.x, point.y);
  }

  function selectRecipe(color: MixerRecipe) {
    clearSample();
    onSelectRecipeColor(color);
  }

  const temporaryColor = selectedRecipeColor && !selectedRecipeColor.id ? selectedRecipeColor : undefined;

  function renderMaterialButton(material: MaterialButton) {
    const selected =
      !selectedRecipeColor && selectedMaterial === material.id;
    return (
      <button
        key={material.id}
        {...(isMaterialTool(material.id) && material.id !== "water" ? tube.grip(material.id) : {})}
        className={`material-button material-button--${material.id} ${selected ? "is-selected" : ""}`}
        type="button"
        aria-pressed={selected}
        aria-label={`${material.label}を選ぶ`}
        aria-keyshortcuts={material.shortcut}
        title={`${material.label}（${material.shortcut}）`}
        onClick={() => {
          clearSample();
          onSelectMaterial(material.id);
        }}
        data-testid={`material-${material.id}`}
      >
        <span className="material-button__blob" aria-hidden="true">
          {isMaterialTool(material.id) && material.id !== "water" && (
            <PigmentPalette material={material.id} />
          )}
          {material.id === "water" && <Droplet size={22} />}
          {material.id === "brush" && <Paintbrush size={21} />}
          {material.id === "eraser" && <Eraser size={22} />}
          {material.id === "picker" && <Pipette size={21} />}
        </span>
        <span>{material.label}</span>
        {selected && (
          <span className="material-selected-mark" aria-hidden="true">
            <Check size={11} strokeWidth={3} />
          </span>
        )}
        <kbd aria-hidden="true">{material.shortcut}</kbd>
      </button>
    );
  }

  return (
    <div className="studio studio--mix">
      {tube.held && isMaterialTool(selectedMaterial) && selectedMaterial !== "water" &&
        <HeldPalette material={selectedMaterial} outletRef={tube.ghost} />}
      <div className="mix-layout">
        <section className="mixing-card" aria-labelledby="mixing-heading">
          <div className="mixing-card__bar">
            <div>
              <p className="eyebrow">混色パレット</p>
              <h2 id="mixing-heading">{selectedRecipeColor ? "配合色をパレットに置く" : materialHeading[selectedMaterial] ?? "色をパレットに運んで絞る"}</h2>
            </div>
            <div className="canvas-status">
              <span className={webglReady ? "status-dot is-active" : "status-dot"} />
              {webglReady ? "絵の具の光沢 ON" : "軽量表示"}
            </div>
          </div>

          <div className="paint-surface-shell">
            <div
              ref={paintSurface}
              className={`paint-surface ${isBrush ? "is-brushing" : ""} ${isPicker ? "is-sampling" : ""} ${
                liveCanvasPreviewActive ? "is-live-preview" : ""
              }`}
              data-live-preview={liveCanvasPreviewActive ? "true" : "false"}
              role="application"
              tabIndex={0}
              aria-label={
                selectedRecipeColor
                  ? `混色パレット。配合色「${selectedRecipeColor.name}」はタップで1バッチ、触れたまま動かすと元の配合のまま波状に伸ばせます。`
                  : isBrush
                    ? "混色パレット。ブラシでなぞると毛先が色を拾って混ぜます。"
                  : isPicker
                    ? "混色パレット。調べたい場所をタップまたはなぞると、その地点の配合比率を表示します。矢印キーでも調べる場所を移動できます。"
                    : isWater
                      ? "混色パレット。タップで真円に濡らし、触れたまま動かすとその地点から水を伸ばします。"
                      : "混色パレット。選択中の絵の具はタップで真円の1単位、触れたまま動かすとすぐに選択色を波状に伸ばせます。長押しすると中心が濃くなります。"
              }
              data-testid="mix-canvas"
              onDragOver={(event) => {
                if (!event.dataTransfer.types.includes(SAVED_COLOR_DRAG_TYPE)) return;
                if (!recipeDropPoint(event.clientX, event.clientY)) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "copy";
              }}
              onDrop={(event) => {
                const id = event.dataTransfer.getData(SAVED_COLOR_DRAG_TYPE);
                if (!id) return;
                event.preventDefault();
                const point = recipeDropPoint(event.clientX, event.clientY);
                if (!point) return;
                clearSample();
                onDropSavedColor(id, point.x, point.y);
              }}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={(event) => {
                if (activePointerId.current !== event.pointerId) return;
                activePointerId.current = undefined;
                activePointerSelection.current = undefined;
                stopHoldPreview();
                clearLiveRecipePreview();
                pointerStroke.current = undefined;
                clearGesturePreview();
                stretching.current = false;
                gestureCancelled.current = false;
                stretchOriginDepositRef.current = 1;
                redraw();
              }}
              onLostPointerCapture={(event) => {
                if (activePointerId.current !== event.pointerId) return;
                activePointerId.current = undefined;
                activePointerSelection.current = undefined;
                stopHoldPreview();
                clearLiveRecipePreview();
                pointerStroke.current = undefined;
                clearGesturePreview();
                stretching.current = false;
                gestureCancelled.current = false;
                stretchOriginDepositRef.current = 1;
                redraw();
              }}
              onContextMenu={(event) => {
                if (activePointerId.current !== undefined) {
                  event.preventDefault();
                }
              }}
              onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (
                  isPicker &&
                  ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(
                    event.key,
                  )
                ) {
                  event.preventDefault();
                  const amount = event.shiftKey ? 0.01 : 0.025;
                  const point = samplePoint ?? { x: 0.5, y: 0.5 };
                  captureSampleAt({
                    x: Math.max(
                      0,
                      Math.min(
                        1,
                        point.x +
                          (event.key === "ArrowRight"
                            ? amount
                            : event.key === "ArrowLeft"
                              ? -amount
                              : 0),
                      ),
                    ),
                    y: Math.max(
                      0,
                      Math.min(
                        1,
                        point.y +
                          (event.key === "ArrowDown"
                            ? amount
                            : event.key === "ArrowUp"
                              ? -amount
                              : 0),
                      ),
                    ),
                  });
                  return;
                }
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  if (selectedRecipeColor) {
                    onAddRecipe(selectedRecipeColor, size, 0.5, 0.5);
                  } else if (isPicker) {
                    captureSampleAt({ x: 0.5, y: 0.5 });
                  } else if (isBrush && state.steps.length > 0) {
                    onMix(brushGesture([{ x: .46, y: .5 }, { x: .54, y: .5 }], canvasHeight, 180, size));
                  } else if (isEraser) onErase(0.5, 0.5);
                  else if (isMaterialTool(selectedMaterial)) {
                    onAdd(selectedMaterial, size, 0.5, 0.5);
                  }
                }
              }}
            >
              <canvas
                ref={paintCanvas}
                className={`paint-layer paint-layer--source ${webglReady ? "is-webgl" : ""}`}
                width={renderSize.width}
                height={renderSize.height}
                aria-hidden="true"
              />
              {isPicker && samplePoint && (
                <span
                  className="sample-point-marker"
                  style={{
                    left: `${samplePoint.x * 100}%`,
                    top: `${samplePoint.y * 100}%`,
                  }}
                  aria-hidden="true"
                >
                  <Pipette size={15} />
                </span>
              )}
              <canvas
                ref={glossCanvas}
                className={`paint-layer paint-layer--gloss ${webglReady ? "is-ready" : ""}`}
                width={renderSize.width}
                height={renderSize.height}
                aria-hidden="true"
              />
              <canvas
                ref={gesturePreviewCanvas}
                className="paint-layer paint-layer--gesture-preview"
                width={renderSize.width}
                height={renderSize.height}
                data-testid="paint-stroke-preview"
                aria-hidden="true"
              />
              {holdPreview && (
                <span
                  className={`paint-hold-preview ${
                    holdPreview.deposit > 1 ? "is-holding" : ""
                  } ${holdPreview.role === "water" ? "is-water" : "is-pigment"}`}
                  style={
                    {
                      left: `${holdPreview.x * 100}%`,
                      top: `${holdPreview.y * 100}%`,
                      width: `${
                        (sizeRadius[size] *
                          2 *
                          (holdPreview.role === "water"
                            ? 1.42
                            : holdSpread(holdPreview.deposit) *
                              (1 +
                                holdWaveAmplitude(
                                  holdPreview.deposit,
                                ))) *
                          100) /
                        CANVAS_WIDTH
                      }%`,
                      background:
                        holdPreview.role === "water"
                          ? `radial-gradient(circle at 50% 48%, ${hexToRgba(
                              holdPreview.color,
                              Math.min(
                                0.9,
                                0.56 + holdPreview.deposit * 0.04,
                              ),
                            )} 0 18%, ${hexToRgba(
                              holdPreview.color,
                              Math.min(
                                0.82,
                                0.44 + holdPreview.deposit * 0.035,
                              ),
                            )} 52%, ${hexToRgba(
                              holdPreview.color,
                              0.12,
                            )} 86%, transparent 100%)`
                          : `radial-gradient(circle at 31% 24%, rgba(255,255,255,.32) 0 5%, rgba(255,255,255,0) 19%), radial-gradient(circle at 50% 48%, ${hexToRgba(
                              holdPreview.color,
                              0.995,
                            )} 0 70%, ${hexToRgba(
                              holdPreview.color,
                              0.98,
                            )} 82%, ${hexToRgba(
                              holdPreview.color,
                              0.86,
                            )} 94%, ${hexToRgba(
                              holdPreview.color,
                              0.36,
                            )} 99%, transparent 100%)`,
                      clipPath:
                        holdPreview.role === "water"
                          ? "circle(50% at 50% 50%)"
                          : holdClipPath(
                              holdPreview.seed,
                              holdPreview.deposit,
                            ),
                    } as React.CSSProperties
                  }
                  data-deposit={holdPreview.deposit}
                  data-testid="paint-hold-preview"
                  aria-hidden="true"
                />
              )}
              <div
                className="canvas-size-switcher"
                aria-label={isBrush ? "ブラシの太さ" : "絵の具の表示サイズ"}
                onPointerDown={(event) => event.stopPropagation()}
              >
                {(["small", "medium", "large"] as PaintSize[]).map((value) => (
                  <button
                    key={value}
                    type="button"
                    className={size === value ? "is-selected" : ""}
                    aria-pressed={size === value}
                    onClick={() => onSizeChange(value)}
                  >
                    {{ small: "小", medium: "中", large: "大" }[value]}
                  </button>
                ))}
              </div>
              {state.steps.length === 0 && !liveCanvasPreviewActive && (
                <div className="canvas-onboarding" aria-hidden="true">
                  <span className="onboarding-drop">
                    <Droplet size={28} />
                  </span>
                  <strong>
                    {selectedRecipeColor
                      ? `「${selectedRecipeColor.name}」をここに置く`
                      : isWater
                        ? "ここをなぞって、紙を濡らす"
                        : "絵の具を選んで、ここに置く"}
                  </strong>
                  {isBrush ? <p>絵の具を置いたら、ブラシでなぞってください</p> : <p>
                    {selectedRecipeColor
                      ? "タップで元レシピを1バッチ"
                      : isWater
                        ? "触れたまま動かすと水が伸びます"
                        : "タップは真円で1単位"}
                    <br />
                    {selectedRecipeColor
                      ? "そのまま動かしても元の配合比率を保ちます"
                      : isWater
                        ? "選んだ部分だけに水が広がります"
                        : "下の色を押したままここに運ぶと絞れます"}
                  </p>}
                </div>
              )}
            </div>
            <div className="canvas-floating-actions">
              <button
                type="button"
                className="subtle-button"
                onClick={() => {
                  clearSample();
                  onClear();
                }}
                disabled={!hasPaletteContent}
              >
                <Trash2 size={16} aria-hidden="true" />
                まっさらに
              </button>
              <button
                type="button"
                className="mix-all-button"
                onClick={onMixAll}
                disabled={!pigmentUnits}
                data-testid="mix-all"
              >
                <Sparkles size={17} aria-hidden="true" />
                すべて混ぜる
              </button>
            </div>
          </div>
        </section>

        <RecipeInspector
          recipe={displayedRecipe}
          mixed={displayedMixed}
          sampled={activeSampledPaint}
          sampling={isPicker}
          detailed={detailed}
          onToggleDetailed={onToggleDetailed}
          onClearSample={clearSample}
          onRegister={() => onRegisterColor(activeSampledPaint)}
          onSelectRecipe={selectRecipe}
          onPlaceRecipe={placeRecipe}
          registerDisabled={liveRecipePreview !== undefined}
        />
      </div>

      <div className="material-dock" aria-label="材料と操作">
        <div
          className="materials-group"
          role="toolbar"
          aria-label="絵の具と道具を選ぶ"
        >
          <div className="material-row material-row--colors" role="group" aria-label="絵の具と水">
            {pigmentAndWaterButtons.map(renderMaterialButton)}
          </div>
          <div className="material-row material-row--tools" role="group" aria-label="混色の道具">
            {toolButtons.map(renderMaterialButton)}
          </div>
        </div>
        <div className="dock-separator" aria-hidden="true" />
        <div className="history-controls" aria-label="操作履歴">
          <button
            type="button"
            className="dock-icon-button"
            onClick={onUndo}
            disabled={!canUndo}
            aria-label="元に戻す"
            data-testid="undo"
          >
            <Undo2 size={21} aria-hidden="true" />
            <span>戻す</span>
          </button>
          <button
            type="button"
            className="dock-icon-button"
            onClick={onRedo}
            disabled={!canRedo}
            aria-label="やり直す"
            data-testid="redo"
          >
            <Redo2 size={20} aria-hidden="true" />
            <span>やり直す</span>
          </button>
          <button
            type="button"
            className="dock-icon-button"
            onClick={onHelp}
            aria-label="使い方を見る"
          >
            <HelpCircle size={20} aria-hidden="true" />
            <span>ヘルプ</span>
          </button>
        </div>
      </div>
      <div className="recipe-materials" role="group" aria-label="配合色と保存色を選ぶ">
        <span className="recipe-material-label">{temporaryColor ? "配合色" : "保存色"}</span>
        {temporaryColor && (
          <RecipeSwatchButton
            className="material-button material-button--recipe is-selected"
            aria-pressed="true"
            aria-label={`選択中の配合色「${temporaryColor.name}」`}
            data-testid="active-recipe-material"
            color={temporaryColor}
            onPlace={placeRecipe}
            onClick={() => selectRecipe(temporaryColor)}
          >
            <span className="material-button__blob paint-swatch"
              style={{ "--paint-color": temporaryColor.mixed.hex } as React.CSSProperties} />
            <span>{temporaryColor.name}</span>
            <small className="recipe-material-ratio">選択中</small>
          </RecipeSwatchButton>
        )}
        {!temporaryColor && recipeColors.length === 0 && <span className="recipe-materials__empty">登録した色をここから使えます</span>}
        <div className="recipe-materials__list">
          {recipeColors.map((color, index) => {
            const selected = selectedRecipeColor?.id === color.id;
            const summary = MATERIAL_IDS
              .filter((material) => color.recipe[material] > 0)
              .map(
                (material) =>
                  `${MATERIAL_LABELS[material]}${color.recipe[material]}`,
              )
              .join("・");
            return (
              <RecipeSwatchButton
                color={color}
                onPlace={placeRecipe}
                key={color.id}
                className={`material-button material-button--recipe ${selected ? "is-selected" : ""}`}
                aria-pressed={selected}
                aria-label={`保存色「${color.name}」を混色材料にする。配合は${summary}`}
                title={`${color.name}：${summary}`}
                onClick={() => selectRecipe(color)}
                data-testid={`recipe-material-${index}`}
              >
                <span
                  className={`material-button__blob paint-swatch ${color.capturedAppearance ? "is-captured" : ""}`}
                  aria-hidden="true"
                  style={
                    {
                      "--paint-color": color.mixed.hex,
                      opacity: color.capturedAppearance ? color.mixed.opacity : Math.max(0.48, color.mixed.opacity),
                    } as React.CSSProperties
                  }
                />
                <span>{color.name}</span>
                {selected && (
                  <span className="material-selected-mark" aria-hidden="true">
                    <Check size={11} strokeWidth={3} />
                  </span>
                )}
                <small className="recipe-material-ratio">{summary}</small>
              </RecipeSwatchButton>
            );
          })}
        </div>
      </div>
      <p className="visually-hidden" aria-live="polite">
        {announcement}
      </p>
      <p className="visually-hidden" aria-live="polite" aria-atomic="true">
        {sampleAnnouncement}
      </p>
    </div>
  );
}
