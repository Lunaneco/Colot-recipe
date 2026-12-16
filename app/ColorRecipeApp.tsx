import {
  Beaker,
  BookOpen,
  Brush,
  CheckCircle2,
  ChevronRight,
  HelpCircle,
  Redo2,
  Undo2,
  X,
} from "lucide-react";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ColorDetailDialog, SaveColorDialog } from "../components/ColorDialogs";
import type { SampledPaint } from "../components/DrawingStudio";
import { MixingStudio } from "../components/MixingStudio";
import { PaletteSamples } from "../components/PaletteSamples";
import { SavedPalette } from "../components/SavedPalette";
import { isRecipeQuantity } from "../lib/tubePaint";
import { mixPaintProportions, mixPaintProportionsFromRgb, type MixedPaintColor } from "../lib/colorScience";
import {
  paintStepDeposit,
  paintStepRecipe,
  primaryMaterialForRecipe,
} from "../lib/paintSteps";
import { MAX_MIXER_STROKE_POINTS } from "../lib/strokeSampling";
import {
  MAX_RECIPE_UNITS_PER_MATERIAL,
  MAX_TOTAL_RECIPE_UNITS,
  MAX_STEPS_PER_COLOR,
} from "../lib/savedColorSchema";
import { stepsFromExactPaint, type SpatialPaintSample } from "../lib/spatialMix";
import {
  exportAppBackup,
  importAppBackup,
  downloadJson,
  loadColors,
  loadSetting,
  parseSavedColorsJson,
  SAVED_COLOR_SCHEMA_VERSION,
  saveColors,
  saveSetting,
} from "../lib/storage";
import type {
  AppMode,
  ExactPaint,
  MaterialId,
  MixedColorSnapshot,
  MixGesture,
  MixerRecipe,
  MixerTool,
  PaintSize,
  PaintStep,
  RecipeUnits,
  SavedColor,
} from "../lib/types";
import {
  EMPTY_RECIPE,
  MATERIAL_IDS,
  MATERIAL_LABELS,
  MATERIAL_REGISTRY,
  PIGMENT_IDS,
} from "../lib/types";
import { useHistory } from "../lib/useHistory";

const TUTORIAL_BASE_URL = `${import.meta.env.BASE_URL}tutorial/`;

const DrawingStudio = lazy(() =>
  import("../components/DrawingStudio").then((module) => ({
    default: module.DrawingStudio,
  })),
);

const ColoringStudio = lazy(() =>
  import("../components/ColoringStudio").then((module) => ({
    default: module.ColoringStudio,
  })),
);

type MixerState = {
  recipe: typeof EMPTY_RECIPE;
  steps: SavedColor["steps"];
  mixGestures: SavedColor["mixGestures"];
  reopenedSample?: { x: number; y: number };
  reopenedPaint?: ExactPaint;
  capturedBodyHex?: string;
};

type PaintPlacement = Pick<
  PaintStep,
  "deposit" | "shape" | "waveSeed"
>;

type MixerUiSettings = {
  selectedMaterial: MixerTool;
  selectedRecipeColorId?: string;
  paintSize: PaintSize;
  detailedRecipe: boolean;
};

type SaveDraft = {
  recipe: RecipeUnits;
  mixed: MixedColorSnapshot;
  sampled: boolean;
};

const MODES: Array<{
  id: AppMode;
  label: string;
  description: string;
  icon: React.ComponentType<{ size?: number; "aria-hidden"?: boolean }>;
}> = [
  { id: "mix", label: "いろをつくる", description: "絵の具を混ぜる", icon: Beaker },
  { id: "draw", label: "おえかき", description: "自由に描く", icon: Brush },
  { id: "color", label: "ぬりえ", description: "線画を彩る", icon: BookOpen },
];

const INITIAL_MIXER: MixerState = {
  recipe: { ...EMPTY_RECIPE },
  steps: [],
  mixGestures: [],
};

const MIXER_TOOL_IDS: MixerTool[] = [
  ...MATERIAL_IDS,
  "brush",
  "eraser",
  "picker",
];
const MAX_COLOR_IMPORT_BYTES = 8 * 1024 * 1024;
const MAX_BACKUP_IMPORT_BYTES = 64 * 1024 * 1024;
const MATERIAL_COLOR_STYLE = {
  "--material-red": MATERIAL_REGISTRY.red.color,
  "--material-blue": MATERIAL_REGISTRY.blue.color,
  "--material-yellow": MATERIAL_REGISTRY.yellow.color,
  "--material-black": MATERIAL_REGISTRY.black.color,
} as React.CSSProperties;

const MIXER_SHORTCUTS = {
  ...Object.fromEntries(
    MATERIAL_IDS.map((material) => [
      MATERIAL_REGISTRY[material].shortcut.toLowerCase(),
      material,
    ]),
  ),
  h: "brush",
  e: "eraser",
  i: "picker",
} as Record<string, MixerTool>;

function createId(prefix: string) {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function normalizeStretchPoints(
  points: Array<{ x: number; y: number }>,
) {
  return points
    .filter(
      (point) =>
        Number.isFinite(point.x) && Number.isFinite(point.y),
    )
    .slice(0, MAX_MIXER_STROKE_POINTS)
    .map((point) => ({
      x: Math.min(1, Math.max(0, point.x)),
      y: Math.min(1, Math.max(0, point.y)),
    }));
}

function isEditableTarget(target: EventTarget | null) {
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  );
}

function snapshotFromMixedPaint(result: MixedPaintColor): MixedColorSnapshot {
  return {
    hex: result.hex,
    rgb: result.rgb,
    hsl: result.hsl,
    pigmentRatio: result.pigmentRatio,
    opacity: result.opacity,
    waterRatio: result.waterRatio,
    intensity: result.intensity,
    viscosity: result.viscosity,
    spread: result.spread,
    dryingSpeed: result.dryingSpeed,
    name: result.name,
  };
}

function mixedSnapshot(recipe: typeof EMPTY_RECIPE): MixedColorSnapshot {
  return snapshotFromMixedPaint(mixPaintProportions(recipe));
}

/**
 * The drawing eyedropper returns the pigment proportions actually sitting on
 * the paper, so the picked colour is a real, re-mixable recipe.
 */
