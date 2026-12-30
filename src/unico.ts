// HTTP client for the NovaStar Unico web interface (built into VX Pro controllers and newer processors).
//
// The endpoints come from the MIT-licensed community Companion module
// (github.com/colin-cd72/companion-module-novastar-vx-pro), which reverse-engineered
// the Unico web UI on port 19999. NovaStar does not publish this API, so behaviour
// may change between Unico firmware versions.
//
// Notes:
//  - /unico/v1/ucenter/... endpoints work without a login.
//  - Other /unico/v1/... endpoints need a JWT from /system/auth/login plus four
//    lowercase "proxy" headers (ip, port, protocol, clienttype).
import http from "node:http";

export interface ConnectionSettings {
	host: string;
	port: number;
	username: string;
	password: string; // plain text; base64-encoded before sending, as the Unico UI does
}

export interface Preset {
	guid: string;
	name?: string;
	serial?: number;
	sourceRegion?: number;
	currentRegion?: number;
	switchEffect?: { type: number; time: number };
	[key: string]: unknown;
}

export interface Screen {
	guid: string;
	name?: string;
}

export interface Device {
	SN?: string;
	sn?: string;
	name?: string;
	ip?: string;
	[key: string]: unknown;
}

interface UnicoResponse {
	status: number;
	body: string;
	json: { code?: number; msg?: string; message?: string; data?: any } | null;
}

export class UnicoError extends Error {}

const DEFAULT_DEVICE_PORT = 8088; // device port Unico forwards to, unless its device list says otherwise

/** Unico's reply when a route needs the proxy headers: "please pass the IP to proxy in the headers". */
function isMissingProxyHeaders(r: UnicoResponse): boolean {
	const d = r.json?.data;
	return !!r.json && r.json.code !== 0 && typeof d === "string" && d.includes("代理的IP");
}

export class UnicoClient {
	private token: string | null = null;
	private sn: string | null = null;
	/** Some Unico versions also want proxy headers (and a login) on the /ucenter routes. */
	private ucenterNeedsProxy = false;
	/**
	 * Which Unico API the controller speaks:
	 *  - "legacy": the VX Pro routes the community Companion module uses (/ucenter/screen/ftb, ...).
	 *  - "g4a": newer processors (Unico's device list reports protocolType "G4A").
	 *    Routes like PUT /screen/ftb, /screen/freeze, /preset/play, taken from the Unico web app itself.
	 */
	private api: "legacy" | "g4a" | null = null;
	private g4aScreens: Map<string, { screenId: number; name: string }> = new Map();
	/** From Unico's device list: the port Unico forwards to and the project this processor is in. */
	private devicePort = DEFAULT_DEVICE_PORT;
	private deviceProject: string | null = null;

	/**
	 * @param deviceIp the processor to control. Unico (at conn.host) forwards each call to the
	 *   processor named in the "ip" header, so one Unico can drive several processors.
	 *   Defaults to conn.host, i.e. the processor Unico itself runs on.
	 */
	constructor(
		private conn: ConnectionSettings,
		private readonly deviceIp: string | null = null,
	) {}

	private children = new Map<string, UnicoClient>();

	/** A client for another processor reached through the same Unico. "" means the main one. */
	forDevice(ip: string | undefined | null): UnicoClient {
		if (!ip || ip === this.conn.host) return this;
		let c = this.children.get(ip);
		if (!c) {
			c = new UnicoClient(this.conn, ip);
			this.children.set(ip, c);
		}
		return c;
	}

	private get targetIp(): string {
		return this.deviceIp || this.conn.host;
	}

	/** Processors Unico knows about (from its device list). */
	async processors(): Promise<{ ip: string; name: string; sn: string }[]> {
		return (await this.devices())
			.filter((d) => d.ip)
			.map((d) => ({ ip: String(d.ip), name: String(d.deviceName ?? d.name ?? d.ip), sn: String(d.SN ?? d.sn ?? "") }));
	}

	/** Replace connection settings; drops any cached login. */
	configure(conn: ConnectionSettings): void {
		const changed = JSON.stringify(conn) !== JSON.stringify(this.conn);
		this.conn = conn;
		for (const c of this.children.values()) c.configure(conn);
		if (changed) {
			this.children.clear();
			this.token = null;
			this.sn = null;
			this.ucenterNeedsProxy = false;
			this.projectId = null;
			this.api = null;
			this.g4aScreens.clear();
		}
	}

