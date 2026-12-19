"use strict";

const axios = require("axios");
const tough = require("tough-cookie");
const CookieJar = tough.CookieJar;
let wrapper;
const https = require("node:https");
const tls = require("node:tls");
const crypto = require("node:crypto");

const utils = require("@iobroker/adapter-core");
const state_attr = require(`${__dirname}/lib/state_attr.js`);
const state_trans = require(`${__dirname}/lib/state_trans.js`);
const {
	MIN_REBUILD_START_YEAR,
	REBUILD_MODE,
	batteryOn,
	batteryOff,
	rebootAppliance,
	HexToFloat32,
	reviverNumParse,
	isDeviceSentinel,
	isAbsentSentinel,
	DATAPOINT_UNAVAILABLE,
	ENCRYPTED_STATES,
	APP_USER_AGENT,
} = require(`${__dirname}/lib/constants.js`);

const AdaptiveRequestQueue = require(`${__dirname}/lib/AdaptiveRequestQueue.js`);
const webClient = require(`${__dirname}/lib/web-client.js`);
const localClient = require(`${__dirname}/lib/local-client.js`);
const apiClient = require(`${__dirname}/lib/api-client.js`);
const connectClient = require(`${__dirname}/lib/connect-client.js`);
const openapiClientLib = require(`${__dirname}/lib/openapi-client.js`);
const { uiMessage } = require(`${__dirname}/lib/ui-messages.js`);
const { computeBackoffDelay, redactAuthUrl, extractHtmlErrorText, maskAuthSecrets, maskMailAddress } = require(
	`${__dirname}/lib/auth-helpers.js`,
);

/**
 * Translation keys for the trees that are not the appliance's own.
 *
 * `doDecode` is handed the full state path, and for the appliance's own tree the path and the
 * translation key are the same thing — `ENERGY.STAT_STATE` is both. Every other connector
 * stores below a prefix, and SENEC.Connect stores below a per-system segment that is not
 * knowable in advance, so no table could ever be written for one: a state at
 * `_connect.Systems.a1b2c3.battery.state` has nothing a key could match.
 *
 * Each pattern here strips one such prefix and captures the key the tables are written
 * against. They are tried only after the full path has produced no table, so no match that
 * worked before resolves differently now.
 *
 * Note that every tree listed shares one translation namespace: two connectors that spell a
 * field the same way get the same table, whether or not that was intended. Where the same
 * name means different things the connector renames its own field rather than relying on the
 * prefix to keep them apart — see the operating state in `lib/openapi-client.js`.
 */
const TRANSLATION_PREFIXES = [
	/^_connect\.Systems\.[^.]+\.(.+)$/, // _connect.Systems.<system>.<section>.<field>
	/^_openapi\.(.+)$/, // _openapi.<section>.<field>
];

/**
 * Size bound on the dashboard's chart-colour palette.
 *
 * It holds at most ten `"name":"#rrggbb"` pairs, so a kilobyte is already far past anything
 * the dashboard can produce. The state is writable by anything on the host, and the adapter
 * re-broadcasts whatever it acks to every subscriber.
 */
const DASHBOARD_COLORS_MAX_CHARS = 1024;

/** @typedef {{ id: string, state: ioBroker.State, event: { val: ioBroker.StateValue, ts: number } }} PendingImmediate */ // eslint-disable-line jsdoc/check-tag-names
/** @typedef {{ running: boolean, pending: PendingImmediate | null, promise: Promise<void> }} ImmediateQueueEntry */ // eslint-disable-line jsdoc/check-tag-names

/** Controls that act as soon as their value is written, without an Apply button. */
const IMMEDIATE_CONTROL_IDS = new Set(["ForceLoadBattery", "RebootAppliance", "EmergencyPower.ReserveInPercent"]);

/**
 * @param {string} controlId - Control state id below control.
 * @returns {boolean} Whether the state is an Apply command
 */
function isApplyControl(controlId) {
	return controlId.endsWith(".Apply");
}

/**
 * @param {string} controlId - Control state id below control.
 * @returns {boolean} Whether the state is an immediate control
 */
function isImmediateControl(controlId) {
	return IMMEDIATE_CONTROL_IDS.has(controlId);
}

// process.on("unhandledRejection", (reason, _promise) => {
// 	console.error("Unhandled Promise Rejection:", reason);
// });

// process.on("uncaughtException", (error) => {
// 	console.error("Uncaught Exception:", error);
// });

class Senec extends utils.Adapter {
	/**
	 * @param {Partial<ioBroker.AdapterOptions>} [options] some options
	 */
	constructor(options) {
		// @ts-expect-error Allow spreading user-supplied options into Adapter constructor despite type mismatch
		super({
			...options,
			name: "senec",
		});

		this.apiConnected = false;
		this.lalaConnected = false;
		this.webConnected = false;
		this.connectConnected = false;
		this.openapiConnected = false;
		this.openapiClient = null;
		this.openapiHttpsAgent = null;
		this.openapiFingerprint = null;
		this.openapiExpectedDeviceId = null;
		this.openapiIdentityMismatch = false;
		this.openapiApproveAttempts = 0;
		this.openapiPollTimer = null;
		this.openapiBusy = false;
		this.openapiCycleRunning = false;
		this.openapiTransportFailures = 0;
		/**
		 * Whether the wallbox states have already been swept since `evse` left the include list.
		 * The sweep walks every object the instance owns, so it must not run once per poll.
		 */
		this.openapiEvseCleared = false;
		// null, not "": the empty string is exactly the signature of a zero-slot response, so
		// "had slots, now has none, across a restart" compared equal and never pruned.
		this.openapiEvseSlots = null;
		/** Slot signature seen once, awaiting a second agreeing cycle before anything is deleted. */
		this.openapiEvsePending = null;
		this.connectVia = "https://";
		this.unloaded = false;
		/** Waiters parked by delay(), so unload can wake them instead of leaving them pending. */
		this.pendingDelays = new Set();
		/** Control fields received while the corresponding Apply is executing; their sync is skipped while that Apply runs. */
		this.controlApplyProtectedFields = new Map();
		/** One queued Apply event per control key received while that key's Apply is executing. */
		this.controlApplyPending = new Map();
		/** The Apply event currently executing for each control key. */
		this.controlApplyEvents = new Map();
		/** Immediate controls currently executing, with only their newest pending event retained. */
		this.controlImmediateQueues = new Map();
		/** Last dispatched immediate event per control key, used to drop identical delivery. */
		this.controlLastImmediate = new Map();

		this.rebuildRunning = false; // true only while one rebuild batch is actively executing
		this.rebuildStepsPerCycle = 1; // bewusst klein halten wegen API-Last
		this.rebuildStepMaxRetries = 3;
		this.rebuildRetryBaseDelayMs = 13 * 60 * 1000; // 13 min
		this.rebuildFailures = new Map(); // key => { attempts, nextTryAt, lastError }
		this.rebuildCompletedSteps = new Set();
		this.lastLoggedRebuildPendingSummary = "";
		this.rebuildInitializedForRun = false;
		this.rebuildForceFullRunActive = false;

		this.lastApiDashboardPoll = 0;
		this.lastApiDetailsPoll = 0;
		this.lastApiHeavyPoll = 0;
		this.dashboardInterval = 0;
		this.detailsInterval = 0;
		this.heavyInterval = 0;

		// Foreign state id → every consumer of it, and the parsed formula entries.
		// Created here so they exist before onReady, which is when a stateChange can first
		// arrive, and reset by initExternalSources on each configuration load.
		this._externalSourceMap = {};
		this._externalFormulas = [];

		this.apiKnownSystems = new Set();
		this.highPrioObjects = new Map();
		this.lowPrioForm = "";
		this.highPrioForm = "";
		this.knownObjects = new Map();
		// Datapoints the appliance already refused during this run. Polling repeats every few
		// seconds, so without this the same refusal would flood the log forever.
		this.loggedSentinelKeys = new Set();

		this.apiQueue = null;
		this.apiAgent = null;
		this.apiClient = null;
		this.authClient = null;
		this.jar = new CookieJar();

		this.localAgent = null;
		this.localClient = null;

		this.currentToken = null;
		this.refreshToken = null;
		this.tokenExpiresAt = 0;

		this.timerTokenRefresh = null;
		this.tokenFailureCount = 0;
		this.refreshPromise = null;
		this.authBlocked = false;

		this.tokenBackoff = {
			baseDelayMs: 10000, // 10s start
			maxDelayMs: 30 * 60 * 1000, // 30 min max delay – important for longer outages of senec / keycloak (maybe even increase to 1 hour)
			maxMultiplier: 64, // 2^6 = 64 → if attempt ≥ 6 capping ~10 min → 640 s (~10 min) delay is more than enough for senec outages and prevents excessive load on senec / keycloak in case of issues
		};

		this.timerAPI = null;
		this.apiPollRunning = false;
		this.apiFailureCount = 0;
		this.baseTime = 60000;

		this.socketCount = undefined; // set after first local poll reads SOCKETS.NUMBER_OF_SOCKETS
		this.socketControlsCreated = false;
		this.wallboxCount = undefined; // set after first local poll reads WALLBOX data
		this.wallboxControlsCreated = false;
		this.apiWallboxCount = 0; // set after wallbox search via App API
		this.apiWallboxUuids = []; // UUIDs from wallbox search, needed for measurements and control
		this.apiWallboxObjects = []; // full wallbox objects from search, needed for read-modify-write on settings
		this.apiWallboxSystemId = null; // system ID owning the wallboxes

		// mein-senec.de web session
		this.webJar = null; // cookie jar for mein-senec.de
		this.webAuthenticated = false;
		this.webMasterPlantNumber = null; // anlageNummer for the matched system
		this.webMasterPlantSerial = null; // steuereinheitnummer of that system, to identify it
		// One owner for the shared portal session: borrowers are counted and concurrent sign-ins
		// collapse onto one promise, because webLogin() replaces the cookie jar outright.
		this.webSessionHolders = 0;
		this.webSessionLogin = null;
		this.webSecondaryPlants = new Map(); // steuereinheitnummer → { anlageNummer, produktName }
		this.webAbilities = {}; // feature visibility flags from getSystem
		this.webStatusIntervalMs = 360000; // default 6 min, overwritten by checkConfig
		this.webMediumIntervalMs = 21600000; // default 6h
		this.webSlowIntervalMs = 86400000; // default 24h
		this.webQueue = null; // created in onReady when web_use is true

		// SENEC.Connect
		this.connectSystemNames = new Map(); // system key -> channel name, keeps object reads off the poll
		this.connectKnownKeys = null; // system keys of the last reconciled poll, null until one succeeded
		this.connectIdentityAliases = new Map(); // every identifier a system answers to -> its key
		// Adapter-wide, not one connector's: several connectors record "already warned about this
		// condition" here, each under its own key prefix, so a persistent fault logs on entry
		// instead of once per poll.
		this.loggedConditions = new Set();

		this.abortController = new AbortController(); // used to cancel ongoing API calls on unload

		this.lastLoggedRecommendedConcurrency = null;
		this.lastLoggedQueueSnapshot = null;
		// Fingerprint of the last login page written to the log, so a login failing the same way on
		// every retry is reported once instead of every few seconds. A successful login clears it.
		this.lastLoggedAuthPage = null;
		this._lastLoggedWebRecommendedConcurrency = null;
		this._lastLoggedWebQueueSnapshot = null;

		this.guiLang = "1"; // fallback english
		this.loggedLangFallback = new Set(); // languages already reported as having no translation table

		this.on("ready", this.onReady.bind(this));
		this.on("stateChange", this.onStateChange.bind(this));
		this.on("message", this.onMessage.bind(this));
		this.on("unload", this.onUnload.bind(this));
	}