function snapshotFromSampledPaint(sample: SampledPaint): MixedColorSnapshot {
  const water =
    sample.waterRatio >= 0.97 ? 32 : sample.waterRatio / (1 - sample.waterRatio);
  const snapshot = snapshotFromMixedPaint(
    mixPaintProportionsFromRgb({ ...sample.pigmentRatio, water }, sample.rgb),
  );
  return { ...snapshot, ...(sample.exactPaint ? { exactPaint: sample.exactPaint } : {}),
    name: `スポイトで見つけた${snapshot.name}` };
}

function cloneMixedSnapshot(mixed: MixedColorSnapshot): MixedColorSnapshot {
  return {
    ...mixed,
    rgb: { ...mixed.rgb },
    hsl: { ...mixed.hsl },
    pigmentRatio: { ...mixed.pigmentRatio },
    ...(mixed.exactPaint ? { exactPaint: structuredClone(mixed.exactPaint) } : {}),
  };
}

function addRecipeUnits(
  current: RecipeUnits,
  addition: RecipeUnits,
): RecipeUnits {
  return Object.fromEntries(
    MATERIAL_IDS.map((material) => [
      material,
      current[material] + addition[material],
    ]),
  ) as RecipeUnits;
}

function scaleRecipeUnits(
  recipe: RecipeUnits,
  amount: number,
): RecipeUnits {
  return Object.fromEntries(
    MATERIAL_IDS.map((material) => [
      material,
      recipe[material] * amount,
    ]),
  ) as RecipeUnits;
}

function recipeFitsSaveLimits(recipe: RecipeUnits, stepCount: number): boolean {
  return (
    stepCount <= MAX_STEPS_PER_COLOR &&
    MATERIAL_IDS.every(
      (material) =>
        isRecipeQuantity(recipe[material]) &&
        recipe[material] >= 0 &&
        recipe[material] <= MAX_RECIPE_UNITS_PER_MATERIAL,
    ) &&
    MATERIAL_IDS.reduce(
      (total, material) => total + recipe[material],
      0,
    ) <= MAX_TOTAL_RECIPE_UNITS
  );
}