	get mainHost(): string {
		return this.conn.host;
	}

	get configured(): boolean {
		return !!this.conn.host;
	}

	private proxyHeaders(): Record<string, string> {
		return {
			ip: this.targetIp,
			port: String(this.devicePort),
			protocol: "http",
			clienttype: "0",
		};
	}

	private request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<UnicoResponse> {
		if (!this.conn.host) return Promise.reject(new UnicoError("No controller IP set"));
		const bodyStr = body === undefined || body === null ? "" : JSON.stringify(body);
		return new Promise((resolve, reject) => {
			const req = http.request(
				{
					host: this.conn.host,
					port: this.conn.port || 19999,
					path,
					method,
					timeout: 5000,
					headers: {
						"Content-Type": "application/json",
						Accept: "application/json",
						"Content-Length": Buffer.byteLength(bodyStr),
						...headers,
					},
				},
				(res) => {
					let data = "";
					res.setEncoding("utf8");
					res.on("data", (c) => (data += c));
					res.on("end", () => {
						let json = null;
						try {
							json = JSON.parse(data);
						} catch {
							/* not JSON */
						}
						resolve({ status: res.statusCode ?? 0, body: data, json });
					});
				},
			);
			req.on("error", (e) => reject(new UnicoError(`Can't reach ${this.conn.host}: ${e.message}`)));
			req.on("timeout", () => req.destroy(new Error("timed out")));
			if (bodyStr) req.write(bodyStr);
			req.end();
		});
	}

	private check(r: UnicoResponse, what: string): any {
		if (!r.json || r.json.code !== 0) {
			const msg = r.json?.msg ?? (typeof r.json?.data === "string" ? `${r.json.message ?? ""} ${r.json.data}`.trim() : r.body.slice(0, 200));
			throw new UnicoError(`${what} failed (HTTP ${r.status}): ${msg}`);
		}
		return r.json.data;
	}

	async login(): Promise<void> {
		this.token = null;
		// Learn the device port first so the login is forwarded to the right place.
		// Plain request (not open()) so this can't loop back into login.
		if (!this.api) {
			try {
				const r = await this.request("GET", "/unico/v1/ucenter/device-list?clientType=0");
				if (r.json?.code === 0) this.learn(r.json.data?.list ?? []);
			} catch {
				/* fall back to the default port */
			}
		}
		const r = await this.request(
			"POST",
			"/unico/v1/system/auth/login",
			{
				username: this.conn.username || "admin",
				password: Buffer.from(this.conn.password || "123456", "utf8").toString("base64"),
			},
			this.proxyHeaders(),
		);
		let data: any;
		try {
			data = this.check(r, "Login");
		} catch (e) {
			throw new UnicoError(`${(e as Error).message}. Check the Unico username and password (Unico's default is admin / 123456).`);
		}
		if (!data?.token) throw new UnicoError("Login returned no token");
		this.token = data.token;
	}

	/** Call an endpoint that needs a login; logs in on demand and retries once if the token expired. */
	private async authed(method: string, path: string, body?: unknown, what = "Request"): Promise<UnicoResponse> {
		for (let attempt = 0; attempt < 2; attempt++) {
			if (!this.token) await this.login();
			const r = await this.request(method, path, body, { ...this.proxyHeaders(), authorization: this.token! });
			const unauthorized = r.status === 401 || r.status === 403 || (r.json && [401, 403].includes(Number(r.json.code)));
			if (unauthorized && attempt === 0) {
				this.token = null;
				continue;
			}
			return r;
		}
		throw new UnicoError(`${what}: not authorized`);
	}

	/**
	 * Call a /ucenter route. These work without proxy headers or a login on the firmware the
	 * community module was tested on; newer Unico versions refuse them with "请在headers中传入你要代理的IP",
	 * so on that reply we switch to sending proxy headers + login for every /ucenter call.
	 */
	private async open(method: string, path: string, body?: unknown, what = "Request"): Promise<UnicoResponse> {
		if (!this.ucenterNeedsProxy) {
			const r = await this.request(method, path, body);
			if (!isMissingProxyHeaders(r)) return r;
			this.ucenterNeedsProxy = true;
		}
		return this.authed(method, path, body, what);
	}

