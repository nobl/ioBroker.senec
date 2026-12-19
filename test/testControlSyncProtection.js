"use strict";

const assert = require("node:assert/strict");
const apiClient = require("../lib/api-client");
const localClient = require("../lib/local-client");
const webClient = require("../lib/web-client");

function protectedAdapter(extra = {}) {
	return {
		isControlSyncProtected: () => true,
		setStateChangedAsync: async () => {
			throw new Error("protected control was synchronized");
		},
		...extra,
	};
}

describe("control synchronization protection", () => {
	it("protects API wallbox synchronization through the real sync path", async () => {
		const adapter = protectedAdapter({
			config: { control_api_active: true, control_wallbox_connector: "api" },
			apiWallboxCount: 1,
			apiWallboxObjects: [{ chargingMode: { type: "FAST", fastChargingSettings: { allowIntercharge: true } } }],
		});
		await apiClient.apiSyncWallboxControls(adapter);
	});

	it("protects local socket synchronization through the real sync path", async () => {
		const adapter = protectedAdapter({ socketControlsCreated: true, socketCount: 1 });
		await localClient.localSyncSocketControls(adapter, { ENABLE: [1], UPPER_LIMIT: [100] });
	});

	it("protects web peak-shaving synchronization through the real sync path", async () => {
		const adapter = protectedAdapter();
		await webClient.webSyncPeakShavingControls(adapter, {
			peakShavingMode: "SOLAR",
			peakShavingCapacityLimitInPercent: 50,
			peakShavingLocalEndTime: [12, 30],
		});
	});

	it("does not write API wallbox controls when the protection predicate matches", async () => {
		let writes = 0;
		const adapter = {
			config: { control_api_active: true, control_wallbox_connector: "api" },
			apiWallboxCount: 1,
			apiWallboxObjects: [{ chargingMode: { type: "FAST", fastChargingSettings: { allowIntercharge: true } } }],
			isControlSyncProtected: () => true,
			setStateChangedAsync: async () => {
				writes++;
			},
		};
		await apiClient.apiSyncWallboxControls(adapter);
		assert.equal(writes, 0);
	});

	it("does not log local socket or wallbox success after a failed send", async () => {
		const info = [];
		const states = new Map([
			["control.Sockets.0.Mode", { val: "AUTOMATIC", ack: false }],
			["control.Sockets.0.EinschaltschwelleInWatt", { val: 100, ack: false }],
			["control.Sockets.0.AbschaltschwelleInWatt", { val: 50, ack: false }],
			["control.Sockets.0.DauerLeistungsueberschussInMin", { val: 1, ack: false }],
			["control.Sockets.0.DauerSteckdoseAnInMin", { val: 2, ack: false }],
			["control.Sockets.0.EinschaltHour", { val: 8, ack: false }],
			["control.Sockets.0.EinschaltMinute", { val: 30, ack: false }],
			["control.Wallbox.0.AllowIntercharge", { val: true, ack: false }],
		]);
		const adapter = {
			connectVia: "https://",
			config: { senecip: "device", pollingTimeout: 1000 },
			localClient: async () => {
				throw new Error("send failed");
			},
			localAgent: null,
			socketCount: 1,
			wallboxCount: 1,
			getStateAsync: async (id) => states.get(id),
			evalPoll: async () => {},
			log: { info: (message) => info.push(message), debug() {}, warn() {}, silly() {} },
			logError() {},
		};

		await localClient.localHandleSocketControl(adapter, "control.Sockets.0.Apply", 0, "Apply", true);
		await localClient.localHandleWallboxControl(adapter, "control.Wallbox.0.Apply", 0, "Apply", true);
		assert.equal(
			info.some((message) => message.includes("changes applied")),
			false,
		);
	});

	it("acks the value supplied to localSendControl instead of rereading state", async () => {
		const acknowledged = [];
		const adapter = {
			connectVia: "https://",
			config: { senecip: "device", pollingTimeout: 1000 },
			localClient: async () => ({ data: "{}" }),
			localAgent: null,
			evalPoll: async () => {},
			getStateAsync: async () => ({ val: "stale" }),
			setState: async (_id, state) => acknowledged.push(state),
			log: { silly() {}, debug() {}, info() {}, warn() {} },
			logError() {},
		};

		assert.equal(
			await localClient.localSendControl(adapter, "control.ForceLoadBattery", "{}", "test", false),
			true,
		);
		assert.deepEqual(acknowledged, [{ val: false, ack: true }]);
	});
});
