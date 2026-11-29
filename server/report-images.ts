// Turns full-page screenshots into small previews for the status report, and
// prints the report to PDF. Uses the Chromium that AsBuilt already installs,
// in a page that can't reach the network. Best effort: if anything here fails,
// the report is still made, just without previews or a PDF.
import { readFileSync, writeFileSync } from "node:fs";

const WIDTH = 720;
const MAX_HEIGHT = 480;

export async function previewsAndPdf(
  shots: string[],
  render: (images: Map<string, string>, print?: boolean) => string,
  pdfPath?: string,
) {
  const images = new Map<string, string>();
  let pdf = false;
  let browser: import("playwright").Browser | undefined;
  try {
    const { chromium } = await import("playwright");
    browser = await chromium.launch();
    const context = await browser.newContext({ offline: true });
    const page = await context.newPage();
    // Nothing in the report or the previews may load anything from anywhere.
    await page.route("**/*", (route) => route.abort());
    await page.setContent("<!doctype html><body></body>");
    for (const file of [...new Set(shots)]) {
      try {
        const bytes = readFileSync(file);
        if (bytes.length > 25_000_000) continue;
        const uri = await page.evaluate(
          async ({ src, width, maxHeight }) => {
            const img = new Image();
            img.src = src;
            await img.decode();
            const scale = Math.min(1, width / img.naturalWidth);
            const w = Math.round(img.naturalWidth * scale);
            const h = Math.min(Math.round(img.naturalHeight * scale), maxHeight);
            const canvas = document.createElement("canvas");
            canvas.width = w;
            canvas.height = h;
            const ctx = canvas.getContext("2d")!;
            ctx.fillStyle = "#fff";
            ctx.fillRect(0, 0, w, h);
            // Keep the top of the page: that's what a reader recognizes.
            ctx.drawImage(img, 0, 0, img.naturalWidth, h / scale, 0, 0, w, h);
            return canvas.toDataURL("image/jpeg", 0.74);
          },
          {
            src: `data:image/png;base64,${bytes.toString("base64")}`,
            width: WIDTH,
            maxHeight: MAX_HEIGHT,
          },
        );
        if (uri.startsWith("data:image/jpeg;base64,")) images.set(file, uri);
      } catch {}
    }
    const html = render(images);
    if (pdfPath) {
      try {
        const print = await context.newPage();
        await print.route("**/*", (route) => route.abort());
        await print.setContent(render(images, true), { waitUntil: "load" });
        await print.emulateMedia({ media: "print" });
        writeFileSync(
          pdfPath,
          await print.pdf({ format: "Letter", printBackground: true }),
        );
        pdf = true;
      } catch {}
    }
    return { html, pdf, previews: images.size };
  } catch {
    return { html: render(images), pdf, previews: images.size };
  } finally {
    await browser?.close().catch(() => {});
  }
}
