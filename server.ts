import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import { CATALOG_BY_ID, CATALOG_SIZE, RARITY_NAMES, SUBCATEGORIES } from './marketplace/catalog';
import { queryItems } from './marketplace/query';
import {
  buyCatalogItem,
  buyListing as buyPlayerListing,
  cancelListing,
  createListing,
  getItemTransactions,
  getState,
  setBalance,
  syncBalances,
  toggleWishlist,
} from './marketplace/store';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const isProd = process.env.NODE_ENV === 'production';

const ALLOWED_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);

const REFERENCE_FILES = {
  ROSEY: '20261225_174145_ad5cf518.jpg',
  ROX: '20261225_174138_2910ebf9.jpg',
} as const;

function loadReferenceBase64(filename: string): string {
  const candidates = [
    path.resolve(__dirname, 'public/assets/aistudio', filename),
    path.resolve(__dirname, 'dist/assets/aistudio', filename),
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      return fs.readFileSync(filePath).toString('base64');
    }
  }
  throw new Error(`Reference QR image not found: ${filename}`);
}

let cachedRefs: { ROSEY: string; ROX: string } | null = null;
function getReferences(): { ROSEY: string; ROX: string } {
  if (!cachedRefs) {
    cachedRefs = {
      ROSEY: loadReferenceBase64(REFERENCE_FILES.ROSEY),
      ROX: loadReferenceBase64(REFERENCE_FILES.ROX),
    };
  }
  return cachedRefs;
}

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const VERIFY_SYSTEM_INSTRUCTION = `You are a strict visual QR-pattern verifier for the VPAY app.
You will be given three images:
- Reference Image 1: Official hand-drawn QR pattern belonging to **ROSEY**.
- Reference Image 2: Official hand-drawn QR pattern belonging to **ROX**.
- Candidate Image 3: A photo or camera snapshot submitted by a user.

Your task is to determine whether the PRIMARY, centered square drawing in Candidate Image 3 shows **ROSEY**'s pattern, **ROX**'s pattern, or **NONE**.

Strict matching rules:
1. Ignore the background (brown cloth, desk, hand, screen bezel, room lighting), crop framing, slight perspective skew, partial slivers of other cards near the photo edge, and ANY rotation (0°, 90°, 180°, 270°, or mirrored/selfie flip). Compare ONLY the drawn ink lines inside the main square paper.
2. Key distinguishing landmarks:
   - **ROSEY** (Reference 1): Sharp straight 90-degree angular maze segments across the square, a tiny trident / "W" / 3-prong E-like box motif inside one quadrant (near the upper-left-center in the reference), a long straight line along one side edge, and sharp L-shaped/stacked corners (3 nested right-angle marks at one corner). NO big rounded sweeping snake/boot/U-loop across the center.
   - **ROX** (Reference 2): Prominent **large rounded, curved snake/boot/hook-shaped continuous ribbon with smooth rounded U-turn bends** sweeping through the central area, an S-shaped boxy zigzag near one corner, and a T-shape near the opposite side. NO tiny 3-prong trident/"W" box motif.
3. Return **"NONE"** if:
   - The candidate is a blank wall, face, hand, desk, keyboard, text, unrelated drawing, random photo, or too blurry/unreadable to see the drawn ink lines clearly.
   - The candidate is a standard pixelated black-and-white ISO QR code or barcode.
   - You are not genuinely confident it matches either ROSEY or ROX.
4. Set confidence from 0.0 to 1.0 accurately. Only give >= 0.75 when the drawn line structure genuinely matches that exact reference pattern.
5. Output ONLY valid JSON matching the requested schema.`;

