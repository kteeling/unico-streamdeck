# NovaStar Unico for Stream Deck

A Stream Deck plugin for NovaStar LED processors that are managed by **Unico**, NovaStar's browser-based control software. It sends the same requests as the Unico web page, so you can put presets, blackout and freeze on Stream Deck keys.

It works with two kinds of setup and works out which one you have:

- **VX Pro controllers** (VX400/600/1000/2000 Pro), which have Unico built in.
- **Newer NovaStar processors**, whose Unico device list reports the "G4A" protocol. This version is confirmed on a pair of these, one Unico managing two processors.

If one Unico manages several processors, every button can target one processor or all of them.

## Buttons

| Action | What it does |
|---|---|
| **Recall Preset** | Loads a preset. You pick it from a list pulled from the processor, and the key's title becomes the preset name. With **All processors**, it loads the preset with that name on every processor that has one. |
| **Blackout** | Fades to black and back. Choose toggle, on only or off only, one screen or all of them, and the fade time. The key turns red while the screen is black. |
| **Freeze** | Freezes and unfreezes the picture, with the same options. The key turns blue while frozen. |
| **Custom Unico Request** | Sends any Unico request. Use it for things without a simple command, like switching a layer's input (see below). |

## Install (Mac)

1. Download `com.kt.unico-bridge.streamDeckPlugin` from the [latest release](../../releases/latest) and double-click it. You need Stream Deck 7.1 or newer.
2. Drag a **NovaStar Unico** action onto a key.
3. In the settings panel, open **Controller connection**:
   - **Unico IP:** the IP from the address bar when you open Unico in a browser, e.g. `http://192.168.0.10:19999/...`.
   - **Unico port:** leave it at 19999 unless your address shows a different one.
   - **Username and password:** your Unico login. Many systems still use the defaults `admin` / `123456`, which the plugin also uses if you leave them blank.
4. Click **Test connection**. It lists every processor Unico manages and whether each one answered.
5. Choose a **Processor** for the button. Leave it on the first entry if you only have one.

You only enter the connection once, and every button shares it. The Mac needs to be on the same network as Unico. A quick check: if the Unico page opens in your browser, the plugin can reach it too.

## Switching inputs

Unico has no single "switch to input X" command, because the web page changes a layer's source in several steps. You have two options:

1. **Easiest and most reliable:** in Unico, make one preset per source or layout you want, such as "HDMI 1 full" or "Camera + slides". Then use **Recall Preset** buttons.
2. **Copy what the web page sends:** open the Unico page in Chrome or Safari, open Developer Tools and go to the **Network** tab. Switch the input once, find the request it sent (under `/unico/v1/…`), and copy its method, path and JSON body into a **Custom Unico Request** button.
   - In the body, `{{sn}}` is replaced with the processor's serial number.
   - On VX Pro controllers, tick **Needs login** if the path isn't under `/unico/v1/ucenter/`. Newer processors always log in.
   - If one change sent several requests, put each on its own button and chain them with a Stream Deck **Multi Action**.

## Troubleshooting

- **A key shows a ⚠️ triangle:** the command failed. The reason is in the plugin's log, in `~/Library/Application Support/com.elgato.StreamDeck/Plugins/com.kt.unico-bridge.sdPlugin/logs/`.
- **"Login failed":** check the username and password against the Unico page.
- **"Unico doesn't list a processor at …":** the button points at a processor this Unico doesn't manage. Pick another one under **Processor**.
- **Something else on your hardware:** record the Unico page doing the same thing (Developer Tools, then Network, then "Save all as HAR") and open an issue with it. Remove passwords and tokens first.

## Things to know

- NovaStar doesn't publish this API. The VX Pro requests come from the MIT-licensed community Companion module ([colin-cd72/companion-module-novastar-vx-pro](https://github.com/colin-cd72/companion-module-novastar-vx-pro)). The newer-processor requests were copied from the Unico web app. A firmware update could change either, so test before a live event.
- The Blackout and Freeze key colours show what *this plugin* last sent. If someone changes them from the Unico page or the front panel, the key won't know until it's pressed again.

## Developing

```bash
npm install
npm run typecheck
npm test               # stand-in controllers (VX Pro, strict VX Pro, two G4A processors) + a fake Stream Deck
npm run pack           # builds the .streamDeckPlugin installer
```

For live development, link the folder into Stream Deck with `npx streamdeck link com.kt.unico-bridge.sdPlugin`, then run `npx streamdeck restart com.kt.unico-bridge` after each build.

`src/unico.ts` is the Unico client and handles both API styles. `src/plugin.ts` has the four actions. The settings panels are plain HTML in `com.kt.unico-bridge.sdPlugin/ui/`.
