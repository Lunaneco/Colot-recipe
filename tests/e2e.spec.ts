import { expect, test, type BrowserContext, type Locator, type Page } from "@playwright/test";

const APP_BASE_URL =
  process.env.PLAYWRIGHT_BASE_URL ??
  (process.env.PLAYWRIGHT_STATIC === "true"
    ? "http://127.0.0.1:4176/Colot-recipe/"
    : "http://127.0.0.1:3002/");
const TEST_COLOR_NAME = "夕焼けミルク";
const TEST_COLOR_NOTE = "赤3・黄2・白1・水2の確認用レシピ";

type Material = "red" | "yellow" | "white" | "water";

function appPath(path: string) {
  const basePath = new URL(APP_BASE_URL).pathname.replace(/\/$/, "");
  return `${basePath}/${path.replace(/^\//, "")}`;
}

async function clearAppStorage(context: BrowserContext, page: Page) {
  // Each Playwright test already receives an isolated context. Clearing the
  // app origin as well makes that contract explicit for IndexedDB and the
  // localStorage fallback used by the application.
  const session = await context.newCDPSession(page);
  await session.send("Storage.clearDataForOrigin", {
    origin: new URL(APP_BASE_URL).origin,
    storageTypes: "all",
  });
  await session.detach();
}

async function addUnits(
  page: Page,
  material: Material,
  units: number,
) {
  await page.getByTestId(`material-${material}`).click();
  const canvas = page.getByTestId("mix-canvas");

  for (let index = 0; index < units; index += 1) {
    await canvas.press("Enter");
  }

  await expect(page.getByTestId(`recipe-${material}`)).toHaveText(
    String(units),
  );
}

async function pixelAt(
  canvas: Locator,
  x: number,
  y: number,
): Promise<number[]> {
  return canvas.evaluate(
    (element, point) => {
      const context = (element as HTMLCanvasElement).getContext("2d", {
        willReadFrequently: true,
      });
      if (!context) throw new Error("2D canvas context is unavailable");
      return Array.from(context.getImageData(point.x, point.y, 1, 1).data);
    },
    { x, y },
  );
}

async function createLineArtPng(
  page: Page,
  variant: "square" | "circle",
): Promise<Buffer> {
  const dataUrl = await page.evaluate((shape) => {
    const canvas = document.createElement("canvas");
    canvas.width = 920;
    canvas.height = 720;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("2D canvas context is unavailable");
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.strokeStyle = "#111";
    context.lineWidth = 12;
    if (shape === "square") {
      context.strokeRect(300, 220, 320, 280);
    } else {
      context.beginPath();
      context.arc(460, 360, 175, 0, Math.PI * 2);
      context.stroke();
    }
    return canvas.toDataURL("image/png");
  }, variant);
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

async function createTransparentLineArtPng(page: Page): Promise<Buffer> {
  const dataUrl = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 400;
    canvas.height = 300;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("2D canvas context is unavailable");
    context.strokeStyle = "#111";
    context.lineWidth = 8;
    context.strokeRect(80, 60, 240, 180);
    return canvas.toDataURL("image/png");
  });
  return Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
}

async function clickCanvasPoint(canvas: Locator, x: number, y: number) {
  const box = await canvas.boundingBox();
  expect(box).not.toBeNull();
  await canvas.click({
    position: {
      x: (box!.width * x) / 920,
      y: (box!.height * y) / 720,
    },
  });
}