	async devices(): Promise<Device[]> {
		const r = await this.open("GET", "/unico/v1/ucenter/device-list?clientType=0", undefined, "Device list");
		return this.check(r, "Device list")?.list ?? [];
	}

	/** Serial number of the controller at the configured IP (falls back to the first device listed). */
	async deviceSn(): Promise<string> {
		if (this.sn) return this.sn;
		this.learn(await this.devices());
		return this.sn!;
	}

	/** Pick this client's processor from Unico's device list and note its serial, API style, port and project. */
	private learn(list: Device[]): void {
		const match = list.find((d) => d.ip === this.targetIp) ?? (this.deviceIp ? undefined : list[0]);
		if (!match) throw new UnicoError(`Unico doesn't list a processor at ${this.targetIp}`);
		const sn = (match.SN ?? match.sn) as string | undefined;
		if (!sn) throw new UnicoError("Couldn't find the controller's serial number in Unico's device list");
		const protocols = Array.isArray(match.protocols) ? (match.protocols as { protocolType?: string; linkType?: string; port?: number }[]) : [];
		const project = (match.projectInfo as { identify?: string } | undefined)?.identify ?? "";
		this.api = protocols.some((p) => p.protocolType === "G4A") ? "g4a" : "legacy";
		const http = protocols.find((p) => p.linkType === "http" && Number(p.port) > 0);
		this.devicePort = http ? Number(http.port) : DEFAULT_DEVICE_PORT;
		this.deviceProject = project || null;
		this.sn = sn;
	}

	private async apiKind(): Promise<"legacy" | "g4a"> {
		if (!this.api) await this.deviceSn();
		return this.api!;
	}

	/** Call a G4A route (always via the proxy headers, with login). Returns the response data. */
	private async g4a(method: string, path: string, body: unknown, what: string): Promise<any> {
		return this.check(await this.authed(method, path, body, what), what);
	}

	/**
	 * Legacy screen list needs Unico's project ID. Use the one Unico's device list reports, then fall back
	 * to the known defaults ("defaultProject-vx" on VX Pro, "defaultProject-nova" on newer processors).
	 */
	private projectId: string | null = null;
	private static readonly PROJECT_IDS = ["defaultProject-nova", "defaultProject-vx"];

	async screens(): Promise<Screen[]> {
		if ((await this.apiKind()) === "g4a") {
			const data = await this.g4a("GET", "/unico/v1/screen/list-detail", undefined, "Screen list");
			const list: any[] = data?.list ?? [];
			this.g4aScreens.clear();
			const out: Screen[] = [];
			for (const sc of list) {
				if (sc?.screenIdObj?.type === 8) continue; // multiviewer (MVR) output, not an LED screen
				const name = String(sc?.general?.name ?? `Screen ${sc.screenId}`).trim();
				const guid = String(sc.screenId);
				this.g4aScreens.set(guid, { screenId: Number(sc.screenId), name: sc?.general?.name ?? name });
				out.push({ guid, name });
			}
			return out;
		}
		const ids = this.projectId ? [this.projectId] : [...new Set([this.deviceProject, ...UnicoClient.PROJECT_IDS].filter((x): x is string => !!x))];
		let lastError: unknown = null;
		for (const id of ids) {
			try {
				const r = await this.open("GET", `/unico/v1/ucenter/screen/normal-screen?projectId=${encodeURIComponent(id)}`, undefined, "Screen list");
				const list: Screen[] = this.check(r, "Screen list")?.list ?? [];
				if (list.length || ids.length === 1) {
					this.projectId = id;
					return list;
				}
			} catch (e) {
				lastError = e;
			}
		}
		if (lastError) throw lastError;
		return [];
	}

	async presets(): Promise<Preset[]> {
		if ((await this.apiKind()) === "g4a") {
			const data = await this.g4a("GET", "/unico/v1/preset/list-detail", undefined, "Preset list");
			return (data?.list ?? []).map((p: any) => ({
				guid: String(p.presetId),
				name: p?.general?.name ?? `Preset ${Number(p?.presetIdObj?.id ?? 0) + 1}`,
				presetId: p.presetId,
			}));
		}
		const r = await this.authed("GET", "/unico/v1/preset", undefined, "Preset list");
		return this.check(r, "Preset list")?.list ?? [];
	}

