"use strict";

const assert = require("node:assert");

const SenecWeb = require("../lib/web.js");

/**
 * An express app reduced to the route stack the extension touches.
 *
 * @returns {object} The app double
 */
function makeApp() {
	const app = { _router: { stack: [] } };
	const register = (path, handle) => app._router.stack.push({ route: { path, stack: [{ handle }] } });
	app.get = register;
	app.post = register;
	return app;
}

/**
 * @param {object} app - The app double
 * @param {number} id - Instance number
 * @returns {object} The loaded extension
 */
function load(app, id) {
	const adapter = { log: { info: () => undefined } };
	return new SenecWeb(null, {}, adapter, { _id: `system.adapter.senec.${id}`, native: {} }, app);
}

/**
 * Run a log request through the matching routes, as express does.
 *
 * @param {object} app - The app double
 * @param {object} query - Query parameters
 * @returns {Promise<number>} Index of the route that answered, -1 if all passed it on
 */
async function answeredBy(app, query) {
	const routes = app._router.stack.filter((layer) => layer.route.path === "/senec/api/log");
	for (let i = 0; i < routes.length; i++) {
		let passed = false;
		const res = { headersSent: false, destroyed: false, status: () => res, json: () => res };
		await routes[i].route.stack[0].handle({ query }, res, () => (passed = true));
		if (!passed) {
			return i;
		}
	}
	return -1;
}

describe("web extension — several instances", () => {
	it("answers only for the instance the request names", async () => {
		const app = makeApp();
		load(app, 0);
		load(app, 3);
		assert.strictEqual(await answeredBy(app, { instance: "3" }), 1);
		assert.strictEqual(await answeredBy(app, { instance: "0" }), 0);
		assert.strictEqual(await answeredBy(app, { instance: "5" }), -1);
		assert.strictEqual(await answeredBy(app, {}), 0);
	});

	it("removes only its own routes on unload", async () => {
		const app = makeApp();
		const first = load(app, 0);
		load(app, 3);
		await first.unload();
		assert.strictEqual(app._router.stack.length, 2);
		assert.strictEqual(await answeredBy(app, { instance: "3" }), 0);
	});
});
