# Facecast game

Open **Mymio Live → Streamer → Facecast → Facecast game and scoreboard**. Enable the game, choose **Frags** or **Level**, and save. Copy the scoreboard URL into an OBS Browser Source sized **480 × 520**. Keep the Facecast avatar or camera effects source in the scene so it can score the throws.

Use **Camera effects → OBS output** to add a transparent effects layer over a webcam. To show your avatar, use **Avatar studio → Output**.

Use **Viewer inputs** in Facecast to enable donation tags or map Twitch rewards to throws. The **Toy shots** group has `[splashgun]`, `[foamdart]`, `[paintsplat]`, `[slimeball]`, `[paperplane]` and `[sockball]`. The Splash Gun leaves droplets that dry or can be removed with Towel. Tomato, bottle, chair, wheelchair and banana also count. In the **Christmas** group, `[snowball]` and `[candy-cane]` count when they land. `[gift]` opens a present and showers the avatar in confetti. Dodges, shield blocks and previews leave the score unchanged. A throw can count once even if several OBS sources display it.

The **Christmas After Dark** group adds `[eggnog]`, `[snowball-barrage]`, `[coal]`, and `[belsnickel-verdict]`. Eggnog leaves a splash that the avatar can wipe off with Towel. The barrage sends a row of cartoon snowballs and can score one hit per trigger. The verdict stamps Impish or Admirable with no effect on health or the score.

**Frags** shows the total landed shots. **Level** starts at 1. The next four levels require 3, 4, 5 and 6 additional hits. Each level’s unrounded requirement grows by 20%, then rounds up. Both views use the same hits, so switching modes preserves progress.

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
