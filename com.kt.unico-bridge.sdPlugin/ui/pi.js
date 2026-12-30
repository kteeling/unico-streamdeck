// Minimal property-inspector helper (no external dependencies).
// - Inputs with data-setting="key" are saved to this button's settings.
// - Inputs with data-global="key" are saved to the plugin's shared connection settings.
// - window.PI exposes send(), onMessage(), settings, saveSettings() for page scripts.
(function () {
	let ws, uuid, action;
	let settings = {};
	let globals = {};
	const listeners = [];
	const ready = [];
	const deviceListeners = [];

	const CONNECTION_HTML = `
<details class="conn" id="conn-details">
  <summary>Controller connection <span id="conn-status"></span></summary>
  <label>Unico IP<input data-global="host" placeholder="192.168.0.10"></label>
  <label>Unico port<input data-global="port" placeholder="19999" inputmode="numeric"></label>
  <label>Username<input data-global="username" placeholder="admin"></label>
  <label>Password<input data-global="password" type="password" placeholder="123456 (default)"></label>
  <div class="row"><button type="button" id="conn-test">Test connection</button><span id="conn-result" class="hint"></span></div>
  <p class="hint">Shared by every NovaStar Unico button. Use the IP in your Unico web page address; other processors Unico manages are picked per button under Processor.</p>
</details>`;

	function value(el) {
		if (el.type === "checkbox") return el.checked;
		if (el.type === "number") return el.value === "" ? "" : Number(el.value);
		return el.value;
	}
	function fill(el, v) {
		if (v === undefined || v === null) return;
		if (el.type === "checkbox") el.checked = !!v;
		else el.value = v;
	}
	function sendRaw(obj) {
		if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
	}

	const PI = {
		get settings() {
			return settings;
		},
		saveSettings(patch) {
			settings = Object.assign({}, settings, patch);
			sendRaw({ event: "setSettings", context: uuid, payload: settings });
		},
		send(payload) {
			sendRaw({ event: "sendToPlugin", action, context: uuid, payload });
		},
		onMessage(fn) {
			listeners.push(fn);
		},
		onReady(fn) {
			ready.push(fn);
		},
		/** Called with the new processor setting ("" | ip | "*") when the Processor menu changes. */
		onDevice(fn) {
			deviceListeners.push(fn);
		},
		get device() {
			return settings.device || "";
		},
	};
	window.PI = PI;

	function bind() {
		document.querySelectorAll("[data-setting]").forEach((el) => {
			const key = el.dataset.setting;
			fill(el, settings[key]);
			el.addEventListener("change", () => {
				PI.saveSettings({ [key]: value(el) });
				if (key === "device") deviceListeners.forEach((fn) => fn(value(el)));
			});
		});
		document.querySelectorAll("[data-global]").forEach((el) => {
			el.addEventListener("change", () => {
				globals = Object.assign({}, globals, { [el.dataset.global]: value(el) });
				sendRaw({ event: "setGlobalSettings", context: uuid, payload: globals });
			});
		});
		const test = document.getElementById("conn-test");
		if (test)
			test.addEventListener("click", () => {
				document.getElementById("conn-result").textContent = "Testing…";
				// give setGlobalSettings a moment to land before testing
				setTimeout(() => PI.send({ event: "test" }), 150);
			});
	}

	function applyGlobals() {
		document.querySelectorAll("[data-global]").forEach((el) => fill(el, globals[el.dataset.global]));
		const status = document.getElementById("conn-status");
		if (status) status.textContent = globals.host ? `· ${globals.host}` : "· not set";
		if (!globals.host) document.getElementById("conn-details")?.setAttribute("open", "");
	}

	// Processor menu: <select id="device" data-setting="device"> on pages that have one.
	function fillProcessors(items, main) {
		const sel = document.getElementById("device");
		if (!sel) return;
		const esc = (t) => String(t).replace(/</g, "&lt;");
		const cur = settings.device || "";
		const mainItem = items.find((p) => p.ip === main);
		let html = `<option value="">${mainItem ? esc(mainItem.name) + " (" + esc(main) + ")" : "Connection IP"}</option>`;
		for (const p of items) if (p.ip !== main) html += `<option value="${esc(p.ip)}">${esc(p.name)} (${esc(p.ip)})</option>`;
		if (items.length > 1) html += `<option value="*">All processors</option>`;
		sel.innerHTML = html;
		if (cur && ![...sel.options].some((o) => o.value === cur)) sel.insertAdjacentHTML("beforeend", `<option value="${esc(cur)}">${esc(cur)} (saved)</option>`);
		sel.value = cur;
	}

	PI.onMessage((msg) => {
		if (msg.event === "processors") fillProcessors(msg.items || [], msg.main);
		if (msg.event === "testResult" && document.getElementById("device")) PI.send({ event: "getProcessors" });
		if (msg.event === "testResult") {
			const r = document.getElementById("conn-result");
			r.textContent = msg.message;
			r.className = msg.ok ? "hint ok" : "hint err";
		}
	});

	window.connectElgatoStreamDeckSocket = function (port, inUuid, registerEvent, _info, actionInfo) {
		uuid = inUuid;
		const info = JSON.parse(actionInfo || "{}");
		action = info.action;
		settings = (info.payload && info.payload.settings) || {};

		const slot = document.getElementById("connection");
		if (slot) slot.innerHTML = CONNECTION_HTML;
		bind();

		ws = new WebSocket("ws://127.0.0.1:" + port);
		ws.onopen = () => {
			sendRaw({ event: registerEvent, uuid });
			sendRaw({ event: "getGlobalSettings", context: uuid });
			if (document.getElementById("device")) sendRaw({ event: "sendToPlugin", action, context: uuid, payload: { event: "getProcessors" } });
			ready.forEach((fn) => fn(settings));
		};
		ws.onmessage = (e) => {
			const msg = JSON.parse(e.data);
			if (msg.event === "didReceiveGlobalSettings") {
				globals = (msg.payload && msg.payload.settings) || {};
				applyGlobals();
			} else if (msg.event === "sendToPropertyInspector") {
				listeners.forEach((fn) => fn(msg.payload || {}));
			}
		};
	};
})();