test.beforeEach(async ({ context, page }) => {
  await clearAppStorage(context, page);
  await page.goto("./");
  await page.waitForLoadState("networkidle");
  await expect(
    page.getByRole("link", { name: "カラーレシピ ホーム" }),
  ).toBeVisible();
  await expect(page.getByTestId("mode-mix")).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

test("実測顔料の赤・青・黄・黒をスウォッチと同じHEXで使える", async ({
  page,
}) => {
  const appPrimaryColors = await page.locator(".color-recipe-app").evaluate(
    (element) => {
      const style = getComputedStyle(element);
      return {
        red: style.getPropertyValue("--material-red").trim().toUpperCase(),
        blue: style.getPropertyValue("--material-blue").trim().toUpperCase(),
        yellow: style
          .getPropertyValue("--material-yellow")
          .trim()
          .toUpperCase(),
        black: style.getPropertyValue("--material-black").trim().toUpperCase(),
      };
    },
  );
  expect(appPrimaryColors).toEqual({
    red: "#BD0015",
    blue: "#00547F",
    yellow: "#FED200",
    black: "#1D1E20",
  });

  await page
    .getByRole("button", { name: "くわしい数値を見る" })
    .click();
  const canvas = page.getByTestId("mix-canvas");
  const cases = [
    ["red", "#BD0015", "rgb(189, 0, 21)"],
    ["blue", "#00547F", "rgb(0, 84, 127)"],
    ["yellow", "#FED200", "rgb(254, 210, 0)"],
    ["black", "#1D1E20", "rgb(29, 30, 32)"],
  ] as const;

  for (const [material, expectedHex, expectedCss] of cases) {
    const button = page.getByTestId(`material-${material}`);
    await button.click();
    await expect(button.locator(".pigment-palette")).toHaveCSS(
      "background-color",
      expectedCss,
    );
    await canvas.press("Enter");
    await expect(page.getByTestId("recipe-hex")).toHaveText(expectedHex);
    await page.getByRole("button", { name: "まっさらに" }).click();
  }
});

test("既存レイアウトのまま白基調と3原色アクセントで表示する", async ({
  page,
}) => {
  const theme = await page.locator(".color-recipe-app").evaluate((element) => {
    const root = getComputedStyle(element);
    const body = getComputedStyle(document.body);
    const header = getComputedStyle(
      document.querySelector<HTMLElement>(".app-header")!,
    );
    const mixingCard = getComputedStyle(
      document.querySelector<HTMLElement>(".mixing-card")!,
    );
    const paintSurface = getComputedStyle(
      document.querySelector<HTMLElement>(".paint-surface")!,
    );
    return {
      red: root.getPropertyValue("--material-red").trim().toUpperCase(),
      blue: root.getPropertyValue("--material-blue").trim().toUpperCase(),
      yellow: root.getPropertyValue("--material-yellow").trim().toUpperCase(),
      bodyBackground: body.backgroundColor,
      headerBackground: header.backgroundColor,
      cardBackground: mixingCard.backgroundColor,
      canvasBackground: paintSurface.backgroundColor,
    };
  });

  expect(theme).toEqual({
    red: "#BD0015",
    blue: "#00547F",
    yellow: "#FED200",
    bodyBackground: "rgb(246, 247, 249)",
    headerBackground: "rgba(255, 255, 255, 0.97)",
    cardBackground: "rgb(255, 255, 255)",
    canvasBackground: "rgb(255, 255, 255)",
  });

  await page.getByTestId("mode-draw").click();
  await expect(page.getByTestId("drawing-studio")).toBeVisible();
  await expect(page.getByTestId("drawing-canvas")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );

  await page.getByTestId("mode-color").click();
  await expect(page.getByTestId("coloring-studio")).toBeVisible();
  await expect(page.getByTestId("coloring-canvas")).toHaveCSS(
    "background-color",
    "rgb(255, 255, 255)",
  );
  await expect
    .poll(async () => {
      const fill = page.locator(".coloring-layer--fill");
      return pixelAt(fill, 8, 8);
    })
    .toEqual([255, 255, 255, 255]);
});

test("ヘルプからナレーション・字幕付きチュートリアルを再生できる", async ({
  page,
  request,
}) => {
  const assets = [
    ["tutorial/color-recipe-tutorial.mp4", "video/mp4"],
    ["tutorial/color-recipe-tutorial-poster.webp", "image/webp"],
    ["tutorial/color-recipe-tutorial.ja.vtt", "text/vtt"],
  ] as const;

  for (const [path, contentType] of assets) {
    const response = await request.head(appPath(path));
    expect(response.ok(), `${path} should be served`).toBe(true);
    expect(response.headers()["content-type"]).toContain(contentType);
  }

  await page
    .getByRole("button", { name: "使い方を見る", exact: true })
    .click();
  const dialog = page.getByRole("dialog", {
    name: "3つの手順で、自分だけの色",
  });
  await expect(dialog).toBeVisible();

  const video = dialog.locator("video");
  await expect(video).toHaveAttribute(
    "poster",
    appPath("tutorial/color-recipe-tutorial-poster.webp"),
  );
  await expect(video.locator("source")).toHaveAttribute(
    "src",
    appPath("tutorial/color-recipe-tutorial.mp4"),
  );
  await expect(video.locator("track")).toHaveAttribute(
    "src",
    appPath("tutorial/color-recipe-tutorial.ja.vtt"),
  );
  await expect(video.locator("track")).toHaveAttribute("default", "");

  await video.evaluate(async (element) => {
    const media = element as HTMLVideoElement;
    if (media.readyState >= HTMLMediaElement.HAVE_METADATA) return;
    await new Promise<void>((resolve, reject) => {
      const onLoaded = () => {
        cleanup();
        resolve();
      };
      const onError = () => {
        cleanup();
        reject(new Error("Tutorial metadata could not be loaded"));
      };
      const cleanup = () => {
        media.removeEventListener("loadedmetadata", onLoaded);
        media.removeEventListener("error", onError);
      };
      media.addEventListener("loadedmetadata", onLoaded);
      media.addEventListener("error", onError);
      media.load();
    });
  });
  const duration = await video.evaluate(
    (element) => (element as HTMLVideoElement).duration,
  );
  expect(duration).toBeGreaterThan(64.9);
  expect(duration).toBeLessThan(65.1);
});

test("赤3・黄2・白1・水2を作り、履歴・保存・再読込・おえかき選択まで使える", async ({
  page,
}) => {
  await addUnits(page, "red", 3);
  await addUnits(page, "yellow", 2);
  await addUnits(page, "white", 1);
  await addUnits(page, "water", 2);

  await expect(page.getByTestId("recipe-red")).toHaveText("3");
  await expect(page.getByTestId("recipe-yellow")).toHaveText("2");
  await expect(page.getByTestId("recipe-white")).toHaveText("1");
  await expect(page.getByTestId("recipe-water")).toHaveText("2");

  await page.getByTestId("undo").click();
  await expect(page.getByTestId("recipe-water")).toHaveText("1");
  await expect(page.getByTestId("redo")).toBeEnabled();

  await page.getByTestId("redo").click();
  await expect(page.getByTestId("recipe-water")).toHaveText("2");

  await page
    .getByRole("button", { name: "くわしい数値を見る" })
    .click();
  await expect(page.getByLabel("詳しい色情報")).toBeVisible();
  await expect(page.getByTestId("recipe-hex")).toHaveText(
    /^#[0-9A-F]{6}$/,
  );

  await page.getByTestId("open-save-color").click();
  const saveDialog = page.getByRole("dialog", { name: "この色を登録" });
  await expect(saveDialog).toBeVisible();
  await saveDialog.getByLabel("色の名前").fill(TEST_COLOR_NAME);
  await saveDialog.getByLabel(/ひとことメモ/).fill(TEST_COLOR_NOTE);
  await saveDialog.getByTestId("confirm-save-color").click();

  await expect(
    page.getByRole("status").filter({
      hasText: `「${TEST_COLOR_NAME}」を保存パレットに登録しました`,
    }),
  ).toBeVisible();
  await expect(page.getByTestId("palette-toggle")).toHaveAttribute(
    "aria-label",
    "保存パレットへ移動。1色",
  );

  const savedColor = page.getByTestId("saved-color-0");
  await expect(savedColor).toBeVisible();
  await expect(savedColor).toHaveAccessibleName(
    `1番 ${TEST_COLOR_NAME}を選ぶ`,
  );
  await savedColor.click();
  await expect(savedColor).toHaveAttribute("aria-pressed", "true");
  await expect(savedColor.locator(".saved-swatch__selected")).toHaveText(
    "選択中",
  );
  await expect(page.getByTestId("recipe-dialog")).toHaveCount(0);
  await expect(savedColor).toHaveAccessibleName(
    `1番 ${TEST_COLOR_NAME}。選択中。もう一度押すとレシピを見る`,
  );
  await savedColor.click();

  const recipeDialog = page.getByTestId("recipe-dialog");
  await expect(recipeDialog).toHaveRole("dialog");
  await expect(
    recipeDialog.getByRole("heading", { name: TEST_COLOR_NAME }),
  ).toBeVisible();
  const savedRecipe = recipeDialog
    .getByRole("heading", { name: "配合" })
    .locator("..");
  await expect(savedRecipe).toContainText("赤");
  await expect(savedRecipe).toContainText("黄");
  await expect(savedRecipe).toContainText("白");
  await expect(savedRecipe).toContainText("水");
  await expect(savedRecipe.getByText("3単位", { exact: true })).toHaveCount(1);
  await expect(savedRecipe.getByText("2単位", { exact: true })).toHaveCount(2);
  await expect(savedRecipe.getByText("1単位", { exact: true })).toHaveCount(1);
  await expect(recipeDialog.getByText(TEST_COLOR_NOTE)).toBeVisible();
  await recipeDialog.getByRole("button", { name: "閉じる" }).click();

  await page.reload();
  await expect(page.getByTestId("saved-color-0")).toHaveAccessibleName(
    `1番 ${TEST_COLOR_NAME}。選択中。この色を選び直す`,
  );

  await page.getByTestId("saved-color-0").click();
  await expect(page.getByTestId("recipe-dialog")).toHaveCount(0);
  await page.getByTestId("saved-color-0").click();
  const restoredRecipeDialog = page.getByTestId("recipe-dialog");
  await restoredRecipeDialog
    .getByRole("button", { name: "おえかきで使う" })
    .click();

  await expect(page.getByTestId("mode-draw")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(page.getByTestId("drawing-studio")).toBeVisible();
  const drawingColorPicker = page.getByTestId("drawing-color-picker");
  await expect(drawingColorPicker).toBeVisible();
  await expect(drawingColorPicker).toHaveAccessibleName(
    `現在の色は${TEST_COLOR_NAME}。保存パレットから変更`,
  );
  await expect(drawingColorPicker).toHaveAttribute(
    "aria-controls",
    "saved-palette-panel",
  );
  await expect(drawingColorPicker).toContainText("現在の色");
  await expect(drawingColorPicker).toContainText(TEST_COLOR_NAME);
  await expect(drawingColorPicker).toContainText("色を変える");
  const drawingPickerBox = await drawingColorPicker.boundingBox();
  expect(drawingPickerBox?.height ?? 0).toBeGreaterThanOrEqual(44);
});

test.describe("スマホ表示", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });

  test("390x844で保存パレットのドロワーを開閉できる", async ({ page }) => {
    await expect
      .poll(() =>
        page.evaluate(() => ({
          width: window.innerWidth,
          height: window.innerHeight,
        })),
      )
      .toEqual({ width: 390, height: 844 });

    const toggle = page.getByTestId("palette-toggle");
    const palette = page.getByTestId("saved-palette");

    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(palette).not.toHaveClass(/\bis-open\b/);
    await expect(palette).not.toBeInViewport();

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(palette).toHaveClass(/\bis-open\b/);
    await expect(palette).toBeInViewport();

    await palette
      .getByRole("button", { name: "保存パレットを閉じる" })
      .click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(palette).not.toHaveClass(/\bis-open\b/);
    await expect(palette).not.toBeInViewport();
  });

  test("保存色を選ぶと混色画面に戻り、パレットを開き直して同じ色を押すと詳細を開く", async ({
    page,
  }) => {
    await page.getByTestId("material-red").click();
    await page.getByTestId("mix-canvas").press("Enter");
    await page.getByTestId("open-save-color").click();
    const saveDialog = page.getByRole("dialog", { name: "この色を登録" });
    await saveDialog.getByLabel("色の名前").fill("スマホの赤");
    await saveDialog.getByTestId("confirm-save-color").click();

    const toggle = page.getByTestId("palette-toggle");
    const palette = page.getByTestId("saved-palette");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const saved = page.getByTestId("saved-color-0");

    await saved.click();
    await expect(saved).toHaveAttribute("aria-pressed", "true");
    await expect(palette).not.toHaveClass(/\bis-open\b/);
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByTestId("recipe-dialog")).toHaveCount(0);
    await page.getByTestId("mix-canvas").tap();
    await expect(page.getByTestId("recipe-red")).toHaveText("2");

    await toggle.click();
    await saved.click();
    const detail = page.getByTestId("recipe-dialog");
    await expect(detail).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await detail.getByRole("button", { name: "閉じる" }).click();
    await expect(toggle).toBeFocused();
  });
});

