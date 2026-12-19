"use strict";

const assert = require("node:assert/strict");

const apiClient = require("../lib/api-client");
const webClient = require("../lib/web-client");

function makeAdapter({
	allowIntercharge = false,
	pendingAllowAck = true,
	mode = "FAST",
	currentMode = mode,
	locked = false,
	patch,
} = {}) {
	const states = new Map([
		["control.Wallbox.0.Mode", mode],
		["control.Wallbox.0.MinChargingCurrentInA", 6],
		["control.Wallbox.0.AllowIntercharge", allowIntercharge],
		["control.Wallbox.0.PreventInterruptions", false],
	]);
	const changed = [];
	const applyResets = [];
	const errors = [];
	const info = [];
	const debug = [];
	const warnings = [];
	const adapter = {
		config: { control_api_active: true, control_wallbox_connector: "api" },
		apiWallboxCount: 1,
		apiWallboxSystemId: "system",
		apiWallboxUuids: ["wallbox"],
		apiWallboxObjects: [
			{
				prohibitUsage: locked,
				chargingMode: {
					type: currentMode,
					fastChargingSettings: { allowIntercharge },
					solarOptimizeSettings: {},
					comfortChargeSettings: {},
				},
			},
		],
		apiQueue: { add: (fn) => fn() },
		apiClient: { patch },
		currentToken: "token",
		log: {
			info: (message) => info.push(message),
			debug: (message) => debug.push(message),
			warn: (message) => warnings.push(message),
		},
		logError(error, message) {
			errors.push({ error, message });
		},
		async getStateAsync(id) {
			return { val: states.get(id), ack: id.endsWith("AllowIntercharge") ? pendingAllowAck : true };
		},
		async setState(id, state) {
			states.set(id, state.val);
			if (id.endsWith(".Apply")) {
				applyResets.push(state);
			}
		},
		async setStateChangedAsync(id, state) {
			states.set(id, state.val);
			changed.push([id, state]);
		},
	};
	return { adapter, states, changed, applyResets, errors, info, debug, warnings };
}

