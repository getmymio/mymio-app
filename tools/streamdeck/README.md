# Mymio Launchpad for Stream Deck

1. Start Mymio Live on the computer running Stream Deck 7.1 or later.
2. Open `local.mymio.launchpad.streamDeckPlugin` to install the action in Stream Deck on Windows or macOS.
3. Drag **Mymio Launchpad → Run Launchpad Button** onto a key or into a Stream Deck Multi Action.
4. Select the key and choose a saved Launchpad button. The list is grouped by board. Sticky buttons appear under the board where they were created.
5. Press the key. Stream Deck shows a check mark when the button runs or a warning when it cannot run. Select the key to see a message after pressing it again.

The plugin uses the Mymio Live address on the same computer, `http://127.0.0.1:8765`. Stream Deck stores the selected button ID and label. Button options refresh on demand, and each key press uses the saved Launchpad button’s current actions. Keep Mymio Live open to accept requests.

An individual key supports Press, Tap or hold, Momentary, Toggle and Double tap. Hold a key for half a second to use its hold action. For a double tap, press again within 300 ms. A momentary key runs its release action when you let go, change pages or disconnect the device. Toggle steps stay in sync with Launchpad. After a successful key press, the display shows the next label for two options or highlights the next dot for three or more.

Stream Deck Multi Actions use the regular tap action or the next toggle option. Assign momentary controls to their own key so they can receive both press and release.

## Review and package

The installer contains the files in `local.mymio.launchpad.sdPlugin`. Elgato’s WebSocket registration, Property Inspector, and key commands drive the plugin, which runs on the Node.js 24 runtime bundled with Stream Deck. The JavaScript uses built-in WebSocket and HTTP clients. [Elgato plugin API](https://docs.elgato.com/streamdeck/sdk/references/websocket/plugin/), [property inspector API](https://docs.elgato.com/streamdeck/sdk/references/websocket/ui/)

From this directory with Node.js 24 or later, run the built-in Node tests and Elgato packaging tools. Use `npx.cmd` in Windows PowerShell if PowerShell blocks npm’s script wrapper. [Elgato CLI packaging](https://docs.elgato.com/streamdeck/cli/commands/pack/)

```sh
node --test plugin.test.mjs
npx --yes @elgato/cli@1.10.5 validate local.mymio.launchpad.sdPlugin
npx --yes @elgato/cli@1.10.5 pack --force local.mymio.launchpad.sdPlugin
```

The app serves the packaged artifact through the desktop Launchpad. Rebuild the icon assets with `node build-icons.mjs` after updating the artwork. The icon script uses the workspace’s Sharp dependency.
