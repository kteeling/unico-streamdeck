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

// ---------- messages from the property inspector ----------

type PiMessage = { event: string };

async function handlePi(ev: SendToPluginEvent<JsonValue, JsonObject>): Promise<boolean> {
	const msg = ev.payload as PiMessage | null;
	if (!msg || typeof msg !== "object") return false;
	const reply = (p: JsonObject) => streamDeck.ui.sendToPropertyInspector(p);
	try {
		await loadGlobals();
		switch (msg.event) {
			case "test": {
				const sn = await client.deviceSn();
				const screens = await client.screens();
				await client.login();
				await reply({ event: "testResult", ok: true, message: `Connected to ${sn} · ${screens.length} screen(s)` });
				return true;
			}
			case "getPresets": {
				const items = (await client.presets()).map((p) => JSON.parse(JSON.stringify(p)) as JsonObject);
				await reply({ event: "presets", items });
				return true;
			}
			case "getScreens": {
				const items = (await client.screens()).map((s) => ({ guid: s.guid, name: s.name ?? s.guid }));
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

function remember(state: Map<string, boolean>, screen: string, on: boolean): void {
	if (screen === "*") {
		for (const k of state.keys()) state.set(k, on);
	} else {
		// If "all screens" was on and one screen turns off, "all" is no longer accurate.
		if (!on) state.set("*", false);
	}
	state.set(screen, on);
}

async function paint(action: SingletonAction<JsonObject>, state: Map<string, boolean>): Promise<void> {
	for (const a of action.actions) {
		if (!a.isKey()) continue;
		const s = await a.getSettings();
		const screen = (s.screen as string) || "*";
		await a.setState(state.get(screen) ? 1 : 0);
	}
}

// ---------- actions ----------

type PresetSettings = { preset?: JsonObject; presetName?: string };

class RecallPreset extends SingletonAction<PresetSettings> {
	override readonly manifestId = `${PLUGIN}.preset`;

	override async onWillAppear(ev: WillAppearEvent<PresetSettings>): Promise<void> {
		const name = ev.payload.settings.presetName;
		if (name && ev.action.isKey()) await ev.action.setTitle(name);
	}

	override async onKeyDown(ev: KeyDownEvent<PresetSettings>): Promise<void> {
		const saved = ev.payload.settings.preset as unknown as Preset | undefined;
		await run(ev.action as KeyAction<JsonObject>, "Recall preset", async () => {
			if (!saved?.guid) throw new Error("Pick a preset in the button's settings");
			// Refresh the preset details in case it was edited on the controller.
			let preset = saved;
			try {
				preset = (await client.presets()).find((p) => p.guid === saved.guid) ?? saved;
			} catch (e) {
				log.warn(`Using saved preset details (${(e as Error).message})`);
			}
			await client.applyPreset(preset);
			log.info(`Recalled preset ${preset.name ?? preset.guid}`);
		});
	}

	override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, PresetSettings>): Promise<void> {
		await handlePi(ev as SendToPluginEvent<JsonValue, JsonObject>);
	}
}

type ToggleSettings = { mode?: Mode; screen?: string; fadeMs?: number | string };

class Blackout extends SingletonAction<ToggleSettings> {
	override readonly manifestId = `${PLUGIN}.blackout`;

	override async onWillAppear(): Promise<void> {
		await paint(this as unknown as SingletonAction<JsonObject>, ftbState);
	}

	override async onKeyDown(ev: KeyDownEvent<ToggleSettings>): Promise<void> {
		const { mode = "toggle", screen = "*", fadeMs = 700 } = ev.payload.settings;
		const on = nextValue(ftbState, screen, mode);
		await run(ev.action as KeyAction<JsonObject>, "Blackout", async () => {
			await client.fadeToBlack(await client.resolveScreens(screen), on, Number(fadeMs) || 0);
			remember(ftbState, screen, on);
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
		const { mode = "toggle", screen = "*" } = ev.payload.settings;
		const on = nextValue(freezeState, screen, mode);
		await run(ev.action as KeyAction<JsonObject>, "Freeze", async () => {
			await client.freeze(await client.resolveScreens(screen), on);
			remember(freezeState, screen, on);
			log.info(`Freeze ${on ? "ON" : "OFF"} (${screen === "*" ? "all screens" : screen})`);
		});
		await paint(this as unknown as SingletonAction<JsonObject>, freezeState);
	}

	override async onSendToPlugin(ev: SendToPluginEvent<JsonValue, ToggleSettings>): Promise<void> {
		await handlePi(ev as SendToPluginEvent<JsonValue, JsonObject>);
	}
}

type RawSettings = { method?: string; path?: string; body?: string; withLogin?: boolean };

/** Sends any Unico request, e.g. an input switch copied from the Unico web page. */
class CustomRequest extends SingletonAction<RawSettings> {
	override readonly manifestId = `${PLUGIN}.custom`;

	override async onKeyDown(ev: KeyDownEvent<RawSettings>): Promise<void> {
		const { method = "POST", path = "", body = "", withLogin = false } = ev.payload.settings;
		await run(ev.action as KeyAction<JsonObject>, "Custom request", async () => {
			if (!path.trim()) throw new Error("Set the request path in the button's settings");
			const res = await client.raw(method.toUpperCase(), path.trim(), body, !!withLogin);
			log.info(`${method} ${path} → ${res.slice(0, 200)}`);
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