test("ぬりえの閉じた領域を塗り、PNGとしてダウンロードできる", async ({
  page,
}) => {
  await page.getByTestId("mode-color").click();
  await expect(page.getByTestId("coloring-studio")).toBeVisible();

  const coloringCanvas = page.getByTestId("coloring-canvas");
  const fillCanvas = coloringCanvas.locator(
    "canvas.coloring-layer--fill",
  );

  await expect
    .poll(() => pixelAt(fillCanvas, 0, 0))
    .toEqual([255, 255, 255, 255]);

  const centerBefore = await pixelAt(fillCanvas, 420, 460);
  const outsideBefore = await pixelAt(fillCanvas, 0, 0);
  expect(centerBefore).toEqual([255, 255, 255, 255]);

  const box = await coloringCanvas.boundingBox();
  expect(box).not.toBeNull();
  await coloringCanvas.click({
    position: {
      x: (box!.width * 420) / 920,
      y: (box!.height * 460) / 720,
    },
  });

  await expect
    .poll(() => pixelAt(fillCanvas, 420, 460))
    .not.toEqual(centerBefore);
  await expect
    .poll(() => pixelAt(fillCanvas, 0, 0))
    .toEqual(outsideBefore);
  await expect(
    page.getByRole("button", { name: "戻す", exact: true }),
  ).toBeEnabled();

  const downloadPromise = page.waitForEvent("download");
  await page
    .getByRole("button", { name: "PNG保存", exact: true })
    .click();
  const download = await downloadPromise;

  expect(download.suggestedFilename()).toBe(
    "カラーレシピぬりえ-bear.png",
  );
  const stream = await download.createReadStream();
  expect(stream).not.toBeNull();
  if (!stream) throw new Error("Downloaded PNG could not be read");

  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const png = Buffer.concat(chunks);
  expect(png.length).toBeGreaterThan(8);
  expect(png.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
});

test("描き直した6枚と恐竜4枚を、それぞれ枠ごとに塗れる", async ({
  page,
}) => {
  await page.getByTestId("mode-color").click();
  const coloringCanvas = page.getByTestId("coloring-canvas");
  const fillCanvas = coloringCanvas.locator("canvas.coloring-layer--fill");
  const templates = [
    ["bear", "くま", 420, 460],
    ["rabbit", "うさぎ", 422, 435],
    ["ribbon", "リボン", 470, 239],
    ["flower", "おはな", 460, 525],
    ["car", "くるま", 440, 235],
    ["cake", "ケーキ", 460, 355],
    ["stegosaurus", "ステゴサウルス", 460, 150],
    ["trex", "ティラノサウルス", 200, 165],
    ["triceratops", "トリケラトプス", 580, 200],
    ["brachiosaurus", "ブラキオサウルス", 485, 386],
  ] as const;

  for (const [id, label, x, y] of templates) {
    const button = page.getByTestId(`coloring-template-${id}`);
    await button.click();
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByText(`${label}の線画を選択中`)).toBeVisible();
    await expect(coloringCanvas).toHaveAttribute("aria-busy", "false");
    await expect
      .poll(() => pixelAt(fillCanvas, x, y))
      .toEqual([255, 255, 255, 255]);

    const before = await pixelAt(fillCanvas, x, y);
    const outside = await pixelAt(fillCanvas, 20, 20);
    await clickCanvasPoint(coloringCanvas, x, y);
    await expect.poll(() => pixelAt(fillCanvas, x, y)).not.toEqual(before);
    await expect.poll(() => pixelAt(fillCanvas, 20, 20)).toEqual(outside);

    await page.getByRole("button", { name: "戻す", exact: true }).click();
    await expect.poll(() => pixelAt(fillCanvas, x, y)).toEqual(before);
  }
});

