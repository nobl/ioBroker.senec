"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const proxyquire = require("proxyquire").noCallThru();
const { batteryOn, batteryOff } = require("../lib/constants");

const calls = {
	localSocket: async () => {},
	localWallbox: async () => {},
	localSend: async () => {},
	webControl: async () => {},
	webSocket: async () => {},
	apiWallbox: async () => {},
};

const mainExport = proxyquire("../main", {
	"@iobroker/adapter-core": {
		Adapter: class FakeAdapter {
			constructor() {}
			on() {}
		},
		getAbsoluteDefaultDataDir: () => "/tmp",
	},
	axios: { create: () => ({}) },
	"axios-cookiejar-support": {},
	"tough-cookie": { CookieJar: class {} },
	[path.resolve(__dirname, "../lib/local-client.js")]: {
		localHandleSocketControl: (...args) => calls.localSocket(...args),
		localHandleWallboxControl: (...args) => calls.localWallbox(...args),
		localSendControl: (...args) => calls.localSend(...args),
	},
	[path.resolve(__dirname, "../lib/web-client.js")]: {
		webHandleControl: (...args) => calls.webControl(...args),
		webHandleSocketControl: (...args) => calls.webSocket(...args),
	},
	[path.resolve(__dirname, "../lib/api-client.js")]: {
		apiHandleWallboxControl: (...args) => calls.apiWallbox(...args),
	},
});

function makeAdapter(config = {}) {
	const adapter = mainExport({});
	adapter.namespace = "senec.0";
	adapter.config = {
		control_active: true,
		control_sockets_connector: "local",
		control_wallbox_connector: "local",
		control_web_active: true,
		web_use: true,
		control_reboot: true,
		...config,
	};
	adapter.lalaConnected = true;
	adapter.webConnected = true;
	adapter.webMasterPlantNumber = 1;
	adapter.unloaded = false;
	adapter.resets = [];
	adapter.log = { info() {}, debug() {}, warn() {}, error() {} };
	adapter.logError = () => {};
	adapter.setState = async (id, state) => adapter.resets.push([id, state]);
	return adapter;
}

function controlId(name) {
	return `senec.0.control.${name}`;
}

function state(val, ts = 1) {
	return { val, ack: false, ts };
}