describe("API wallbox Apply", () => {
	it("skips unchanged fast-charge settings and sends changed settings", async () => {
		let calls = 0;
		const patch = async () => {
			calls++;
			return { data: {} };
		};
		const unchanged = makeAdapter({ allowIntercharge: false, patch });
		await apiClient.apiHandleWallboxControl(unchanged.adapter, 0, "Apply", true);
		assert.equal(calls, 0);
		assert.equal(
			unchanged.info.some((message) => message.includes("applied successfully")),
			false,
		);
		assert.ok(unchanged.debug.some((message) => message.includes("no changes to apply")));

		const changed = makeAdapter({ allowIntercharge: false, patch });
		changed.states.set("control.Wallbox.0.AllowIntercharge", true);
		await apiClient.apiHandleWallboxControl(changed.adapter, 0, "Apply", true);
		assert.equal(calls, 1);
	});

	it("sends a user-written fast-charge value even when it equals the cache", async () => {
		let calls = 0;
		const { adapter } = makeAdapter({
			allowIntercharge: false,
			pendingAllowAck: false,
			patch: async () => {
				calls++;
				return { data: {} };
			},
		});
		await apiClient.apiHandleWallboxControl(adapter, 0, "Apply", true);
		assert.equal(calls, 1);
	});

	it("keeps pending controls after a failed request", async () => {
		let calls = 0;
		const patch = async () => {
			calls++;
			throw new Error("request failed");
		};
		const { adapter, states, changed, applyResets, errors } = makeAdapter({
			allowIntercharge: false,
			pendingAllowAck: false,
			patch,
		});
		states.set("control.Wallbox.0.AllowIntercharge", true);

		await apiClient.apiHandleWallboxControl(adapter, 0, "Apply", true);

		assert.equal(calls, 1);
		assert.equal(errors.length, 1);
		assert.equal(changed.length, 0);
		assert.equal(states.get("control.Wallbox.0.AllowIntercharge"), true);
		assert.deepEqual(applyResets, []);
	});

	it("does not write or log success when unloaded", async () => {
		let calls = 0;
		const { adapter, changed, applyResets, errors, info, debug } = makeAdapter({
			pendingAllowAck: false,
			patch: async () => {
				calls++;
				throw new Error("request aborted");
			},
		});
		adapter.unloaded = true;

		await apiClient.apiHandleWallboxControl(adapter, 0, "Apply", true);

		assert.equal(calls, 0);
		assert.deepEqual(changed, []);
		assert.deepEqual(applyResets, []);
		assert.equal(errors.length, 0);
		assert.ok(debug.some((message) => message.includes("stopped during shutdown")));
		assert.equal(
			info.some((message) => message.includes("applied successfully")),
			false,
		);
	});

	it("rejects an unknown mode without sending a request", async () => {
		let calls = 0;
		const { adapter, warnings } = makeAdapter({ patch: async () => calls++ });
		adapter.log.warn = (message) => warnings.push(message);
		adapter.getStateAsync = async (id) =>
			id.endsWith("Mode") ? { val: "UNKNOWN", ack: false } : { val: false, ack: true };

		await apiClient.apiHandleWallboxControl(adapter, 0, "Apply", true);

		assert.equal(calls, 0);
		assert.equal(warnings.length, 1);
	});

	it("URL-encodes the wallbox mode path", async () => {
		const paths = [];
		const originalEncodeURIComponent = global.encodeURIComponent;
		global.encodeURIComponent = (value) => `encoded-${value}`;
		const { adapter } = makeAdapter({
			mode: "SOLAR",
			currentMode: "FAST",
			patch: async (url) => {
				paths.push(url);
				return { data: {} };
			},
		});
		try {
			await apiClient.apiHandleWallboxControl(adapter, 0, "Apply", true);
		} finally {
			global.encodeURIComponent = originalEncodeURIComponent;
		}
		assert.ok(paths.some((url) => url.endsWith("/charging-mode/encoded-SOLAR")));
	});

	it("does not report success or sync when a solar, comfort, mode, or lock request is undefined", async () => {
		for (const options of [
			{ mode: "SOLAR", currentMode: "SOLAR" },
			{ mode: "COMFORT", currentMode: "COMFORT" },
			{ mode: "SOLAR", currentMode: "FAST" },
			{ mode: "LOCKED", currentMode: "FAST" },
		]) {
			const { adapter, changed, info, errors } = makeAdapter({ ...options, patch: async () => undefined });
			await apiClient.apiHandleWallboxControl(adapter, 0, "Apply", true);
			assert.deepEqual(changed, []);
			assert.equal(errors.length, 1);
			assert.equal(
				info.some((message) => message.includes("applied successfully")),
				false,
			);
		}
	});

	it("does not sync or report success after a successful request starts unloading", async () => {
		const { adapter, changed, info } = makeAdapter({
			mode: "SOLAR",
			patch: async () => {
				adapter.unloaded = true;
				return { data: {} };
			},
		});
		await apiClient.apiHandleWallboxControl(adapter, 0, "Apply", true);
		assert.deepEqual(changed, []);
		assert.equal(
			info.some((message) => message.includes("applied successfully")),
			false,
		);
	});

	it("gates and redacts failed API response bodies", async () => {
		const { adapter, debug } = makeAdapter();
		adapter.apiClient.patch = async () => {
			const error = new Error("bad request");
			error.response = { status: 400, data: { tokenValue: "secret", email: "user@example.com" } };
			throw error;
		};
		await assert.rejects(() => apiClient._apiRequest(adapter, "patch", "https://example.test", {}, {}));
		assert.equal(
			debug.some((message) => message.includes("response data")),
			false,
		);

		adapter.config.api_reqnresp_log = true;
		await assert.rejects(() => apiClient._apiRequest(adapter, "patch", "https://example.test", {}, {}));
		const bodyLog = debug.find((message) => message.includes("response data"));
		assert.ok(bodyLog);
		assert.equal(bodyLog.includes("secret"), false);
		assert.ok(bodyLog.includes('"tokenValue":"***"'));
		assert.equal(bodyLog.includes("user@example.com"), false);
	});

	it("rejects invalid emergency reserve values without coercing them", async () => {
		for (const value of [null, "", " ", true, NaN]) {
			const warnings = [];
			const adapter = {
				webMasterPlantNumber: 1,
				log: { warn: (message) => warnings.push(message), info() {}, debug() {}, error() {} },
				logError() {},
			};
			await webClient.webHandleControl(adapter, "EmergencyPower.ReserveInPercent", { val: value });
			assert.equal(warnings.length, 1, `value ${String(value)} should be rejected`);
		}
	});
});