	/** Screen GUIDs for a selection: "" or "*" means every screen. */
	async resolveScreens(selection: string | undefined): Promise<string[]> {
		if (selection && selection !== "*") return [selection];
		const guids = (await this.screens()).map((s) => s.guid);
		if (!guids.length) throw new UnicoError("Unico reported no screens");
		return guids;
	}

	async applyPreset(preset: Preset): Promise<void> {
		if ((await this.apiKind()) === "g4a") {
			const presetId = Number(preset.presetId ?? preset.guid);
			await this.g4a("PUT", "/unico/v1/preset/play", { presetId, sceneType: 2 /* PGM */ }, "Preset recall");
			return;
		}
		const sn = await this.deviceSn();
		// sourceRegion is the reliable target; currentRegion can be 0 (unassigned).
		const targetRegion = preset.sourceRegion || preset.currentRegion || 2;
		const body = [
			{
				sn,
				data: {
					presetId: preset.guid,
					serial: preset.serial ?? 1,
					targetRegion,
					auxiliary: {
						keyFrame: { enable: 1 },
						switchEffect: preset.switchEffect ?? { type: 0, time: 500 },
						swapEnable: 1,
						effect: { enable: 1 },
					},
				},
			},
		];
		this.check(await this.open("POST", "/unico/v1/ucenter/preset/apply", body, "Preset recall"), "Preset recall");
	}

	/** Screen entries for G4A calls, which want the numeric id and the screen's name. */
	private async g4aTargets(screenGuids: string[]): Promise<{ screenId: number; screenName: string }[]> {
		if (screenGuids.some((g) => !this.g4aScreens.has(g))) await this.screens();
		return screenGuids.map((g) => {
			const sc = this.g4aScreens.get(g);
			if (!sc) throw new UnicoError(`Screen ${g} not found on the controller`);
			return { screenId: sc.screenId, screenName: sc.name };
		});
	}

	async fadeToBlack(screenGuids: string[], enable: boolean, timeMs = 700): Promise<void> {
		if ((await this.apiKind()) === "g4a") {
			const body = (await this.g4aTargets(screenGuids)).map((t) => ({ screenId: t.screenId, ftb: { enable: enable ? 1 : 0, time: timeMs }, screenName: t.screenName }));
			await this.g4a("PUT", "/unico/v1/screen/ftb", body, "Blackout");
			return;
		}
		const body = { ftb: { enable: enable ? 1 : 0, time: timeMs }, screenGuidList: screenGuids };
		this.check(await this.open("POST", "/unico/v1/ucenter/screen/ftb", body, "Blackout"), "Blackout");
	}

	async freeze(screenGuids: string[], enable: boolean): Promise<void> {
		if ((await this.apiKind()) === "g4a") {
			const body = (await this.g4aTargets(screenGuids)).map((t) => ({ screenId: t.screenId, freeze: enable ? 1 : 0, screenName: t.screenName }));
			await this.g4a("PUT", "/unico/v1/screen/freeze", body, "Freeze");
			return;
		}
		const body = { freeze: enable ? 1 : 0, screenGuidList: screenGuids };
		this.check(await this.open("POST", "/unico/v1/ucenter/screen/freeze", body, "Freeze"), "Freeze");
	}

	/**
	 * Send an arbitrary request, e.g. one copied from the Unico web page's network traffic.
	 * `{{sn}}` in the body is replaced with the controller's serial number.
	 */
	async raw(method: string, path: string, bodyText: string, withLogin: boolean): Promise<string> {
		if (!path.startsWith("/")) path = "/" + path;
		let body: unknown = undefined;
		if (bodyText.trim()) {
			let text = bodyText;
			if (text.includes("{{sn}}")) text = text.split("{{sn}}").join(await this.deviceSn());
			try {
				body = JSON.parse(text);
			} catch {
				throw new UnicoError("Request body isn't valid JSON");
			}
		}
		const useLogin = withLogin || (await this.apiKind()) === "g4a";
		const r = useLogin ? await this.authed(method, path, body, "Custom request") : await this.open(method, path, body, "Custom request");
		if (r.status >= 400 || (r.json && typeof r.json.code === "number" && r.json.code !== 0)) {
			throw new UnicoError(`Custom request failed (HTTP ${r.status}): ${r.json?.msg ?? r.body.slice(0, 200)}`);
		}
		return r.body;
	}
}
