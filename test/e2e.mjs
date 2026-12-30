// End-to-end test: fake Unico controller + fake Stream Deck app driving the built plugin.
import http from "node:http";
import { spawn } from "node:child_process";
import { WebSocketServer } from "ws";
import path from "node:path";

const UNICO_PORT = 29999, SD_PORT = 28812;
const calls = [];
let TOKEN = "jwt-abc";
const PRESETS = [
	{ guid: "p-1", name: "Worship", serial: 1, sourceRegion: 2, currentRegion: 0 },
	{ guid: "p-2", name: "Announcements", serial: 2, sourceRegion: 3, currentRegion: 3, switchEffect: { type: 1, time: 300 } },
];
const ok = (data = {}) => ({ code: 0, msg: "success", data });

const unico = http.createServer((req, res) => {
	let body = "";
	req.on("data", (c) => (body += c));
	req.on("end", () => {
		const json = body ? JSON.parse(body) : null;
		calls.push({ method: req.method, url: req.url, headers: req.headers, json });
		const send = (o, s = 200) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
		const proxied = req.headers.ip && req.headers.port === "8088" && req.headers.clienttype === "0";
		if (req.url === "/unico/v1/system/auth/login") {
			if (!proxied) return send({ code: 1, msg: "请在headers中传入你要代理的IP" });
			if (json.username !== "admin" || Buffer.from(json.password, "base64").toString() !== "secret") return send({ code: 1001, msg: "bad password" });
			return send(ok({ token: TOKEN }));
		}
		// STRICT=1 mimics newer Unico firmware: /ucenter routes (other than device-list) need proxy headers.
		if (process.env.STRICT && req.url.startsWith("/unico/v1/ucenter/") && !req.url.startsWith("/unico/v1/ucenter/device-list") && !proxied)
			return send({ code: 500, data: "请在headers中传入你要代理的IP", message: "failed" });
		if (req.url.startsWith("/unico/v1/ucenter/device-list")) return send(ok({ list: [{ SN: "VX-SN-42", name: "VX1000 Pro", ip: "127.0.0.1", projectInfo: { identify: process.env.STRICT ? "defaultProject-nova" : "church-vx" } }] }));
		if (req.url.startsWith("/unico/v1/ucenter/screen/normal-screen")) {
			const want = process.env.STRICT ? "defaultProject-nova" : "church-vx";
			if (!req.url.includes(`projectId=${want}`)) return send(ok({ list: [] }));
		}
		if (req.url.startsWith("/unico/v1/ucenter/screen/normal-screen")) return send(ok({ list: [{ guid: "s-A", name: "Main" }, { guid: "s-B", name: "Side" }] }));
		if (req.url === "/unico/v1/preset") {
			if (!proxied || req.headers.authorization !== TOKEN) return send({ code: 401, msg: "unauthorized" }, 401);
			return send(ok({ list: PRESETS }));
		}
		if (["/unico/v1/ucenter/preset/apply", "/unico/v1/ucenter/screen/ftb", "/unico/v1/ucenter/screen/freeze", "/unico/v1/ucenter/layer/source"].includes(req.url)) return send(ok());
		send({ code: 404, msg: "not found" }, 404);
	});
}).listen(UNICO_PORT, "127.0.0.1");

// ---- fake Stream Deck ----
const out = [];
const settingsByCtx = {};
let globals = { host: "127.0.0.1", port: UNICO_PORT, username: "admin", password: "secret" };
let sock;
const wss = new WebSocketServer({ port: SD_PORT });
const connected = new Promise((r) => wss.on("connection", (ws) => {
	sock = ws;
	ws.on("message", (m) => {
		const msg = JSON.parse(m);
		out.push(msg);
		if (msg.event === "getGlobalSettings") ws.send(JSON.stringify({ event: "didReceiveGlobalSettings", id: msg.id, payload: { settings: globals } }));
		if (msg.event === "getSettings") {
			const s = settingsByCtx[msg.context];
			ws.send(JSON.stringify({ event: "didReceiveSettings", id: msg.id, action: s.action, context: msg.context, device: "dev1", payload: { settings: s.settings, coordinates: { column: 0, row: 0 }, isInMultiAction: false, controller: "Keypad" } }));
		}
		if (msg.event === "registerPlugin") r();
	});
}));

