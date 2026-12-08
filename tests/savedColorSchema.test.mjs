import assert from "node:assert/strict";
import test from "node:test";

import { mixPaint } from "../lib/colorScience.ts";
import {
  MAX_RECIPE_UNITS_PER_MATERIAL,
  SAVED_COLOR_SCHEMA_VERSION,
  SavedColorImportError,
  containsSavedColorId,
  hasSameSavedColorId,
  parseSavedColorsJson,
} from "../lib/savedColorSchema.ts";

const NOW = "2026-07-28T03:04:05.000Z";

const legacyColor = (overrides = {}) => ({
  id: "legacy-orange",
  name: "古い夕焼け",
  recipe: { red: 3, yellow: 2, white: 1, water: 2 },
  ...overrides,
});

test("ブラシの太さと軌跡を保存し、旧ヘラの軌跡もそのまま読み込む", () => {
  const path = [{ x: .2, y: .3 }, { x: .7, y: .8 }];
  const gestures = ["knife", "brush"].map(kind => ({
    id: kind, kind, ...(kind === "brush" ? { size: "large" } : {}),
    distance: 100, speed: .5, points: 2, path, createdAt: NOW,
  }));
  const data = {version: SAVED_COLOR_SCHEMA_VERSION, colors: [legacyColor({mixGestures: gestures})]};
  const [restored] = parseSavedColorsJson(JSON.stringify(data)).colors;
  assert.deepEqual(restored.mixGestures, gestures);
});

test("旧形式の欠落項目を補い、mixedと顔料比率を配合から再計算する", () => {
  const forgedHex = "#000000";
  const result = parseSavedColorsJson(
    [
      legacyColor({
        mixed: {
          hex: forgedHex,
          pigmentRatio: { red: 0, blue: 1, yellow: 0, white: 0 },
        },
      }),
    ],
    { now: NOW },
  );
  const [color] = result.colors;
  const calculated = mixPaint(color.recipe);

  assert.equal(result.version, 0);
  assert.equal(result.rejected, 0);
  assert.equal(color.mixed.hex, calculated.hex);
  assert.notEqual(color.mixed.hex, forgedHex);
  assert.deepEqual(color.mixed.rgb, calculated.rgb);
  assert.deepEqual(color.mixed.pigmentRatio, {
    red: 0.5,
    blue: 0,
    yellow: 0.3333,
    black: 0,
    white: 0.1667,
  });
  assert.deepEqual(color.steps, []);
  assert.deepEqual(color.mixGestures, []);
  assert.equal(color.mixMethod, "保存済みの配合");
  assert.equal(color.note, "");
  assert.equal(color.createdAt, NOW);
  assert.equal(color.updatedAt, NOW);
});

test("スポイトで取得した見た目だけを安全に保持し、配合由来の物性は再計算する", () => {
  const result = parseSavedColorsJson(
    [
      legacyColor({
        capturedAppearance: {
          hex: "#A14F28",
          opacity: 0.73,
        },
      }),
    ],
    { now: NOW },
  );
  const [color] = result.colors;
  const calculated = mixPaint(color.recipe);

  assert.deepEqual(color.capturedAppearance, {
    hex: "#A14F28",
    opacity: 0.73,
  });
  assert.equal(color.mixed.hex, "#A14F28");
  assert.deepEqual(color.mixed.rgb, { r: 161, g: 79, b: 40 });
  assert.equal(color.mixed.opacity, 0.73);
  assert.deepEqual(color.mixed.pigmentRatio, calculated.pigmentRatio);
  assert.equal(color.mixed.waterRatio, calculated.waterRatio);
  assert.equal(color.mixed.viscosity, calculated.viscosity);
});

test("版付き形式を読み、壊れた項目だけを理由付きで除外する", () => {
  const result = parseSavedColorsJson(
    {
      version: 1,
      colors: [
        legacyColor({
          id: "bad-date",
          createdAt: "July someday",
        }),
        legacyColor({ id: "valid" }),
      ],
    },
    { now: NOW },
  );

  assert.equal(result.version, 1);
  assert.deepEqual(result.colors.map((color) => color.id), ["valid"]);
  assert.equal(result.rejected, 1);
  assert.match(result.issues[0].message, /日時/);
});