	/**
	 * Is called when databases are connected and adapter received configuration.
	 */
	async onReady() {
		try {
			await this.subscribeStatesAsync("control.*");

			// load axios-cookiejar-support dynamically (ESM compatible)
			if (!wrapper) {
				const mod = await import("axios-cookiejar-support");
				wrapper = mod.wrapper;
			}

			// Reset the connection indicators during startup
			await this.setState("info.connection", false, true);
			await this.setObjectNotExistsAsync("info.connectionStatus", {
				type: "state",
				common: {
					role: "text",
					name: "Connection status (all/partial/none)",
					type: "string",
					read: true,
					write: false,
					def: "none",
				},
				native: {},
			});
			await this.setState("info.connectionStatus", "none", true);
			await this.setObjectNotExistsAsync("info.localConnected", {
				type: "state",
				common: {
					role: "indicator.connected",
					name: "Local (lala.cgi) connected",
					type: "boolean",
					read: true,
					write: false,
					def: false,
				},
				native: {},
			});
			await this.setObjectNotExistsAsync("info.apiConnected", {
				type: "state",
				common: {
					role: "indicator.connected",
					name: "SENEC App API connected",
					type: "boolean",
					read: true,
					write: false,
					def: false,
				},
				native: {},
			});
			await this.setObjectNotExistsAsync("info.webConnected", {
				type: "state",
				common: {
					role: "indicator.connected",
					name: "mein-senec.de connected",
					type: "boolean",
					read: true,
					write: false,
					def: false,
				},
				native: {},
			});
			await this.setObjectNotExistsAsync("info.connectConnected", {
				type: "state",
				common: {
					role: "indicator.connected",
					name: "SENEC.Connect connected",
					type: "boolean",
					read: true,
					write: false,
					def: false,
				},
				native: {},
			});
			await this.setObjectNotExistsAsync("info.openapiConnected", {
				type: "state",
				common: {
					role: "indicator.connected",
					name: "Local OpenAPI connected",
					type: "boolean",
					read: true,
					write: false,
					def: false,
				},
				native: {},
			});
			await this.setState("info.localConnected", false, true);
			await this.setState("info.apiConnected", false, true);
			await this.setState("info.webConnected", false, true);
			await this.setState("info.connectConnected", false, true);
			await this.setState("info.openapiConnected", false, true);
			await this.initDashboardStates();

			this.checkConfig();

			const apiConcurrencyStart = Math.max(1, Number(this.config.api_concurrency_start) || 1);
			const apiConcurrencyMax = Math.max(apiConcurrencyStart, Number(this.config.api_concurrency_max) || 1);
			this.dashboardInterval = (this.config.api_interval || 6) * this.baseTime;
			this.detailsInterval = (this.config.api_interval_details || 60) * this.baseTime;
			this.heavyInterval = (this.config.api_interval_heavy || 1440) * this.baseTime;

			// create agents first — TLS negotiation for local happens after state init
			this.localAgent = this.createLocalAgent();
			if (this.config.lala_use) {
				await this.initTlsStates();
				await this.negotiateLocalTls();
			}

			this.apiAgent = new https.Agent({
				keepAlive: true,
				maxSockets: apiConcurrencyMax,
				maxFreeSockets: Math.min(apiConcurrencyMax, 5),
				timeout: 60000,
			});

			const apiMinRequestInterval = Math.max(400, Number(this.config.api_min_request_interval) || 400);
			this.apiQueue = new AdaptiveRequestQueue({
				concurrency: apiConcurrencyStart,
				minConcurrency: 1,
				maxConcurrency: apiConcurrencyMax,
				minTimeBetweenStartsMs: apiMinRequestInterval,
				successThreshold: 8,
				cooldownMs: 8000,
				onRetryLog: (msg) => this.log.warn(`[API] 🔄 ${msg}`),
				setTimeout: (fn, ms) => this.setTimeout(fn, ms),
				clearTimeout: (id) => this.clearTimeout(id),
			});

			// Web queue — created unconditionally; only used when web_use is true
			const webConcurrencyStart = Math.max(1, Number(this.config.web_concurrency_start) || 1);
			const webConcurrencyMax = Math.max(webConcurrencyStart, Number(this.config.web_concurrency_max) || 2);
			const webMinRequestInterval = Math.max(400, Number(this.config.web_min_request_interval) || 500);
			this.webQueue = new AdaptiveRequestQueue({
				concurrency: webConcurrencyStart,
				minConcurrency: 1,
				maxConcurrency: webConcurrencyMax,
				minTimeBetweenStartsMs: webMinRequestInterval,
				successThreshold: 8,
				cooldownMs: 8000,
				onRetryLog: (msg) => this.log.warn(`[Web] 🔄 ${msg}`),
				setTimeout: (fn, ms) => this.setTimeout(fn, ms),
				clearTimeout: (id) => this.clearTimeout(id),
			});

			// Then create axios clients with the respective agents
			this.localClient = axios.create({
				httpsAgent: this.localAgent,
				timeout: 10000,
				signal: this.abortController?.signal,
			});

			// The SENEC API is regularly slow enough that 10s cost whole readings — Dashboard
			// and SystemStatus time out on a bad day and the tier is lost until the next
			// cycle. The dashboard tier runs every 6 minutes, so waiting longer for an answer
			// costs nothing that a lost reading does not cost more. Measurements keep their
			// own, longer budget via api_measurement_timeout.
			//
			// Clamped rather than trusted: the value reaches us from a config field that an
			// older instance may not have at all, and an out-of-range entry should be pulled
			// into range instead of disabling the timeout or making it useless.
			this.apiClient = axios.create({
				timeout: resolveApiTimeout(this.config.api_timeout),
				signal: this.abortController?.signal,
				httpsAgent: this.apiAgent,
				// axios 1.x buffers a response of any size by default (-1 = unlimited). Every API
				// answer is JSON over a bounded window — the largest, a measurement tier, asks for
				// a fixed from/to range at a fixed resolution — so a body past this bound is a
				// malfunction, and on a Raspberry Pi it is one that would be paid for in RAM.
				maxContentLength: API_MAX_RESPONSE_BYTES,
				maxBodyLength: API_MAX_RESPONSE_BYTES,
			});

			this.authClient = wrapper(
				axios.create({
					withCredentials: true,
					timeout: 10000,
					signal: this.abortController?.signal,
					// Same reasoning for the SSO: a real Keycloak page measures ~13 KB, so the bound
					// is orders of magnitude above anything the login flow legitimately returns.
					maxContentLength: API_MAX_RESPONSE_BYTES,
					maxBodyLength: API_MAX_RESPONSE_BYTES,
				}),
			);

			// The SENEC App API and its login send the app's User-Agent; the configured one applies elsewhere
			const userAgent = this.buildUserAgent();
			const appUserAgent = this.resolveAppUserAgent();
			this.applyDefaultHeaders(this.apiClient, appUserAgent);
			this.applyDefaultHeaders(this.authClient, appUserAgent);
			this.applyDefaultHeaders(this.localClient, userAgent);
			this.log.debug(`Using User-Agent: ${userAgent} (SENEC App API: ${appUserAgent})`);
			if (appUserAgent !== APP_USER_AGENT) {
				this.log.info(
					`[API] The SENEC App API uses the User-Agent from the adapter settings, not the built-in one (${APP_USER_AGENT}). ` +
						`Clear the field "App API User-Agent" to return to the built-in one.`,
				);
			}

			// --------------------------------------------------
			// DEBUG: Axios interceptors for logging request and response details when api_debug_log is enabled. This helps to understand the traffic pattern and debug issues with the SENEC App API.
			// --------------------------------------------------
			if (this.config.api_reqnresp_log) {
				// REQUEST INTERCEPTOR
				this.apiClient.interceptors.request.use((config) => {
					try {
						const method = (config.method || "GET").toUpperCase();
						const url = config.url;

						const headers = config.headers || {};
						const userAgent = headers["User-Agent"] || headers["user-agent"];
						const contentType = headers["Content-Type"] || headers["content-type"];

						let dataType = "none";
						if (config.data instanceof URLSearchParams) {
							dataType = "URLSearchParams";
						} else if (typeof config.data === "object") {
							dataType = "object";
						} else if (typeof config.data === "string") {
							dataType = "string";
						}

						this.log.debug(
							`[API REQUEST] ${method} ${url} | UA=${userAgent || "n/a"} | CT=${contentType || "n/a"} | data=${dataType}`,
						);
					} catch (err) {
						this.log.debug(`Request logging failed: ${err.message}`);
					}
					return config;
				});

				// RESPONSE INTERCEPTOR
				this.apiClient.interceptors.response.use(
					(response) => {
						try {
							const method = (response.config?.method || "GET").toUpperCase();
							const url = response.config?.url;
							const status = response.status;

							this.log.debug(`[API RESPONSE] ${status} ${method} ${url}`);
						} catch (err) {
							this.log.debug(`Response logging failed: ${err.message}`);
						}
						return response;
					},
					(error) => {
						try {
							const method = (error.config?.method || "GET").toUpperCase();
							const url = error.config?.url;
							const status = error.response?.status || "no-status";

							this.log.debug(`[API ERROR] ${status} ${method} ${url}`);
						} catch (err) {
							this.log.debug(`Error logging failed: ${err.message}`);
						}
						return Promise.reject(error);
					},
				);

				// The SSO login runs on authClient, not apiClient, so without these the one flow
				// users actually report problems with is the one the debug log says nothing
				// about. Request bodies are never logged — they carry the account's mail address
				// and password — and every URL goes through redactAuthUrl so that single-use
				// login codes stay out of the log.
				this.authClient.interceptors.request.use((config) => {
					try {
						const method = (config.method || "GET").toUpperCase();
						this.log.debug(`[SSO REQUEST] ${method} ${redactAuthUrl(config.url)}`);
					} catch (err) {
						this.log.debug(`SSO request logging failed: ${err.message}`);
					}
					return config;
				});

				this.authClient.interceptors.response.use(
					(response) => {
						try {
							const method = (response.config?.method || "GET").toUpperCase();
							const location = response.headers?.location;
							this.log.debug(
								`[SSO RESPONSE] ${response.status} ${method} ${redactAuthUrl(response.config?.url)}${
									location ? ` → ${redactAuthUrl(location)}` : ""
								}`,
							);
						} catch (err) {
							this.log.debug(`SSO response logging failed: ${err.message}`);
						}
						return response;
					},
					(error) => {
						try {
							const method = (error.config?.method || "GET").toUpperCase();
							const status = error.response?.status || "no-status";
							const body = error.response?.data;
							const secrets = { mail: this.config.api_mail, password: this.config.api_pwd };
							let reason = "";
							if (body && typeof body === "object") {
								// Masked like the HTML branch below: an OAuth error_description names the
								// account often enough that letting this one route past the redaction
								// would undo it for everyone whose failure arrives as JSON.
								reason = maskAuthSecrets(
									[body.error, body.error_description].filter(Boolean).join(": "),
									secrets,
								);
							} else if (typeof body === "string" && body) {
								reason = extractHtmlErrorText(body, secrets);
							}
							this.log.debug(
								`[SSO ERROR] ${status} ${method} ${redactAuthUrl(error.config?.url)}${reason ? `: ${reason}` : ""}`,
							);
						} catch (err) {
							this.log.debug(`SSO error logging failed: ${err.message}`);
						}
						return Promise.reject(error);
					},
				);
			}

			/**
			 * IMPORTANT DESIGN DECISION:
			 *
			 * We intentionally DO NOT implement any retry logic (e.g. for HTTP 429) inside axios interceptors.
			 *
			 * Reason:
			 * - All request pacing and backoff is handled centrally by AdaptiveRequestQueue
			 * - Additional retries here would bypass queue timing (minTimeBetweenStartsMs)
			 * - This would lead to hidden extra requests and less predictable behavior
			 *
			 * Instead:
			 * - apiGet() handles authentication (401 → token refresh)
			 * - AdaptiveRequestQueue handles overload (429, timeouts, cooldown, concurrency)
			 * - apiPoll() handles global polling backoff
			 *
			 * Result:
			 * - Fully deterministic request flow
			 * - Cleaner diagnostics (queue stats reflect real traffic)
			 * - Better stability under load
			 */

			await this.startLocalConnector();

			if (this.config.api_use) {
				this.log.info("[API] Usage of SENEC App API configured.");
				this.apiConnected = await apiClient.apiStartTokenManager(this);
				if (this.apiConnected) {
					apiClient.apiPoll(this).catch((e) => this.logError(e, "[API] ❌ Initial API poll failed"));
				} else {
					this.log.warn("[API] ❌ Initial connection failed. Check credentials.");
					this.retryConnectorInit("api");
				}
			} else {
				this.log.warn("[API] Usage of SENEC App API not configured.");
			}

			if (this.config.connect_use) {
				this.log.info("[Connect] Usage of SENEC.Connect API configured.");
				connectClient.connectPoll(this).catch((e) => this.logError(e, "[Connect] ❌ Initial poll failed"));
				this.connectEnabled = true;
			}

			// Web cleanup runs regardless of web_use — cleans up states from when features were enabled
			try {
				await webClient.webStartupCleanup(this);
			} catch (e) {
				this.logError(e, "[Web] ❌ startup cleanup failed");
			}

			if (this.config.web_use) {
				this.log.info("[Web] Usage of mein-senec.de configured.");
				try {
					await webClient.webInit(this);
				} catch (e) {
					this.logError(e, "[Web] ❌ mein-senec.de init failed");
					this.retryConnectorInit("web");
				}
			}

			// After the web connector, deliberately: approving this instance's own registration
			// needs a mein-senec.de session, and running afterwards reuses the one that connector
			// has already established rather than asking web-client to open a second.
			if (this.config.openapi_use) {
				// Not retried through retryConnectorInit: when this connector does not come up it is
				// almost always because the registration is not approved yet, which no amount of
				// retrying fixes. openapiPoll reschedules itself and reports where approval stands.
				openapiClientLib
					.openapiInit(this)
					.catch((e) => this.logError(e, "[OpenAPI] ❌ Initial local OpenAPI poll failed"));
			}

			// After web connector is up, try to download CA cert if still on TOFU
			if (this.config.lala_use) {
				await this.attemptCertDownload();
			}

			await this.reportConnectorStatus();

			if (this.config.control_active) {
				this.log.info("Active appliance control (local) activated!");
				await this.subscribeStatesAsync("ENERGY.STAT_STATE");
				await this.subscribeStatesAsync("SYS_UPDATE.USER_REBOOT_DEVICE");
			}

			// External energy sources (PV, consumers, batteries from other adapters)
			const extSources = Array.isArray(this.config.external_sources) ? this.config.external_sources : [];
			await this.cleanupExternalStates(extSources);
			if (extSources.length > 0) {
				await this.initExternalSources(extSources);
			}
		} catch (error) {
			this.logError(error, "❌ Adapter startup failed");
			// The guarded region includes the creation of the states this reports through, so
			// a failure early enough leaves them absent — and this reporting attempt is the
			// one thing that must not throw on top of the error it is reporting.
			try {
				await this.updateConnectionStatus();
			} catch (statusError) {
				this.logError(statusError, "❌ Could not report the startup failure");
			}
		}
	}

	/**
	 * Dispatch a non-acknowledged control write through the Apply or immediate-control queue;
	 * plain field writes are recorded for protection and dispatched directly.
	 *
	 * @param {string} id - Full state id
	 * @param {ioBroker.State} state - State that changed
	 * @returns {Promise<void>}
	 */
	async dispatchControlChange(id, state) {
		const prefix = `${this.namespace}.control.`;
		const controlId = id.slice(prefix.length);
		const applyId = controlId.split(".").slice(0, -1).join(".");
		if (!isApplyControl(controlId) && this.controlApplyEvents.has(`${applyId}.Apply`)) {
			if (!this.controlApplyProtectedFields.has(applyId)) {
				this.controlApplyProtectedFields.set(applyId, new Set());
			}
			this.controlApplyProtectedFields.get(applyId).add(controlId);
		}
		if (isApplyControl(controlId)) {
			await this.dispatchApplyControl(id, controlId, state);
			return;
		}

		if (isImmediateControl(controlId)) {
			await this.dispatchImmediateControl(id, controlId, state);
			return;
		}

		await this.dispatchControlHandler(id, controlId, state);
	}

	/**
	 * @param {string} controlId - Control field id below control.
	 * @returns {boolean} Whether a newer user write must survive the current Apply sync.
	 */
	isControlSyncProtected(controlId) {
		const normalizedId = controlId.replace(/^control\./, "");
		const applyId = normalizedId.split(".").slice(0, -1).join(".");
		return this.controlApplyProtectedFields.get(applyId)?.has(normalizedId) ?? false;
	}

	/**
	 * Run an Apply control and retain one newest distinct truthy event received while it runs; falsy
	 * events are not retained.
	 *
	 * @param {string} id - Full state id
	 * @param {string} controlId - Control state id below control.
	 * @param {ioBroker.State} state - State that changed
	 * @returns {Promise<void>}
	 */
	async dispatchApplyControl(id, controlId, state) {
		const event = { id, val: state.val, ts: state.ts };
		const runningEvent = this.controlApplyEvents.get(controlId);
		if (runningEvent) {
			if (!state.val) {
				return;
			}
			if (runningEvent.id === event.id && runningEvent.val === event.val && runningEvent.ts === event.ts) {
				this.log.debug(`Control ${controlId}: identical Apply event ignored`);
				return;
			}
			this.controlApplyPending.set(controlId, { id, state, event });
			this.log.debug(`Control ${controlId}: Apply queued while another Apply is running`);
			return;
		}

		this.controlApplyEvents.set(controlId, event);
		this.controlApplyProtectedFields.set(controlId.replace(/\.Apply$/, ""), new Set());
		try {
			while (!this.unloaded) {
				try {
					await this.dispatchControlHandler(id, controlId, state);
				} catch (error) {
					this.logError(error, `Control ${controlId} failed`);
				}

				if (!this.unloaded) {
					try {
						await this.setState(`control.${controlId}`, { val: false, ack: true });
					} catch (error) {
						this.logError(error, `Control ${controlId} Apply reset failed`);
					}
				}
				const pending = this.controlApplyPending.get(controlId);
				this.controlApplyPending.delete(controlId);
				if (!pending || this.unloaded) {
					break;
				}
				({ id, state } = pending);
				this.controlApplyEvents.set(controlId, pending.event);
				this.controlApplyProtectedFields.set(controlId.replace(/\.Apply$/, ""), new Set());
			}
		} finally {
			this.controlApplyPending.delete(controlId);
			this.controlApplyEvents.delete(controlId);
			this.controlApplyProtectedFields.delete(controlId.replace(/\.Apply$/, ""));
		}
	}

	/**
	 * Serialize an immediate control, retaining only its newest pending event.
	 *
	 * @param {string} id - Full state id
	 * @param {string} controlId - Control state id below control.
	 * @param {ioBroker.State} state - State that changed
	 * @returns {Promise<void>}
	 */
	async dispatchImmediateControl(id, controlId, state) {
		const existing = this.controlImmediateQueues.get(controlId);
		const event = { val: state.val, ts: state.ts };
		const last = this.controlLastImmediate.get(controlId);
		if (last && last.val === event.val && last.ts === event.ts) {
			this.log.debug(`Control ${controlId}: identical immediate write ignored`);
			return existing?.promise;
		}
		if (existing?.running) {
			if (
				!existing.pending ||
				existing.pending.event.val !== event.val ||
				existing.pending.event.ts !== event.ts
			) {
				existing.pending = { id, state, event };
				this.log.debug(`Control ${controlId}: immediate write queued or replaced`);
			}
			return existing.promise;
		}

		// eslint-disable-next-line jsdoc/check-tag-names
		const entry = /** @type {ImmediateQueueEntry} */ ({
			running: true,
			pending: null,
			promise: Promise.resolve(),
		});
		this.controlImmediateQueues.set(controlId, entry);
		entry.promise = (async () => {
			// eslint-disable-next-line jsdoc/check-tag-names
			let next = /** @type {PendingImmediate | null} */ ({ id, state, event });
			while (next && !this.unloaded) {
				this.controlLastImmediate.set(controlId, next.event);
				try {
					await this.dispatchControlHandler(next.id, controlId, next.state);
				} catch (error) {
					this.logError(error, `Control ${controlId} failed`);
				}
				if (this.unloaded) {
					entry.pending = null;
					break;
				}
				next = entry.pending;
				entry.pending = null;
			}
			entry.running = false;
			if (this.controlImmediateQueues.get(controlId) === entry) {
				this.controlImmediateQueues.delete(controlId);
			}
		})();
		return entry.promise;
	}