export default function ColorRecipeApp() {
  const mixer = useHistory<MixerState>(INITIAL_MIXER, 60);
  const paletteHistory = useHistory<SavedColor[]>([], 50);
  const resetPaletteHistory = paletteHistory.reset;
  const savedColors = paletteHistory.state;
  const [mode, setMode] = useState<AppMode>("mix");
  const [selectedMaterial, setSelectedMaterial] = useState<MixerTool>("red");
  const [recipeSelection, setRecipeSelection] = useState<string | MixerRecipe>();
  const selectedRecipeColorId = typeof recipeSelection === "string" ? recipeSelection : undefined;
  const [paintSize, setPaintSize] = useState<PaintSize>("medium");
  const [detailedRecipe, setDetailedRecipe] = useState(false);
  const [activeColorId, setActiveColorId] = useState<string>();
  const [recentColorIds, setRecentColorIds] = useState<string[]>([]);
  const [sampledColor, setSampledColor] = useState<MixedColorSnapshot>();
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [saveDraft, setSaveDraft] = useState<SaveDraft>();
  const [detailColor, setDetailColor] = useState<SavedColor>();
  const [helpOpen, setHelpOpen] = useState(false);
  const [toast, setToast] = useState<string>();
  const [announcement, setAnnouncement] = useState("");
  const [hydrated, setHydrated] = useState(false);
  const [compactLayout, setCompactLayout] = useState(false);
  const helpDialogRef = useRef<HTMLElement>(null);
  const helpPreviousFocus = useRef<HTMLElement | null>(null);

  const currentMixed = useMemo(
    () => mixedSnapshot(mixer.state.recipe),
    [mixer.state.recipe],
  );
  const pigmentUnits = PIGMENT_IDS.reduce(
    (total, pigment) => total + mixer.state.recipe[pigment],
    0,
  );
  const activeSavedColor = savedColors.find((color) => color.id === activeColorId);
  const selectedRecipeColor = typeof recipeSelection === "string"
    ? savedColors.find((color) => color.id === recipeSelection)
    : recipeSelection;
  const mixerRecipeColors = useMemo(() => {
    const colorsById = new Map(savedColors.map((color) => [color.id, color]));
    const orderedIds = [
      ...(selectedRecipeColorId ? [selectedRecipeColorId] : []),
      ...recentColorIds,
      ...savedColors.map((color) => color.id),
    ];
    return [...new Set(orderedIds)]
      .map((id) => colorsById.get(id))
      .filter((color): color is SavedColor => Boolean(color))
      .slice(0, 8);
  }, [recentColorIds, savedColors, selectedRecipeColorId]);
  const fallbackColor = useMemo(() => mixedSnapshot({ ...EMPTY_RECIPE, red: 1 }), []);
  const activeDrawingColor =
    activeSavedColor?.mixed ??
    sampledColor ??
    (pigmentUnits > 0 ? currentMixed : fallbackColor);
  const activeDrawingColorName =
    activeSavedColor?.name ??
    sampledColor?.name ??
    (pigmentUnits > 0 ? currentMixed.name : "はじめの赤");

  const showToast = useCallback((message: string) => {
    setToast(message);
    window.setTimeout(() => {
      setToast((current) => (current === message ? undefined : current));
    }, 2800);
  }, []);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      loadColors(),
      loadSetting<AppMode>("last-mode"),
      loadSetting<string | null>("active-color"),
      loadSetting<Omit<MixerUiSettings, "selectedMaterial"> & { selectedMaterial: MixerTool | "knife" }>("mixer-ui"),
      loadSetting<string[]>("recent-color-ids"),
    ]).then(([colors, lastMode, savedActiveColor, mixerUi, savedRecentColorIds]) => {
      if (cancelled) return;
      resetPaletteHistory(colors);
      if (lastMode && ["mix", "draw", "color"].includes(lastMode)) {
        setMode(lastMode);
      }
      if (savedActiveColor && colors.some((color) => color.id === savedActiveColor)) {
        setActiveColorId(savedActiveColor);
      }
      const restoredTool = mixerUi?.selectedMaterial === "knife" ? "brush" : mixerUi?.selectedMaterial;
      if (restoredTool && MIXER_TOOL_IDS.includes(restoredTool)) {
        setSelectedMaterial(restoredTool);
      }
      if (
        mixerUi?.selectedRecipeColorId &&
        colors.some((color) => color.id === mixerUi.selectedRecipeColorId)
      ) {
        setRecipeSelection(mixerUi.selectedRecipeColorId);
      }
      if (mixerUi && ["small", "medium", "large"].includes(mixerUi.paintSize)) {
        setPaintSize(mixerUi.paintSize);
      }
      if (typeof mixerUi?.detailedRecipe === "boolean") {
        setDetailedRecipe(mixerUi.detailedRecipe);
      }
      if (Array.isArray(savedRecentColorIds)) {
        setRecentColorIds(
          savedRecentColorIds
            .filter(
              (id, index, values) =>
                typeof id === "string" &&
                values.indexOf(id) === index &&
                colors.some((color) => color.id === id),
            )
            .slice(0, 12),
        );
      }
      setHydrated(true);
    }).catch(() => {
      if (cancelled) return;
      setHydrated(true);
      showToast("保存データの一部を読み込めませんでした");
    });
    return () => {
      cancelled = true;
    };
  }, [resetPaletteHistory, showToast]);

  useEffect(() => {
    const media = window.matchMedia("(max-width: 1020px)");
    const updateLayout = () => {
      setCompactLayout(media.matches);
      if (!media.matches) setPaletteOpen(false);
    };
    updateLayout();
    media.addEventListener("change", updateLayout);
    return () => media.removeEventListener("change", updateLayout);
  }, []);

  useEffect(() => {
    if (!hydrated) return;
    void saveSetting("last-mode", mode).catch(() => {
      showToast("モード設定を保存できませんでした");
    });
  }, [hydrated, mode, showToast]);

  useEffect(() => {
    if (!hydrated) return;
    void saveSetting<string | null>("active-color", activeColorId ?? null).catch(
      () => {
        showToast("選択中の色を保存できませんでした");
      },
    );
  }, [activeColorId, hydrated, showToast]);

  useEffect(() => {
    if (!hydrated) return;
    void saveSetting("recent-color-ids", recentColorIds).catch(() => {
      showToast("最近使った色を保存できませんでした");
    });
  }, [hydrated, recentColorIds, showToast]);

  useEffect(() => {
    if (!hydrated) return;
    void saveColors(savedColors).catch(() => {
      showToast("保存できませんでした。端末の空き容量をご確認ください");
    });
  }, [hydrated, savedColors, showToast]);

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      if (
        activeColorId &&
        !savedColors.some((color) => color.id === activeColorId)
      ) {
        setActiveColorId(undefined);
      }
      if (
        selectedRecipeColorId &&
        !savedColors.some((color) => color.id === selectedRecipeColorId)
      ) {
        setRecipeSelection(undefined);
      }
      setRecentColorIds((current) => {
        const filtered = current.filter((id) =>
          savedColors.some((color) => color.id === id),
        );
        return filtered.length === current.length ? current : filtered;
      });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeColorId, savedColors, selectedRecipeColorId]);

  useEffect(() => {
    if (!hydrated) return;
    void saveSetting<MixerUiSettings>("mixer-ui", {
      selectedMaterial,
      ...(selectedRecipeColorId ? { selectedRecipeColorId } : {}),
      paintSize,
      detailedRecipe,
    }).catch(() => {
      showToast("混色ツールの設定を保存できませんでした");
    });
  }, [
    detailedRecipe,
    hydrated,
    paintSize,
    selectedMaterial,
    selectedRecipeColorId,
    showToast,
  ]);

  useEffect(() => {
    const handleKeyboard = (event: KeyboardEvent) => {
      const compactPaletteOpen =
        paletteOpen && window.matchMedia("(max-width: 1020px)").matches;
      if (saveDialogOpen || detailColor || helpOpen || compactPaletteOpen) return;
      if (isEditableTarget(event.target)) return;
      if (event.altKey && ["1", "2", "3"].includes(event.key)) {
        event.preventDefault();
        setMode(MODES[Number(event.key) - 1].id);
        return;
      }
      if (mode === "mix" && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) mixer.redo();
        else mixer.undo();
        return;
      }
      if (mode === "mix") {
        const material = MIXER_SHORTCUTS[event.key.toLowerCase()];
        if (material) {
          setRecipeSelection(undefined);
          setSelectedMaterial(material);
        }
      }
    };
    window.addEventListener("keydown", handleKeyboard);
    return () => window.removeEventListener("keydown", handleKeyboard);
  }, [
    detailColor,
    helpOpen,
    mixer,
    mode,
    paletteOpen,
    saveDialogOpen,
  ]);

  useEffect(() => {
    if (!helpOpen) return;
    helpPreviousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const selector =
      'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
    const frame = window.requestAnimationFrame(() => {
      helpDialogRef.current?.querySelector<HTMLElement>(selector)?.focus();
    });
    const handleKeyboard = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setHelpOpen(false);
        return;
      }
      if (event.key !== "Tab" || !helpDialogRef.current) return;
      const focusable = [
        ...helpDialogRef.current.querySelectorAll<HTMLElement>(selector),
      ];
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", handleKeyboard);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("keydown", handleKeyboard);
      helpPreviousFocus.current?.focus();
    };
  }, [helpOpen]);

  const addMaterial = (
    material: MaterialId,
    size: PaintSize,
    x: number,
    y: number,
    placement: PaintPlacement = {},
  ) => {
    const deposit = placement.deposit ?? 1;
    const addition: RecipeUnits = {
      ...EMPTY_RECIPE,
      [material]: deposit,
    };
    const nextRecipe = addRecipeUnits(mixer.state.recipe, addition);
    if (!recipeFitsSaveLimits(nextRecipe, mixer.state.steps.length + 1)) {
      showToast("配合の保存上限に達したため、これ以上追加できません");
      return;
    }
    mixer.commit((current) => {
      const committedRecipe = addRecipeUnits(current.recipe, addition);
      if (!recipeFitsSaveLimits(committedRecipe, current.steps.length + 1)) return current;
      return {
        ...current,
        reopenedPaint: undefined,
        recipe: committedRecipe,
        steps: [
          ...current.steps,
          {
            id: createId("step"),
            material,
            ...placement,
            size,
            x,
            y,
            createdAt: new Date().toISOString(),
          },
        ],
      };
    });
    const nextCount = nextRecipe[material];
    const nextTotal = MATERIAL_IDS.reduce(
      (total, entry) => total + nextRecipe[entry],
      0,
    );
    setAnnouncement(
      `${MATERIAL_LABELS[material]}を${deposit}単位追加。${MATERIAL_LABELS[material]}は${nextCount}単位、合計${nextTotal}単位`,
    );
  };

  const stretchMaterial = (
    material: MaterialId,
    size: PaintSize,
    points: Array<{ x: number; y: number }>,
    originDeposit: number,
    waveSeed: number,
  ) => {
    const placements = normalizeStretchPoints(points);
    if (!placements.length) return false;
    const safeOriginDeposit = Math.min(
      8,
      Math.max(1, Math.trunc(originDeposit)),
    );
    const safeWaveSeed = Number.isFinite(waveSeed)
      ? Math.min(1, Math.max(0, waveSeed))
      : 0;
    const totalUnits = safeOriginDeposit + placements.length - 1;
    const addition: RecipeUnits = {
      ...EMPTY_RECIPE,
      [material]: totalUnits,
    };
    if (
      !recipeFitsSaveLimits(
        addRecipeUnits(mixer.state.recipe, addition), mixer.state.steps.length + placements.length,
      )
    ) {
      showToast(
        "この長さでは配合の保存上限を超えるため、追加しませんでした",
      );
      return false;
    }
    const createdAt = new Date().toISOString();
    mixer.commit((current) => {
      const committedRecipe = addRecipeUnits(current.recipe, addition);
      if (!recipeFitsSaveLimits(committedRecipe, current.steps.length + placements.length)) return current;
      return {
        ...current,
        reopenedPaint: undefined,
        recipe: committedRecipe,
        steps: [
          ...current.steps,
          {
            id: createId("stretch-origin"),
            material,
            deposit: safeOriginDeposit,
            shape:
              safeOriginDeposit > 1
                ? ("hold" as const)
                : ("tap" as const),
            waveSeed: safeWaveSeed,
            size,
            x: placements[0].x,
            y: placements[0].y,
            createdAt,
          },
          ...placements.slice(1).map((point, index) => ({
            id: createId("stretch"),
            material,
            shape: "stroke" as const,
            waveSeed:
              (safeWaveSeed + (index + 1) * 0.618_033_988_75) % 1,
            size,
            x: point.x,
            y: point.y,
            createdAt,
          })),
        ],
      };
    });
    setAnnouncement(
      `${MATERIAL_LABELS[material]}を${placements.length}地点へ伸ばし、${totalUnits}単位追加しました`,
    );
    return true;
  };

  const addTubePaint = (steps: PaintStep[]) => {
    if (!steps.length) return;
    const material = steps[0].material;
    const amount = steps.reduce((sum, step) => sum + (step.amount ?? 0), 0);
    mixer.commit(current => {
      const recipe = { ...current.recipe, [material]: current.recipe[material] + amount };
      if (!recipeFitsSaveLimits(recipe, current.steps.length + steps.length)) return current;
      return { ...current, recipe, steps: [...current.steps, ...steps], reopenedPaint: undefined };
    });
    setAnnouncement(`${MATERIAL_LABELS[material]}を${amount}単位絞り出しました`);
  };

  const eraseNearest = (x: number, y: number) => {
    if (!mixer.state.steps.length) return;
    let nearestIndex = -1;
    let nearestDistance = Number.POSITIVE_INFINITY;
    mixer.state.steps.forEach((step, index) => {
      const from = step.tubeFrom ?? step;
      const dx = step.x - from.x, dy = step.y - from.y;
      const length2 = dx * dx + dy * dy;
      const t = length2 ? Math.max(0, Math.min(1, ((x - from.x) * dx + (y - from.y) * dy) / length2)) : 0;
      const distance = Math.hypot(from.x + dx * t - x, from.y + dy * t - y);
      if (distance < nearestDistance) {
        nearestDistance = distance;
        nearestIndex = index;
      }
    });
    if (nearestIndex < 0 || nearestDistance > 0.24) {
      showToast("消したい絵の具の近くをタップしてください");
      return;
    }
    const target = mixer.state.steps[nearestIndex];
    const targetRecipe = paintStepRecipe(target);
    mixer.commit((current) => ({
      ...current,
      reopenedPaint: undefined,
      recipe: Object.fromEntries(
        MATERIAL_IDS.map((material) => [
          material,
          Math.max(0, current.recipe[material] - targetRecipe[material]),
        ]),
      ) as RecipeUnits,
      steps: current.steps.filter((_, index) => index !== nearestIndex),
    }));
    if (target.recipe) {
      setAnnouncement(
        `保存レシピ${paintStepDeposit(target)}バッチを消しました`,
      );
    } else {
      setAnnouncement(
        `${MATERIAL_LABELS[target.material]}を${paintStepDeposit(target)}単位消しました`,
      );
    }
  };

  const addMixGesture = (gesture: Omit<MixGesture, "id" | "createdAt">) => {
    mixer.commit((current) => ({
      ...current,
      reopenedPaint: undefined,
      mixGestures: [
        ...current.mixGestures,
        {
          ...gesture,
          recipe: { ...current.recipe },
          stepIds: current.steps.map((step) => step.id),
          id: createId("mix"),
          createdAt: new Date().toISOString(),
        },
      ],
    }));
    setAnnouncement("絵の具をなじませました");
  };

  const mixAll = () => {
    if (!pigmentUnits) return;
    addMixGesture({
      kind: "all",
      distance: 1200,
      speed: 0.7,
      points: 16,
    });
    showToast(`${currentMixed.name}まで、なめらかに混ざりました`);
  };

  const markColorAsRecent = (id: string) => {
    setRecentColorIds((current) => [id, ...current.filter((entry) => entry !== id)].slice(0, 12));
  };

  const addRecipeColor = (
    color: MixerRecipe,
    size: PaintSize,
    x: number,
    y: number,
    placement: PaintPlacement = {},
  ) => {
    const deposit = placement.deposit ?? 1;
    const batchTotal = MATERIAL_IDS.reduce(
      (total, material) => total + color.recipe[material],
      0,
    ) * deposit;
    if (batchTotal <= 0) {
      showToast("この色には加えられる配合がありません");
      return;
    }
    const scaledRecipe = scaleRecipeUnits(color.recipe, deposit);
    const nextRecipe = addRecipeUnits(mixer.state.recipe, scaledRecipe);
    if (!recipeFitsSaveLimits(nextRecipe, mixer.state.steps.length + 1)) {
      showToast("配合の保存上限に達したため、このレシピ色は追加できません");
      return;
    }

    const batchRecipe = { ...color.recipe };
    mixer.commit((current) => {
      const committedRecipe = addRecipeUnits(current.recipe, scaledRecipe);
      if (!recipeFitsSaveLimits(committedRecipe, current.steps.length + 1)) return current;
      return {
        ...current,
        reopenedPaint: undefined,
        recipe: committedRecipe,
        steps: [
          ...current.steps,
          {
            id: createId("recipe-step"),
            material: primaryMaterialForRecipe(batchRecipe),
            recipe: batchRecipe,
            ...placement,
            size,
            x,
            y,
            createdAt: new Date().toISOString(),
          },
        ],
      };
    });
    if (color.id) markColorAsRecent(color.id);
    const summary = MATERIAL_IDS
      .filter((material) => scaledRecipe[material] > 0)
      .map(
        (material) =>
          `${MATERIAL_LABELS[material]}${scaledRecipe[material]}単位`,
      )
      .join("、");
    setAnnouncement(
      `「${color.name}」を${deposit}バッチ追加。${summary}をそのまま加算しました`,
    );
  };

  const stretchRecipeColor = (
    color: MixerRecipe,
    size: PaintSize,
    points: Array<{ x: number; y: number }>,
    originDeposit: number,
    waveSeed: number,
  ) => {
    const placements = normalizeStretchPoints(points);
    if (!placements.length) return false;
    const safeOriginDeposit = Math.min(
      8,
      Math.max(1, Math.trunc(originDeposit)),
    );
    const safeWaveSeed = Number.isFinite(waveSeed)
      ? Math.min(1, Math.max(0, waveSeed))
      : 0;
    const batchRecipe = { ...color.recipe };
    const batchUnits = MATERIAL_IDS.reduce(
      (total, material) => total + batchRecipe[material],
      0,
    );
    if (batchUnits <= 0) {
      showToast("この色には伸ばせる配合がありません");
      return false;
    }
    const batchCount = safeOriginDeposit + placements.length - 1;
    const addition = scaleRecipeUnits(batchRecipe, batchCount);
    if (
      !recipeFitsSaveLimits(
        addRecipeUnits(mixer.state.recipe, addition), mixer.state.steps.length + placements.length,
      )
    ) {
      showToast(
        "この長さでは配合の保存上限を超えるため、追加しませんでした",
      );
      return false;
    }

    const createdAt = new Date().toISOString();
    const material = primaryMaterialForRecipe(batchRecipe);
    mixer.commit((current) => {
      const committedRecipe = addRecipeUnits(current.recipe, addition);
      if (!recipeFitsSaveLimits(committedRecipe, current.steps.length + placements.length)) return current;
      return {
        ...current,
        reopenedPaint: undefined,
        recipe: committedRecipe,
        steps: [
          ...current.steps,
          {
            id: createId("recipe-stretch-origin"),
            material,
            recipe: { ...batchRecipe },
            deposit: safeOriginDeposit,
            shape:
              safeOriginDeposit > 1
                ? ("hold" as const)
                : ("tap" as const),
            waveSeed: safeWaveSeed,
            size,
            x: placements[0].x,
            y: placements[0].y,
            createdAt,
          },
          ...placements.slice(1).map((point, index) => ({
            id: createId("recipe-stretch"),
            material,
            recipe: { ...batchRecipe },
            shape: "stroke" as const,
            waveSeed:
              (safeWaveSeed + (index + 1) * 0.618_033_988_75) % 1,
            size,
            x: point.x,
            y: point.y,
            createdAt,
          })),
        ],
      };
    });
    if (color.id) markColorAsRecent(color.id);
    setAnnouncement(
      `「${color.name}」を${placements.length}地点へ伸ばし、元の配合を${batchCount}バッチ追加しました`,
    );
    return true;
  };

  const openSaveDialog = (sample?: SpatialPaintSample) => {
    const recipe = sample?.recipe ?? mixer.state.recipe;
    const targetPigmentUnits = PIGMENT_IDS.reduce(
      (total, pigment) => total + recipe[pigment],
      0,
    );
    if (
      !targetPigmentUnits ||
      (sample &&
        (sample.coverage <= 0.002 || sample.renderedAlpha === 0))
    ) {
      return;
    }
    setSaveDraft({
      recipe: { ...recipe },
      mixed: cloneMixedSnapshot(sample
        ? { ...sample.mixed, exactPaint: sample.exactPaint }
        : currentMixed),
      sampled: Boolean(sample),
    });
    setSaveDialogOpen(true);
  };

  const closeSaveDialog = () => {
    setSaveDialogOpen(false);
    setSaveDraft(undefined);
  };

  const saveCurrentColor = (name: string, note: string) => {
    if (!saveDraft) return;
    const targetPigments = PIGMENT_IDS.reduce(
      (total, pigment) => total + saveDraft.recipe[pigment],
      0,
    );
    if (!targetPigments) return;
    const now = new Date().toISOString();
    const savingSample = saveDraft.sampled;
    const color: SavedColor = {
      id: createId("color"),
      name,
      note,
      recipe: { ...saveDraft.recipe },
      mixed: cloneMixedSnapshot(saveDraft.mixed),
      ...(saveDraft.mixed.exactPaint
        ? { exactPaint: { ...saveDraft.mixed.exactPaint,
            weights: { ...saveDraft.mixed.exactPaint.weights } } }
        : {}),
      ...(savingSample
        ? {
            capturedAppearance: {
              hex: saveDraft.mixed.hex,
              opacity: saveDraft.mixed.opacity,
            },
          }
        : {}),
      steps: savingSample ? [] : [...mixer.state.steps],
      mixGestures: savingSample ? [] : [...mixer.state.mixGestures],
      mixMethod: savingSample
        ? "スポイト地点の局所配合"
        : (() => {
            const hasMixAll = mixer.state.mixGestures.some(
              (gesture) => gesture.kind === "all",
            );
            const hasManualMix = mixer.state.mixGestures.some(
              (gesture) => gesture.kind !== "all",
            );
            const manualMethod = mixer.state.mixGestures.some(gesture => gesture.kind === "brush") ? "ブラシで混色" : "手混ぜ";
            if (hasMixAll && hasManualMix) return `すべて混ぜる＋${manualMethod}`;
            if (hasMixAll) return "すべて混ぜる";
            if (hasManualMix) return manualMethod;
            return "絵の具を重ね置き";
          })(),
      createdAt: now,
      updatedAt: now,
      order: 0,
    };
    const next = [color, ...savedColors].map((entry, order) => ({ ...entry, order }));
    paletteHistory.commit(next);
    setActiveColorId(color.id);
    markColorAsRecent(color.id);
    setSampledColor(undefined);
    closeSaveDialog();
    showToast(
      savingSample
        ? `「${name}」をスポイト地点のレシピとして登録しました`
        : `「${name}」を保存パレットに登録しました`,
    );
  };

  const renameColor = (id: string, name: string) => {
    const next = savedColors.map((color) =>
      color.id === id
        ? { ...color, name, updatedAt: new Date().toISOString() }
        : color,
    );
    paletteHistory.commit(next);
    setDetailColor((current) => (current?.id === id ? { ...current, name } : current));
    showToast("色の名前を変更しました");
  };

  const duplicateColor = (color: SavedColor) => {
    const now = new Date().toISOString();
    const duplicate: SavedColor = {
      ...color,
      id: createId("color"),
      name: `${color.name}のコピー`,
      createdAt: now,
      updatedAt: now,
      order: 0,
    };
    const next = [duplicate, ...savedColors].map((entry, order) => ({ ...entry, order }));
    paletteHistory.commit(next);
    setActiveColorId(duplicate.id);
    markColorAsRecent(duplicate.id);
    setDetailColor(duplicate);
    showToast("色を複製しました");
  };

  const removeColor = (id: string) => {
    const next = savedColors
      .filter((color) => color.id !== id)
      .map((color, order) => ({ ...color, order }));
    paletteHistory.commit(next);
    if (activeColorId === id) setActiveColorId(undefined);
    if (selectedRecipeColorId === id) setRecipeSelection(undefined);
    setDetailColor(undefined);
    showToast("色を削除しました");
  };

  const reopenColor = (color: SavedColor) => {
    const steps =
      color.exactPaint
        ? stepsFromExactPaint(color.exactPaint, new Date().toISOString())
        : color.steps?.length > 0
        ? color.steps
        : Object.entries(color.recipe).flatMap(([material, count], materialIndex) =>
            Array.from({ length: Math.ceil(count) }, (_, index) => ({
              amount: Math.min(1, count - index),
              id: createId("step"),
              material: material as MaterialId,
              size: "medium" as PaintSize,
              x: 0.32 + ((materialIndex * 0.13 + index * 0.07) % 0.42),
              y: 0.34 + ((index * 0.11) % 0.32),
              createdAt: new Date().toISOString(),
            })),
          );
    mixer.reset({
      recipe: { ...color.recipe },
      steps,
      mixGestures: color.exactPaint ? [] : color.mixGestures ?? [],
      ...(color.exactPaint ? { reopenedSample: { x: 0.5, y: 0.51 } } : {}),
      ...(color.exactPaint ? { reopenedPaint: structuredClone(color.exactPaint),
        capturedBodyHex: color.capturedAppearance?.hex } : {}),
    });
    setRecipeSelection(undefined);
    setSelectedMaterial(color.exactPaint ? "picker" : "red");
    setMode("mix");
    setDetailColor(undefined);
    setPaletteOpen(false);
    showToast(`「${color.name}」を混色パレットに広げました`);
  };

  const selectRecipeColorInMixer = (color: MixerRecipe) => {
    setRecipeSelection(color.id ?? color);
    if (color.id) {
      setActiveColorId(color.id);
      markColorAsRecent(color.id);
    }
    setSampledColor(undefined);
    setMode("mix");
    setDetailColor(undefined);
    setPaletteOpen(false);
    showToast(`「${color.name}」を置く場所をタップしてください`);
  };

  const useColor = (color: SavedColor, nextMode: AppMode) => {
    setActiveColorId(color.id);
    markColorAsRecent(color.id);
    setSampledColor(undefined);
    setMode(nextMode);
    setDetailColor(undefined);
    setPaletteOpen(false);
    showToast(`「${color.name}」を選びました`);
  };

  const reorderColors = (sourceId: string, targetId: string) => {
    const sourceIndex = savedColors.findIndex((color) => color.id === sourceId);
    const targetIndex = savedColors.findIndex((color) => color.id === targetId);
    if (sourceIndex < 0 || targetIndex < 0) return;
    const next = [...savedColors];
    const [moved] = next.splice(sourceIndex, 1);
    next.splice(targetIndex, 0, moved);
    const ordered = next.map((color, order) => ({ ...color, order }));
    paletteHistory.commit(ordered);
    showToast("パレットの順番を変更しました");
  };

  const importColors = async (file: File) => {
    try {
      if (file.size === 0 || file.size > MAX_COLOR_IMPORT_BYTES) throw new Error("Recipe import file is too large");
      const result = parseSavedColorsJson(await file.text());
      const seenIds = new Set(savedColors.map((color) => color.id));
      const imported = result.colors.map((color) => {
        let id = color.id;
        while (seenIds.has(id)) id = createId("color");
        seenIds.add(id);
        return { ...color, id };
      });
      const merged = [
        ...imported,
        ...savedColors,
      ].map((color, order) => ({ ...color, order }));
      paletteHistory.commit(merged);
      showToast(
        result.rejected
          ? `${imported.length}色を読み込み、${result.rejected}件は安全のため除外しました`
          : `${imported.length}色のレシピを読み込みました`,
      );
    } catch {
      showToast("このJSONは読み込めません。カラーレシピのデータを選んでください");
    }
  };

  const exportFullBackup = async () => {
    try {
      const backup = await exportAppBackup();
      downloadJson("カラーレシピ-全データ.json", backup);
      showToast("全データのバックアップを書き出しました");
    } catch {
      showToast("全データを書き出せませんでした");
    }
  };

  const importFullBackup = async (file: File) => {
    try {
      if (file.size === 0 || file.size > MAX_BACKUP_IMPORT_BYTES) throw new Error("Backup import file is too large");
      const result = await importAppBackup(await file.text(), { mode: "merge" });
      const restoredColors = await loadColors();
      resetPaletteHistory(restoredColors);
      showToast(
        `全データを復元しました（保存色 ${result.colors}色・作品や設定も復元）`,
      );
      window.setTimeout(() => window.location.reload(), 900);
    } catch {
      showToast("このバックアップは復元できません。ファイルをご確認ください");
    }
  };

  const selectMode = (nextMode: AppMode) => {
    setMode(nextMode);
    setPaletteOpen(false);
  };

  const openOrFocusPalette = () => {
    if (compactLayout) {
      setPaletteOpen(true);
      return;
    }
    document.getElementById("saved-palette-panel")?.focus();
  };

  return (
    <div
      className="color-recipe-app"
      data-app-ready={hydrated ? "true" : "false"}
      style={MATERIAL_COLOR_STYLE}
    >
      <header className="app-header">
        <a className="brand" href="#main" aria-label="カラーレシピ ホーム">
          <span className="brand-mark" aria-hidden="true">
            <i className="paint-swatch" />
            <i className="paint-swatch" />
            <i className="paint-swatch" />
          </span>
          <span>
            <strong>カラーレシピ</strong>
            <small>COLOR RECIPE</small>
          </span>
        </a>

        <nav className="mode-tabs" aria-label="制作モード" role="tablist">
          {MODES.map((entry) => {
            const Icon = entry.icon;
            return (
              <button
                key={entry.id}
                id={`${entry.id}-tab`}
                type="button"
                role="tab"
                aria-selected={mode === entry.id}
                aria-controls={`${entry.id}-panel`}
                tabIndex={mode === entry.id ? 0 : -1}
                className={mode === entry.id ? "is-selected" : ""}
                onClick={() => selectMode(entry.id)}
                onKeyDown={(event) => {
                  const currentIndex = MODES.findIndex(
                    (candidate) => candidate.id === entry.id,
                  );
                  let nextIndex: number;
                  if (event.key === "ArrowRight") {
                    nextIndex = (currentIndex + 1) % MODES.length;
                  } else if (event.key === "ArrowLeft") {
                    nextIndex = (currentIndex - 1 + MODES.length) % MODES.length;
                  } else if (event.key === "Home") {
                    nextIndex = 0;
                  } else if (event.key === "End") {
                    nextIndex = MODES.length - 1;
                  } else {
                    return;
                  }
                  event.preventDefault();
                  selectMode(MODES[nextIndex].id);
                  const tabButtons =
                    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                      '[role="tab"]',
                    );
                  tabButtons?.[nextIndex]?.focus();
                }}
                data-testid={`mode-${entry.id}`}
              >
                <Icon size={19} aria-hidden={true} />
                <span>
                  <strong>{entry.label}</strong>
                  <small>{entry.description}</small>
                </span>
              </button>
            );
          })}
        </nav>

        <div className="header-actions">
          <div className="mobile-history">
            <button
              type="button"
              aria-label="元に戻す"
              disabled={mode !== "mix" || !mixer.canUndo}
              onClick={mixer.undo}
            >
              <Undo2 size={19} />
            </button>
            <button
              type="button"
              aria-label="やり直す"
              disabled={mode !== "mix" || !mixer.canRedo}
              onClick={mixer.redo}
            >
              <Redo2 size={19} />
            </button>
          </div>
          <button
            className="palette-toggle"
            type="button"
            aria-label={
              compactLayout
                ? `保存パレットを${paletteOpen ? "閉じる" : "開く"}。${savedColors.length}色`
                : `保存パレットへ移動。${savedColors.length}色`
            }
            aria-expanded={compactLayout ? paletteOpen : undefined}
            aria-controls="saved-palette-panel"
            onClick={() => {
              if (compactLayout) setPaletteOpen((open) => !open);
              else openOrFocusPalette();
            }}
            data-testid="palette-toggle"
          >
            <PaletteSamples colors={savedColors} />
            <span className="palette-toggle__label">保存パレット</span>
            <span className="palette-count">{savedColors.length}</span>
          </button>
        </div>
      </header>

      <div className="app-content">
        <main id="main" className="main-stage">
          <section
            id="mix-panel"
            role="tabpanel"
            aria-labelledby="mix-tab"
            hidden={mode !== "mix"}
          >
            {mode === "mix" && (
              <MixingStudio
                state={mixer.state}
                mixed={currentMixed}
                selectedMaterial={selectedMaterial}
                size={paintSize}
                detailed={detailedRecipe}
                canUndo={mixer.canUndo}
                canRedo={mixer.canRedo}
                announcement={announcement}
                recipeColors={mixerRecipeColors}
                selectedRecipeColor={selectedRecipeColor}
                onSelectMaterial={(material) => {
                  setRecipeSelection(undefined);
                  setSelectedMaterial(material);
                }}
                onSelectRecipeColor={selectRecipeColorInMixer}
                onDropSavedColor={(id, x, y) => {
                  const color = savedColors.find((entry) => entry.id === id);
                  if (color) addRecipeColor(color, paintSize, x, y);
                }}
                onSizeChange={setPaintSize}
                onAdd={addMaterial}
                onTubePaint={addTubePaint}
                onStretchMaterial={stretchMaterial}
                onAddRecipe={addRecipeColor}
                onStretchRecipe={stretchRecipeColor}
                onErase={eraseNearest}
                onMix={addMixGesture}
                onMixAll={mixAll}
                onClear={() => {
                  mixer.commit({
                    recipe: { ...EMPTY_RECIPE },
                    steps: [],
                    mixGestures: [],
                  });
                  setAnnouncement("混色パレットをまっさらにしました");
                }}
                onUndo={mixer.undo}
                onRedo={mixer.redo}
                onToggleDetailed={() => setDetailedRecipe((value) => !value)}
                onHelp={() => setHelpOpen(true)}
                onRegisterColor={openSaveDialog}
              />
            )}
          </section>
          <section
            id="draw-panel"
            role="tabpanel"
            aria-labelledby="draw-tab"
            hidden={mode !== "draw"}
          >
            {mode === "draw" && (
              <Suspense
                fallback={
                  <div className="mode-loading">おえかきの道具を準備しています…</div>
                }
              >
                <DrawingStudio
                  color={activeDrawingColor}
                  colorName={activeDrawingColorName}
                  onOpenPalette={openOrFocusPalette}
                  onSampleColor={(sample) => {
                    setSampledColor(snapshotFromSampledPaint(sample));
                    setActiveColorId(undefined);
                    showToast("スポイトで色を取りました");
                  }}
                />
              </Suspense>
            )}
          </section>
          <section
            id="color-panel"
            role="tabpanel"
            aria-labelledby="color-tab"
            hidden={mode !== "color"}
          >
            {mode === "color" && (
              <Suspense
                fallback={
                  <div className="mode-loading">ぬりえを準備しています…</div>
                }
              >
                <ColoringStudio
                  color={activeDrawingColor}
                  colorName={activeDrawingColorName}
                  onOpenPalette={openOrFocusPalette}
                />
              </Suspense>
            )}
          </section>
        </main>

        <SavedPalette
          colors={savedColors}
          selectedId={mode === "mix" ? selectedRecipeColorId : activeColorId}
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          onSelect={(color) => {
            if (mode === "mix") {
              selectRecipeColorInMixer(color);
              return;
            }
            setActiveColorId(color.id);
            setSampledColor(undefined);
            markColorAsRecent(color.id);
            showToast(
              compactLayout
                ? `「${color.name}」を選びました。詳しく見るにはパレットを開いて同じ色を押します`
                : `「${color.name}」を選びました。もう一度押すと詳細を開きます`,
            );
            if (compactLayout) setPaletteOpen(false);
          }}
          onOpenDetails={(color) => {
            if (compactLayout) setPaletteOpen(false);
            setDetailColor(color);
          }}
          onReorder={reorderColors}
          canUndo={paletteHistory.canUndo}
          canRedo={paletteHistory.canRedo}
          onUndo={() => {
            paletteHistory.undo();
            showToast("保存パレットの操作を元に戻しました");
          }}
          onRedo={() => {
            paletteHistory.redo();
            showToast("保存パレットの操作をやり直しました");
          }}
          onExport={() =>
            downloadJson("カラーレシピ-保存色.json", {
              app: "カラーレシピ",
              version: SAVED_COLOR_SCHEMA_VERSION,
              exportedAt: new Date().toISOString(),
              colors: savedColors,
            })
          }
          onImport={importColors}
          onExportBackup={() => {
            void exportFullBackup();
          }}
          onImportBackup={(file) => {
            void importFullBackup(file);
          }}
        />
      </div>

      {saveDialogOpen && saveDraft && (
        <SaveColorDialog
          open
          mixed={saveDraft.mixed}
          recipe={saveDraft.recipe}
          sampled={saveDraft.sampled}
          onClose={closeSaveDialog}
          onSave={saveCurrentColor}
        />
      )}
      {detailColor && (
        <ColorDetailDialog
          color={detailColor}
          onClose={() => setDetailColor(undefined)}
          onRename={renameColor}
          onDuplicate={duplicateColor}
          onDelete={removeColor}
          onReopen={reopenColor}
          onUseInMixer={selectRecipeColorInMixer}
          onUse={useColor}
        />
      )}
      {helpOpen && (
        <div className="dialog-layer" role="presentation" onMouseDown={() => setHelpOpen(false)}>
          <section
            ref={helpDialogRef}
            className="dialog-card help-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby="help-title"
            onMouseDown={(event) => event.stopPropagation()}
          >
            <button
              type="button"
              className="icon-button dialog-close"
              aria-label="閉じる"
              onClick={() => setHelpOpen(false)}
            >
              <X size={20} />
            </button>
            <p className="eyebrow">
              <HelpCircle size={14} /> 使い方
            </p>
            <h2 id="help-title">3つの手順で、自分だけの色</h2>
            <div className="help-video">
              <video
                controls
                playsInline
                preload="metadata"
                poster={`${TUTORIAL_BASE_URL}color-recipe-tutorial-poster.webp`}
              >
                <source
                  src={`${TUTORIAL_BASE_URL}color-recipe-tutorial.mp4`}
                  type="video/mp4"
                />
                <track
                  kind="captions"
                  src={`${TUTORIAL_BASE_URL}color-recipe-tutorial.ja.vtt`}
                  srcLang="ja"
                  label="日本語"
                  default
                />
                お使いのブラウザは動画再生に対応していません。
              </video>
              <p>約65秒で、混色から作品・データ保存まで確認できます。</p>
            </div>
            <ol className="help-steps">
              <li>
                <span>1</span>
                <div>
                  <strong>絵の具を選ぶ</strong>
                  <p>下の絵の具を押したまま混色パレットへ運ぶと、その位置に絞り出せます。</p>
                </div>
              </li>
              <li>
                <span>2</span>
                <div>
                  <strong>パレットをタップ</strong>
                  <p>1回で1単位。小・中・大は見た目の広がりだけが変わります。</p>
                  <p>配合した色を使うときは、色見本の「置く」を押してから、置きたい場所をタップします。</p>
                </div>
              </li>
              <li>
                <span>3</span>
                <div>
                  <strong>そのまま動かして色を伸ばす</strong>
                  <p>選んだ色に触れたまま動かすと、待たずに配合を保って波状に伸びます。</p>
                </div>
              </li>
            </ol>
            <div className="shortcut-note">
              <kbd>⌘ Z</kbd>
              <span>元に戻す</span>
              <kbd>Alt 1–3</kbd>
              <span>モードを切り替える</span>
            </div>
            <button
              className="primary-button"
              type="button"
              onClick={() => setHelpOpen(false)}
            >
              やってみる <ChevronRight size={17} />
            </button>
          </section>
        </div>
      )}
      {toast && (
        <div className="toast" role="status">
          <CheckCircle2 size={18} aria-hidden="true" />
          {toast}
        </div>
      )}
    </div>
  );
}
