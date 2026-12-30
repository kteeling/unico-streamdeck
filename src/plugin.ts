import type { JsonObject, JsonValue } from "@elgato/utils";
import streamDeck, {
	type KeyAction,
	type KeyDownEvent,
	type SendToPluginEvent,
	SingletonAction,
	type WillAppearEvent,
} from "@elgato/streamdeck";
import { type ConnectionSettings, type Preset, UnicoClient } from "./unico.js";

const PLUGIN = "com.kt.unico-bridge";
const log = streamDeck.logger.createScope("unico");

// ---------- connection (shared by every button, stored in global settings) ----------

type GlobalSettings = { host?: string; port?: number | string; username?: string; password?: string };

function toConn(g: GlobalSettings): ConnectionSettings {
	return {
		host: (g.host ?? "").trim(),
		port: Number(g.port) || 19999,
		username: (g.username ?? "").trim() || "admin",
		password: g.password ?? "123456",
	};
}

const client = new UnicoClient(toConn({}));

streamDeck.settings.onDidReceiveGlobalSettings<GlobalSettings>((ev) => client.configure(toConn(ev.settings)));

async function loadGlobals(): Promise<void> {
	client.configure(toConn(await streamDeck.settings.getGlobalSettings<GlobalSettings>()));
}

// ---------- processors ----------
// A button's "device" setting: "" = the processor at the connection IP, an IP = that processor
// (reached through Unico on the connection IP), "*" = every processor Unico lists.

async function targets(device: string | undefined): Promise<{ label: string; c: UnicoClient }[]> {
	if (device === "*") {
		const list = await client.processors();
		if (!list.length) throw new Error("Unico lists no processors");
		return list.map((p) => ({ label: p.name, c: client.forDevice(p.ip) }));
	}
	return [{ label: device || "main processor", c: client.forDevice(device) }];
}

/** Run fn on each target; succeed if all do, otherwise report which failed. */
async function onEach(device: string | undefined, fn: (c: UnicoClient, label: string) => Promise<void>): Promise<void> {
	const errors: string[] = [];
	for (const t of await targets(device)) {
		try {
			await fn(t.c, t.label);
		} catch (e) {
			errors.push(`${t.label}: ${(e as Error).message}`);
		}
	}
	if (errors.length) throw new Error(errors.join("; "));
}

// ---------- messages from the property inspector ----------

type PiMessage = { event: string; device?: string };

async function handlePi(ev: SendToPluginEvent<JsonValue, JsonObject>): Promise<boolean> {
	const msg = ev.payload as PiMessage | null;
	if (!msg || typeof msg !== "object") return false;
	const reply = (p: JsonObject) => streamDeck.ui.sendToPropertyInspector(p);
	try {
		await loadGlobals();
		switch (msg.event) {
			case "test": {
				await client.deviceSn();
				const parts: string[] = [];
				for (const p of await client.processors()) {
					try {
						const c = client.forDevice(p.ip);
						await c.login();
						const n = (await c.screens()).length;
						parts.push(`${p.name} ✓ ${n} screen(s)`);
					} catch (e) {
						parts.push(`${p.name} ✗ ${(e as Error).message}`);
					}
				}
				const ok = parts.length > 0 && parts.every((x) => x.includes("✓"));
				await reply({ event: "testResult", ok, message: parts.join(" · ") || "Connected, but Unico lists no processors" });
				return true;
			}
			case "getProcessors": {
				const items = (await client.processors()).map((p) => ({ ip: p.ip, name: p.name }));
				await reply({ event: "processors", items, main: client.mainHost });
				return true;
			}
			case "getPresets": {
				let items: JsonObject[];
				if (msg.device === "*") {
					// Union by name: an "all processors" preset button recalls the same-named preset on each.
					const names = new Map<string, JsonObject>();
					for (const t of await targets("*")) {
						try {
							for (const p of await t.c.presets()) if (p.name && !names.has(p.name)) names.set(p.name, { guid: `name:${p.name}`, name: p.name });
						} catch (e) {
							log.warn(`Preset list from ${t.label} failed: ${(e as Error).message}`);
						}
					}
					items = [...names.values()];
				} else {
					items = (await client.forDevice(msg.device).presets()).map((p) => JSON.parse(JSON.stringify(p)) as JsonObject);
				}
				await reply({ event: "presets", items });
				return true;
			}
			case "getScreens": {
				const items =
					msg.device === "*" ? [] : (await client.forDevice(msg.device).screens()).map((s) => ({ guid: s.guid, name: s.name ?? s.guid }));
				await reply({ event: "screens", items });
				return true;
			}
		}
	} catch (e) {
		const message = (e as Error).message;
		log.warn(`PI request ${msg.event} failed: ${message}`);
		await reply({ event: msg.event === "test" ? "testResult" : "error", ok: false, message });
		return true;
	}
	return false;
}