	/**
	 * @param {string} id - Full state id
	 * @param {string} controlId - Control state id below control.
	 * @param {ioBroker.State} state - State that changed
	 * @returns {Promise<void>}
	 */
	async dispatchControlHandler(id, controlId, state) {
		if (
			controlId.startsWith("EmergencyPower.") ||
			controlId.startsWith("PeakShaving.") ||
			controlId.startsWith("SGReady.")
		) {
			if (
				!this.config.web_use ||
				!this.config.control_web_active ||
				!this.webConnected ||
				this.webMasterPlantNumber === null
			) {
				this.log.warn(
					`[Web] Web control command for ${controlId} ignored (web control is disabled or not connected)`,
				);
				return;
			}
			await webClient.webHandleControl(this, controlId, state);
			return;
		}

		const socketMatch = controlId.match(/^Sockets\.(\d+)\.(.+)$/);
		if (socketMatch) {
			if (this.config.control_sockets_connector === "local") {
				if (!this.config.control_active || !this.lalaConnected) {
					this.log.warn("[Local] Local socket control ignored (not connected via lala.cgi)");
					return;
				}
				await localClient.localHandleSocketControl(
					this,
					id,
					parseInt(socketMatch[1], 10),
					socketMatch[2],
					state.val ?? false,
				);
				return;
			}
			if (this.config.control_sockets_connector === "web") {
				if (
					!this.config.web_use ||
					!this.config.control_web_active ||
					!this.webConnected ||
					this.webMasterPlantNumber === null
				) {
					this.log.warn("[Web] Web socket control ignored (web control is disabled or not connected)");
					return;
				}
				await webClient.webHandleSocketControl(this, parseInt(socketMatch[1], 10), socketMatch[2], state);
				return;
			}
			this.log.warn("Socket control command ignored (no connector active)");
			return;
		}

		const wallboxMatch = controlId.match(/^Wallbox\.(\d+)\.(.+)$/);
		if (wallboxMatch) {
			if (this.config.control_wallbox_connector === "local") {
				if (!this.config.control_active || !this.lalaConnected) {
					this.log.warn("[Local] Local wallbox control ignored (not connected via lala.cgi)");
					return;
				}
				await localClient.localHandleWallboxControl(
					this,
					id,
					parseInt(wallboxMatch[1], 10),
					wallboxMatch[2],
					state.val ?? false,
				);
				return;
			}
			if (this.config.control_wallbox_connector === "api") {
				if (!this.config.control_api_active) {
					this.log.warn("[API] API wallbox control ignored (API control not enabled)");
					return;
				}
				await apiClient.apiHandleWallboxControl(
					this,
					parseInt(wallboxMatch[1], 10),
					wallboxMatch[2],
					state.val ?? false,
				);
				return;
			}
			this.log.warn("Wallbox control command ignored (no connector active)");
			return;
		}

		if (!this.config.control_active) {
			return;
		}
		if (!this.lalaConnected) {
			this.log.warn(`[Local] Control command for ${controlId} ignored (not connected via lala.cgi)`);
			return;
		}
		if (controlId === "ForceLoadBattery") {
			const rawForceLoad = typeof state.val === "string" ? state.val.toLowerCase() : state.val;
			let forceLoad;
			if (rawForceLoad === true || rawForceLoad === 1 || rawForceLoad === "true" || rawForceLoad === "1") {
				forceLoad = true;
			} else if (
				rawForceLoad === false ||
				rawForceLoad === 0 ||
				rawForceLoad === "false" ||
				rawForceLoad === "0"
			) {
				forceLoad = false;
			}
			if (forceLoad === undefined) {
				this.log.warn(`[Local] Invalid ForceLoadBattery value ignored: ${state.val}`);
				return;
			}
			const payload = forceLoad ? batteryOn : batteryOff;
			this.log.info(`[Local] ${forceLoad ? "Enable" : "Disable"} force battery charging...`);
			await localClient.localSendControl(
				this,
				id,
				payload,
				`setting force battery charging to ${forceLoad}`,
				forceLoad,
			);
			return;
		}
		if (controlId === "RebootAppliance") {
			if (!this.config.control_reboot) {
				this.log.warn("[Local] Reboot command ignored (control_reboot not enabled in config)");
				return;
			}
			if (state.val) {
				this.log.info("[Local] Rebooting appliance...");
				await localClient.localSendControl(this, id, rebootAppliance, "rebooting appliance", true);
			}
		}
	}

	/**
	 * Recalculate and update connection indicators based on current connector states.
	 * Sets info.connection (boolean), info.connectionStatus (all/partial/none),
	 * and per-connector info.*Connected states.
	 */
	async updateConnectionStatus() {
		// Reached from every client's error and retry paths, which can resolve after unload has
		// already closed the object database. Writing then logs a torrent of "adapter is not
		// connected" for a status nothing will read.
		if (this.unloaded) {
			return;
		}
		const configured = {
			local: !!this.config.lala_use,
			api: !!this.config.api_use,
			web: !!this.config.web_use,
			connect: !!this.config.connect_use,
			openapi: !!this.config.openapi_use,
		};
		const connected = {
			local: !!this.lalaConnected,
			api: !!this.apiConnected,
			web: !!this.webConnected,
			connect: !!this.connectConnected,
			openapi: !!this.openapiConnected,
		};

		// Update per-connector indicators
		await this.setState("info.localConnected", connected.local, true);
		await this.setState("info.apiConnected", connected.api, true);
		await this.setState("info.webConnected", connected.web, true);
		await this.setState("info.connectConnected", connected.connect, true);
		await this.setState("info.openapiConnected", connected.openapi, true);

		// Count configured vs connected
		const configuredCount = Object.values(configured).filter(Boolean).length;
		const connectedCount = Object.keys(configured).filter((k) => configured[k] && connected[k]).length;

		const anyConnected = connectedCount > 0;
		let status = "none";
		if (connectedCount === configuredCount && configuredCount > 0) {
			status = "all";
		} else if (connectedCount > 0) {
			status = "partial";
		}

		await this.setState("info.connection", anyConnected, true);
		await this.setState("info.connectionStatus", status, true);
	}

	/** Standard HTTPS agent options for local SENEC device */
	get _localAgentOptions() {
		return { keepAlive: true, maxSockets: 10, maxFreeSockets: 5, timeout: 60000 };
	}

	/**
	 * Create initial HTTPS agent — starts unvalidated.
	 * Full negotiation happens in negotiateLocalTls() which upgrades to
	 * user-provided CA, cached CA, or TOFU as appropriate.
	 *
	 * @returns {https.Agent} configured HTTPS agent
	 */
	createLocalAgent() {
		this._localTlsMode = "none";
		// TOFU fingerprint validation in localDoGet provides identity verification until negotiateLocalTls upgrades
		return new https.Agent({ ...this._localAgentOptions, rejectUnauthorized: false }); // CodeQL: intentional — TOFU fingerprint validation provides identity verification
	}

	/**
	 * Replace the local HTTPS agent cleanly.
	 *
	 * @param {https.Agent} newAgent - replacement agent
	 */
	swapLocalAgent(newAgent) {
		if (this.localAgent) {
			this.localAgent.destroy();
		}
		this.localAgent = newAgent;
	}

	/**
	 * Create TLS state objects for cert validation tracking.
	 */
	/**
	 * Read and decrypt a TLS state value.
	 *
	 * @param {string} id - State ID (e.g. "_local.tls.fingerprint")
	 * @returns {Promise<string>} Decrypted value or empty string
	 */
	async readTlsState(id) {
		const state = await this.getStateAsync(id);
		if (!state || !state.val) {
			return "";
		}
		try {
			return this.decrypt(String(state.val));
		} catch {
			return String(state.val); // not encrypted (legacy or empty)
		}
	}

	/**
	 * Encrypt and write a TLS state value.
	 *
	 * @param {string} id - State ID (e.g. "_local.tls.fingerprint")
	 * @param {string} val - Value to encrypt and store
	 */
	async writeTlsState(id, val) {
		const encrypted = val ? this.encrypt(val) : "";
		await this.setState(id, encrypted, true);
	}

	async initTlsStates() {
		await this.setObjectNotExistsAsync("_local.tls", {
			type: "channel",
			common: { name: "TLS certificate validation" },
			native: {},
		});
		const states = [
			{ id: "_local.tls.mode", name: "Active TLS mode", type: "string", def: "none", write: false },
			{
				id: "_local.tls.fingerprint",
				name: "Device cert fingerprint (TOFU)",
				type: "string",
				def: "",
				write: false,
			},
			{
				id: "_local.tls.userCaPem",
				name: "User-uploaded CA cert (PEM)",
				type: "string",
				def: "",
				write: true,
			},
			{
				id: "_local.tls.cachedCaPem",
				name: "Cached CA cert from mein-senec.de",
				type: "string",
				def: "",
				write: false,
			},
			{
				id: "_local.tls.certFetchFailed",
				name: "CA cert download failed (set to false to retry)",
				type: "boolean",
				def: false,
				write: true,
			},
		];
		for (const s of states) {
			// @ts-expect-error s.type is always a valid CommonType
			await this.setObjectNotExistsAsync(s.id, {
				type: "state",
				common: {
					role: "text",
					name: s.name,
					type: s.type,
					read: true,
					write: s.write,
					def: s.def,
				},
				native: {},
			});
		}
		// Subscribe to user-writable TLS states for runtime changes
		await this.subscribeStatesAsync("_local.tls.certFetchFailed");
		await this.subscribeStatesAsync("_local.tls.userCaPem");
	}

	/**
	 * Create the states the web dashboard stores its own settings in.
	 *
	 * The adapter never reads them — it only holds them, so that every browser pointed at
	 * this instance shares one set instead of each keeping its own in local storage.
	 */
	async initDashboardStates() {
		await this.setObjectNotExistsAsync("_dashboard", {
			type: "channel",
			common: { name: "Web dashboard settings" },
			native: {},
		});
		await this.setObjectNotExistsAsync("_dashboard.colors", {
			type: "state",
			common: {
				role: "json",
				name: "Chart series colors picked in the web dashboard",
				type: "string",
				read: true,
				write: true,
				def: "{}",
			},
			native: {},
		});
		if (this.unloaded) {
			return;
		}
		await this.subscribeStatesAsync("_dashboard.colors");
	}

	/**
	 * Probe the SENEC device's TLS certificate using tls.connect.
	 * Returns whether the agent's CA validated the cert, plus the fingerprint.
	 *
	 * @param {https.Agent} agent - HTTPS agent to test
	 * @returns {Promise<{valid: boolean, fingerprint: string}>} probe result
	 */
	async tlsProbe(agent) {
		return new Promise((resolve) => {
			const host = this.config.senecip;
			const isIp = /^[\d.]+$/.test(host) || host.includes(":");
			const tlsOpts = {
				ca: agent.options.ca,
				rejectUnauthorized: agent.options.rejectUnauthorized !== false,
			};
			if (!isIp) {
				tlsOpts.servername = host;
			}
			const socket = tls.connect(443, host, tlsOpts, () => {
				const cert = socket.getPeerCertificate();
				const valid = socket.authorized;
				const fp = cert && cert.raw ? crypto.createHash("sha256").update(cert.raw).digest("hex") : "";
				socket.destroy();
				resolve({ valid, fingerprint: fp });
			});
			socket.on("error", () => {
				socket.destroy();
				// If the error is a cert validation error, we can still get the fingerprint
				// by re-probing with rejectUnauthorized: false
				resolve({ valid: false, fingerprint: "" });
			});
			socket.setTimeout(5000, () => {
				socket.destroy();
				resolve({ valid: false, fingerprint: "" });
			});
		});
	}

	/**
	 * Get the device cert fingerprint regardless of CA validation.
	 *
	 * @returns {Promise<string>} SHA-256 fingerprint hex string, or empty on failure
	 */
	async getDeviceFingerprint() {
		const host = this.config.senecip;
		const isIp = /^[\d.]+$/.test(host) || host.includes(":");
		return new Promise((resolve) => {
			// Must bypass CA validation to probe the device's cert fingerprint (TOFU)
			const opts = { rejectUnauthorized: false }; // CodeQL: intentional — TOFU fingerprint validation provides identity verification
			if (!isIp) {
				opts.servername = host;
			}
			const socket = tls.connect(443, host, opts, () => {
				const cert = socket.getPeerCertificate();
				const fp = cert && cert.raw ? crypto.createHash("sha256").update(cert.raw).digest("hex") : "";
				socket.destroy();
				resolve(fp);
			});
			socket.on("error", () => {
				socket.destroy();
				resolve("");
			});
			socket.setTimeout(5000, () => {
				socket.destroy();
				resolve("");
			});
		});
	}

	/**
	 * Negotiate TLS validation for the local SENEC device connection.
	 * Runs the multi-layer waterfall: user CA → cached CA → TOFU.
	 * Called during startup and on cert errors during polling.
	 */
	async negotiateLocalTls() {
		if (!this.config.senecip || this.config.senecip === "0.0.0.0") {
			this._localTlsMode = "none";
			return;
		}

		// Step 1: Try user-uploaded CA cert
		const userPem = await this.readTlsState("_local.tls.userCaPem");
		if (userPem && userPem.includes("BEGIN CERTIFICATE")) {
			const userAgent = new https.Agent({ ...this._localAgentOptions, ca: [userPem] });
			const result = await this.tlsProbe(userAgent);
			if (result.valid) {
				this.swapLocalAgent(userAgent);
				this._localTlsMode = "user";
				await this.setState("_local.tls.mode", "user", true);
				this.log.info("[Local] ✅ TLS: Using user-uploaded CA cert.");
				return;
			}
			userAgent.destroy();
			this.log.warn("[Local] User-uploaded CA cert did not validate device cert.");
		}

		// Step 2: Try cached CA cert from adapter state
		const cachedPem = await this.readTlsState("_local.tls.cachedCaPem");
		if (cachedPem && cachedPem.includes("BEGIN CERTIFICATE")) {
			const cachedAgent = new https.Agent({ ...this._localAgentOptions, ca: [cachedPem] });
			const result = await this.tlsProbe(cachedAgent);
			if (result.valid) {
				this.swapLocalAgent(cachedAgent);
				this._localTlsMode = "cached";
				await this.setState("_local.tls.mode", "cached", true);
				this.log.info("[Local] ✅ TLS: Using cached CA cert from mein-senec.de.");
				return;
			}
			cachedAgent.destroy();
			this.log.debug("[Local] Cached CA did not validate device cert. Clearing stale cached PEM.");
			await this.writeTlsState("_local.tls.cachedCaPem", "");
		}

		// Step 3+4: TOFU — fingerprint pinning
		const storedFp = await this.readTlsState("_local.tls.fingerprint");
		const deviceFp = await this.getDeviceFingerprint();

		if (!deviceFp) {
			this.log.warn("[Local] ⚠️ Could not reach device for TLS fingerprint probe.");
			this._localTlsMode = "none";
			await this.setState("_local.tls.mode", "none", true);
			return;
		}

		// TOFU agent — CA validation bypassed, identity verified via fingerprint in localDoGet
		const tofuAgent = new https.Agent({ ...this._localAgentOptions, rejectUnauthorized: false }); // CodeQL: intentional — TOFU fingerprint validation provides identity verification
		this.swapLocalAgent(tofuAgent);
		this._localTlsMode = "tofu";
		await this.setState("_local.tls.mode", "tofu", true);

		if (storedFp && storedFp === deviceFp) {
			// Step 3: Stored fingerprint matches
			this._localTofuFingerprint = deviceFp;
			this.log.info(`[Local] ✅ TLS: TOFU fingerprint validated (${deviceFp.substring(0, 16)}...).`);
		} else if (storedFp && storedFp !== deviceFp) {
			// Step 4a: Fingerprint changed
			this.log.warn(
				`[Local] ⚠️ TLS: Device certificate fingerprint changed! ` +
					`Old: ${storedFp.substring(0, 16)}... → New: ${deviceFp.substring(0, 16)}... ` +
					`This may indicate a firmware update. Accepting new certificate.`,
			);
			this._localTofuFingerprint = deviceFp;
			await this.writeTlsState("_local.tls.fingerprint", deviceFp);
		} else {
			// Step 4b: No stored fingerprint — first use
			this.log.info(`[Local] TLS: TOFU — stored device fingerprint: ${deviceFp.substring(0, 16)}...`);
			this._localTofuFingerprint = deviceFp;
			await this.writeTlsState("_local.tls.fingerprint", deviceFp);
		}
	}

