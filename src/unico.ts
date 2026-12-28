// HTTP client for the NovaStar Unico web interface built into VX Pro controllers.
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

const DEVICE_PROXY_PORT = 8088; // Unico proxies authenticated calls to the device on 8088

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

	constructor(private conn: ConnectionSettings) {}

	/** Replace connection settings; drops any cached login. */
	configure(conn: ConnectionSettings): void {
		const changed = JSON.stringify(conn) !== JSON.stringify(this.conn);
		this.conn = conn;
		if (changed) {
			this.token = null;
			this.sn = null;
			this.ucenterNeedsProxy = false;
			this.projectId = null;
		}
	}

	get configured(): boolean {
		return !!this.conn.host;
	}

	private proxyHeaders(): Record<string, string> {
		return {
			ip: this.conn.host,
			port: String(DEVICE_PROXY_PORT),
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
		const r = await this.request(
			"POST",
			"/unico/v1/system/auth/login",
			{
				username: this.conn.username || "admin",
				password: Buffer.from(this.conn.password ?? "123456", "utf8").toString("base64"),
			},
			this.proxyHeaders(),
		);
		const data = this.check(r, "Login");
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
		const list = await this.devices();
		const match = list.find((d) => d.ip === this.conn.host) ?? list[0];
		const sn = (match?.SN ?? match?.sn) as string | undefined;
		if (!sn) throw new UnicoError("Couldn't find the controller's serial number in Unico's device list");
		this.sn = sn;
		return sn;
	}

	/**
	 * Unico's project ID differs by hardware: the community module's VX Pro used "defaultProject-vx",
	 * kt's controllers export "defaultProject-nova". Try each and remember the first that lists screens.
	 */
	private projectId: string | null = null;
	private static readonly PROJECT_IDS = ["defaultProject-nova", "defaultProject-vx"];

	async screens(): Promise<Screen[]> {
		const ids = this.projectId ? [this.projectId] : UnicoClient.PROJECT_IDS;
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

	async fadeToBlack(screenGuids: string[], enable: boolean, timeMs = 700): Promise<void> {
		const body = { ftb: { enable: enable ? 1 : 0, time: timeMs }, screenGuidList: screenGuids };
		this.check(await this.open("POST", "/unico/v1/ucenter/screen/ftb", body, "Blackout"), "Blackout");
	}

	async freeze(screenGuids: string[], enable: boolean): Promise<void> {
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
		const r = withLogin ? await this.authed(method, path, body, "Custom request") : await this.open(method, path, body, "Custom request");
		if (r.status >= 400 || (r.json && typeof r.json.code === "number" && r.json.code !== 0)) {
			throw new UnicoError(`Custom request failed (HTTP ${r.status}): ${r.json?.msg ?? r.body.slice(0, 200)}`);
		}
		return r.body;
	}
}