test("旧版の作品は当時の下絵で再開し、描き直した下絵と別々に保存する", async ({page}) => {
  await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = 920; c.height = 720;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "white"; ctx.fillRect(0, 0, 920, 720);
    ctx.fillStyle = "#2764ae"; ctx.fillRect(396, 201, 28, 25);
    localStorage.setItem("color-recipe:coloring:progress-v2-bear", JSON.stringify({
      sourceId: "bear", updatedAt: new Date().toISOString(), dataUrl: c.toDataURL(),
    }));
    localStorage.setItem("color-recipe:settings:coloring-tools", JSON.stringify({template: "bear"}));
  });
  await page.getByTestId("mode-color").click();
  const host = page.getByTestId("coloring-canvas"), canvas = host.locator(".coloring-layer--fill");
  await expect.poll(() => pixelAt(canvas, 408, 215)).toEqual([39, 100, 174, 255]);
  await page.getByRole("button", { name: "新しい線画を開く" }).click();
  await expect(host).toHaveAttribute("aria-busy", "false");
  await expect.poll(() => pixelAt(canvas, 408, 215)).not.toEqual([39, 100, 174, 255]);
  await clickCanvasPoint(host, 420, 460);
  await expect.poll(() => pixelAt(canvas, 420, 460)).not.toEqual([255, 255, 255, 255]);
  const fresh = await pixelAt(canvas, 420, 460);
  await page.getByRole("button", { name: "以前の作品を開く" }).click();
  await expect.poll(() => pixelAt(canvas, 408, 215)).toEqual([39, 100, 174, 255]);
  await page.getByRole("button", { name: "新しい線画を開く" }).click();
  await expect.poll(() => pixelAt(canvas, 420, 460)).toEqual(fresh);
});