async function run(action: KeyAction<JsonObject>, what: string, fn: () => Promise<void>): Promise<void> {
	try {
		await loadGlobals();
		if (!client.configured) throw new Error("Set the controller IP in the button's settings first");
		await fn();
		await action.showOk();
	} catch (e) {
		log.error(`${what}: ${(e as Error).message}`);
		await action.showAlert();
	}
}

// ---------- toggle state (blackout / freeze), tracked from commands this plugin sends ----------

type Mode = "toggle" | "on" | "off";
const ftbState = new Map<string, boolean>();
const freezeState = new Map<string, boolean>();

function nextValue(state: Map<string, boolean>, screen: string, mode: Mode): boolean {
	if (mode === "on") return true;
	if (mode === "off") return false;
	return !(state.get(screen) ?? false);
}

function remember(state: Map<string, boolean>, key: string, on: boolean): void {
	const [device, screen] = key.split("|");
	if (device === "*") {
		for (const k of state.keys()) state.set(k, on); // every processor, every screen
	} else if (screen === "*") {
		for (const k of state.keys()) if (k.startsWith(`${device}|`)) state.set(k, on);
		if (!on) state.set("*|*", false);
	} else if (!on) {
		// If "all" was on and one screen turns off, "all" is no longer accurate.
		state.set(`${device}|*`, false);
		state.set("*|*", false);
	}
	state.set(key, on);
}

/** State key for a button: processor + screen. */
function stateKey(device: string | undefined, screen: string | undefined): string {
	return `${device || ""}|${screen || "*"}`;
}

async function paint(action: SingletonAction<JsonObject>, state: Map<string, boolean>): Promise<void> {
	for (const a of action.actions) {
		if (!a.isKey()) continue;
		const s = await a.getSettings();
		await a.setState(state.get(stateKey(s.device as string, s.screen as string)) ? 1 : 0);
	}
}

// ---------- actions ----------

type PresetSettings = { preset?: JsonObject; presetName?: string; device?: string };

class RecallPreset extends SingletonAction<PresetSettings> {
	override readonly manifestId = `${PLUGIN}.preset`;

	override async onWillAppear(ev: WillAppearEvent<PresetSettings>): Promise<void> {
		const name = ev.payload.settings.presetName;
		if (name && ev.action.isKey()) await ev.action.setTitle(name);
	}

	override async onKeyDown(ev: KeyDownEvent<PresetSettings>): Promise<void> {
		const saved = ev.payload.settings.preset as unknown as Preset | undefined;
		const device = ev.payload.settings.device;
		await run(ev.action as KeyAction<JsonObject>, "Recall preset", async () => {
			if (!saved?.guid) throw new Error("Pick a preset in the button's settings");
			if (device === "*") {
				// Recall the preset with this name on every processor that has one.
				let hits = 0;
				await onEach("*", async (c, label) => {
					const p = (await c.presets()).find((x) => x.name === saved.name);
					if (!p) {
						log.info(`${label} has no preset named ${saved.name}; skipped`);
						return;
					}
					await c.applyPreset(p);
					hits++;
				});
				if (!hits) throw new Error(`No processor has a preset named ${saved.name}`);
				log.info(`Recalled preset ${saved.name} on ${hits} processor(s)`);
				return;
			}
			const c = client.forDevice(device);
			// Refresh the preset details in case it was edited on the controller.
			let preset = saved;
			try {
				preset = (await c.presets()).find((p) => p.guid === saved.guid) ?? saved;
			} catch (e) {
				log.warn(`Using saved preset details (${(e as Error).message})`);
			}
			await c.applyPreset(preset);
			log.info(`Recalled preset ${preset.name ?? preset.guid}`);
		});
	}