	/**
	 * Verify a TLS peer certificate fingerprint during TOFU mode.
	 * Called from localDoGet after each successful request.
	 *
	 * @param {string} fingerprint - SHA-256 hex fingerprint of the peer cert
	 */
	async verifyTofuFingerprint(fingerprint) {
		if (!fingerprint) {
			return;
		}
		if (!this._localTofuFingerprint) {
			// First observation
			this._localTofuFingerprint = fingerprint;
			await this.writeTlsState("_local.tls.fingerprint", fingerprint);
			this.log.info(`[Local] TOFU: Stored device fingerprint: ${fingerprint.substring(0, 16)}...`);
		} else if (this._localTofuFingerprint !== fingerprint) {
			// Fingerprint changed during operation
			this.log.warn(
				`[Local] ⚠️ TOFU: Device fingerprint changed during operation! ` +
					`Old: ${this._localTofuFingerprint.substring(0, 16)}... → New: ${fingerprint.substring(0, 16)}... ` +
					`Accepting new certificate.`,
			);
			this._localTofuFingerprint = fingerprint;
			await this.writeTlsState("_local.tls.fingerprint", fingerprint);
		}
	}

	/**
	 * Attempt to download a fresh CA cert from mein-senec.de.
	 * Called after webInit() if still on TOFU mode.
	 */
	async attemptCertDownload() {
		if (this._localTlsMode !== "tofu" || !this.config.web_use || !this.webConnected) {
			return;
		}
		const fetchFailed = await this.getStateAsync("_local.tls.certFetchFailed");
		if (fetchFailed && fetchFailed.val === true) {
			this.log.info(
				"[Local] TLS: Skipping CA cert download — previous attempt failed. " +
					"Set _local.tls.certFetchFailed to false to retry.",
			);
			return;
		}

		this.log.info("[Local] TLS: Attempting to download CA cert from mein-senec.de...");
		try {
			const webClient = require(`${__dirname}/lib/web-client.js`);
			const pem = await webClient.webFetchCaCert(this);
			if (!pem) {
				this.log.warn("[Local] TLS: Could not find SenecGui-Root cert on mein-senec.de.");
				await this.setState("_local.tls.certFetchFailed", true, true);
				return;
			}

			// Validate the downloaded cert against the device
			const testAgent = new https.Agent({ ...this._localAgentOptions, ca: [pem] });
			const result = await this.tlsProbe(testAgent);
			if (result.valid) {
				// Success — upgrade from TOFU to cached CA
				this.swapLocalAgent(testAgent);
				this._localTlsMode = "cached";
				await this.setState("_local.tls.mode", "cached", true);
				await this.writeTlsState("_local.tls.cachedCaPem", pem);
				this.log.info(
					"[Local] ✅ TLS: Downloaded and validated CA cert from mein-senec.de. Upgraded to CA validation.",
				);
			} else {
				testAgent.destroy();
				this.log.warn("[Local] TLS: Downloaded cert did not validate device. Staying on TOFU.");
				await this.setState("_local.tls.certFetchFailed", true, true);
			}
		} catch (e) {
			this.log.warn(`[Local] TLS: CA cert download failed: ${e.message}. Staying on TOFU.`);
			await this.setState("_local.tls.certFetchFailed", true, true);
		}
	}

	/**
	 * Publish the connection state and, if nothing is set up at all, say so.
	 *
	 * Logged at warning level rather than as an error: since a new instance ships with no
	 * connector preselected, "nothing enabled" is its deliberate starting state and something
	 * for the user to complete, not a fault the adapter ran into. A connector that was
	 * configured and then failed still reports that as an error, where it belongs.
	 *
	 * @returns {Promise<void>}
	 */
	async reportConnectorStatus() {
		await this.updateConnectionStatus();

		// Connection, not configuration: refreshing the language cache reads a state only a
		// connected appliance has written, so there is nothing to refresh until one is. The
		// warning below is the separate question of whether anything is switched on at all, and
		// the gap between the two is the deliberate third state — enabled but not yet up, where
		// the connector has already reported for itself and this stays quiet.
		//
		// `connectEnabled` is the odd one out, being an enablement flag among connection flags;
		// that predates this connector and is left alone rather than changed blind.
		if (
			this.lalaConnected ||
			this.apiConnected ||
			this.connectEnabled ||
			this.webConnected ||
			this.openapiConnected
		) {
			await this.refreshGuiLangCache();
			return;
		}

		// Only when nothing is even switched on. If a connector is enabled but has not come
		// up, it has already reported that itself — repeating it here would say it twice.
		if (
			!this.config.lala_use &&
			!this.config.api_use &&
			!this.config.web_use &&
			!this.config.connect_use &&
			!this.config.openapi_use
		) {
			this.log.warn("No connectors are enabled yet. Open the adapter settings and choose which ones to use.");
		}
	}

	/**
	 * Whether the local connector has an address it could actually reach.
	 *
	 * `senecip` ships empty, and legacy instances may still hold "0.0.0.0" — either way that is
	 * the absence of a setting rather than a host — the
	 * same reading negotiateLocalTls() already applies before it declines to negotiate.
	 *
	 * @returns {boolean} True when a usable host is configured
	 */
	localHostConfigured() {
		const host = String(this.config.senecip || "").trim();
		return host !== "" && host !== "0.0.0.0";
	}

	/**
	 * Bring up the local connector, or explain why it stays down.
	 *
	 * Extracted from onReady so the "enabled but unconfigured" case can be exercised without
	 * standing up the whole adapter.
	 *
	 * @returns {Promise<void>}
	 */
	async startLocalConnector() {
		if (!this.config.lala_use) {
			this.log.warn("[Local] Usage of lala.cgi (local) not configured.");
			return;
		}

		// A fresh instance has lala_use on and senecip still at its default, so without this
		// the adapter opened a connection to 0.0.0.0:443, failed, and handed the failure to
		// the retry loop — which then kept trying with growing backoff and logged an error
		// every cycle, for a setting the user simply had not filled in yet.
		if (!this.localHostConfigured()) {
			this.log.warn(
				"[Local] lala.cgi is enabled but no SENEC IP is configured. No local connection will be " +
					"attempted — enter the address of your appliance in the adapter settings.",
			);
			return;
		}

		this.log.info("[Local] Usage of lala.cgi (local) configured.");
		try {
			await localClient.localCheckConnection(this);
		} catch (e) {
			this.log.error(`[Local] ❌ Initial connection failed: ${e.message || e}. Other connectors will continue.`);
		}
		if (this.lalaConnected) {
			await localClient.localDiscoverSections(this);
		}
		await localClient.localInitPollSettings(this);
		if (this.lalaConnected) {
			localClient
				.localPoll(this, true, 0)
				.catch((e) => this.logError(e, "[Local] ❌ Initial local highPrio poll failed"));
			localClient
				.localPoll(this, false, 0)
				.catch((e) => this.logError(e, "[Local] ❌ Initial local lowPrio poll failed"));
		} else {
			this.retryConnectorInit("local");
		}
	}

	/**
	 * Retry a connector's initialization with exponential backoff and jitter.
	 *
	 * @param {"local" | "api" | "web"} connector - which connector to retry
	 * @param {number} [attempt] - current attempt number (0-based)
	 */
	async retryConnectorInit(connector, attempt = 0) {
		if (this.unloaded) {
			return;
		}

		const labels = { local: "Local", api: "API", web: "Web" };
		const label = labels[connector];

		// Defensive: nothing should reach here without an address, but retrying one can only
		// fail, so return without arming another timer rather than looping for ever.
		if (connector === "local" && !this.localHostConfigured()) {
			this.log.warn("[Local] No SENEC IP configured — not retrying the local connection.");
			return;
		}

		// Already connected — stop retrying
		if (
			(connector === "local" && this.lalaConnected) ||
			(connector === "api" && this.apiConnected) ||
			(connector === "web" && this.webConnected)
		) {
			return;
		}

		this.log.info(`[${label}] 🔄 Retry attempt ${attempt + 1}...`);

		// Attempt connection
		try {
			if (connector === "local") {
				await localClient.localCheckConnection(this);
			} else if (connector === "api") {
				this.apiConnected = await apiClient.apiStartTokenManager(this);
			} else if (connector === "web") {
				await webClient.webInit(this);
			}
		} catch (e) {
			this.log.warn(`[${label}] ⚠️ Retry ${attempt + 1} failed: ${e.message || e}`);
		}

		// Check if now connected
		const connected =
			(connector === "local" && this.lalaConnected) ||
			(connector === "api" && this.apiConnected) ||
			(connector === "web" && this.webConnected);

		if (connected) {
			this.log.info(`[${label}] ✅ Connection established on retry.`);
			if (connector === "local") {
				await localClient.localDiscoverSections(this);
				// The forms in place here were built at startup, while the device was still
				// unreachable and discovery could not run. Rebuild them before polling starts,
				// or a section this retry just discovered is not requested until a restart.
				await localClient.localInitPollSettings(this);
				localClient
					.localPoll(this, true, 0)
					.catch((e) => this.logError(e, "[Local] ❌ Local highPrio poll failed"));
				localClient
					.localPoll(this, false, 0)
					.catch((e) => this.logError(e, "[Local] ❌ Local lowPrio poll failed"));
			} else if (connector === "api") {
				apiClient.apiPoll(this).catch((e) => this.logError(e, "[API] ❌ API poll failed"));
			}
			// Web starts its own polling in webInit
			await this.updateConnectionStatus();
		} else {
			const bases = {
				local: this.config.interval * 1000 * 3,
				api: (this.config.api_interval || 6) * this.baseTime,
				web: (this.config.web_interval_status || 6) * this.baseTime,
			};
			// Floor: never retry faster than 10s (protect SENEC device from rapid requests)
			const delay = Math.max(10000, computeBackoffDelay(bases[connector], attempt));
			this.log.warn(`[${label}] Next retry (#${attempt + 2}) in ${(delay / 1000).toFixed(0)}s.`);
			this.setTimeout(() => this.retryConnectorInit(connector, attempt + 1), delay);
		}
	}

	/**
	 * @param {string} id The id of the state that changed
	 * @param {ioBroker.State | null | undefined} state The state object that changed
	 */
	async onStateChange(id, state) {
		if (!state) {
			return;
		}
		// Every branch below either writes state or starts a request. A change delivered while
		// the instance is tearing down must not schedule work that outlives it.
		if (this.unloaded) {
			return;
		}

		// TLS certFetchFailed reset — user wants to retry CA download
		if (id === `${this.namespace}._local.tls.certFetchFailed` && state.val === false && !state.ack) {
			this.log.info("[Local] TLS: certFetchFailed reset by user — attempting CA cert download...");
			this.attemptCertDownload().catch((e) => this.logError(e, "[Local] TLS cert download retry failed"));
			return;
		}

		// TLS user CA cert upload — validate and upgrade
		if (id === `${this.namespace}._local.tls.userCaPem` && !state.ack) {
			const pem = state.val ? String(state.val) : "";
			if (!pem || !pem.includes("BEGIN CERTIFICATE")) {
				// User cleared the cert — re-negotiate without it
				this.log.info("[Local] TLS: User CA cert cleared — re-negotiating...");
				await this.negotiateLocalTls();
				return;
			}
			this.log.info("[Local] TLS: User CA cert uploaded — validating against device...");
			const testAgent = new https.Agent({ ...this._localAgentOptions, ca: [pem] });
			const result = await this.tlsProbe(testAgent);
			if (result.valid) {
				this.swapLocalAgent(testAgent);
				this._localTlsMode = "user";
				await this.setState("_local.tls.mode", "user", true);
				await this.writeTlsState("_local.tls.userCaPem", pem); // encrypt and ack
				this.log.info("[Local] ✅ TLS: User-uploaded CA cert validated. Upgraded to CA validation.");
			} else {
				testAgent.destroy();
				await this.writeTlsState("_local.tls.userCaPem", ""); // clear invalid cert
				this.log.warn("[Local] ⚠️ TLS: Uploaded CA cert did not validate the device. Cert rejected.");
			}
			return;
		}

		// Web dashboard settings — stored on behalf of the browsers, never acted on here.
		// Validated before the ack even though the dashboard also filters on read, because
		// the state is writable by anything on the host and `common.type` is `string`:
		// acking a number or an object would settle a value that contradicts its own object.
		if (id === `${this.namespace}._dashboard.colors` && !state.ack) {
			if (typeof state.val !== "string" || state.val.length > DASHBOARD_COLORS_MAX_CHARS) {
				this.log.warn(
					`[Dashboard] Ignored a chart-colour write that is not a string of at most ${DASHBOARD_COLORS_MAX_CHARS} characters`,
				);
				return;
			}
			// Debug, not info: this fires on every colour the user picks. Without it a write
			// that never arrives leaves no trace on either side of the socket.
			this.log.debug(`[Dashboard] Chart colours stored: ${state.val}`);
			await this.setState("_dashboard.colors", state.val, true);
			return;
		}

		// External energy source updates (ack=true from foreign adapters)
		if (state.ack && this._externalSourceMap && this._externalSourceMap[id]) {
			// One foreign state can feed several consumers; every one of them updates.
			for (const consumer of this._externalSourceMap[id]) {
				await this.applyExternalConsumer(consumer, state.val);
			}
			return;
		}

		// --- User control commands (ack = false) ---
		if (!state.ack) {
			if (id.startsWith(`${this.namespace}.control.`)) {
				this.log.debug(`State changed: ${id} ( ${JSON.stringify(state)} )`);
				await this.dispatchControlChange(id, state);
			}
			return;
		}

		// --- Device state sync (ack = true) ---
		if (id === `${this.namespace}.ENERGY.STAT_STATE`) {
			this.log.debug(`State changed: ${id} ( ${JSON.stringify(state)} )`);
			const forceLoad = await this.getStateAsync(`${this.namespace}.control.ForceLoadBattery`);
			if (state.val == 8 || state.val == 9) {
				if (state.val == 9) {
					this.log.info("Battery forced loading completed (battery full).");
				}
				if (forceLoad != null && !forceLoad.val) {
					this.log.info(
						"Battery forced loading activated (from outside or just lag). Syncing control-state.",
					);
					await this.setStateChangedAsync(`${this.namespace}.control.ForceLoadBattery`, {
						val: true,
						ack: true,
					});
				}
			} else {
				if (forceLoad != null && forceLoad.val) {
					this.log.info(
						"Battery forced loading deactivated (from outside or just lag). Syncing control-state.",
					);
					await this.setStateChangedAsync(`${this.namespace}.control.ForceLoadBattery`, {
						val: false,
						ack: true,
					});
				}
			}
		} else if (id === `${this.namespace}.SYS_UPDATE.USER_REBOOT_DEVICE`) {
			this.log.debug(`State changed: ${id} ( ${JSON.stringify(state)} )`);
			if (state.val) {
				this.log.info("Rebooting appliance in progress...");
			} else {
				this.log.info("Reboot completed. Syncing control-state.");
				await this.setStateChangedAsync(`${this.namespace}.control.RebootAppliance`, {
					val: false,
					ack: true,
				});
			}
		}
	}