test("おえかきとぬりえは表示だけを拡大縮小し、拡大後も正しい位置を塗れる", async ({
  page,
}) => {
  await page.getByTestId("mode-draw").click();
  const drawingStage = page.getByTestId("drawing-zoom-stage");
  const drawingCanvas = page.getByTestId("drawing-canvas");
  const drawingLayer = drawingCanvas.locator("canvas").first();
  const drawingViewport = page.getByTestId("drawing-viewport");
  const drawingMove = page.getByRole("button", {
    name: "おえかきキャンバスを移動",
  });
  await expect(
    page.getByLabel("おえかきキャンバスの表示倍率"),
  ).toHaveText("100%");
  await expect(drawingMove).toBeDisabled();
  const drawingBefore = await drawingStage.boundingBox();
  expect(drawingBefore).not.toBeNull();

  await page
    .getByRole("button", { name: "おえかきキャンバスを拡大" })
    .click();
  await expect(
    page.getByLabel("おえかきキャンバスの表示倍率"),
  ).toHaveText("125%");
  await expect(drawingMove).toBeEnabled();
  const drawingAfter = await drawingStage.boundingBox();
  expect(drawingAfter).not.toBeNull();
  expect(drawingAfter!.width / drawingBefore!.width).toBeCloseTo(1.25, 1);
  await expect(drawingLayer).toHaveAttribute("width", "1000");
  await expect(drawingLayer).toHaveAttribute("height", "700");

  const drawingPixelBefore = await pixelAt(drawingLayer, 500, 350);
  await drawingCanvas.click({
    position: {
      x: drawingAfter!.width / 2,
      y: drawingAfter!.height / 2,
    },
  });
  await expect
    .poll(() => pixelAt(drawingLayer, 500, 350))
    .not.toEqual(drawingPixelBefore);
  await drawingMove.click();
  await expect(drawingMove).toHaveAttribute("aria-pressed", "true");
  await drawingViewport.focus();
  const scrollLeftBefore = await drawingViewport.evaluate(
    (element) => element.scrollLeft,
  );
  await drawingViewport.press("ArrowRight");
  await expect
    .poll(() =>
      drawingViewport.evaluate((element) => element.scrollLeft),
    )
    .toBeGreaterThan(scrollLeftBefore);
  await page
    .getByRole("button", { name: "おえかきキャンバスを全体表示に戻す" })
    .click();
  await expect(
    page.getByLabel("おえかきキャンバスの表示倍率"),
  ).toHaveText("100%");
  await expect(drawingMove).toBeDisabled();
  await expect(drawingMove).toHaveAttribute("aria-pressed", "false");

  await page.getByTestId("mode-color").click();
  const coloringStage = page.getByTestId("coloring-zoom-stage");
  const coloringCanvas = page.getByTestId("coloring-canvas");
  const fillCanvas = coloringCanvas.locator("canvas.coloring-layer--fill");
  const coloringBefore = await coloringStage.boundingBox();
  expect(coloringBefore).not.toBeNull();
  await page
    .getByRole("button", { name: "ぬりえキャンバスを拡大" })
    .click();
  await expect(
    page.getByLabel("ぬりえキャンバスの表示倍率"),
  ).toHaveText("125%");
  const coloringAfter = await coloringStage.boundingBox();
  expect(coloringAfter).not.toBeNull();
  expect(coloringAfter!.width / coloringBefore!.width).toBeCloseTo(1.25, 1);
  await expect(fillCanvas).toHaveAttribute("width", "920");
  await expect(fillCanvas).toHaveAttribute("height", "720");

  const fillBefore = await pixelAt(fillCanvas, 420, 460);
  await clickCanvasPoint(coloringCanvas, 420, 460);
  await expect
    .poll(() => pixelAt(fillCanvas, 420, 460))
    .not.toEqual(fillBefore);
});

