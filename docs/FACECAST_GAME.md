# Facecast game

Open **Mymio Live → Streamer → Facecast → Facecast game and scoreboard**. Enable the game, choose **Frags** or **Level**, and save. Copy the scoreboard URL into an OBS Browser Source sized **480 × 520**. Keep the Facecast avatar or camera effects source in the scene so it can score the throws.

Use **Camera effects → OBS output** to add a transparent effects layer over a webcam. To show your avatar, use **Avatar studio → Output**.

Use **Viewer inputs** in Facecast to enable donation tags or map Twitch rewards to throws. The **Toy shots** group has `[splashgun]`, `[foamdart]`, `[paintsplat]`, `[slimeball]`, `[paperplane]` and `[sockball]`. The Splash Gun leaves droplets that dry or can be removed with Towel. Tomato, bottle, chair, wheelchair and banana also count. In the **Christmas** group, `[snowball]` and `[candy-cane]` count when they land. `[gift]` opens a present and showers the avatar in confetti. Dodges, shield blocks and previews leave the score unchanged. A throw can count once even if several OBS sources display it.

The **Christmas After Dark** group adds `[eggnog]`, `[snowball-barrage]`, `[coal]`, and `[belsnickel-verdict]`. Eggnog leaves a splash that the avatar can wipe off with Towel. The barrage sends a row of cartoon snowballs and can score one hit per trigger. The verdict stamps Impish or Admirable with no effect on health or the score.

**Frags** shows the total landed shots. **Level** starts at 1. The next four levels require 3, 4, 5 and 6 additional hits. Each level’s unrounded requirement grows by 20%, then rounds up. Both views use the same hits, so switching modes preserves progress.

## Facecast V2

Open **Streamer → Facecast → Open V2 avatar studio**. V2 has its own tracking session and OBS Browser Source. V1 keeps its existing URL and published avatar. The viewer input mappings and scoreboard are shared.

Open **Avatar → Characters** to browse the included avatars and filter by art style. Each style has four editable characters. Expand **Looks** to preview the original and three alternate outfits on the same character. Choose **Use avatar** or **Customize avatar**. Each look can be edited and recalled separately from **Saved designs**. The illustrated rigs apply through **Use bundled avatar**. Open **Output → Use in OBS** and copy the V2 URL.

Open **Avatar → Art styles** and expand **Looks** to preview the same themes on each style’s default editable avatar. **Customize look** opens the designer with that outfit, lighting, and pattern already applied.

Choose **Compare styles** from an editable character, a style preview, or the designer to see the same design in all ten styles. Select a preview and choose **Customize selected style**. From the gallery you start a separate design. Inside the designer your current draft switches styles.

Use **Avatar → My avatars** to open saved designs or move them between installations with **Export JSON** and **Import JSON**. **Open a Facecast V1 design** opens any of the 67 legacy presets or a locally saved V1 design as an editable V2 copy. You can also import JSON exported from Facecast V1.

The V1 avatar library and creator are available in Facecast V1. For your own artwork in V2, choose **Use PNG layers**. All illustrated V2 rigs include separate head, body, eye, eyebrow, hand, and companion layers, plus six mouth shapes from resting to tongue-out. The private expression preview shows the same companion artwork as the live avatar. For a PNG rig, use isolated transparent eye artwork and put both eyebrows in the separate **Eyebrow layer**, aligned to Base.

In V2, choose **Design an avatar** under **Avatar** to pick one of six body builds. Adjust facial placement, accessories, animal anatomy, armour, weapons, and companions in the designer. Change art styles after customising to keep those choices. **Save and use** sets the design as your active avatar and **Edit your design** reopens it. Use **Output → Use in OBS** to publish it to your shared browser source at the selected 30 or 60 frames per second.

Open **Style details** in the designer to adjust the finish, outline, lighting, clothing, trim colours, and outfit pattern. Try a preset outfit palette and then adjust the colours. Patterns include Manga speed slashes, Korean Kawaii diary dots, and Chibi Pixel checkerboard. **Reset artwork settings** restores the style controls while keeping your outfit and other appearance choices.

Open **Avatar → Colour & lighting** to choose a filter and fine-tune brightness, contrast, gamma, shadows, hue, and saturation. Gamma adjusts midtones, and Shadows lets you lift or deepen dark areas. The controls update the avatar preview as you move them. Select **Output → Use in OBS** to send the look to your browser source. In the designer, **Face and hair details** also lets you set a cheek and lip colour.

If an older V2 OBS link points to a V1 avatar, select a V2 avatar and publish it through **Output**. Copy the V2 Browser Source link for OBS.