	/**
	 * Remove _external.* states that no longer match the current config.
	 *
	 * @param {Array} sources - Current external sources config
	 */
	async cleanupExternalStates(sources) {
		// Build set of expected channel prefixes: _external.{type}.{index}
		const expected = new Set();
		const counters = { pv: 0, consumer: 0, battery: 0 };
		for (const src of sources) {
			if (src.stateId && src.sourceType && counters[src.sourceType] !== undefined) {
				expected.add(`${this.namespace}._external.${src.sourceType}.${counters[src.sourceType]}`);
				counters[src.sourceType]++;
			}
		}

		this.log.debug(`[External] Expected channels: ${[...expected].join(", ") || "(none)"}`);

		// Find all existing _external.* objects and delete orphans
		try {
			const allObjects = await this.getAdapterObjectsAsync();
			const nsParts = this.namespace.split(".").length; // e.g. "senec.0" → 2
			const toDelete = [];
			for (const id in allObjects) {
				if (id.includes("._external.")) {
					// Extract the channel prefix: namespace + _external + type + index
					const parts = id.split(".");
					const channelId = parts.slice(0, nsParts + 3).join(".");
					if (!expected.has(channelId)) {
						toDelete.push(id);
					} else {
						this.log.debug(`[External] Keeping: ${id} (matches ${channelId})`);
					}
				}
			}
			for (const id of toDelete) {
				const shortId = id.replace(`${this.namespace}.`, "");
				this.log.info(`[External] Cleaning up orphaned state: ${shortId}`);
				await this.delObjectAsync(shortId);
			}
			if (toDelete.length > 0) {
				this.log.info(`[External] Cleaned up ${toDelete.length} orphaned states`);
			}
		} catch (err) {
			this.log.warn(`[External] Cleanup failed: ${err.message}`);
		}
	}

	/**
	 * Initialize external energy sources — subscribe to foreign states and create mirror objects.
	 *
	 * @param {Array<{stateId: string, sourceType: string, unit: string, mode: string, label: string, socStateId?: string, capacity?: number}>} sources - external source configurations
	 */
	async initExternalSources(sources) {
		this._externalSourceMap = {}; // foreign stateId → every consumer of it
		this._externalFormulas = []; // formula entries with parsed refs
		const counters = { pv: 0, consumer: 0, battery: 0 };
		const validTypes = ["pv", "consumer", "battery"];

		for (const src of sources) {
			if (!src.stateId || !src.sourceType) {
				continue;
			}
			if (!validTypes.includes(src.sourceType)) {
				this.log.warn(`[External] Unsupported source type: ${src.sourceType}`);
				continue;
			}

			const idx = counters[src.sourceType]++;
			const pfx = `_external.${src.sourceType}.${idx}`;
			// Detect formula: has {stateId} references OR contains math operators
			const hasExplicitRefs = src.stateId.includes("{");
			const hasMathOps = /[+\-*/]/.test(src.stateId);
			const isFormula = hasExplicitRefs || (hasMathOps && src.stateId.includes("."));

			// Auto-wrap bare state IDs in formulas without braces:
			// "a.0.x * a.0.y" → "{a.0.x} * {a.0.y}"
			let formulaStr = src.stateId;
			if (isFormula && !hasExplicitRefs) {
				formulaStr = src.stateId.replace(/([a-zA-Z_][\w-]*(?:\.[\w-]+)+)/g, "{$1}");
				this.log.info(`[External] Auto-wrapped formula: ${src.stateId} → ${formulaStr}`);
			}

			await this.setObjectNotExistsAsync(pfx, {
				type: "channel",
				common: { name: src.label || `External ${src.sourceType} ${idx}` },
				native: {},
			});
			await this.doState(`${pfx}.power`, 0, `${src.label || src.sourceType} power`, "W", false);
			await this.doState(`${pfx}.sourceId`, formulaStr, "Foreign state ID or formula", "", false);
			await this.doState(`${pfx}.label`, src.label || "", "User label", "", false);
			await this.doState(`${pfx}.mode`, src.mode || "integrate", "Display mode", "", false);

			// Battery SOC and capacity (optional)
			if (src.sourceType === "battery") {
				if (src.socStateId) {
					await this.doState(`${pfx}.soc`, 0, `${src.label || "Battery"} SOC`, "%", false);
					await this.addExternalConsumer(src.socStateId, { kind: "soc", pfx: pfx });
					this.log.info(`[External] SOC subscribed: ${src.socStateId} → ${pfx}.soc`);
				}
				if (src.capacity && src.capacity > 0) {
					await this.doState(
						`${pfx}.capacity`,
						src.capacity,
						`${src.label || "Battery"} capacity`,
						"kWh",
						false,
					);
				}
			}

			if (isFormula) {
				// Parse {stateId} references from formula. A state named twice in one formula
				// is one reference — registering it twice would evaluate the formula twice
				// for every change of it.
				const refs = [];
				const regex = /\{([^{}]+)\}/g;
				let match;
				while ((match = regex.exec(formulaStr)) !== null) {
					if (!refs.includes(match[1])) {
						refs.push(match[1]);
					}
				}

				const formulaEntry = {
					formula: formulaStr,
					refs: refs,
					sourceType: src.sourceType,
					index: idx,
					unit: src.unit || "W",
					label: src.label || "",
					pfx: pfx,
				};
				this._externalFormulas.push(formulaEntry);

				// Every referenced state gets this formula as one of its consumers.
				for (const ref of refs) {
					await this.addExternalConsumer(ref, { kind: "formula", entry: formulaEntry });
				}
				this.log.info(`[External] Formula → ${pfx}: ${src.stateId} (${refs.length} refs)`);
			} else {
				await this.addExternalConsumer(src.stateId, {
					kind: "simple",
					sourceType: src.sourceType,
					index: idx,
					unit: src.unit || "W",
					label: src.label || "",
				});
				this.log.info(
					`[External] Subscribed to ${src.stateId} → ${pfx} (${src.sourceType}, ${src.unit}, ${src.mode})`,
				);
			}
		}

		// Subscriptions only deliver changes. Without this pass a source whose foreign state
		// happens to be steady reads 0 — its initialised value — until it next moves, which
		// on a quiet consumer can be hours after startup.
		await this.loadExternalCurrentValues();

		this.log.info(
			`[External] Initialized ${counters.pv} PV, ${counters.consumer} consumer, ${counters.battery} battery external sources`,
		);
	}

	/**
	 * Register one consumer of a foreign state, subscribing on first use.
	 *
	 * A foreign state can legitimately feed several things at once: two sources reading the
	 * same meter, a state used directly and again inside a formula, a battery SOC that a
	 * formula also references. Keeping a list rather than a single entry per state is what
	 * lets all of them update — previously the last registration silently replaced the rest.
	 *
	 * @param {string} stateId - Foreign state id
	 * @param {{ kind: "simple" | "soc" | "formula", [key: string]: unknown }} consumer - What to update when it changes
	 * @returns {Promise<void>}
	 */
	async addExternalConsumer(stateId, consumer) {
		if (!this._externalSourceMap[stateId]) {
			this._externalSourceMap[stateId] = [];
			try {
				await this.subscribeForeignStatesAsync(stateId);
			} catch (err) {
				this.log.warn(`[External] Failed to subscribe to ${stateId}: ${err.message}`);
			}
		}
		this._externalSourceMap[stateId].push(consumer);
	}

	/**
	 * Update one consumer of a foreign state.
	 *
	 * @param {object} consumer - Consumer registered by addExternalConsumer
	 * @param {string|number|boolean|null|undefined} value - Current value of the foreign state (unused for formulas, which read their own refs)
	 * @returns {Promise<void>}
	 */
	async applyExternalConsumer(consumer, value) {
		if (consumer.kind === "soc") {
			// `|| 0` catches NaN but lets Infinity through, and a battery percentage of
			// Infinity propagates into every chart drawn from it.
			const soc = Number(value);
			await this.doState(`${consumer.pfx}.soc`, isFinite(soc) ? soc : 0, "Battery SOC", "%", false);
			return;
		}

		const target = consumer.kind === "formula" ? consumer.entry : consumer;
		let raw = consumer.kind === "formula" ? await this.evaluateFormula(target.formula, target.refs) : Number(value);
		if (!isFinite(raw)) {
			raw = 0;
		}
		if (target.unit === "kW") {
			raw *= 1000;
			// A value finite in kW can leave the range in W, so the check has to happen after
			// the conversion as well as before it.
			if (!isFinite(raw)) {
				raw = 0;
			}
		}
		const normalized = target.sourceType === "battery" ? raw : Math.abs(raw);
		await this.doState(
			`_external.${target.sourceType}.${target.index}.power`,
			normalized,
			`${target.label || target.sourceType} power`,
			"W",
			false,
		);
	}

	/**
	 * Read every subscribed foreign state once and apply it, so the external states hold real
	 * values from startup rather than waiting for the first change.
	 *
	 * @returns {Promise<void>}
	 */
	async loadExternalCurrentValues() {
		const applied = new Set();
		for (const [stateId, consumers] of Object.entries(this._externalSourceMap)) {
			// A formula reads its own references when it is evaluated, so this state only has
			// to be fetched for consumers that are handed the value directly.
			const needsValue = consumers.some((consumer) => consumer.kind !== "formula");
			let current = null;
			if (needsValue) {
				try {
					current = await this.getForeignStateAsync(stateId);
				} catch (err) {
					this.log.debug(`[External] Could not read ${stateId} at startup: ${err.message}`);
				}
			}
			for (const consumer of consumers) {
				// A formula is registered once per reference, each time in its own wrapper, so
				// deduplicating on the wrapper never matched and an N-reference formula was
				// evaluated N times — re-reading all N references on every pass.
				const key = consumer.kind === "formula" ? consumer.entry : consumer;
				if (applied.has(key)) {
					continue;
				}
				applied.add(key);
				await this.applyExternalConsumer(consumer, current?.val);
			}
		}
	}

	/**
	 * Evaluate a formula expression with {stateId} references.
	 * Only supports + - * / ( ) and numeric state values. Safe — no eval().
	 *
	 * @param {string} formula - Formula string with {stateId} references
	 * @param {Array<string>} refs - State ID references extracted from formula
	 * @returns {Promise<number>} Evaluated result
	 */
	async evaluateFormula(formula, refs) {
		// Substitute {stateId} with current values
		let expr = formula;
		for (const ref of refs) {
			const state = await this.getForeignStateAsync(ref);
			const val = state && state.val !== null && state.val !== undefined ? Number(state.val) : 0;
			expr = expr.replace(new RegExp(`\\{${ref.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\}`, "g"), String(val));
		}

		// Safe math evaluation — only allow digits, operators, parentheses, dots, spaces, minus
		expr = expr.replace(/\s/g, "");
		if (!/^[0-9+\-*/().]+$/.test(expr)) {
			this.log.warn(`[External] Invalid formula expression: ${expr}`);
			return 0;
		}

		try {
			// Use Function constructor (safer than eval, no access to scope)
			const result = Number(new Function(`"use strict"; return (${expr})`)());
			// NaN already collapses to 0 through the check below, but a division by zero
			// yields Infinity, which is truthy — it used to be written to a power state and
			// then propagated into every total and chart built from it.
			if (!isFinite(result)) {
				this.log.warn(`[External] Formula "${formula}" produced ${result}; using 0.`);
				return 0;
			}
			return result;
		} catch (err) {
			this.log.warn(`[External] Formula evaluation error: ${err.message}`);
			return 0;
		}
	}

	/**
	 * Is called when adapter shuts down - callback has to be called under any circumstances!
	 *
	 * @param {() => void} callback The shutdown callback
	 */
	onUnload(callback) {
		try {
			this.unloaded = true;
			this.controlApplyProtectedFields.clear();
			this.controlApplyPending.clear();
			this.controlApplyEvents.clear();
			this.controlImmediateQueues.clear();
			this.controlLastImmediate.clear();

			if (this.abortController) {
				// abort any ongoing API calls to prevent them from running after unload and to prevent memory leaks
				this.abortController.abort();
			}

			// destroy axios agents to close all open sockets and prevent them from running after unload and to prevent memory leaks
			if (this.apiAgent) {
				this.apiAgent.destroy();
			}
			if (this.localAgent) {
				this.localAgent.destroy();
			}
			// Keep-alive sockets outlive an abort, so the agent has to be destroyed like the
			// others — in compact mode the host process survives the instance and they accumulate.
			if (this.openapiHttpsAgent) {
				this.openapiHttpsAgent.destroy();
			}
			// adapter.setTimeout tracks its timers and clears them here, but this connector is the
			// only one holding a handle of its own, so clearing it costs a line and removes the
			// dependency on that happening in the right order.
			if (this.openapiPollTimer) {
				this.clearTimeout(this.openapiPollTimer);
				this.openapiPollTimer = null;
			}

			// Tracked timers are cleared during unload, which would leave every promise handed out
			// by delay() pending for ever — skipping the `finally` blocks that release the shared
			// mein-senec.de session and clear the cycle flags. Waking the parked waiters lets each
			// one resume, see `unloaded`, and unwind. They resume as microtasks, after this handler
			// has returned, so nothing re-enters the adapter while it is still tearing down. Last
			// of the cleanup steps deliberately: it is the only one whose input comes from a field,
			// so a fault here cannot cost the abort, the agent destruction or the timer clearing.
			for (const wake of this.pendingDelays) {
				wake();
			}
			this.pendingDelays.clear();

			this.knownObjects.clear(); // empty objects cache
			this.log.info("cleaned everything up...");
			this.setState("info.connection", false, true);
			this.setState("info.connectionStatus", "none", true);
			// updateConnectionStatus is the only writer of these and now returns early once
			// unloading, so without this a stopped instance leaves every connector badge
			// showing "connected" on the dashboard beside a false info.connection.
			for (const name of ["local", "api", "web", "connect", "openapi"]) {
				this.setState(`info.${name}Connected`, false, true);
			}
			callback();
		} catch (e) {
			this.logError(e);
			callback();
		}
	}

	/**
	 * Build the User-Agent string for outbound HTTP requests.
	 *
	 * Used for the local device, SENEC.Connect and the local OpenAPI. The SENEC App API and its login
	 * use `resolveAppUserAgent()` instead.
	 *
	 * Supported modes:
	 * - app
	 * - integration
	 * - browser
	 * - custom
	 *
	 * @returns {string} User-Agent string
	 */
	buildUserAgent() {
		const adapterVersion = this.version || "unknown";
		const mode = this.config.api_userAgentMode || "integration";

		switch (mode) {
			case "browser":
				return "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36";

			case "custom":
				if (this.config.api_customUserAgent && String(this.config.api_customUserAgent).trim()) {
					return String(this.config.api_customUserAgent).trim();
				}
				return `ioBroker.senec/${adapterVersion} (+https://github.com/nobl/ioBroker.senec)`;

			case "app":
				return APP_USER_AGENT;

			case "integration":
			default:
				return `ioBroker.senec/${adapterVersion} (+https://github.com/nobl/ioBroker.senec)`;
		}
	}

	/**
	 * The User-Agent the SENEC App API and its login send.
	 *
	 * The configured override wins so that a changed requirement on SENEC's side can be met without a
	 * release. A value that is not printable ASCII cannot be sent as a header and falls back to the
	 * built-in one.
	 *
	 * @returns {string} User-Agent string
	 */
	resolveAppUserAgent() {
		const configured = typeof this.config.api_appUserAgent === "string" ? this.config.api_appUserAgent.trim() : "";
		if (!configured) {
			return APP_USER_AGENT;
		}
		if (!/^[\x20-\x7e]+$/.test(configured)) {
			this.log.warn(
				"(checkConf) The configured SENEC App API User-Agent contains characters that cannot be sent. Using the built-in one.",
			);
			return APP_USER_AGENT;
		}
		return configured;
	}