	override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, PresetSettings>): Promise<void> {
		await handlePi(ev as SendToPluginEvent<JsonValue, JsonObject>);
	}
}

type ToggleSettings = { mode?: Mode; screen?: string; fadeMs?: number | string; device?: string };

class Blackout extends SingletonAction<ToggleSettings> {
	override readonly manifestId = `${PLUGIN}.blackout`;

	override async onWillAppear(): Promise<void> {
		await paint(this as unknown as SingletonAction<JsonObject>, ftbState);
	}

	override async onKeyDown(ev: KeyDownEvent<ToggleSettings>): Promise<void> {
		const { mode = "toggle", screen = "*", fadeMs = 700, device } = ev.payload.settings;
		const key = stateKey(device, device === "*" ? "*" : screen);
		const on = nextValue(ftbState, key, mode);
		await run(ev.action as KeyAction<JsonObject>, "Blackout", async () => {
			await onEach(device, async (c) => c.fadeToBlack(await c.resolveScreens(device === "*" ? "*" : screen), on, Number(fadeMs) || 0));
			remember(ftbState, key, on);
			log.info(`Blackout ${on ? "ON" : "OFF"} (${screen === "*" ? "all screens" : screen})`);
		});
		await paint(this as unknown as SingletonAction<JsonObject>, ftbState);
	}

	override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, ToggleSettings>): Promise<void> {
		await handlePi(ev as SendToPluginEvent<JsonValue, JsonObject>);
	}
}

class Freeze extends SingletonAction<ToggleSettings> {
	override readonly manifestId = `${PLUGIN}.freeze`;

	override async onWillAppear(): Promise<void> {
		await paint(this as unknown as SingletonAction<JsonObject>, freezeState);
	}

	override async onKeyDown(ev: KeyDownEvent<ToggleSettings>): Promise<void> {
		const { mode = "toggle", screen = "*", device } = ev.payload.settings;
		const key = stateKey(device, device === "*" ? "*" : screen);
		const on = nextValue(freezeState, key, mode);
		await run(ev.action as KeyAction<JsonObject>, "Freeze", async () => {
			await onEach(device, async (c) => c.freeze(await c.resolveScreens(device === "*" ? "*" : screen), on));
			remember(freezeState, key, on);
			log.info(`Freeze ${on ? "ON" : "OFF"} (${screen === "*" ? "all screens" : screen})`);
		});
		await paint(this as unknown as SingletonAction<JsonObject>, freezeState);
	}

	override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, ToggleSettings>): Promise<void> {
		await handlePi(ev as SendToPluginEvent<JsonValue, JsonObject>);
	}
}

type RawSettings = { method?: string; path?: string; body?: string; withLogin?: boolean; device?: string };

/** Sends any Unico request, e.g. an input switch copied from the Unico web page. */
class CustomRequest extends SingletonAction<RawSettings> {
	override readonly manifestId = `${PLUGIN}.custom`;

	override async onKeyDown(ev: KeyDownEvent<RawSettings>): Promise<void> {
		const { method = "POST", path = "", body = "", withLogin = false, device } = ev.payload.settings;
		await run(ev.action as KeyAction<JsonObject>, "Custom request", async () => {
			if (!path.trim()) throw new Error("Set the request path in the button's settings");
			await onEach(device, async (c, label) => {
				const res = await c.raw(method.toUpperCase(), path.trim(), body, !!withLogin);
				log.info(`${label}: ${method} ${path} → ${res.slice(0, 200)}`);
			});
		});
	}

	override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, RawSettings>): Promise<void> {
		await handlePi(ev as SendToPluginEvent<JsonValue, JsonObject>);
	}
}

streamDeck.logger.setLevel("info");
streamDeck.actions.registerAction(new RecallPreset());
streamDeck.actions.registerAction(new Blackout());
streamDeck.actions.registerAction(new Freeze());
streamDeck.actions.registerAction(new CustomRequest());
streamDeck.connect().then(loadGlobals);