test("版3は黒と長押しを含むcompound stepを安全にJSON往復する", () => {
  const stepRecipe = {
    red: 2,
    blue: 1,
    yellow: 3,
    black: 2,
    white: 4,
    water: 5,
  };
  const payload = {
    version: SAVED_COLOR_SCHEMA_VERSION,
    colors: [
      legacyColor({
        id: "compound-recipe",
        recipe: Object.fromEntries(
          Object.entries(stepRecipe).map(([material, units]) => [
            material,
            units * 4,
          ]),
        ),
        steps: [
          {
            id: "compound-step",
            material: "yellow",
            recipe: stepRecipe,
            deposit: 4,
            shape: "hold",
            waveSeed: 0.375,
            size: "large",
            x: 0.25,
            y: 0.75,
            createdAt: NOW,
          },
        ],
      }),
    ],
  };

  const first = parseSavedColorsJson(payload, { now: NOW });
  const second = parseSavedColorsJson(
    JSON.stringify({
      version: SAVED_COLOR_SCHEMA_VERSION,
      colors: first.colors,
    }),
    { now: NOW },
  );

  assert.equal(first.version, SAVED_COLOR_SCHEMA_VERSION);
  assert.equal(first.rejected, 0);
  assert.deepEqual(first.colors[0].steps[0].recipe, stepRecipe);
  assert.deepEqual(second.colors[0].steps, first.colors[0].steps);
  assert.deepEqual(second.colors[0].steps[0].recipe, stepRecipe);
  assert.deepEqual(
    {
      deposit: second.colors[0].steps[0].deposit,
      shape: second.colors[0].steps[0].shape,
      waveSeed: second.colors[0].steps[0].waveSeed,
    },
    { deposit: 4, shape: "hold", waveSeed: 0.375 },
  );
});

test("旧版2のレシピは黒0として安全に移行する", () => {
  const result = parseSavedColorsJson(
    { version: 2, colors: [legacyColor()] },
    { now: NOW },
  );

  assert.equal(result.version, 2);
  assert.equal(result.colors[0].recipe.black, 0);
});

test("長押し手順の不正な量・形・波形を色単位で拒否する", () => {
  const holdStep = (overrides = {}) => ({
    id: "held-step",
    material: "black",
    size: "medium",
    x: 0.5,
    y: 0.5,
    createdAt: NOW,
    deposit: 3,
    shape: "hold",
    waveSeed: 0.5,
    ...overrides,
  });
  const result = parseSavedColorsJson(
    {
      version: SAVED_COLOR_SCHEMA_VERSION,
      colors: [
        legacyColor({ id: "deposit-zero", steps: [holdStep({ deposit: 0 })] }),
        legacyColor({
          id: "deposit-fraction",
          steps: [holdStep({ deposit: 1.5 })],
        }),
        legacyColor({ id: "deposit-huge", steps: [holdStep({ deposit: 9 })] }),
        legacyColor({ id: "shape-unknown", steps: [holdStep({ shape: "blob" })] }),
        legacyColor({ id: "wave-negative", steps: [holdStep({ waveSeed: -0.1 })] }),
        legacyColor({ id: "wave-large", steps: [holdStep({ waveSeed: 1.1 })] }),
        legacyColor({
          id: "valid-hold",
          recipe: { black: 3 },
          steps: [holdStep()],
        }),
      ],
    },
    { now: NOW },
  );

  assert.deepEqual(
    result.colors.map((color) => color.id),
    ["valid-hold"],
  );
  assert.equal(result.rejected, 6);
});

test("手順の実重なり量が正本レシピや保存上限を迂回する色を拒否する", () => {
  const compoundStep = (recipe, deposit) => ({
    id: "compound-step",
    material: "blue",
    recipe,
    deposit,
    shape: "hold",
    waveSeed: 0.5,
    size: "medium",
    x: 0.5,
    y: 0.5,
    createdAt: NOW,
  });
  const result = parseSavedColorsJson(
    {
      version: SAVED_COLOR_SCHEMA_VERSION,
      colors: [
        legacyColor({
          id: "forged-local-load",
          recipe: { red: 1 },
          steps: [compoundStep({ blue: 1_000 }, 8)],
        }),
        legacyColor({
          id: "mismatched-total",
          recipe: { blue: 1 },
          steps: [compoundStep({ blue: 1 }, 2)],
        }),
        legacyColor({
          id: "valid-limit",
          recipe: { blue: 1_000 },
          steps: [compoundStep({ blue: 125 }, 8)],
        }),
      ],
    },
    { now: NOW },
  );

  assert.deepEqual(
    result.colors.map((color) => color.id),
    ["valid-limit"],
  );
  assert.equal(result.rejected, 2);
  assert.ok(
    result.issues.every((issue) => /手順合計/.test(issue.message)),
    result.issues,
  );
});

