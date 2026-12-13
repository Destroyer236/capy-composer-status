import { chromium } from "playwright-core";

const url = "http://127.0.0.1:8899/thread/TESTTHREAD0123456789";
const out = "D:/capy/plugins/capy-composer-status/test";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1200, height: 700 }, deviceScaleFactor: 2 });

const errors = [];
page.on("console", (m) => {
  if (m.type() === "error") errors.push("console: " + m.text());
});
page.on("pageerror", (e) => errors.push("pageerror: " + e.message));

await page.goto(url, { waitUntil: "load" });
await page.waitForTimeout(3000);

const composer = await page.locator('.dockbox [data-slot="composer"]').boundingBox();
const viewer = await page.locator('.viewer [data-slot="composer"]').boundingBox();
const dockBox = await page.locator('.dockbox[data-slot="composer-dock"]').boundingBox();
const bar = await page.locator("#capy-statusbar-host .csb-bar").boundingBox();
const barInner = await page.locator("#capy-statusbar-host .csb-bar").evaluate((el) => {
  const range = document.createRange();
  range.selectNodeContents(el);
  const r = range.getBoundingClientRect();
  return { left: r.left, right: r.right, width: r.width, top: r.top, bottom: r.bottom };
});
const rowLeft = await page.locator(".dockbox .statusrow .chip").first().boundingBox();
const rowRight = await page.locator(".dockbox .statusrow .chip").last().boundingBox();
const barText = await page.locator("#capy-statusbar-host .csb-items").innerText();
const fetches = await page.evaluate(() => window.__mockFetches || []);
await page.screenshot({ path: out + "/shot-1-bar.png" });

await page.mouse.move(bar.x + 40, bar.y + bar.height / 2);
await page.waitForTimeout(400);
const tipOpen = await page.locator("#capy-statusbar-host .csb-tip").getAttribute("data-open");
const tipText = await page.locator("#capy-statusbar-host .csb-tip").innerText();
await page.screenshot({ path: out + "/shot-2-tooltip.png" });

await page.mouse.move(10, 10);
await page.click("#capy-statusbar-host .csb-act");
await page.waitForTimeout(300);
const setupOpen = await page.locator("#capy-statusbar-host .csb-setup").getAttribute("data-open");
await page.screenshot({ path: out + "/shot-3-setup.png" });

// 清掉 key 再看无 key 状态
const nokeyText = "(skipped)";
await page.screenshot({ path: out + "/shot-4-nokey.png" });

// 窄窗口检查
await page.setViewportSize({ width: 640, height: 620 });
await page.waitForTimeout(500);
const barNarrow = await page.locator("#capy-statusbar-host .csb-bar").boundingBox();
const narrowText = await page.locator("#capy-statusbar-host .csb-items").innerText();
const debug = await page.evaluate(() => (window.__capyStatusbarDebug ? window.__capyStatusbarDebug() : null));
const chipRects = await page.evaluate(() => Array.from(document.querySelectorAll(".dockbox .statusrow .chip")).map((c) => { const r = c.getBoundingClientRect(); return { left: Math.round(r.left), right: Math.round(r.right) }; }));
const railRect = await page.locator('.dockbox [data-slot="composer-rail"]').boundingBox();
const narrowOverlap = await page.evaluate(() => {
  const bar = document.querySelector("#capy-statusbar-host .csb-bar");
  if (!bar) return null;
  const range = document.createRange();
  range.selectNodeContents(bar);
  const inner = range.getBoundingClientRect();
  const chips = Array.from(document.querySelectorAll(".dockbox .statusrow .chip"));
  const last = chips[chips.length - 1];
  const first = chips[0];
  const hits = chips.filter((c) => {
    const r = c.getBoundingClientRect();
    return inner.left < r.right && inner.right > r.left;
  });
  return { innerWidth: Math.round(inner.width), firstRight: Math.round(first.getBoundingClientRect().right), lastLeft: Math.round(last.getBoundingClientRect().left), hits: hits.length };
});
await page.screenshot({ path: out + "/shot-5-narrow.png" });

await browser.close();

console.log(
  JSON.stringify(
    {
      barText,
      barBox: bar ? { x: Math.round(bar.x), y: Math.round(bar.y), w: Math.round(bar.width), h: Math.round(bar.height) } : null,
      cardBottom: Math.round(composer.y + composer.height),
      dockBottom: Math.round(dockBox.y + dockBox.height),
      barVertCenter: bar ? Math.round(bar.y + bar.height / 2) : null,
      stripVertCenter: Math.round((composer.y + composer.height + dockBox.y + dockBox.height) / 2),
      barCenterX: barInner ? Math.round((barInner.left + barInner.right) / 2) : null,
      composerCenterX: Math.round(composer.x + composer.width / 2),
      overlapLeftChip: barInner && rowLeft ? barInner.left < rowLeft.x + rowLeft.width && barInner.right > rowLeft.x : null,
      overlapRightChip: barInner && rowRight ? barInner.left < rowRight.x + rowRight.width && barInner.right > rowRight.x : null,
      barWidthVsComposer: bar && composer ? Math.round(bar.width) + " / " + Math.round(composer.width) : null,
      viewerComposerY: viewer ? Math.round(viewer.y) : null,
      viewerOverlap: bar && viewer ? bar.y < viewer.y + viewer.height && bar.y + bar.height > viewer.y : null,
      fetches: fetches.map((f) => ({ url: f.url.replace("https://api.capy.ai", ""), authOk: f.auth === "Bearer test-key" })),
      tipOpen,
      tipText,
      setupOpen,
      nokeyText,
      narrowBar: barNarrow ? Math.round(barNarrow.x) + "," + Math.round(barNarrow.width) : null,
      narrowText,
      debug,
      chipRects,
      railRect: railRect ? { x: Math.round(railRect.x), w: Math.round(railRect.width) } : null,
      narrowOverlap,
      errors
    },
    null,
    1
  )
);