test("大きすぎる画像と偽装画像を線画として保存しない", async ({ page }) => {
  await page.getByTestId("mode-color").click();
  const upload = page.getByTestId("coloring-upload");

  await upload.setInputFiles({
    name: "oversized.png",
    mimeType: "image/png",
    buffer: Buffer.alloc(8 * 1024 * 1024 + 1),
  });
  await expect(
    page.getByText("画像は8MB以下のファイルを選んでください"),
  ).toBeVisible();

  await upload.setInputFiles({
    name: "spoofed.png",
    mimeType: "image/png",
    buffer: Buffer.from("not a png"),
  });
  await expect(
    page.getByText("画像を読み込めませんでした。別の画像を選んでください"),
  ).toBeVisible();
  await expect(page.getByText("読み込んだ線画を選択中")).toHaveCount(0);
});

test("透明背景の線画でも、余白を線にせず枠内だけを一括で塗る", async ({
  page,
}) => {
  const transparentLineArt = await createTransparentLineArtPng(page);
  await page.getByTestId("mode-color").click();
  await page
    .getByTestId("coloring-upload")
    .setInputFiles({
      name: "transparent-frame.png",
      mimeType: "image/png",
      buffer: transparentLineArt,
    });

  const coloringCanvas = page.getByTestId("coloring-canvas");
  const fillCanvas = coloringCanvas.locator("canvas.coloring-layer--fill");
  const lineCanvas = coloringCanvas.locator("canvas.coloring-layer--line");
  await expect
    .poll(async () => (await pixelAt(lineCanvas, 0, 0))[3])
    .toBe(0);
  await expect
    .poll(async () => (await pixelAt(lineCanvas, 184, 360))[3])
    .toBeGreaterThan(0);

  const outsideBefore = await pixelAt(fillCanvas, 20, 20);
  await clickCanvasPoint(coloringCanvas, 20, 20);
  await expect(page.getByText(/線のすき間が大きいため塗れません/)).toBeVisible();
  await expect
    .poll(() => pixelAt(fillCanvas, 20, 20))
    .toEqual(outsideBefore);

  const insideBefore = await pixelAt(fillCanvas, 460, 360);
  await clickCanvasPoint(coloringCanvas, 460, 360);
  await expect
    .poll(() => pixelAt(fillCanvas, 460, 360))
    .not.toEqual(insideBefore);
  await expect
    .poll(() => pixelAt(fillCanvas, 20, 20))
    .toEqual(outsideBefore);
});