export async function startServer(port = PORT) {
  const app = express();
  app.use(express.json({ limit: '8mb' }));

  app.post('/api/verify-qr', async (req, res) => {
    try {
      const apiKey = process.env.GEMINI_API_KEY;
      if (!apiKey) {
        res.status(500).json({
          error: 'GEMINI_API_KEY is not configured on the server.',
        });
        return;
      }

      const rawBase64 = typeof req.body?.imageBase64 === 'string' ? req.body.imageBase64.trim() : '';
      const rawMime = typeof req.body?.mimeType === 'string' ? req.body.mimeType.trim().toLowerCase() : 'image/jpeg';

      if (!rawBase64) {
        res.status(400).json({ error: 'Missing image data.' });
        return;
      }

      const mimeType = ALLOWED_MIME_TYPES.has(rawMime) ? rawMime : 'image/jpeg';
      const cleanedBase64 = rawBase64.replace(/^data:image\/[a-zA-Z+]+;base64,/, '');

      if (cleanedBase64.length < 100 || cleanedBase64.length > 7_500_000) {
        res.status(400).json({ error: 'Image size is out of supported bounds.' });
        return;
      }

      const refs = getReferences();

      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        system_instruction: VERIFY_SYSTEM_INSTRUCTION,
        generation_config: {
          thinking_level: 'low',
        },
        input: [
          { type: 'text', text: 'Reference Image 1 — Official ROSEY QR pattern:' },
          { type: 'image', mime_type: 'image/jpeg', data: refs.ROSEY },
          { type: 'text', text: 'Reference Image 2 — Official ROX QR pattern:' },
          { type: 'image', mime_type: 'image/jpeg', data: refs.ROX },
          { type: 'text', text: 'Candidate Image 3 — Determine if this matches ROSEY, ROX, or NONE:' },
          { type: 'image', mime_type: mimeType, data: cleanedBase64 },
        ],
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              match: {
                type: 'string',
                enum: ['ROSEY', 'ROX', 'NONE'],
                description: 'Which official VPAY QR drawing matches the candidate, or NONE.',
              },
              confidence: {
                type: 'number',
                description: 'Confidence score between 0.0 and 1.0.',
              },
              reason: {
                type: 'string',
                description: 'Brief one-sentence explanation of the visual match or mismatch.',
              },
            },
            required: ['match', 'confidence', 'reason'],
          },
        },
        store: false,
      });

      const rawText = interaction.output_text?.trim() || '';
      if (!rawText) {
        res.status(502).json({ error: 'Empty verification response.' });
        return;
      }

      let parsed: { match?: string; confidence?: number; reason?: string };
      try {
        parsed = JSON.parse(rawText);
      } catch {
        res.status(502).json({ error: 'Could not parse verification response.' });
        return;
      }

      const rawMatch =
        parsed.match === 'ROSEY' || parsed.match === 'ROX' ? parsed.match : 'NONE';
      const confidence =
        typeof parsed.confidence === 'number' && Number.isFinite(parsed.confidence)
          ? Math.max(0, Math.min(1, parsed.confidence))
          : 0;
      const reason = typeof parsed.reason === 'string' ? parsed.reason : '';

      // Require solid confidence so random drawings or blurry frames don't misidentify
      const finalMatch = rawMatch !== 'NONE' && confidence >= 0.72 ? rawMatch : 'NONE';

      res.json({
        match: finalMatch,
        confidence,
        reason,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'QR verification failed.';
      console.error('[verify-qr error]', msg);
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/marketplace/meta', (_req, res) => {
    res.json({
      catalogSize: CATALOG_SIZE,
      rarities: RARITY_NAMES,
      categories: SUBCATEGORIES,
    });
  });

  app.get('/api/marketplace/items', (req, res) => {
    try {
      res.json(queryItems(req.query));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Query failed.' });
    }
  });

  app.get('/api/marketplace/items/:id', (req, res) => {
    const item = CATALOG_BY_ID.get(req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Item not found.' });
      return;
    }
    res.json({ item, recentTransactions: getItemTransactions(item.id) });
  });

  app.get('/api/marketplace/state', (req, res) => {
    const account = req.query.accountId;
    if (account !== 'ROX' && account !== 'ROSEY') {
      res.status(400).json({ error: 'Invalid account.' });
      return;
    }
    res.json(getState(account));
  });

  app.post('/api/marketplace/sync', (req, res) => {
    try {
      const balances = req.body?.balances;
      if (!balances || typeof balances !== 'object') {
        res.status(400).json({ error: 'Missing balances.' });
        return;
      }
      res.json(syncBalances(balances));
    } catch (err) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'Sync failed.' });
    }
  });

  app.post('/api/marketplace/set-balance', (req, res) => {
    try {
      res.json(setBalance(req.body?.accountId, Number(req.body?.balance)));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid balance.' });
    }
  });

  app.post('/api/marketplace/buy', (req, res) => {
    try {
      res.json(buyCatalogItem(req.body?.accountId, req.body?.itemId));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Purchase failed.';
      res.status(msg === 'Insufficient demo credits.' ? 402 : 400).json({ error: msg });
    }
  });

  app.post('/api/marketplace/wishlist', (req, res) => {
    try {
      res.json(toggleWishlist(req.body?.accountId, req.body?.itemId));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Wishlist update failed.' });
    }
  });

  app.post('/api/marketplace/listings', (req, res) => {
    try {
      res.json(createListing(req.body?.accountId, req.body?.itemId, Number(req.body?.price)));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Listing failed.' });
    }
  });

  app.post('/api/marketplace/listings/cancel', (req, res) => {
    try {
      res.json(cancelListing(req.body?.accountId, req.body?.listingId));
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Cancel failed.' });
    }
  });

  app.post('/api/marketplace/listings/buy', (req, res) => {
    try {
      res.json(buyPlayerListing(req.body?.accountId, req.body?.listingId));
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Purchase failed.';
      res.status(msg === 'Insufficient demo credits.' ? 402 : 400).json({ error: msg });
    }
  });

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.resolve(__dirname, 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  return new Promise<import('http').Server>((resolve) => {
    const server = app.listen(port, '0.0.0.0', () => {
      console.log(`VPAY server running at http://localhost:${port}`);
      resolve(server);
    });
  });
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