function deferred() {
	let release;
	const promise = new Promise((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

describe("central control duplicate guard", () => {
	it("runs each Apply handler once and accepts it after completion", async () => {
		const waiters = new Map();
		const counts = new Map();
		const handler = async (_adapter, ...args) => {
			const key = String(args[0] || "unknown").replace(/^senec\.0\.control\./, "");
			counts.set(key, (counts.get(key) || 0) + 1);
			if (!waiters.has(key)) {
				waiters.set(key, deferred());
			}
			await waiters.get(key).promise;
		};
		calls.localWallbox = handler;
		calls.localSocket = handler;
		calls.webControl = handler;
		const adapter = makeAdapter();
		const controls = [
			["Wallbox.0.Apply", "Wallbox.0.Apply"],
			["Sockets.0.Apply", "Sockets.0.Apply"],
			["PeakShaving.Apply", "PeakShaving.Apply"],
			["SGReady.Apply", "SGReady.Apply"],
		];
		for (const [name, key] of controls) {
			const first = adapter.onStateChange(controlId(name), state(true, 1));
			const duplicate = adapter.onStateChange(controlId(name), state(true, 1));
			assert.equal(counts.get(key), 1);
			waiters.get(key).release();
			await Promise.all([first, duplicate]);
			const again = adapter.onStateChange(controlId(name), state(true, 2));
			waiters.get(key).release();
			await again;
			assert.equal(counts.get(key), 2);
		}
	});

	it("allows different Apply indices concurrently and releases per-control state after a throw", async () => {
		const firstWaiter = deferred();
		const secondWaiter = deferred();
		const seen = [];
		calls.localSocket = async (_adapter, _id, index) => {
			seen.push(index);
			await (index === 0 ? firstWaiter.promise : secondWaiter.promise);
		};
		const adapter = makeAdapter();
		const first = adapter.onStateChange(controlId("Sockets.0.Apply"), state(true));
		const second = adapter.onStateChange(controlId("Sockets.1.Apply"), state(true));
		assert.deepEqual(seen, [0, 1]);
		firstWaiter.release();
		secondWaiter.release();
		await Promise.all([first, second]);

		calls.localSocket = async () => {
			throw new Error("handler failed");
		};
		await adapter.onStateChange(controlId("Sockets.0.Apply"), state(true, 2));
		assert.equal(adapter.controlApplyEvents.size, 0);
		assert.equal(adapter.controlApplyProtectedFields.size, 0);
		assert.ok(adapter.resets.some(([id]) => id === "control.Sockets.0.Apply"));
	});

	it("drops identical immediate writes and runs a later value", async () => {
		const waiter = deferred();
		let count = 0;
		calls.localSend = async () => {
			count++;
			await waiter.promise;
		};
		const adapter = makeAdapter();
		const first = adapter.onStateChange(controlId("ForceLoadBattery"), state(true, 10));
		const duplicate = adapter.onStateChange(controlId("ForceLoadBattery"), state(true, 10));
		const later = adapter.onStateChange(controlId("ForceLoadBattery"), state(false, 11));
		assert.equal(count, 1);
		waiter.release();
		await Promise.all([first, duplicate]);
		await later;
		assert.equal(count, 2);
	});

	it("serializes immediate writes and keeps only the latest queued value", async () => {
		const firstWaiter = deferred();
		const values = [];
		calls.localSend = async (_adapter, _id, payload) => {
			values.push(payload === batteryOn ? true : payload === batteryOff ? false : "unexpected");
			if (values.length === 1) {
				await firstWaiter.promise;
			}
		};
		const adapter = makeAdapter();
		const first = adapter.onStateChange(controlId("ForceLoadBattery"), state(true, 1));
		const second = adapter.onStateChange(controlId("ForceLoadBattery"), state(false, 2));
		const third = adapter.onStateChange(controlId("ForceLoadBattery"), state(true, 3));
		firstWaiter.release();
		await Promise.all([first, second, third]);
		assert.deepEqual(values, [true, true]);
	});

	it("keeps one distinct Apply pending and drops only an identical event", async () => {
		const firstWaiter = deferred();
		const secondWaiter = deferred();
		const seen = [];
		calls.localWallbox = async (_adapter, id) => {
			seen.push(id);
			await (seen.length === 1 ? firstWaiter.promise : secondWaiter.promise);
		};
		const adapter = makeAdapter();
		const first = adapter.onStateChange(controlId("Wallbox.0.Apply"), state(true, 1));
		const duplicate = adapter.onStateChange(controlId("Wallbox.0.Apply"), state(true, 1));
		const pending = adapter.onStateChange(controlId("Wallbox.0.Apply"), state(true, 2));
		assert.deepEqual(seen, [controlId("Wallbox.0.Apply")]);
		firstWaiter.release();
		await new Promise((resolve) => setImmediate(resolve));
		assert.deepEqual(seen, [controlId("Wallbox.0.Apply"), controlId("Wallbox.0.Apply")]);
		secondWaiter.release();
		await Promise.all([first, duplicate, pending]);
		assert.equal(seen.length, 2);
	});

	it("keeps an API wallbox edit for the queued Apply handler", async () => {
		const firstWaiter = deferred();
		const states = new Map([["control.Wallbox.0.Mode", { val: "SOLAR", ack: true }]]);
		const sent = [];
		const synced = [];
		const adapter = makeAdapter({ control_wallbox_connector: "api", control_api_active: true });
		adapter.getStateAsync = async (id) => states.get(id.replace("senec.0.", ""));
		adapter.setStateChangedAsync = async (id, value) => {
			if (!adapter.isControlSyncProtected(id)) {
				synced.push([id, value]);
				states.set(id.replace("senec.0.", ""), value);
			}
		};
		calls.apiWallbox = async (currentAdapter, _index, field) => {
			if (field !== "Apply") {
				return;
			}
			const mode = (await currentAdapter.getStateAsync("senec.0.control.Wallbox.0.Mode")).val;
			sent.push(mode);
			if (sent.length === 1) {
				await firstWaiter.promise;
			}
			await currentAdapter.setStateChangedAsync("control.Wallbox.0.Mode", { val: mode, ack: true });
		};
		const first = adapter.onStateChange(controlId("Wallbox.0.Apply"), state(true, 1));
		while (sent.length === 0) {
			await new Promise((resolve) => setImmediate(resolve));
		}
		states.set("control.Wallbox.0.Mode", { val: "COMFORT", ack: false });
		await adapter.onStateChange(controlId("Wallbox.0.Mode"), state("COMFORT", 2));
		const queued = adapter.onStateChange(controlId("Wallbox.0.Apply"), state(true, 3));
		firstWaiter.release();
		await Promise.all([first, queued]);
		assert.deepEqual(sent, ["SOLAR", "COMFORT"]);
		assert.deepEqual(synced, [["control.Wallbox.0.Mode", { val: "COMFORT", ack: true }]]);
	});

	it("keeps a web edit for the queued Apply handler", async () => {
		const firstWaiter = deferred();
		const states = new Map([["control.PeakShaving.Mode", { val: "SOLAR", ack: true }]]);
		const sent = [];
		const adapter = makeAdapter();
		adapter.getStateAsync = async (id) => states.get(id.replace("senec.0.", ""));
		adapter.setStateChangedAsync = async (id, value) => {
			if (!adapter.isControlSyncProtected(id)) {
				states.set(id.replace("senec.0.", ""), value);
			}
		};
		calls.webControl = async (currentAdapter, subId) => {
			if (subId !== "PeakShaving.Apply") {
				return;
			}
			const mode = (await currentAdapter.getStateAsync("senec.0.control.PeakShaving.Mode")).val;
			sent.push(mode);
			if (sent.length === 1) {
				await firstWaiter.promise;
			}
			await currentAdapter.setStateChangedAsync("control.PeakShaving.Mode", { val: mode, ack: true });
		};
		const first = adapter.onStateChange(controlId("PeakShaving.Apply"), state(true, 1));
		await new Promise((resolve) => setImmediate(resolve));
		states.set("control.PeakShaving.Mode", { val: "COMFORT", ack: false });
		await adapter.onStateChange(controlId("PeakShaving.Mode"), state("COMFORT", 2));
		const queued = adapter.onStateChange(controlId("PeakShaving.Apply"), state(true, 3));
		firstWaiter.release();
		await Promise.all([first, queued]);
		assert.deepEqual(sent, ["SOLAR", "COMFORT"]);
	});

	it("keeps a truthy push-button Apply queued when its release is delivered", async () => {
		const firstWaiter = deferred();
		const values = [];
		calls.localSocket = async (_adapter, _id, _index, _field, value) => {
			values.push(value);
			if (values.length === 1) {
				await firstWaiter.promise;
			}
		};
		const adapter = makeAdapter();
		const first = adapter.onStateChange(controlId("Sockets.0.Apply"), state(true, 1));
		const queued = adapter.onStateChange(controlId("Sockets.0.Apply"), state(true, 2));
		const release = adapter.onStateChange(controlId("Sockets.0.Apply"), state(false, 3));
		firstWaiter.release();
		await Promise.all([first, queued, release]);
		assert.deepEqual(values, [true, true]);
	});

	it("validates all accepted ForceLoadBattery representations", async () => {
		const sent = [];
		calls.localSend = async (_adapter, _id, payload, _description, value) => sent.push({ payload, value });
		for (const [index, value] of [true, false, 1, 0, "true", "TRUE", "false", "1", "0"].entries()) {
			const adapter = makeAdapter();
			await adapter.onStateChange(controlId("ForceLoadBattery"), state(value, index + 1));
		}
		const adapter = makeAdapter();
		const warnings = [];
		adapter.log.warn = (message) => warnings.push(message);
		await adapter.onStateChange(controlId("ForceLoadBattery"), state("yes", 20));
		assert.equal(sent.length, 9);
		assert.deepEqual(
			sent.map(({ value }) => value),
			[true, false, true, false, true, true, false, true, false],
		);
		assert.deepEqual(
			sent.map(({ payload }) => payload),
			[batteryOn, batteryOff, batteryOn, batteryOff, batteryOn, batteryOn, batteryOff, batteryOn, batteryOff],
		);
		assert.equal(warnings.length, 1);
	});

	it("does not dispatch persisted web sockets when web control is disabled", async () => {
		let called = false;
		calls.webSocket = async () => {
			called = true;
		};
		const adapter = makeAdapter({ control_sockets_connector: "web", control_web_active: false });
		await adapter.onStateChange(controlId("Sockets.0.Apply"), state(true, 1));
		assert.equal(called, false);
		assert.ok(adapter.resets.some(([id]) => id === "control.Sockets.0.Apply"));
	});

	it("dispatches control changes, ignores a control state without a handler, and clears queues on unload", async () => {
		const adapter = makeAdapter();
		let callsSeen = 0;
		calls.webControl = async () => {};
		calls.localSocket = async () => {};
		calls.localWallbox = async () => {
			callsSeen++;
		};
		await Promise.all([
			adapter.onStateChange(controlId("Wallbox.0.Mode"), state("FAST")),
			adapter.onStateChange(controlId("Wallbox.0.Mode"), state("SOLAR", 2)),
			adapter.onStateChange(controlId("PeakShaving.LowerLimit"), state(10)),
		]);
		assert.equal(callsSeen, 2);
		assert.equal(adapter.controlApplyProtectedFields.size, 0);
		const callsBeforeNonControlChange = callsSeen;
		const otherHandlers = [];
		const record = async (...args) => {
			otherHandlers.push(args);
		};
		calls.webControl = record;
		calls.webSocket = record;
		calls.localSocket = record;
		calls.apiWallbox = record;
		await adapter.onStateChange(controlId("Plants.X.poll"), state(true));
		assert.equal(callsSeen, callsBeforeNonControlChange);
		assert.deepEqual(otherHandlers, [], "a control-namespace state without a handler reaches no handler");
		assert.deepEqual(adapter.resets, []);
		adapter.controlApplyPending.set("x", {});
		adapter.controlApplyEvents.set("x", {});
		adapter.controlApplyProtectedFields.set("x", new Set());
		adapter.controlImmediateQueues.set("x", {});
		adapter.controlLastImmediate.set("x", {});
		adapter.onUnload(() => {});
		assert.equal(adapter.controlApplyPending.size, 0);
		assert.equal(adapter.controlApplyEvents.size, 0);
		assert.equal(adapter.controlApplyProtectedFields.size, 0);
		assert.equal(adapter.controlImmediateQueues.size, 0);
		assert.equal(adapter.controlLastImmediate.size, 0);
	});

	it("drops a queued immediate write when unloaded", async () => {
		const firstWaiter = deferred();
		let sent = 0;
		calls.localSend = async () => {
			sent++;
			await firstWaiter.promise;
		};
		const adapter = makeAdapter();
		const first = adapter.onStateChange(controlId("ForceLoadBattery"), state(true, 1));
		const queued = adapter.onStateChange(controlId("ForceLoadBattery"), state(false, 2));
		adapter.onUnload(() => {});
		firstWaiter.release();
		await Promise.all([first, queued]);
		assert.equal(sent, 1);
	});

	it("passes normalized local values to the local control sender", async () => {
		const sent = [];
		calls.localSend = async (_adapter, id, payload, _description, value) => sent.push({ id, payload, value });
		const adapter = makeAdapter();

		await adapter.onStateChange(controlId("ForceLoadBattery"), state("0", 1));
		await adapter.onStateChange(controlId("RebootAppliance"), state(true, 2));

		assert.deepEqual(
			sent.map(({ value }) => value),
			[false, true],
		);
		assert.equal(sent[0].payload, batteryOff);
		assert.equal(sent[1].value, true);
	});

	it("does not reset an Apply after an in-flight handler observes unload", async () => {
		const waiter = deferred();
		calls.apiWallbox = async () => waiter.promise;
		const adapter = makeAdapter({ control_wallbox_connector: "api", control_api_active: true });
		const apply = adapter.onStateChange(controlId("Wallbox.0.Apply"), state(true, 1));
		adapter.onUnload(() => {});
		waiter.release();
		await apply;
		assert.equal(
			adapter.resets.some(([id]) => id === "control.Wallbox.0.Apply"),
			false,
		);
	});
});