	/**
	 * Apply default HTTP headers to an axios client.
	 *
	 * @param {import("axios").AxiosInstance} client axios instance
	 * @param {string} userAgent user agent string to apply
	 */
	applyDefaultHeaders(client, userAgent) {
		if (!client || !client.defaults || !client.defaults.headers) {
			return;
		}

		client.defaults.headers.common["User-Agent"] = userAgent;
		client.defaults.headers.common["Accept"] = "application/json";
		client.defaults.headers.post["Content-Type"] = "application/json";
		client.defaults.headers.put["Content-Type"] = "application/json";
		client.defaults.headers.patch["Content-Type"] = "application/json";
	}

	/**
	 * Strip what a pasted mail address brings with it and nobody can see.
	 *
	 * A trailing space in the configured address makes the SENEC App API login fail on every single
	 * attempt, with a message that names neither the address nor the space: the app client's login
	 * asks for the username first and resolves the domain behind the `@` to decide whether the
	 * account belongs to an identity provider. `example.com ` is not a domain, that handover throws,
	 * and Keycloak answers the username step with "Unexpected error when handling authentication
	 * request to identity provider" — a 400 that reads like a broken endpoint or a rejected account.
	 *
	 * The mein-senec.de login is served a single form carrying username *and* password, which
	 * validates credentials directly and trims the username on the way — so the same stray
	 * character passes there unnoticed, and the two connectors disagree about credentials that are
	 * in fact identical. That is the shape this arrived in and the reason it cost a diagnosis.
	 *
	 * Zero-width characters are removed along with the whitespace: `trim()` does not touch them,
	 * and they travel through a copy & paste just as invisibly.
	 *
	 * The password is deliberately left alone — a space at either end of it may well be part of it.
	 *
	 * @returns {void}
	 */
	normalizeMailConfig() {
		const configured = this.config.api_mail;
		if (typeof configured !== "string" || !configured) {
			return;
		}
		// Escaped rather than written out: the characters this removes are invisible in the source
		// too, and a literal one here would be as hard to see as the one it is meant to catch.
		const cleaned = configured.replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
		if (cleaned === configured) {
			return;
		}
		this.config.api_mail = cleaned;
		this.log.warn(
			`(checkConf) The configured mail address carried leading or trailing whitespace, which the SENEC ` +
				`App API login cannot be made with. It is used as ${maskMailAddress(cleaned)} — please remove ` +
				`the stray character in the adapter settings as well.`,
		);
	}

	/**
	 * checks config paramaters
	 * Fallback to default values in case they are out of scope
	 */
	checkConfig() {
		this.normalizeMailConfig();
		this.log.debug(`(checkConf) Configured polling interval high priority: ${this.config.interval}s`);
		if (this.config.interval < 1 || this.config.interval > 3600) {
			this.log.warn(
				`(checkConf) Config interval high priority ${
					this.config.interval
				} not [1..3600] seconds. Using default: 10`,
			);
			this.config.interval = 10;
		}
		this.log.debug(`(checkConf) Configured polling interval low priority: ${this.config.intervalLow}m`);
		if (this.config.intervalLow < 5 || this.config.intervalLow > 3600) {
			this.log.warn(
				`(checkConf) Config interval low priority ${
					this.config.intervalLow
				} not [5..3600] minutes. Using default: 60`,
			);
			this.config.intervalLow = 60;
		}
		this.log.debug(`(checkConf) Configured polling timeout: ${this.config.pollingTimeout}`);
		if (this.config.pollingTimeout < 1000 || this.config.pollingTimeout > 10000) {
			this.log.warn(
				`(checkConf) Config timeout ${this.config.pollingTimeout} not [1000..10000] ms. Using default: 5000`,
			);
			this.config.pollingTimeout = 5000;
		}
		// The admin field enforces these bounds, but a value written straight into
		// system.adapter.senec.N.native — by a script, a restored backup or a hand edit — never
		// passes through it. A negative interval would make setTimeout fire immediately and poll
		// a per-request-billed API in a tight loop.
		this.log.debug(`(checkConf) Configured SENEC.Connect polling interval: ${this.config.connect_interval}s`);
		if (this.config.connect_interval < 60 || this.config.connect_interval > 86400) {
			this.log.warn(
				`(checkConf) Config SENEC.Connect interval ${
					this.config.connect_interval
				} not [60..86400] seconds. Using default: 300`,
			);
			this.config.connect_interval = 300;
		}

		// Same reasoning for the local OpenAPI. Its own resolver clamps at the point of use as
		// well, but warning here is what tells the user their value was not taken, which every
		// other interval in this adapter does.
		this.log.debug(`(checkConf) Configured local OpenAPI polling interval: ${this.config.openapi_interval}s`);
		if (
			this.config.openapi_interval !== undefined &&
			(this.config.openapi_interval < 10 || this.config.openapi_interval > 86400)
		) {
			this.log.warn(
				`(checkConf) Config local OpenAPI interval ${
					this.config.openapi_interval
				} not [10..86400] seconds. Using default: 60`,
			);
			this.config.openapi_interval = 60;
		}

		this.log.debug(`(checkConf) Configured local OpenAPI timeout: ${this.config.openapi_timeout}`);
		if (
			this.config.openapi_timeout !== undefined &&
			(this.config.openapi_timeout < 2000 || this.config.openapi_timeout > 60000)
		) {
			this.log.warn(
				`(checkConf) Config local OpenAPI timeout ${
					this.config.openapi_timeout
				} not [2000..60000] ms. Using default: 10000`,
			);
			this.config.openapi_timeout = 10000;
		}

		this.log.debug(`(checkConf) Configured api polling interval dashboard: ${this.config.api_interval}`);
		if (this.config.api_interval < 3 || this.config.api_interval > 1440) {
			this.log.warn(
				`(checkConf) Config api polling interval ${
					this.config.api_interval
				} not [3..1440] seconds. Using default: 6`,
			);
			this.config.api_interval = 6;
		}

		this.log.debug(`(checkConf) Configured api polling interval details: ${this.config.api_interval_details}`);
		if (
			this.config.api_interval_details <= this.config.api_interval ||
			this.config.api_interval_details < 10 ||
			this.config.api_interval_details > 1440
		) {
			this.log.warn(
				`(checkConf) Config api polling interval details ${
					this.config.api_interval_details
				} not [10..1440] seconds or <= polling interval dashboard. Using default: 60`,
			);
			this.config.api_interval_details = 60;
		}

		this.log.debug(`(checkConf) Configured api polling interval heavy: ${this.config.api_interval_heavy}`);
		if (
			this.config.api_interval_heavy <= this.config.api_interval_details ||
			this.config.api_interval_heavy < 720 ||
			this.config.api_interval_heavy > 2880
		) {
			this.log.warn(
				`(checkConf) Config api polling interval heavy ${
					this.config.api_interval_heavy
				} not [720..2880] seconds or <= polling interval details. Using default: 1440`,
			);
			this.config.api_interval_heavy = 1440;
		}

		this.log.debug(`(checkConf) Configured api concurrency start: ${this.config.api_concurrency_start}`);
		if (this.config.api_concurrency_start < 1 || this.config.api_concurrency_start > 4) {
			this.log.warn(
				`(checkConf) Config api concurrency start ${this.config.api_concurrency_start} not [1..4]. Using default: 1`,
			);
			this.config.api_concurrency_start = 1;
		}

		this.log.debug(`(checkConf) Configured api concurrency max: ${this.config.api_concurrency_max}`);
		if (this.config.api_concurrency_max < 1 || this.config.api_concurrency_max > 6) {
			this.log.warn(
				`(checkConf) Config api concurrency max ${this.config.api_concurrency_max} not [1..6]. Using default: 1`,
			);
			this.config.api_concurrency_max = 1;
		}

		if (this.config.api_concurrency_max < this.config.api_concurrency_start) {
			this.log.warn(
				`(checkConf) Config api concurrency max ${this.config.api_concurrency_max} lower than start ${this.config.api_concurrency_start}. Using start value.`,
			);
			this.config.api_concurrency_max = this.config.api_concurrency_start;
		}

		this.log.debug(`(checkConf) Configured user agent mode: ${this.config.api_userAgentMode}`);
		if (!["app", "integration", "browser", "custom"].includes(this.config.api_userAgentMode)) {
			this.log.warn(
				`(checkConf) Config userAgentMode ${this.config.api_userAgentMode} invalid. Using default: integration`,
			);
			this.config.api_userAgentMode = "integration";
		}

		if (typeof this.config.api_customUserAgent !== "string") {
			this.log.warn("(checkConf) Config customUserAgent invalid. Using default: empty string");
			this.config.api_customUserAgent = "";
		}

		this.log.debug(`(checkConf) Configured alltime rebuild mode: ${this.config.api_alltimeRebuildMode}`);
		const configuredRebuildMode = this.config.api_alltimeRebuildMode;
		const normalizedRebuildMode = normalizeRebuildMode(configuredRebuildMode);
		if (String(configuredRebuildMode || "").toLowerCase() !== normalizedRebuildMode) {
			this.log.warn(
				`(checkConf) Config api_alltimeRebuildMode ${configuredRebuildMode} invalid. Using default: off`,
			);
		}
		this.config.api_alltimeRebuildMode = normalizedRebuildMode;

		this.log.debug(`(checkConf) Configured alltime rebuild start year: ${this.config.api_alltimeRebuildStartYear}`);
		const currentYear = new Date().getUTCFullYear();
		const configuredStartYear = Number(this.config.api_alltimeRebuildStartYear);
		if (
			!Number.isInteger(configuredStartYear) ||
			configuredStartYear < MIN_REBUILD_START_YEAR ||
			configuredStartYear > currentYear
		) {
			this.log.warn(
				`(checkConf) Config api_alltimeRebuildStartYear ${this.config.api_alltimeRebuildStartYear} ` +
					`not [${MIN_REBUILD_START_YEAR}..${currentYear}]. Using default: ${currentYear}`,
			);
			this.config.api_alltimeRebuildStartYear = currentYear;
		} else {
			this.config.api_alltimeRebuildStartYear = configuredStartYear;
		}

		// mein-senec.de intervals (minutes)
		if (this.config.web_interval_status < 3 || this.config.web_interval_status > 60) {
			this.log.warn(
				`(checkConf) Config web_interval_status ${this.config.web_interval_status} not [3..60]. Using default: 6`,
			);
			this.config.web_interval_status = 6;
		}
		if (this.config.web_interval_medium < 60 || this.config.web_interval_medium > 1440) {
			this.log.warn(
				`(checkConf) Config web_interval_medium ${this.config.web_interval_medium} not [60..1440]. Using default: 360`,
			);
			this.config.web_interval_medium = 360;
		}
		if (this.config.web_interval_slow < 360 || this.config.web_interval_slow > 2880) {
			this.log.warn(
				`(checkConf) Config web_interval_slow ${this.config.web_interval_slow} not [360..2880]. Using default: 1440`,
			);
			this.config.web_interval_slow = 1440;
		}

		// Pre-compute mein-senec.de intervals in ms
		this.webStatusIntervalMs = this.config.web_interval_status * 60000;
		this.webMediumIntervalMs = this.config.web_interval_medium * 60000;
		this.webSlowIntervalMs = this.config.web_interval_slow * 60000;
	}

	/**
	 * Create unified socket control datapoints for a single socket index.
	 * Shared by both local and web socket control creation.
	 *
	 * @param {number} idx - Socket index
	 */
	async createSocketControlsForIndex(idx) {
		const ch = `control.Sockets.${idx}`;
		await this.setObjectNotExistsAsync(ch, {
			type: "channel",
			common: { name: `Socket ${idx}` },
			native: {},
		});
		await this.setObjectNotExistsAsync(`${ch}.Name`, {
			type: "state",
			common: {
				name: "Socket name",
				type: "string",
				role: "text",
				read: true,
				write: true,
				def: "",
			},
			native: {},
		});
		await this.setObjectNotExistsAsync(`${ch}.Mode`, {
			type: "state",
			common: {
				name: "Mode",
				type: "string",
				role: "text",
				read: true,
				write: true,
				def: "OFF",
				states: { OFF: "Off", PERMANENT_ON: "On", AUTOMATIC: "Auto" },
			},
			native: {},
		});
		const numStates = [
			{ id: "EinschaltschwelleInWatt", name: "Switch-on threshold", unit: "W" },
			{ id: "AbschaltschwelleInWatt", name: "Switch-off threshold", unit: "W" },
			{ id: "DauerLeistungsueberschussInMin", name: "Power surplus duration", unit: "min" },
			{ id: "DauerSteckdoseAnInMin", name: "Socket on duration", unit: "min" },
			{ id: "EinschaltHour", name: "Switch-on hour", unit: "" },
			{ id: "EinschaltMinute", name: "Switch-on minute", unit: "" },
		];
		for (const s of numStates) {
			await this.setObjectNotExistsAsync(`${ch}.${s.id}`, {
				type: "state",
				common: {
					name: s.name,
					type: "number",
					role: "level",
					unit: s.unit,
					read: true,
					write: true,
					def: 0,
				},
				native: {},
			});
		}
		await this.setObjectNotExistsAsync(`${ch}.Apply`, {
			type: "state",
			common: {
				name: "Apply pending changes",
				type: "boolean",
				role: "button",
				read: true,
				write: true,
				def: false,
			},
			native: {},
		});
	}

	/**
	 * sets a state's value and creates the state if it doesn't exist yet
	 *
	 * @param name Name of the state
	 * @param value Value of the state
	 * @param description Description of the state
	 * @param unit Unit of the state
	 * @param write Writable state
	 * @param read Readable state
	 * @param role ioBroker role of the state, defaults to a plain value
	 */
	async doState(name, value, description, unit, write, read = true, role = "value") {
		if (!isNaN(name.substring(0, 1))) {
			// keys cannot start with digits! Possibly SENEC delivering erraneous data
			this.log.debug(`(doState) Invalid datapoint: ${name}: ${value}`);
			return;
		}
		this.log.silly(`(doState) Update: ${name}: ${value}`);

		const valueType = value !== null && value !== undefined ? typeof value : "mixed";

		// Check object for changes:
		let obj = this.knownObjects.get(name);
		if (!obj) {
			obj = await this.getObjectAsync(name);

			if (obj) {
				this.knownObjects.set(name, obj);
			}
		}
		if (obj) {
			const newCommon = {};
			if (obj.common.name !== description) {
				this.log.debug(`(doState) Updating object: ${name} (desc): ${obj.common.name} -> ${description}`);
				newCommon.name = description;
			}
			if (obj.common.type !== valueType) {
				this.log.debug(`(doState) Updating object: ${name} (type): ${obj.common.type} -> ${valueType}`);
				newCommon.type = valueType;
			}
			if (obj.common.unit !== unit) {
				this.log.debug(`(doState) Updating object: ${name} (unit): ${obj.common.unit} -> ${unit}`);
				newCommon.unit = unit;
			}
			if (obj.common.write !== write) {
				this.log.debug(`(doState) Updating object: ${name} (write): ${obj.common.write} -> ${write}`);
				newCommon.write = write;
			}
			if (obj.common.read !== read) {
				this.log.debug(`(doState) Updating object: ${name} (read): ${obj.common.read} -> ${read}`);
				newCommon.read = read;
			}
			if (obj.common.role !== role) {
				this.log.debug(`(doState) Updating object: ${name} (role): ${obj.common.role} -> ${role}`);
				newCommon.role = role;
			}
			if (Object.keys(newCommon).length > 0) {
				await this.extendObject(name, { common: newCommon });
				obj.common = { ...obj.common, ...newCommon };
				this.knownObjects.set(name, obj);
			}
		} else {
			obj = {
				type: "state",
				common: {
					name: description,
					type: valueType,
					role: role,
					unit: unit,
					read: read,
					write: write,
				},
				native: {},
			};

			await this.setObjectNotExistsAsync(name, obj);
			this.knownObjects.set(name, obj);
		}
		// Keep the language cache warm at its source. refreshGuiLangCache() only runs once during
		// onReady, which is after the first local polls have already written their _Text states, so
		// on a non-English appliance those would be decoded with the English fallback. Updating
		// here costs nothing, always reflects the latest poll and picks up a language change on the
		// appliance without an adapter restart.
		if (
			name === "WIZARD.GUI_LANG" &&
			value !== null &&
			value !== undefined &&
			value !== "" &&
			!isDeviceSentinel(value)
		) {
			this.guiLang = String(value);
		}
		await this.setStateChangedAsync(name, {
			val: value,
			ack: true,
		});
		await this.doDecode(name, value);
	}

