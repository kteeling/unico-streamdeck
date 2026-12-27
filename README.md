# NovaStar Unico for Stream Deck

A Stream Deck plugin for NovaStar **VX Pro** controllers (VX400/600/1000/2000 Pro). It talks to the Unico web interface built into the controller, the same one you open in a browser.

## Buttons

| Action | What it does |
|---|---|
| **Recall Preset** | Loads a preset. You pick it from a list pulled from the controller, and the button title becomes the preset name. |
| **Blackout** | Fade to black and back. Choose toggle, on only, or off only; all screens or one; and the fade time. The key turns red while it's black. |
| **Freeze** | Freeze/unfreeze, same options. The key turns blue while frozen. |
| **Custom Unico Request** | Sends any Unico request. Use it for things that don't have a simple command, like switching a layer's input (see below). |

## Install (Mac)

1. Double-click `com.kt.unico-bridge.streamDeckPlugin`. You need Stream Deck 7.1 or newer.
2. Drag a **NovaStar Unico** action onto a key.
3. In the settings panel, open **Controller connection** and enter the controller's IP. Leave the port at 19999. Username and password are the ones you use for the Unico web page (the defaults are `admin` / `123456`). Click **Test connection**.

You only enter the connection once. Every button shares it.

The Mac needs to be on the same network as the controller. A quick check: if `http://<controller-ip>:19999` opens the Unico page in your browser, the plugin can reach it too.

## Switching inputs

On the VX Pro, Unico has no single "switch to input X" command. The web page changes a layer's source in several steps. You have two options:

1. **Easiest and most reliable:** on the controller, make one preset per source/layout you want (e.g. "HDMI 1 full", "Camera + slides"). Then use **Recall Preset** buttons.
2. **Copy what the web page sends:** open the Unico page in Chrome or Safari, open Developer Tools and go to the **Network** tab. Switch the input once, find the request it sent (usually a POST under `/unico/v1/…`), and copy its path and request body into a **Custom Unico Request** button.
   - Anything in the body that looks like the controller's serial number can be replaced with `{{sn}}`.
   - Tick **Needs login** if the path isn't under `/unico/v1/ucenter/`.
   - If one change sent several requests, put each on its own button and chain them with a Stream Deck **Multi Action**.

## Things to know

- NovaStar doesn't publish this API. The endpoints come from the MIT-licensed community Companion module ([colin-cd72/companion-module-novastar-vx-pro](https://github.com/colin-cd72/companion-module-novastar-vx-pro)), which was tested on a VX400 Pro (firmware V1.3.0, Unico V2.2.B1). A Unico firmware update could change them, so test before a live service.
- Blackout/Freeze key colours show what *this plugin* last sent. If someone changes it from the Unico page or the front panel, the key won't know until it's pressed again.
- If a key shows a ⚠️ triangle, the command failed. Logs are in `~/Library/Logs/ElgatoStreamDeck/com.kt.unico-bridge*.log`.

## Developing

```bash
npm install
npm run typecheck
npm run build          # bundles src/ → com.kt.unico-bridge.sdPlugin/bin/plugin.js
node test/e2e.mjs      # fake controller + fake Stream Deck, presses every button
npm run pack           # builds the .streamDeckPlugin installer
```

For live development, link the folder into Stream Deck with `npx streamdeck link com.kt.unico-bridge.sdPlugin`, then `npx streamdeck restart com.kt.unico-bridge` after each build.

`src/unico.ts` is the controller client. `src/plugin.ts` has the four actions. The settings panels are plain HTML in `com.kt.unico-bridge.sdPlugin/ui/`.