test("読み込んだ線画ごとに進捗を分け、ブラシ設定とUndo・Redo結果を再読込できる", async ({
  page,
}) => {
  await page.addInitScript(({now}) => { Date.now = () => now; }, {now: Date.now()});
  const squareLineArt = await createLineArtPng(page, "square");
  const circleLineArt = await createLineArtPng(page, "circle");

  await page.getByTestId("mode-color").click();
  await page
    .getByTestId("coloring-upload")
    .setInputFiles({
      name: "square.png",
      mimeType: "image/png",
      buffer: squareLineArt,
    });
  await expect(page.getByText("読み込んだ線画を選択中")).toBeVisible();

  const fillControls = page.locator(
    '#coloring-inspector input[type="range"]',
  );
  await expect(fillControls).toHaveCount(2);
  await fillControls.nth(0).fill("41");
  await fillControls.nth(1).fill("4");
  await page
    .getByRole("button", { name: "ブラシで塗る", exact: true })
    .click();
  const brushSize = page.locator(
    '#coloring-inspector input[type="range"]',
  );
  await brushSize.fill("62");

  const coloringCanvas = page.getByTestId("coloring-canvas");
  const fillCanvas = coloringCanvas.locator(
    "canvas.coloring-layer--fill",
  );
  await expect
    .poll(() => pixelAt(fillCanvas, 100, 100))
    .toEqual([255, 255, 255, 255]);

  const squareBefore = await pixelAt(fillCanvas, 100, 100);
  await clickCanvasPoint(coloringCanvas, 100, 100);
  await expect
    .poll(() => pixelAt(fillCanvas, 100, 100))
    .not.toEqual(squareBefore);
  const squarePainted = await pixelAt(fillCanvas, 100, 100);

  await page.getByRole("button", { name: "戻す", exact: true }).click();
  await expect
    .poll(() => pixelAt(fillCanvas, 100, 100))
    .toEqual(squareBefore);
  await page.getByRole("button", { name: "やり直す", exact: true }).click();
  await expect
    .poll(() => pixelAt(fillCanvas, 100, 100))
    .toEqual(squarePainted);
  await expect(page.getByText("進み具合を保存しました")).toBeVisible();

  await page
    .getByTestId("coloring-upload")
    .setInputFiles({
      name: "circle.png",
      mimeType: "image/png",
      buffer: circleLineArt,
    });
  await expect
    .poll(() => pixelAt(fillCanvas, 100, 100))
    .toEqual(squareBefore);

  await clickCanvasPoint(coloringCanvas, 180, 100);
  const circlePainted = await pixelAt(fillCanvas, 180, 100);
  expect(circlePainted).not.toEqual(squareBefore);
  await expect(page.getByText("進み具合を保存しました")).toBeVisible();
  await page.waitForTimeout(300);

  await page.reload();
  await page.getByTestId("mode-color").click();
  await expect(
    page.getByRole("button", { name: "ブラシで塗る", exact: true }),
  ).toHaveAttribute("aria-pressed", "true");
  await expect(
    page.locator('#coloring-inspector input[type="range"]'),
  ).toHaveValue("62");
  // Physical PNG planes quantise material, with at most two display levels
  // of error. Undo/Redo above remains an exact in-memory pixel comparison.
  await expect.poll(async () => {
    const pixel = await pixelAt(fillCanvas, 180, 100);
    return Math.max(...pixel.map((value, index) => Math.abs(value - circlePainted[index])));
  }).toBeLessThanOrEqual(2);
  await expect
    .poll(() => pixelAt(fillCanvas, 100, 100))
    .toEqual(squareBefore);

  await page
    .getByRole("button", { name: "タップで枠内を塗る", exact: true })
    .click();
  const restoredFillControls = page.locator(
    '#coloring-inspector input[type="range"]',
  );
  await expect(restoredFillControls.nth(0)).toHaveValue("41");
  await expect(restoredFillControls.nth(1)).toHaveValue("4");

  await page
    .getByTestId("coloring-upload")
    .setInputFiles({
      name: "square-again.png",
      mimeType: "image/png",
      buffer: squareLineArt,
    });
  await expect.poll(async () => {
    const pixel = await pixelAt(fillCanvas, 100, 100);
    return Math.max(...pixel.map((value, index) => Math.abs(value - squarePainted[index])));
  }).toBeLessThanOrEqual(2);
});

test("ブラシは顔料を拾って引き伸ばし、戻すと元の形になる", async ({ page }) => {
  await addUnits(page, "red", 1);
  const surface = page.getByTestId("mix-canvas");
  const source = surface.locator(".paint-layer--source");
  const preview = surface.locator(".paint-layer--gesture-preview");
  const shape = (layer: Locator) => layer.evaluate(el => (el as HTMLCanvasElement).toDataURL());
  const before = await shape(source);
  await page.getByRole("button", { name: "ブラシを選ぶ" }).click();
  const box = (await source.boundingBox())!;
  const y = box.y + box.height * .5;
  await page.mouse.move(box.x + box.width * .48, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * .61, y, { steps: 6 });
  await expect(surface).toHaveAttribute("data-live-preview", "true");
  const during = await shape(preview);
  expect(during).not.toBe(before);
  await page.mouse.up();
  await expect.poll(async () => (await shape(source)) === during).toBe(true);
  await expect(page.getByTestId("recipe-red")).toHaveText("1");
  await page.getByTestId("undo").click();
  await expect.poll(async () => (await shape(source)) === before).toBe(true);
  await page.getByTestId("redo").click();
  await expect.poll(async () => (await shape(source)) === during).toBe(true);
});