	/**
	 * Decodes a state value based on the language-specific translations defined in the state
	 * and updates the corresponding _Text state with the translated value.
	 *
	 * @param {string} name Name of the state
	 * @param {string | number} value Value of the state
	 */
	async doDecode(name, value) {
		// doState() calls us and we write the derived text state through doState() again. That
		// recursion currently ends only because no translation table happens to be named "*_Text";
		// bail out on the suffix so it stays bounded no matter what tables are added.
		if (name.endsWith("_Text")) {
			return;
		}
		// A runtime secret never gets a _Text sibling. The derived state is written with
		// read: true, so a translation table matching the stripped path — "_openapi.token"
		// strips to the bare name "token" — would publish the stored ciphertext into a readable
		// state and undo the point of encrypting it.
		if (ENCRYPTED_STATES.has(name)) {
			return;
		}
		const lang = this.guiLang || "1";
		this.log.silly(`(Decode) Senec language: ${lang}`);
		// A trailing array index is not part of the translation key: "CASC.STATE.0" is one entry of
		// the "CASC.STATE" table. Same rule as resolveStateAttrKey applies to state_attr.
		const path = name.replace(/\.\d+$/, "");
		this.log.silly(`(Decode) Checking: ${name} -> ${path}`);

		const candidates = translationCandidates(path);

		// The language is unvalidated device input, so anything outside 0/1/2 would silently switch
		// off every _Text state. Fall back to English and then German instead.
		let key = null;
		let table;
		for (const candidate of candidates) {
			table =
				state_trans[`${candidate}.${lang}`] ?? state_trans[`${candidate}.1`] ?? state_trans[`${candidate}.0`];
			if (table !== undefined) {
				key = candidate;
				break;
			}
		}
		if (table === undefined) {
			return;
		}
		if (state_trans[`${key}.${lang}`] === undefined && !this.loggedLangFallback.has(lang)) {
			this.loggedLangFallback.add(lang);
			this.log.warn(
				`(Decode) No translations for appliance language "${lang}" (e.g. ${key}). ` +
					"Falling back to English, then German texts.",
			);
		}
		this.log.silly(`(Decode) Trans found for: ${key}.${lang}`);
		// Plain indexing would resolve Object.prototype members, so a device value of "toString" or
		// "constructor" would publish a function instead of a text.
		const trans = Object.hasOwn(table, value) ? table[value] : `(unknown ${value})`;
		this.log.silly(`(Decode) Trans ${key}:${value} = ${trans}`);
		const desc = state_attr[`${key}_Text`] !== undefined ? state_attr[`${key}_Text`].name : key;
		// Nothing in onStateChange acts on a _Text write, so these are read-only derived states.
		await this.doState(`${name}_Text`, trans, desc, "", false, true, "text");
	}

	/**
	 * evaluates data polled from SENEC system.
	 * creates / updates the state.
	 *
	 * @param {{ [s: string]: object; }} obj object to evaluate
	 * @param {string} pfx prefix for state
	 * @param keyPrefix current key prefix for nested objects
	 */
	async evalPoll(obj, pfx, keyPrefix = "") {
		if (this.unloaded) {
			return;
		}

		if (Array.isArray(obj)) {
			for (const [index, value] of obj.entries()) {
				// Per iteration, not just on entry: every branch below awaits a state write, so
				// teardown can land between two fields of the same payload and the rest would
				// otherwise go on writing into an adapter that has already stopped.
				if (this.unloaded) {
					return;
				}
				const fullKey = keyPrefix ? `${keyPrefix}.${index}` : `${index}`;
				if (typeof value === "object" && value !== null) {
					await this.evalPoll(value, pfx, fullKey);
				} else {
					await this.evalPollHelper(pfx, value, fullKey);
				}
			}
			return;
		}

		for (const [key, value] of Object.entries(obj)) {
			if (this.unloaded) {
				return;
			}
			const fullKey = keyPrefix ? `${keyPrefix}.${key}` : key;
			if (typeof value === "object" && value !== null) {
				// An appliance without a section answers {"SECTION":{"OBJECT_NOT_FOUND":""}} — the
				// marker arrives as a key, not as a value, so it slips past the sentinel check in
				// evalPollHelper and would otherwise be stored as a state called
				// "SECTION.OBJECT_NOT_FOUND" holding an empty string. The section is simply not
				// there; record nothing for it.
				if (Object.keys(value).length === 1 && Object.hasOwn(value, "OBJECT_NOT_FOUND")) {
					const marker = `${pfx}${fullKey}.OBJECT_NOT_FOUND`;
					if (!this.loggedSentinelKeys.has(marker)) {
						this.loggedSentinelKeys.add(marker);
						this.log.debug(`Section ${fullKey} is not provided by this appliance.`);
						await this.markDatapointUnavailable(marker);
					}
					continue;
				}
				await this.evalPoll(value, pfx, fullKey);
			} else {
				await this.evalPollHelper(pfx, value, fullKey);
			}
		}
	}

	/**
	 * Evaluates a single polled value and updates the corresponding state.
	 *
	 * @param {string} pfx - The prefix for the state name.
	 * @param {string | number | boolean} value - The value to evaluate.
	 * @param {string} fullKey - The full key for the state.
	 */
	/**
	 * Say plainly, in the state itself, that the appliance does not have this datapoint.
	 *
	 * The adapter asks every appliance for the same superset of datapoints, so such a state exists
	 * only because an earlier version stored the appliance's refusal, or because a firmware update
	 * dropped a field that used to be there. Left alone it keeps its last value and goes on looking
	 * like a current reading; marked, it is unmistakable at a glance in the object tree.
	 *
	 * The state is deliberately NOT deleted. Removing it would discard any history or logging
	 * setting attached to it, and clearing out states the appliance no longer reports is a separate
	 * concern with its own rules — this only relabels what the appliance has explicitly refused.
	 *
	 * Only called for markers that mean the datapoint is absent for good. A transient read failure
	 * leaves the state untouched, because the real reading is expected back.
	 *
	 * @param {string} id - Full state id, without the adapter namespace
	 * @returns {Promise<void>}
	 */
	async markDatapointUnavailable(id) {
		for (const candidate of [id, `${id}_Text`]) {
			try {
				// Only an existing state is marked. Creating one would add a datapoint to a clean
				// installation purely to announce that it does not exist, which is noise; the state
				// is only here at all because an earlier version stored the appliance's refusal.
				if (!this.knownObjects.has(candidate) && !(await this.getObjectAsync(candidate))) {
					continue;
				}
				await this.setStateChangedAsync(candidate, { val: DATAPOINT_UNAVAILABLE, ack: true });
				this.log.debug(`Marked ${candidate} as not provided by this appliance.`);
			} catch (error) {
				this.log.debug(`Could not mark ${candidate} as unavailable: ${error.message}`);
			}
		}
	}

	async evalPollHelper(pfx, value, fullKey) {
		// Resolve state attribute: try exact key, then strip trailing index, then strip all indices
		const attrKey = resolveStateAttrKey(fullKey, state_attr);

		if (!attrKey) {
			this.log.debug(`REPORT_TO_DEV: State attribute definition missing for: ${fullKey}, Val: ${value}`);
		}
		// The appliance answered with an unavailability marker instead of a reading. Logged once per
		// datapoint and run: polling repeats every few seconds and the answer does not change, so
		// repeating it would be pure noise.
		//
		// Deliberately debug, never warn: the adapter asks every appliance for the same superset of
		// datapoints and no model provides all of them, so an unanswered one is the normal case
		// rather than a fault. Raising it would tell users something is wrong when nothing is.
		//
		// A marker is never stored. Writing it produced a state whose value was a word where a
		// reading belongs, and flipped the object between "number" and "string" on every poll of a
		// datapoint that answered intermittently.
		if (isDeviceSentinel(value)) {
			const sentinelKey = pfx + fullKey;
			if (!this.loggedSentinelKeys.has(sentinelKey)) {
				this.loggedSentinelKeys.add(sentinelKey);
				this.log.debug(`Datapoint ${sentinelKey} was not delivered by the appliance (${value}).`);
				if (isAbsentSentinel(value)) {
					await this.markDatapointUnavailable(sentinelKey);
				}
			}
			return;
		}
		this.log.silly(`API Array Value: ${fullKey} = ${value}`);
		const desc = attrKey ? state_attr[attrKey].name : fullKey;
		const unit = attrKey ? state_attr[attrKey].unit || "" : "";
		await this.doState(pfx + fullKey, ValueTyping(attrKey || fullKey, value), desc, unit, false);
	}

	/**
	 * Handle a sendTo message.
	 *
	 * The dashboard runs in the browser with no way to authenticate against mein-senec.de,
	 * so for data that is fetched on demand rather than polled into states it asks the
	 * adapter to make the request on its behalf. Nothing is stored — the response goes
	 * straight back to the caller.
	 *
	 * @param {ioBroker.Message} obj - Incoming message
	 * @returns {Promise<void>}
	 */
	async onMessage(obj) {
		if (!obj?.command) {
			return;
		}
		let answered = false;
		const reply = (payload) => {
			answered = true;
			if (obj.callback) {
				this.sendTo(obj.from, obj.command, payload, obj.callback);
			}
		};

		// What a button puts back into the Admin dialog is read beside labels Admin has already
		// translated, so it is written in the user's language rather than in the log's English.
		// Resolved on first use and only for the commands that need it: Admin sends the dashboard's
		// own data commands through here too, and they would otherwise each pay an object read for
		// text they never show. Re-resolved per message, so changing the language needs no restart.
		let lang = null;
		const language = async () => {
			if (lang === null) {
				try {
					lang = (await this.getForeignObjectAsync("system.config"))?.common?.language || "en";
				} catch {
					// Unreadable system configuration is no reason to fail a button; English is complete.
					lang = "en";
				}
			}
			return lang;
		};
		const say = async (key, vars) => uiMessage(await language(), key, vars);
		// Said only where the plant could not be determined, so the page the link opens may be
		// the approval list of the wrong one of several. The separating space belongs here, not
		// inside the translated string: a leading space in a translation does not survive the
		// translation pipeline.
		const approvalHint = async (link) => (link.exact ? "" : ` ${await say("openapiReplyPlantHint")}`);

		try {
			await this.dispatchMessage(obj, reply, say, approvalHint);
		} catch (error) {
			this.logError(error, `[Message] ❌ ${obj.command} failed`);
			// A button whose handler threw must still answer, or Admin spins until it gives up
			// with nothing to show for it.
			if (!answered) {
				reply({ error: `${obj.command} failed: ${error.message}` });
			}
		}
	}

	/**
	 * Dispatch one sendTo command.
	 *
	 * Split from onMessage so every command is wrapped by the same "always answer" guarantee.
	 *
	 * @param {ioBroker.Message} obj - Incoming message
	 * @param {(payload: unknown) => void} reply - Answer the caller
	 * @param {(key: string, vars?: Record<string, string | number>) => Promise<string>} say - Translated reply text
	 * @param {(link: {url: string, exact: boolean}) => Promise<string>} approvalHint - Plant-number caveat, when needed
	 * @returns {Promise<void>}
	 */
	async dispatchMessage(obj, reply, say, approvalHint) {
		// --- Local OpenAPI registration, driven from the buttons on the Local Connection tab ---
		//
		// Registering is the only one of these that reaches outside the appliance: it puts an
		// entry into the user's SENEC portal that only they can approve or remove. There is no
		// endpoint that lists those entries, so two registrations under the same name cannot be
		// told apart afterwards — which is why this refuses to register while a token is stored
		// and makes forgetting the old one a deliberate, separate step.
		if (obj.command === "openapiRegister") {
			if (!this.config.openapi_use) {
				return reply({ error: await say("openapiReplyNotEnabled") });
			}
			if (!this.localHostConfigured()) {
				return reply({ error: await say("openapiReplyNoAddress") });
			}
			// The whole sequence runs under the shared lock, token check included: checking in one
			// tick and taking the lock in the next is no guard at all. The startup path takes the
			// same lock, so a press cannot slip alongside an automatic registration.
			const outcome = await openapiClientLib.withOpenapiRegistration(this, async () => {
				const stored = await openapiClientLib.openapiReadTokenResult(this);
				if (!stored.ok) {
					return { error: await say("openapiReplyTokenUnreadable") };
				}
				if (stored.token) {
					return { error: await say("openapiReplyAlreadyRegistered") };
				}
				const name = this.config.openapi_device_name || "ioBroker";
				const result = await openapiClientLib.openapiRegister(this, name);
				if (!result.ok || !result.token) {
					// A refusal the appliance worded itself is reported as it came; the rest is
					// prose this adapter wrote, and that exists translated.
					return { error: result.key ? await say(result.key) : result.error };
				}
				await openapiClientLib.openapiStoreToken(this, result.token);
				const link = openapiClientLib.openapiApprovalUrl(this);
				// The hint follows the whole sentence rather than the address: translations put
				// the address mid-sentence, and a parenthesis glued to it would be read as part
				// of the link.
				return {
					result: (await say("openapiReplyRegistered", { name, url: link.url })) + (await approvalHint(link)),
					registered: true,
				};
			});
			if (!outcome.ok) {
				return reply({ error: await say("openapiReplyBusy") });
			}
			// eslint-disable-next-line jsdoc/check-tag-names
			const answer = /** @type {{error?: string, result?: string, registered?: boolean}} */ (outcome.value);
			if (answer.registered) {
				// openapiInit owns the whole register-approve-poll sequence, and takes the lock
				// itself — which is why it is started once this one has been released. Without it
				// an instance with automatic approval on would wait for a portal visit the
				// adapter was configured to make itself.
				openapiClientLib
					.openapiInit(this)
					.catch((e) => this.logError(e, "[OpenAPI] ❌ approving after registration failed"));
			}
			return reply(answer.error ? { error: answer.error } : { result: answer.result });
		}

		// Suggestions for the plant field. The field is free text as well, because enumerating
		// plants needs a mein-senec.de session and this connector must stay usable for someone who
		// runs nothing but local polling. An empty list is a perfectly good answer.
		if (obj.command === "appUserAgentShow") {
			return reply({ result: await say("appUserAgentReplyBuiltIn", { value: APP_USER_AGENT }) });
		}

		// Admin merges `native` into the form because the button is declared with `useNative`.
		if (obj.command === "appUserAgentReset") {
			return reply({ native: { api_appUserAgent: "" }, result: await say("appUserAgentReplyReset") });
		}

		if (obj.command === "openapiListPlants") {
			const plants = await openapiClientLib.openapiListPlants(this);
			if (!plants.length) {
				this.log.debug(
					"[OpenAPI] No plants to suggest. The field can still be filled in by hand — 0 is the first plant.",
				);
			}
			return reply(plants);
		}

		if (obj.command === "openapiCheckApproval") {
			if (!this.config.openapi_use) {
				return reply({ error: await say("openapiReplyNotEnabled") });
			}
			if (!this.localHostConfigured()) {
				return reply({ error: await say("openapiReplyNoAddress") });
			}
			// The ladder's own message is the English one the log carries. The dialog gets the
			// translated sentence for the same state instead.
			const ladder = await openapiClientLib.openapiCheckToken(this);
			await openapiClientLib.openapiReportApproval(this, ladder);
			if (ladder.state === "approved") {
				// Nothing is scheduled while a token is refused, so an approval that arrives after
				// the connector gave up needs the poll started again rather than merely reported.
				openapiClientLib
					.openapiPoll(this)
					.catch((e) => this.logError(e, "[OpenAPI] ❌ poll after approval failed"));
				return reply({ result: await say("openapiReplyApproved") });
			}
			if (ladder.state === "pending") {
				const link = openapiClientLib.openapiApprovalUrl(this);
				// Still waiting is also the moment to make the attempt the configuration asked
				// for, rather than only reporting it: a user who registered by hand with automatic
				// approval on would otherwise never get one.
				if (this.config.openapi_auto_approve !== false) {
					openapiClientLib
						.openapiInit(this)
						.catch((e) => this.logError(e, "[OpenAPI] ❌ approving from the button failed"));
				}
				return reply({
					result:
						(await say("openapiReplyPending", {
							name: this.config.openapi_device_name || "ioBroker",
							url: link.url,
						})) + (await approvalHint(link)),
				});
			}
			if (ladder.state === "unregistered") {
				return reply({ error: await say("openapiReplyUnregistered") });
			}
			if (ladder.state === "rejected") {
				return reply({ error: await say("openapiReplyRejected") });
			}
			// Anything else carries the appliance's own words — a transport error or an unexpected
			// status — and those are worth more to the reader verbatim than translated.
			return reply({ error: ladder.message });
		}

		if (obj.command === "openapiForgetToken") {
			// Deliberately NOT gated on openapi_use. This is the only action that withdraws the
			// registration from the user's SENEC account, and gating it meant that switching the
			// connector off made the granted entry — and the stored appliance token — impossible
			// to clean up from the UI. The re-registration below stays gated, so discarding while
			// the connector is off discards and stops there.
			// Discarding and registering are the same lock: a press must never overlap the next,
			// nor an automatic registration, because each registration leaves a portal entry that
			// nothing can tell apart from another of the same name.
			const outcome = await openapiClientLib.withOpenapiRegistration(this, async () =>
				openapiClientLib.openapiForgetToken(this),
			);
			if (!outcome.ok) {
				return reply({ error: await say("openapiReplyBusy") });
			}
			const withdrawn = String(outcome.value);
			// The armed poll would otherwise fire into the middle of the replacement sequence and
			// write "unregistered" over a registration in progress.
			if (this.openapiPollTimer) {
				this.clearTimeout(this.openapiPollTimer);
				this.openapiPollTimer = null;
			}
			this.openapiConnected = false;
			await this.updateConnectionStatus();
			// "There may still be an entry" is only honest where the portal could not be asked.
			// Having looked and found none is a separate answer, and the one that saves a trip.
			const forgotten = {
				revoked: "openapiReplyForgottenAndRevoked",
				absent: "openapiReplyForgottenNoEntry",
				none: "openapiReplyNothingStored",
			};
			let answer = await say(forgotten[withdrawn] || "openapiReplyForgotten");

			// Discarding is also how a user starts over, and with automatic registration on the
			// button that would start one is hidden by design — so the same register-approve-poll
			// sequence onReady runs is started here.
			//
			// Only when the old entry is known to be gone. On "unknown" the portal could not be
			// asked, so it may still be there, and registering then produces the pair of
			// indistinguishable entries this flow exists to avoid — while the reply above is
			// telling the user to go and remove the old one.
			if (this.config.openapi_use && this.config.openapi_register_automatically && withdrawn !== "unknown") {
				answer += ` ${await say("openapiReplyRegisteringAgain")}`;
				// Not awaited: approval waits on the appliance picking the grant up, which takes
				// longer than Admin is willing to hold a button for. The log carries the rest.
				// openapiInit takes the lock itself, so it is started once this one is released.
				openapiClientLib
					.openapiInit(this)
					.catch((e) => this.logError(e, "[OpenAPI] ❌ registering again failed"));
			}
			return reply({ result: answer });
		}

		if (obj.command === "statsCsv") {
			if (!this.config.web_use) {
				return reply({ error: "mein-senec.de connector is not enabled" });
			}
			if (!this.webAuthenticated) {
				return reply({ error: "mein-senec.de is not connected" });
			}
			const msg = obj.message || {};
			const pn = Number(msg.anlageNummer);
			const week = Number(msg.woche);
			const year = Number(msg.jahr);
			if (!isFinite(pn) || !isFinite(week) || !isFinite(year)) {
				return reply({ error: "anlageNummer, woche and jahr are required" });
			}
			try {
				const data = await webClient.webFetchStatisticsWeek(this, pn, week, year);
				return reply({ result: data });
			} catch (e) {
				this.logError(e, "[Web] ❌ Statistics download failed");
				return reply({ error: e?.message || String(e) });
			}
		}

		reply({ error: `Unknown command: ${obj.command}` });
	}

