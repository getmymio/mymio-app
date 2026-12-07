# Facecast effect artwork

The four WebP sheets are the source illustrations. The published PNG atlases and their sprite rectangles are under `apps/live/public/facecast-v2/art/effects`. Facecast loads the atlas for the active style.

The sprite list and sheet order are in [the atlas preparation script](../../../scripts/prepare-facecast-effect-art.py). The style and geometry briefs are in [the effect catalogue](../../effectPromptBuilderV2.ts). Run the maintenance script with Pillow, NumPy, and SciPy after editing the source illustrations. A normal Live build uses the prepared files.

## Illustration brief

The sheets were illustrated with the built-in image generation tool. Each sheet is a square 4 × 4 atlas with one isolated object per cell, in the listed order. Keep each object within the central three quarters of its cell. Use clean transparent alpha, strong silhouettes, warm arcade colours, and material highlights that read at small sizes. Leave lettering, grid lines, backgrounds, and motion trails off the artwork. Leave gaps transparent inside glasses, light effects, and shield rims, and keep the note's middle blank for live text. Use the catalogue's object pose and fit directions for flying, landed, and wearable variants.