test("パレットアイコンから絞った筋は保存・再読込後も同じ形になる", async ({ page }) => {
  const surface = page.getByTestId("mix-canvas");
  const canvas = surface.locator(".paint-layer--source");
  for (const pigment of ["red", "blue", "yellow", "white", "black"]) {
    await expect(page.getByTestId(`material-${pigment}`).locator(`.paint-swatch[data-pigment="${pigment}"]`)).toBeVisible();
  }
  const dock = await page.getByTestId("material-blue").boundingBox();
  const rect = (await canvas.boundingBox())!;
  await page.mouse.move(dock!.x + dock!.width / 2, dock!.y + dock!.height / 2);
  await page.mouse.down();
  await page.mouse.move(rect.x + rect.width * .38, rect.y + rect.height * .55);
  await expect(page.locator(".palette-in-hand")).toHaveAttribute("data-squeezing", "true");
  await expect(page.locator('.palette-in-hand .paint-swatch[data-pigment="blue"]')).toBeVisible();
  const units = page.getByTestId("recipe-blue");
  await expect.poll(async () => Number(await units.textContent())).toBeGreaterThan(.25);
  await page.mouse.move(rect.x + rect.width * .63, rect.y + rect.height * .55, {steps: 16});
  await page.mouse.up();
  await expect(page.locator(".palette-in-hand")).toHaveCount(0);
  const texture = await canvas.evaluate(el => (el as HTMLCanvasElement).toDataURL());
  const amount = await units.textContent();
  const readStrand = () => canvas.evaluate(el => {
    const c = el as HTMLCanvasElement, ctx = c.getContext("2d")!;
    return [.38,.48,.58,.63].map(x => ctx.getImageData(c.width*x,c.height*.55,1,1).data[3]);
  });
  const alpha = await readStrand();
  expect(Math.min(...alpha)).toBeGreaterThan(0);
  await page.getByTestId("undo").click();
  await expect(units).toHaveCount(0);
  await page.getByTestId("redo").click();
  await expect(units).toHaveText(amount!);
  await expect.poll(() => canvas.evaluate(el => (el as HTMLCanvasElement).toDataURL())).toBe(texture);
  await page.getByTestId("open-save-color").click();
  await page.getByRole("dialog").getByLabel("色の名前").fill("絞った青");
  await page.getByTestId("confirm-save-color").click();
  await expect(page.getByTestId("saved-color-0")).toBeVisible();
  await expect.poll(() => page.evaluate(() => {
    const stored = JSON.parse(localStorage.getItem("color-recipe:colors:all") ?? "[]");
    return stored[0]?.steps.some((step: {tubeFrom?: unknown}) => step.tubeFrom);
  })).toBe(true);
  await page.reload();
  await expect(page.getByTestId("saved-color-0")).toHaveAccessibleName(/絞った青/);
  await page.getByTestId("saved-color-0").click();
  if (!(await page.getByTestId("recipe-dialog").isVisible())) await page.getByTestId("saved-color-0").click();
  await page.getByRole("button", {name: "もう一度つくる"}).click();
  // The toolbar can change the canvas height after a colour is registered.
  await expect.poll(async () => Math.min(...await readStrand())).toBeGreaterThan(0);
  await page.getByTestId("mix-all").click();
  await expect(units).toHaveText(amount!);
});

test("水を足さない絵の具はレシピ見本と同じ芯色に上からのつやと下側の影がつく", async ({page}) => {
  const surface = page.getByTestId("mix-canvas");
  await page.getByTestId("material-red").click();
  await surface.press("Enter");
  const source = surface.locator(".paint-layer--source");
  const profile = await source.evaluate(el => {
    const c = el as HTMLCanvasElement, ctx = c.getContext("2d")!;
    const {data} = ctx.getImageData(0, 0, c.width, c.height);
    let top = c.height, bottom = 0, left = c.width, right = 0;
    for (let y = 0; y < c.height; y++) for (let x = 0; x < c.width; x++) {
      if (data[(y * c.width + x) * 4 + 3] < 250) continue;
      top = Math.min(top, y); bottom = Math.max(bottom, y);
      left = Math.min(left, x); right = Math.max(right, x);
    }
    const cx = Math.round((left + right) / 2), cy = Math.round((top + bottom) / 2);
    const center = Array.from(ctx.getImageData(cx, cy, 1, 1).data);
    let glint = 0, shadow = 255;
    for (let y = top; y <= bottom; y++) for (let x = left; x <= right; x++) {
      const i = (y * c.width + x) * 4;
      if (data[i + 3] < 250) continue;
      if (x < cx && y < cy) glint = Math.max(glint, data[i + 1]);
      if (x > cx && y > cy) shadow = Math.min(shadow, data[i]);
    }
    return { center, glint, shadow };
  });
  expect(profile.center[3]).toBe(255);
  expect(Math.abs(profile.center[0] - 189)).toBeLessThanOrEqual(2);
  expect(Math.max(...profile.center.slice(1, 3))).toBeLessThanOrEqual(23);
  expect(profile.glint).toBeGreaterThan(80);
  expect(profile.shadow).toBeLessThan(profile.center[0] - 25);
});