test("版2はcompound step内の不正なレシピ単位を色ごと拒否する", () => {
  const compoundStep = (recipe) => ({
    id: "compound-step",
    material: "red",
    recipe,
    size: "medium",
    x: 0.5,
    y: 0.5,
    createdAt: NOW,
  });
  const cases = [
    legacyColor({
      id: "negative-step-recipe",
      steps: [compoundStep({ red: -1 })],
    }),
    legacyColor({
      id: "fractional-step-recipe",
      steps: [compoundStep({ red: 0.5 })],
    }),
    legacyColor({
      id: "nan-step-recipe",
      steps: [compoundStep({ red: Number.NaN })],
    }),
    legacyColor({
      id: "oversized-step-recipe",
      steps: [
        compoundStep({ red: MAX_RECIPE_UNITS_PER_MATERIAL + 1 }),
      ],
    }),
    legacyColor({
      id: "oversized-step-total",
      steps: [
        compoundStep({ red: 1_000, blue: 1_000, yellow: 501 }),
      ],
    }),
    legacyColor({
      id: "non-object-step-recipe",
      steps: [compoundStep("red:2")],
    }),
    legacyColor({ id: "valid-compound" }),
  ];

  const result = parseSavedColorsJson(
    { version: 2, colors: cases },
    { now: NOW },
  );

  assert.deepEqual(
    result.colors.map((color) => color.id),
    ["valid-compound"],
  );
  assert.equal(result.rejected, 6);
  assert.ok(result.issues.some((issue) => /整数/.test(issue.message)));
  assert.ok(result.issues.some((issue) => /合計/.test(issue.message)));
  assert.ok(result.issues.some((issue) => /配合/.test(issue.message)));
});

test("不正HEX、配列形状、過大単位、重複IDを受け入れない", () => {
  const cases = [
    legacyColor({ id: "bad-hex", mixed: { hex: "D9824A" } }),
    legacyColor({ id: "bad-array", steps: {} }),
    legacyColor({
      id: "bad-captured-opacity",
      capturedAppearance: { hex: "#D9824A", opacity: 2 },
    }),
    legacyColor({
      id: "huge",
      recipe: { red: MAX_RECIPE_UNITS_PER_MATERIAL + 1 },
    }),
    legacyColor({ id: "duplicate" }),
    legacyColor({ id: "duplicate", name: "二つ目" }),
    legacyColor({ id: "valid" }),
  ];
  const result = parseSavedColorsJson(cases, { now: NOW });

  assert.deepEqual(
    result.colors.map((color) => color.id),
    ["duplicate", "valid"],
  );
  assert.equal(result.rejected, 5);
  assert.ok(result.issues.some((issue) => /HEX/.test(issue.message)));
  assert.ok(result.issues.some((issue) => /配列/.test(issue.message)));
  assert.ok(result.issues.some((issue) => /透明度/.test(issue.message)));
  assert.ok(result.issues.some((issue) => /単位/.test(issue.message)));
  assert.ok(result.issues.some((issue) => /重複/.test(issue.message)));
});

test("未知の版、壊れたJSON、有効色ゼロを明確に失敗させる", () => {
  assert.throws(
    () => parseSavedColorsJson({ version: 99, colors: [] }),
    SavedColorImportError,
  );
  assert.throws(() => parseSavedColorsJson("{oops"), /JSON/);
  assert.throws(
    () =>
      parseSavedColorsJson(
        [legacyColor({ recipe: { red: Number.MAX_SAFE_INTEGER } })],
        { now: NOW },
      ),
    /読み込める色がありません/,
  );
  assert.deepEqual(
    parseSavedColorsJson({ version: 1, colors: [] }, { allowEmpty: true })
      .colors,
    [],
  );
});

test("同一ID判定APIは文字列とSavedColorの双方を扱う", () => {
  const color = parseSavedColorsJson([legacyColor()], { now: NOW }).colors[0];

  assert.equal(hasSameSavedColorId(color, "legacy-orange"), true);
  assert.equal(hasSameSavedColorId("other", color), false);
  assert.equal(containsSavedColorId([color], "legacy-orange"), true);
  assert.equal(containsSavedColorId([color], "missing"), false);
});