	/**
	 * Logs an error message with an optional prefix.
	 *
	 * @param {Error} e - The error object or message to log.
	 * @param {string} prefix - The prefix for the error message.
	 */
	logError(e, prefix = "") {
		const msg = e?.message ?? String(e);
		this.log.error(prefix ? `${prefix}: ${msg}` : msg);

		if (e?.stack) {
			this.log.debug(e.stack);
		}
	}

	/**
	 * Update a lastPoll timestamp state.
	 *
	 * @param {string} stateId - Full state path (e.g. "_api.info.lastPoll.Dashboard")
	 * @param {string} description - Human-readable description
	 */
	async updateLastPoll(stateId, description) {
		await this.doState(stateId, new Date().toISOString(), description, "", false);
	}

	/**
	 * Wait, with the guarantee that the wait always settles.
	 *
	 * Overrides the platform's `delay`, which leaves its promise pending for ever once the
	 * adapter is stopping. Callers put cleanup in a `finally` after a wait — releasing the
	 * shared mein-senec.de session, clearing the one-cycle-at-a-time flag — and a promise that
	 * never settles skips all of it. The timer is `this.setTimeout`, so it stays tracked and is
	 * cleared on unload; the parked resolver is what lets `onUnload` wake the waiter anyway, so
	 * it sees `unloaded` and unwinds.
	 *
	 * @param {number} ms - ms to wait
	 * @returns {Promise<void>}
	 */
	delay(ms) {
		return new Promise((resolve) => {
			if (this.unloaded || ms <= 0) {
				resolve(undefined);
				return;
			}

			const wake = () => {
				this.pendingDelays.delete(wake);
				resolve(undefined);
			};
			this.pendingDelays.add(wake);
			this.setTimeout(wake, ms);
		});
	}

	/**
	 * Refreshes the cached GUI language from the existing state.
	 * No extra request is performed for this. The value is only taken
	 * from states that were already populated during normal local startup.
	 * Lang: WIZARD.GUI_LANG 0=German, 1=English, 2=Italian
	 */
	async refreshGuiLangCache() {
		try {
			const langState = await this.getStateAsync("WIZARD.GUI_LANG");

			if (langState && langState.val !== null && langState.val !== undefined && langState.val !== "") {
				this.guiLang = String(langState.val);
				this.log.info(`Cached SENEC language from existing state: ${this.guiLang}`);
				return;
			}

			this.guiLang = "1";
			this.log.info(
				"No GUI language state available. Using fallback language: 1 (English). " +
					"This is expected on first startup and can also happen on systems without local polling.",
			);
		} catch (error) {
			this.guiLang = "1";
			this.log.debug(`Failed to refresh GUI language cache: ${error.message}`);
		}
	}
}

/**
 * Translation keys to try for one state path, most specific first.
 *
 * The path itself is always first, so a table written against a full path keeps winning. The
 * prefix-stripped forms follow, which is what lets the connectors that store below a prefix
 * carry `_Text` states at all — see TRANSLATION_PREFIXES.
 *
 * @param {string} path - State path, with any trailing array index already removed
 * @returns {string[]} Candidate translation keys, in lookup order
 */
function translationCandidates(path) {
	const candidates = [path];
	for (const prefix of TRANSLATION_PREFIXES) {
		const stripped = path.match(prefix);
		// A prefix that matches but captures nothing usable would add an empty key that could
		// never resolve, and a duplicate would cost a second lookup for the same answer.
		if (stripped && stripped[1] && !candidates.includes(stripped[1])) {
			candidates.push(stripped[1]);
		}
	}
	return candidates;
}

/**
 * Resolve a full key against state_attr with 3-level fallback:
 * 1. Exact match (e.g. "batteryModules.0.serialNumber")
 * 2. Strip trailing numeric index (e.g. "batteryModules.0" → "batteryModules")
 * 3. Strip all numeric indices (e.g. "batteryModules.0.serialNumber" → "batteryModules.serialNumber")
 * 4. Drop one interior segment (e.g. "evse.wb-1.charging_power" → "evse.charging_power"), for
 *    trees keyed on a dynamic identifier rather than an index
 *
 * @param {string} fullKey - The full dotted key
 * @param {object} attrs - The state_attr lookup object
 * @returns {string | null} The resolved key or null
 */
function resolveStateAttrKey(fullKey, attrs) {
	if (attrs[fullKey] !== undefined) {
		return fullKey;
	}
	const strippedTrailing = fullKey.replace(/\.\d+$/, "");
	if (attrs[strippedTrailing] !== undefined) {
		return strippedTrailing;
	}
	const strippedAll = fullKey.replace(/\.\d+\./g, ".");
	if (attrs[strippedAll] !== undefined) {
		return strippedAll;
	}
	// A dynamic identifier used as a path segment, e.g. a wallbox stored under its own id in
	// "evse.<wallbox id>.charging_power". Only interior segments are dropped, and only while at
	// least two remain, so a two-part key like "battery.state" can never collapse to "state"
	// and pick up an unrelated definition.
	const parts = fullKey.split(".");
	for (let i = 1; i < parts.length - 1; i++) {
		const candidate = [...parts.slice(0, i), ...parts.slice(i + 1)].join(".");
		if (attrs[candidate] !== undefined) {
			return candidate;
		}
	}
	return null;
}

/**
 * modifies the supplied value based upon flags set for the specific key.
 * currently handles bool, date, ip objects
 *
 * @param key key to check
 * @param value value to modify
 */
const ValueTyping = (key, value) => {
	// An unavailability marker is not a reading and must reach doState unchanged. Typing it would
	// invent plausible data: a booltype turns "FORBIDDEN" into an asserted true, a multiply into
	// NaN, a datetype into "Invalid Date" and an iptype into "222.NaN.NaN.15".
	if (isDeviceSentinel(value)) {
		return value;
	}
	if (state_attr[key]?.stringtype) {
		return typeof value === "string" ? value : String(value);
	}
	// States with a physical unit or explicit numtype must always be numeric.
	// Scaling has to happen here as well: this branch returns early, so the multiply
	// handling further down is unreachable for anything carrying a unit — which is
	// every entry that defines one.
	// An empty value means the appliance delivered no payload at all. isNaN("") is false, so it used
	// to fall through to Number("") || 0 and publish a 0 that is indistinguishable from a reading.
	if (value !== "" && (state_attr[key]?.numtype || (state_attr[key]?.unit && !isNaN(value)))) {
		const num = Number(value) || 0;
		// Before either scaling return, not after. `isNaN("Infinity")` is false, so an
		// out-of-range literal reaches here as a finite-looking string and left by this branch
		// as Infinity — a non-finite value published on a state declared `number`, which the
		// later guard never sees because every scaled entry carries a unit and returns here.
		if (!Number.isFinite(num)) {
			return null;
		}
		const factor = state_attr[key]?.multiply;
		return factor ? parseFloat((num * factor).toFixed(2)) : num;
	}
	if (!isNaN(value)) {
		const num = Number(value);
		// Keep as string if conversion loses precision (e.g. large numeric IDs)
		if (typeof value === "string" && String(num) !== value) {
			return value;
		}
		value = num;
	} // otherwise iobroker will note it as string
	if (state_attr[key] === undefined) {
		return value;
	}
	const isBool = state_attr[key] !== undefined && state_attr[key].booltype ? state_attr[key].booltype : false;
	const isDate = state_attr[key] !== undefined && state_attr[key].datetype ? state_attr[key].datetype : false;
	const isIP = state_attr[key] !== undefined && state_attr[key].iptype ? state_attr[key].iptype : false;
	const multiply = state_attr[key] !== undefined && state_attr[key].multiply ? state_attr[key].multiply : 1;
	if (isBool) {
		return value === 0 ? false : true;
	} else if (isDate) {
		// If value > 1e12, it's already in milliseconds; otherwise convert from seconds
		const ms = value > 1e12 ? value : value * 1000;
		return new Date(ms).toString();
	} else if (isIP) {
		return DecToIP(value);
	} else if (multiply !== 1) {
		// Only a number can be scaled. A field with a unit but no numtype reaches here still a
		// string when the appliance sends something non-numeric, and the multiply published NaN
		// — which the dashboard then had to defend against on every read.
		// null rather than the raw value: doState derives common.type from typeof, so handing
		// back a string here flipped a `number` state to `string` and back on the next good
		// reading, which churns the object and breaks a history binding keyed on the type.
		if (!Number.isFinite(Number(value))) {
			return null;
		}
		return parseFloat((Number(value) * multiply).toFixed(2));
	}
	return value;
};

/**
 * Converts a given decimal to a properly formatted IP address.
 * We have to do that because Senec stores IPs as regular hex values and due to the fact that we
 * are using a reviver function for the JSON we have to back-convert to hex and then build the IP
 * for proper human reading.
 *
 * @param str decimal value
 */
const DecToIP = (str) => {
	let ipHex = str.toString(16);
	while (ipHex.length < 8) {
		ipHex = `0${ipHex}`;
	}
	const fourth = ipHex.substring(0, 2);
	const third = ipHex.substring(2, 4);
	const second = ipHex.substring(4, 6);
	const first = ipHex.substring(6);
	return `${parseInt(first, 16)}.${parseInt(second, 16)}.${parseInt(third, 16)}.${parseInt(fourth, 16)}`;
};

if (require.main !== module) {
	// Export the constructor in compact mode
	/**
	 * @param {Partial<ioBroker.AdapterOptions>} [options] options
	 */
	module.exports = (options) => new Senec(options);
	// Export pure functions for unit testing
	module.exports._testing = {
		// The class itself, so the wait primitive can be exercised against a controlled `this`
		// rather than a full adapter instance. delay() is the in-cycle wait for two connectors.
		Senec,
		normalizeRebuildMode,
		resolveApiTimeout,
		HexToFloat32,
		DecToIP,
		reviverNumParse,
		resolveStateAttrKey,
		translationCandidates,
	};
} else {
	// otherwise start the instance directly
	new Senec();
}

/** Bounds for api_timeout, mirroring the min/max the admin field enforces. */
const API_TIMEOUT_MIN_MS = 5000;
const API_TIMEOUT_MAX_MS = 120000;
const API_TIMEOUT_DEFAULT_MS = 30000;

/**
 * Upper bound for a buffered cloud response, in bytes.
 *
 * Far above anything the SENEC cloud or its SSO legitimately answers with, and small enough that a
 * runaway body cannot exhaust the memory of the small hosts this adapter typically runs on.
 */
const API_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/**
 * Resolve the timeout for ordinary API requests.
 *
 * An instance created before this setting existed has no value at all, so the default has to
 * survive undefined, null and empty string. Anything outside the range the admin field allows
 * is pulled back into it rather than honoured: a zero would disable the timeout entirely and
 * hang the poll cycle, and an hour-long value would do much the same.
 *
 * @param {unknown} value - Configured value, if any
 * @returns {number} Timeout in milliseconds
 */
function resolveApiTimeout(value) {
	const requested = Number(value);
	if (!isFinite(requested) || requested <= 0) {
		return API_TIMEOUT_DEFAULT_MS;
	}
	return Math.min(API_TIMEOUT_MAX_MS, Math.max(API_TIMEOUT_MIN_MS, Math.round(requested)));
}

function normalizeRebuildMode(value) {
	const mode = String(value || "").toLowerCase();

	if (mode === REBUILD_MODE.OFF || mode === REBUILD_MODE.RESUME || mode === REBUILD_MODE.FORCE_FULL) {
		return mode;
	}

	return REBUILD_MODE.OFF;
}