const dir = path.resolve("com.kt.unico-bridge.sdPlugin");
const info = { application: { font: "x", language: "en", platform: "mac", platformVersion: "15", version: "7.1.0.1" }, plugin: { uuid: "com.kt.unico-bridge", version: "0.1.0.0" }, devicePixelRatio: 2, colors: {}, devices: [{ id: "dev1", name: "SD", size: { columns: 5, rows: 3 }, type: 0 }] };
const child = spawn("node", ["bin/plugin.js", "-port", String(SD_PORT), "-pluginUUID", "com.kt.unico-bridge", "-registerEvent", "registerPlugin", "-info", JSON.stringify(info)], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
let logs = "";
child.stdout.on("data", (d) => (logs += d)); child.stderr.on("data", (d) => (logs += d));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const U = "com.kt.unico-bridge.";
function appear(ctx, kind, settings) {
	settingsByCtx[ctx] = { action: U + kind, settings };
	sock.send(JSON.stringify({ event: "willAppear", action: U + kind, context: ctx, device: "dev1", payload: { settings, coordinates: { column: 0, row: 0 }, controller: "Keypad", isInMultiAction: false, state: 0 } }));
}
function press(ctx) {
	const s = settingsByCtx[ctx];
	sock.send(JSON.stringify({ event: "keyDown", action: s.action, context: ctx, device: "dev1", payload: { settings: s.settings, coordinates: { column: 0, row: 0 }, isInMultiAction: false, state: 0 } }));
}
let openPi = null;
function pi(ctx, payload) {
	if (openPi !== ctx) {
		sock.send(JSON.stringify({ event: "propertyInspectorDidAppear", action: settingsByCtx[ctx].action, context: ctx, device: "dev1" }));
		openPi = ctx;
	}
	sock.send(JSON.stringify({ event: "sendToPlugin", action: settingsByCtx[ctx].action, context: ctx, payload }));
}
const since = (n) => out.slice(n);
let failures = 0;
function expect(cond, label) { console.log(`${cond ? "PASS" : "FAIL"}  ${label}`); if (!cond) failures++; }

try {
	await Promise.race([connected, wait(5000).then(() => { throw new Error("plugin did not register\n" + logs); })]);
	await wait(300);

	appear("c-preset", "preset", { preset: PRESETS[1], presetName: "Announcements" });
	appear("c-ftb", "blackout", { mode: "toggle", screen: "*", fadeMs: 400 });
	appear("c-ftb-off", "blackout", { mode: "off", screen: "*" });
	appear("c-frz", "freeze", { mode: "toggle", screen: "s-B" });
	appear("c-raw", "custom", { method: "POST", path: "/unico/v1/ucenter/layer/source", body: '{"sn":"{{sn}}","layerId":1,"sourceId":3}', withLogin: false });
	appear("c-bad", "custom", { method: "POST", path: "/nope", body: "" });
	await wait(400);
	expect(out.some((m) => m.event === "setTitle" && m.context === "c-preset" && m.payload.title === "Announcements"), "preset button shows its name");

	// PI: connection test + lists
	let n = out.length;
	pi("c-preset", { event: "test" }); pi("c-preset", { event: "getPresets" }); pi("c-frz", { event: "getScreens" });
	await wait(500);
	const piMsgs = since(n).filter((m) => m.event === "sendToPropertyInspector").map((m) => m.payload);
	expect(piMsgs.some((p) => p.event === "testResult" && p.ok && /VX1000 Pro ✓ 2 screen/.test(p.message)), "Test connection succeeds");
	expect(piMsgs.some((p) => p.event === "presets" && p.items.length === 2), "PI receives preset list");
	expect(piMsgs.some((p) => p.event === "screens" && p.items[1].name === "Side"), "PI receives screen list");

	// Recall preset
	n = calls.length; let o = out.length;
	press("c-preset"); await wait(400);
	const apply = calls.slice(n).find((c) => c.url === "/unico/v1/ucenter/preset/apply");
	expect(apply && apply.json[0].sn === "VX-SN-42" && apply.json[0].data.presetId === "p-2" && apply.json[0].data.targetRegion === 3 && apply.json[0].data.auxiliary.switchEffect.time === 300, "preset recall sends correct body");
	expect(since(o).some((m) => m.event === "showOk" && m.context === "c-preset"), "preset button shows OK");

	// Blackout toggle on, then off-button
	n = calls.length; o = out.length;
	press("c-ftb"); await wait(400);
	let ftb = calls.slice(n).find((c) => c.url === "/unico/v1/ucenter/screen/ftb");
	expect(ftb && ftb.json.ftb.enable === 1 && ftb.json.ftb.time === 400 && ftb.json.screenGuidList.join() === "s-A,s-B", "blackout toggle → ON for all screens");
	expect(since(o).some((m) => m.event === "setState" && m.context === "c-ftb" && m.payload.state === 1), "blackout button turns red");
	n = calls.length; o = out.length;
	press("c-ftb-off"); await wait(400);
	ftb = calls.slice(n).find((c) => c.url === "/unico/v1/ucenter/screen/ftb");
	expect(ftb && ftb.json.ftb.enable === 0, "blackout OFF button sends enable 0");
	expect(since(o).some((m) => m.event === "setState" && m.context === "c-ftb" && m.payload.state === 0), "toggle button returns to normal after OFF");

	// "All processors" blackout and the processor list for the settings panel
	appear("c-ftb-all", "blackout", { mode: "on", device: "*" });
	await wait(100);
	n = calls.length; o = out.length;
	pi("c-ftb-all", { event: "getProcessors" }); press("c-ftb-all"); await wait(400);
	ftb = calls.slice(n).find((c) => c.url === "/unico/v1/ucenter/screen/ftb");
	expect(ftb && ftb.json.ftb.enable === 1 && ftb.json.screenGuidList.join() === "s-A,s-B" && since(o).some((m) => m.event === "showOk" && m.context === "c-ftb-all"), "all-processors blackout reaches every screen");
	expect(since(o).some((m) => m.event === "sendToPropertyInspector" && m.payload.event === "processors" && m.payload.items[0].name === "VX1000 Pro"), "PI receives processor list");

	// Freeze toggle twice on a single screen
	n = calls.length;
	press("c-frz"); await wait(300); press("c-frz"); await wait(300);
	const frz = calls.slice(n).filter((c) => c.url === "/unico/v1/ucenter/screen/freeze");
	expect(frz.length === 2 && frz[0].json.freeze === 1 && frz[1].json.freeze === 0 && frz[0].json.screenGuidList.join() === "s-B", "freeze toggles on/off for one screen");

	// Custom request with {{sn}}
	n = calls.length; o = out.length;
	press("c-raw"); await wait(300);
	const raw = calls.slice(n).find((c) => c.url === "/unico/v1/ucenter/layer/source");
	expect(raw && raw.json.sn === "VX-SN-42" && raw.json.sourceId === 3, "custom request substitutes {{sn}}");
	expect(since(o).some((m) => m.event === "showOk" && m.context === "c-raw"), "custom button shows OK");

	o = out.length;
	press("c-bad"); await wait(300);
	expect(since(o).some((m) => m.event === "showAlert" && m.context === "c-bad"), "failed request shows alert");

	// Token expiry: server rotates its token; plugin should log in again and retry
	TOKEN = "jwt-rotated"; n = calls.length; o = out.length;
	pi("c-preset", { event: "getPresets" }); await wait(400);
	const seq = calls.slice(n).map((c) => c.url);
	expect(seq.join() === "/unico/v1/preset,/unico/v1/system/auth/login,/unico/v1/preset" && since(o).some((m) => m.payload?.event === "presets"), "expired login is renewed and retried");

	// Token expiry: invalidate token server-side by changing expected token is awkward; instead check wrong password path
	globals = { ...globals, password: "wrong" };
	sock.send(JSON.stringify({ event: "didReceiveGlobalSettings", payload: { settings: globals } }));
	await wait(100);
	o = out.length;
	pi("c-preset", { event: "test" }); await wait(400);
	expect(since(o).some((m) => m.event === "sendToPropertyInspector" && m.payload.event === "testResult" && !m.payload.ok && /bad password/.test(m.payload.message)), "wrong password reported in Test connection");
} catch (e) {
	console.error(e); failures++;
} finally {
	child.kill(); unico.close(); wss.close();
	if (failures) console.log("\n--- plugin log ---\n" + logs.slice(-3000));
	console.log(failures ? `\n${failures} failure(s)` : "\nAll passed");
	process.exit(failures ? 1 : 0);
}
