"use strict";

/**
 * Regression tests for central control-state subscription ownership.
 *
 * The concern these guard against: control datapoints being created for a connector while
 * nothing subscribes to them, so a user writing to the state gets silence. That is a silent
 * failure — the state exists, accepts a write, and nothing happens.
 *
 * The central subscription is established by main.js, and connectors must not add overlapping
 * control subscriptions of their own.
 */

const assert = require("node:assert/strict");
const path = require("node:path");
const proxyquire = require("proxyquire").noCallThru();

const localClient = require("../lib/local-client");
const apiClient = require("../lib/api-client");
const webClient = require("../lib/web-client");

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
	[path.resolve(__dirname, "../lib/local-client.js")]: {},
	[path.resolve(__dirname, "../lib/web-client.js")]: {},
	[path.resolve(__dirname, "../lib/api-client.js")]: {},
});

/**
 * Minimal adapter double that records object creation and subscriptions.
 *
 * @param {object} config - Adapter config (this.config)
 * @param {object} [extra] - Extra instance properties (counts, discovered abilities, ...)
 * @returns {object} Fake adapter
 */
function makeAdapter(config, extra = {}) {
	const adapter = {
		config,
		created: [],
		subscribed: [],
		log: { info() {}, debug() {}, warn() {}, error() {}, silly() {} },
		async setObjectNotExistsAsync(id) {
			adapter.created.push(id);
		},
		subscribeStates(pattern) {
			adapter.subscribed.push(pattern);
		},
		async subscribeStatesAsync(pattern) {
			adapter.subscribed.push(pattern);
		},
		subscribeForeignStates(pattern) {
			adapter.subscribed.push(pattern);
		},
		async subscribeForeignStatesAsync(pattern) {
			adapter.subscribed.push(pattern);
		},
		async setState() {},
		async doState() {},
		async createSocketControlsForIndex(i) {
			adapter.created.push(`control.Sockets.${i}.Power`);
			adapter.created.push(`control.Sockets.${i}.Apply`);
		},
		...extra,
	};
	return adapter;
}

/**
 * Run every connector's control-creation entry point for one configuration.
 *
 * @param {object} config - Adapter config
 * @param {object} [extra] - Extra instance properties
 * @returns {Promise<object>} The fake adapter after creation
 */
async function createAllControls(config, extra = {}) {
	const adapter = makeAdapter(config, {
		socketCount: 2,
		wallboxCount: 1,
		apiWallboxCount: 1,
		webAbilities: { peakShaving: true, sgReady: true },
		webSocketData: [],
		...extra,
	});

	await localClient.localCreateSocketControls(adapter);
	await localClient.localCreateWallboxControls(adapter);
	await apiClient.apiCreateWallboxControls(adapter);
	if (config.control_web_active) {
		await webClient.webCreateControls(adapter);
		if (config.control_sockets_connector === "web") {
			await webClient.webCreateSocketControls(adapter, 2);
		}
	}
	return adapter;
}

describe("control subscription coverage", () => {
	it("subscribes to control.* before connector startup", async () => {
		const adapter = mainExport({});
		const subscribed = [];
		adapter.subscribeStatesAsync = async (pattern) => {
			subscribed.push(pattern);
			throw new Error("stop startup after subscription");
		};
		adapter.logError = () => {};
		adapter.updateConnectionStatus = async () => {};
		await adapter.onReady();
		assert.deepEqual(subscribed, ["control.*"]);
	});

	it("local-only: the local controls are created", async () => {
		const adapter = await createAllControls({
			control_active: true,
			control_api_active: false,
			control_web_active: false,
			control_sockets_connector: "local",
			control_wallbox_connector: "local",
		});

		assert.ok(
			adapter.created.some((id) => id.startsWith("control.Sockets.")),
			"local sockets should be created",
		);
		assert.ok(
			adapter.created.some((id) => id.startsWith("control.Wallbox.")),
			"local wallbox controls should be created",
		);
	});

	it("web-only: the web controls are created without control_active", async () => {
		const adapter = await createAllControls({
			control_active: false,
			control_api_active: false,
			control_web_active: true,
			control_sockets_connector: "web",
			control_wallbox_connector: "local",
		});

		assert.ok(
			adapter.created.some((id) => id.startsWith("control.EmergencyPower.")),
			"web controls should be created",
		);
	});

	it("web-only: no local or API controls leak in", async () => {
		const adapter = await createAllControls({
			control_active: false,
			control_api_active: false,
			control_web_active: true,
			control_sockets_connector: "web",
			control_wallbox_connector: "api",
		});

		assert.equal(
			adapter.created.some((id) => id.startsWith("control.Wallbox.")),
			false,
			"wallbox controls must not be created when no wallbox connector is enabled",
		);
	});

	it("API-only: the wallbox controls are created without control_active", async () => {
		const adapter = await createAllControls({
			control_active: false,
			control_api_active: true,
			control_web_active: false,
			control_sockets_connector: "local",
			control_wallbox_connector: "api",
		});

		assert.ok(
			adapter.created.some((id) => id.startsWith("control.Wallbox.")),
			"API wallbox controls should be created",
		);
	});

	it("all controls disabled: no control datapoints are created", async () => {
		const adapter = await createAllControls({
			control_active: false,
			control_api_active: false,
			control_web_active: false,
			control_sockets_connector: "local",
			control_wallbox_connector: "local",
		});

		assert.deepEqual(adapter.created, [], "no control datapoints for a user who configured none");
		assert.deepEqual(adapter.subscribed, []);
	});

	it("connectors never subscribe control states", async () => {
		const adapter = await createAllControls({
			control_active: true,
			control_api_active: true,
			control_web_active: true,
			control_sockets_connector: "web",
			control_wallbox_connector: "api",
		});

		assert.deepEqual(
			adapter.subscribed.filter((pattern) => pattern.startsWith("control.")),
			[],
		);
	});

	it("local wallbox controls are never created without control_active", async () => {
		// Local wallbox creation itself remains gated by control_active.
		const adapter = await createAllControls({
			control_active: false,
			control_api_active: false,
			control_web_active: false,
			control_sockets_connector: "local",
			control_wallbox_connector: "local",
		});

		assert.equal(
			adapter.created.some((id) => id.startsWith("control.Wallbox.")),
			false,
		);
	});
});