With an included avatar selected, use **Eye spread** to move the eyes closer together or farther apart and **Eye height** to move them up or down. Each included avatar keeps its own adjustments. Select **Reset eye position** to restore its original fit. Publish through **Output** to send the fit to the OBS Browser Source.

**Track eye direction** is on by default under **Tracking → Head, face and hands**. Look at the camera while choosing **Center head pose** to recenter the avatar’s gaze. **Track eyebrows, smiles and lip shapes** follows each eyebrow independently. Try both under **Avatar → Expression preview → Eyes and brows**.

Open **Avatar → Expression preview** to try looks like a skeptical raised brow, a pout, a grin, or a tongue-out face. **Play expression** animates the look privately. Laughing, yawning, and sighing have their own timing. Use **Intensity** to see how the expression reads at different strengths.

Under **Expression preview → Mouth and motion**, **Speaking** cycles through open, wide, round, and closed lips. Camera tracking follows those shapes and treats pressed lips as a closure. Microphone-only tracking opens the jaw progressively and adds a small squash around the shoulders. Reduced motion pauses the squash. For PNG avatars, use transparent mouth layers that share the Base coordinates so the upper lip stays in place during movement.

Open **Avatar → Expression preview → Head motion** to preview turns, nods, or tilts privately. Choose **Combined head motion** to see how the neck and collar follow when all three axes move together. **Center head** returns the preview to its resting position. The system reduced-motion setting shows still poses. When using a camera, face it directly and select **Center head pose** under **Tracking → Head, face and hands** to set the starting position.

Turns and nods change facial perspective, while tilts angle the eye line. The neck follows the jaw and stays anchored at the collar. Editable avatars use head-shape-specific joints, and each illustrated rig has its own range of motion. In **Customize avatar → Neck fit**, adjust the length and width and preview a combined turn and tilt before saving. Manga Ink and Semi-realistic portraits have a shorter neck and subtler movement. Reduced motion pauses idle breathing.

For hands, start the camera and enable **Tracking → Head, face and hands → Track hands**. Keep wrists and fingertips visible. The tracking panel shows how many hands the camera detects. An out-of-view hand holds its last pose briefly, then fades. **Preview hand gestures** opens a private preview of open palms, pointing, pinching, and fists.

For a PNG avatar, upload transparent hand layers with fingers pointing up and wrists at the bottom. Hand images can be cropped separately from the body. Use the gesture preview to check the hand artwork before publishing to OBS.

### Style-matched effects

Open **Interactions → Effects appearance** in either Facecast V2 workspace. Choose a style, then use **Play preview** to try it privately. Each style includes local artwork and motion. Mymio shares the selected V2 style with Avatar Studio, Camera Effects, and the V2 OBS sources.

Each style includes all 61 sprites used by the 43 viewer interactions, including throws, impact decals, props, outfits, and pets. Mymio loads the selected style's artwork from the local app. Previously saved sprites take precedence for their matching interaction and style.

## Read scores from a local bot

Use `http://127.0.0.1:8765/api/facecast/game` as the base URL on the streaming computer. These `GET` endpoints return JSON and require access to the running Mymio service.

| Path | Response |
| --- | --- |
| `/leaderboard?limit=20&offset=0` | Game status, selected mode, matching player count and ranked scores. Accepts `user` and `platform`. |
| `/players/{player_id}` | One player’s rank, frags, level and progress |
| `/hits?limit=20&offset=0` | Latest hits with player, effect and UTC timestamp. Accepts `user` and `platform`. |
| `/settings` | Current enablement and display mode |
| `/schema` | API version, supported throws and level rules |

Use `limit=5` for the top five, `limit=10` for the top ten, or any value from 1 to 100. The default is 20. Use `offset` for the next page.

`user` matches the current full display name without case sensitivity. Add `platform=twitch` or another platform ID from the response if the name appears on multiple providers. Filters apply before pagination. Leaderboard ranks stay global. Hit history uses the current name to find the player and preserves the name recorded on each hit.

These PowerShell examples fetch the top five, a named Twitch viewer, and that viewer’s latest ten hits.

```powershell
$game = 'http://127.0.0.1:8765/api/facecast/game'
(Invoke-RestMethod "$game/leaderboard?limit=5").players
$user = [Uri]::EscapeDataString('Night Owl')
(Invoke-RestMethod "$game/leaderboard?user=$user&platform=twitch&limit=5").players
(Invoke-RestMethod "$game/hits?user=$user&platform=twitch&limit=10").hits
```

Use the returned player `id` to look up a player. The `frags`, `level`, `hits_in_level` and `hits_for_next_level` fields are available in either display mode. Mymio stores the settings, totals and hit history in `data/facecast/game.sqlite3` in the local workspace.
