// server.ts
import dotenv from "dotenv";
import express from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { GoogleGenAI } from "@google/genai";
dotenv.config();
var __filename = fileURLToPath(import.meta.url);
var __dirname = path.dirname(__filename);
var PORT = Number(process.env.PORT) || 3e3;
var isProd = process.env.NODE_ENV === "production";
var ALLOWED_MIME_TYPES = /* @__PURE__ */ new Set(["image/jpeg", "image/png", "image/webp"]);
var REFERENCE_FILES = {
  ROSEY: "20261225_174145_ad5cf518.jpg",
  ROX: "20261225_174138_2910ebf9.jpg"
};
function loadReferenceBase64(filename) {
  const candidates = [
    path.resolve(__dirname, "public/assets/aistudio", filename),
    path.resolve(__dirname, "dist/assets/aistudio", filename)
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath).toString("base64");
    }
  }
  throw new Error(`Reference QR image not found: ${filename}`);
}
var cachedRefs = null;
function getReferences() {
  if (!cachedRefs) {
    cachedRefs = {
      ROSEY: loadReferenceBase64(REFERENCE_FILES.ROSEY),
      ROX: loadReferenceBase64(REFERENCE_FILES.ROX)
    };
  }
  return cachedRefs;
}
var ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { "User-Agent": "aistudio-build" } }
});
var VERIFY_SYSTEM_INSTRUCTION = `You are a strict visual QR-pattern verifier for the VPAY app.
You will be given three images:
- Reference Image 1: Official hand-drawn QR pattern belonging to **ROSEY**.
- Reference Image 2: Official hand-drawn QR pattern belonging to **ROX**.
- Candidate Image 3: A photo or camera snapshot submitted by a user.

Your task is to determine whether the PRIMARY, centered square drawing in Candidate Image 3 shows **ROSEY**'s pattern, **ROX**'s pattern, or **NONE**.

Strict matching rules:
1. Ignore the background (brown cloth, desk, hand, screen bezel, room lighting), crop framing, slight perspective skew, partial slivers of other cards near the photo edge, and ANY rotation (0\xB0, 90\xB0, 180\xB0, 270\xB0, or mirrored/selfie flip). Compare ONLY the drawn ink lines inside the main square paper.
2. Key distinguishing landmarks:
   - **ROSEY** (Reference 1): Sharp straight 90-degree angular maze segments across the square, a tiny trident / "W" / 3-prong E-like box motif inside one quadrant (near the upper-left-center in the reference), a long straight line along one side edge, and sharp L-shaped/stacked corners (3 nested right-angle marks at one corner). NO big rounded sweeping snake/boot/U-loop across the center.
   - **ROX** (Reference 2): Prominent **large rounded, curved snake/boot/hook-shaped continuous ribbon with smooth rounded U-turn bends** sweeping through the central area, an S-shaped boxy zigzag near one corner, and a T-shape near the opposite side. NO tiny 3-prong trident/"W" box motif.
3. Return **"NONE"** if:
   - The candidate is a blank wall, face, hand, desk, keyboard, text, unrelated drawing, random photo, or too blurry/unreadable to see the drawn ink lines clearly.
   - The candidate is a standard pixelated black-and-white ISO QR code or barcode.
   - You are not genuinely confident it matches either ROSEY or ROX.
4. Set confidence from 0.0 to 1.0 accurately. Only give >= 0.75 when the drawn line structure genuinely matches that exact reference pattern.
5. Output ONLY valid JSON matching the requested schema.`;
async function startServer(port = PORT) {
  const app = express();
  app.use(express.json({ limit: "8mb" }));
  app.post("/api/verify-qr", async (req, res) => {
    try {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        res.status(500).json({
          error: "GEMINI_API_KEY is not configured on the server."
        });
        return;
      }
      const rawBase64 = typeof req.body?.imageBase64 === "string" ? req.body.imageBase64.trim() : "";
      const rawMime = typeof req.body?.mimeType === "string" ? req.body.mimeType.trim().toLowerCase() : "image/jpeg";
      if (!rawBase64) {
        res.status(400).json({ error: "Missing image data." });
        return;
      }
      const mimeType = ALLOWED_MIME_TYPES.has(rawMime) ? rawMime : "image/jpeg";
      const cleanedBase64 = rawBase64.replace(/^data:image\/[a-zA-Z+]+;base64,/, "");
      if (cleanedBase64.length < 100 || cleanedBase64.length > 75e5) {
        res.status(400).json({ error: "Image size is out of supported bounds." });
        return;
      }
      const refs = getReferences();
      const interaction = await ai.interactions.create({
        model: "gemini-helium",
        system_instruction: VERIFY_SYSTEM_INSTRUCTION,
        generation_config: {
          thinking_level: "low"
        },
        input: [
          { type: "text", text: "Reference Image 1 \u2014 Official ROSEY QR pattern:" },
          { type: "image", mime_type: "image/jpeg", data: refs.ROSEY },
          { type: "text", text: "Reference Image 2 \u2014 Official ROX QR pattern:" },
          { type: "image", mime_type: "image/jpeg", data: refs.ROX },
          { type: "text", text: "Candidate Image 3 \u2014 Determine if this matches ROSEY, ROX, or NONE:" },
          { type: "image", mime_type: mimeType, data: cleanedBase64 }
        ],
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: {
            type: "object",
            properties: {
              match: {
                type: "string",
                enum: ["ROSEY", "ROX", "NONE"],
                description: "Which official VPAY QR drawing matches the candidate, or NONE."
              },
              confidence: {
                type: "number",
                description: "Confidence score between 0.0 and 1.0."
              },
              reason: {
                type: "string",
                description: "Brief one-sentence explanation of the visual match or mismatch."
              }
            },
            required: ["match", "confidence", "reason"]
          }
        },
        store: false
      });
      const rawText = interaction.output_text?.trim() || "";
      if (!rawText) {
        res.status(502).json({ error: "Empty verification response." });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        res.status(502).json({ error: "Could not parse verification response." });
        return;
      }
      const rawMatch = parsed.match === "ROSEY" || parsed.match === "ROX" ? parsed.match : "NONE";
      const confidence = typeof parsed.confidence === "number" && Number.isFinite(parsed.confidence) ? Math.max(0, Math.min(1, parsed.confidence)) : 0;
      const reason = typeof parsed.reason === "string" ? parsed.reason : "";
      const finalMatch = rawMatch !== "NONE" && confidence >= 0.72 ? rawMatch : "NONE";
      res.json({
        match: finalMatch,
        confidence,
        reason
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "QR verification failed.";
      console.error("[verify-qr error]", msg);
      res.status(500).json({ error: msg });
    }
  });
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa"
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, "dist");
    app.use(express.static(distPath));
    app.get("*", (_req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }
  return new Promise((resolve) => {
    const server = app.listen(port, "0.0.0.0", () => {
      console.log(`VPAY server running at http://localhost:${port}`);
      resolve(server);
    });
  });
}
var isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  startServer().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}
export {
  startServer
};
