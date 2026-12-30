// Checks the client against a fake controller that speaks the newer "G4A" Unico API,
// using requests captured from a real Unico web page (two-processor system, Dec 2026).
// Run: npx esbuild src/unico.ts --bundle --platform=node --format=esm --outfile=test/.unico.mjs && node test/g4a.mjs
import http from "node:http";
import { UnicoClient } from "./.unico.mjs";

const TOKEN = "tok-g4a";
const calls = [];
const ok = (data = {}) => ({ code: 0, message: "ok", data });
const server = http.createServer((req, res) => {
	let body = "";
	req.on("data", (c) => (body += c));
	req.on("end", () => {
		const json = body ? JSON.parse(body) : null;
		calls.push({ method: req.method, url: req.url, headers: req.headers, json });
		const send = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
		const proxied = (req.headers.ip === "127.0.0.1" && req.headers.port === "8088") || (req.headers.ip === "192.168.0.24" && req.headers.port === "8099");
		const sides = req.headers.ip === "192.168.0.24";
		if (req.url.startsWith("/unico/v1/ucenter/device-list"))
			return send(ok({ list: [{ modelId: 25130, SN: "TEST-SN-A", deviceName: "CENTER", ip: "127.0.0.1", protocols: [{ port: 8088, linkType: "http", protocolType: "G4A" }], projectInfo: { identify: "defaultProject-nova" } },
				{ modelId: 25131, SN: "TEST-SN-B", deviceName: "SIDES", ip: "192.168.0.24", protocols: [{ port: 8099, linkType: "http", protocolType: "G4A" }], projectInfo: { identify: "defaultProject-nova" } }] }));
		if (!proxied) return send({ code: 500, data: "请在headers中传入你要代理的IP", message: "failed" });
		if (req.url === "/unico/v1/system/auth/login") {
			if (json.username !== "admin" || Buffer.from(json.password, "base64").toString() !== "123456") return send({ code: 8274, message: "" });
			return send(ok({ token: sides ? TOKEN + "-24" : TOKEN }));
		}
		if (req.headers.authorization !== (sides ? TOKEN + "-24" : TOKEN)) return send({ code: 401, message: "unauthorized" });
		if (req.method === "GET" && req.url === "/unico/v1/screen/list-detail")
			return send(ok({ list: [{ screenId: 1, screenIdObj: { id: 0, type: 8 }, general: { name: "MVR " } }, { screenId: 2, screenIdObj: { id: 0, type: 32 }, general: { name: sides ? "sides" : "screen1" } }] }));
		if (req.method === "GET" && req.url === "/unico/v1/preset/list-detail")
			return send(ok({ list: [{ presetId: 1, presetIdObj: { id: 0, sceneType: 2 }, general: { name: "ProPresenter" } }, { presetId: 2, presetIdObj: { id: 1, sceneType: 2 }, general: { name: "IMAG" } }] }));
		if (req.method === "PUT" && ["/unico/v1/screen/ftb", "/unico/v1/screen/freeze", "/unico/v1/preset/play"].includes(req.url)) return send(ok());
		res.writeHead(404); res.end(`Cannot ${req.method} ${req.url}`);
	});
}).listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const port = server.address().port;

let failures = 0;
const expect = (cond, name) => { console.log(`${cond ? "PASS" : "FAIL"}  ${name}`); if (!cond) failures++; };
const last = (url) => calls.filter((c) => c.url === url).at(-1);

try {
	// Empty password field falls back to Unico's default, as the web page uses.
	const c = new UnicoClient({ host: "127.0.0.1", port, username: "", password: "" });
	expect((await c.deviceSn()) === "TEST-SN-A", "reads serial number");
	const screens = await c.screens();
	expect(screens.length === 1 && screens[0].guid === "2" && screens[0].name === "screen1", "lists screens, skipping the MVR output");
	const presets = await c.presets();
	expect(presets.map((p) => p.name).join() === "ProPresenter,IMAG", "lists presets by name");

	await c.applyPreset(presets[1]);
	expect(JSON.stringify(last("/unico/v1/preset/play").json) === JSON.stringify({ presetId: 2, sceneType: 2 }), "preset recall sends PUT /preset/play {presetId, sceneType: 2}");

	await c.fadeToBlack(await c.resolveScreens("*"), true, 700);
	expect(JSON.stringify(last("/unico/v1/screen/ftb").json) === JSON.stringify([{ screenId: 2, ftb: { enable: 1, time: 700 }, screenName: "screen1" }]), "blackout matches the web page's request");
	expect(last("/unico/v1/screen/ftb").method === "PUT" && last("/unico/v1/screen/ftb").headers.ip === "127.0.0.1", "blackout is a PUT with proxy headers");

	await c.freeze(["2"], false);
	expect(JSON.stringify(last("/unico/v1/screen/freeze").json) === JSON.stringify([{ screenId: 2, freeze: 0, screenName: "screen1" }]), "freeze matches the web page's request");

	// Second processor, reached through the same Unico with its own login.
	const sidesClient = c.forDevice("192.168.0.24");
	expect((await c.processors()).map((p) => `${p.name}@${p.ip}`).join() === "CENTER@127.0.0.1,SIDES@192.168.0.24", "lists both processors");
	expect((await sidesClient.deviceSn()) === "TEST-SN-B", "second processor's serial number");
	expect((await sidesClient.screens())[0].name === "sides", "second processor's screens");
	await sidesClient.fadeToBlack(["2"], true, 500);
	const f24 = last("/unico/v1/screen/ftb");
	expect(f24.headers.ip === "192.168.0.24" && f24.headers.authorization === TOKEN + "-24" && f24.json[0].screenName === "sides", "blackout on the second processor goes to its IP with its own login");
	expect(f24.headers.port === "8099", "device port is taken from Unico's device list");
	expect(c.forDevice("192.168.0.24") === sidesClient && c.forDevice("") === c, "processor clients are reused");
	let nf = "";
	try { await c.forDevice("10.9.9.9").deviceSn(); } catch (e) { nf = e.message; }
	expect(/doesn't list a processor at 10.9.9.9/.test(nf), "unknown processor IP is reported");

	const bad = new UnicoClient({ host: "127.0.0.1", port, username: "admin", password: "nope" });
	let msg = "";
	try { await bad.presets(); } catch (e) { msg = e.message; }
	expect(/Login failed/.test(msg) && /8274/.test(msg), `wrong password is reported (${msg})`);
} catch (e) {
	console.error(e); failures++;
} finally {
	server.close();
	console.log(failures ? `\n${failures} failure(s)` : "\nAll passed");
	process.exit(failures ? 1 : 0);
}
