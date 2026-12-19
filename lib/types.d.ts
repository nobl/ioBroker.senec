import type { AxiosInstance } from "axios";
import type { CookieJar } from "tough-cookie";
import type { AdapterClass } from "@iobroker/types/build/types";
import type AdaptiveRequestQueue from "./AdaptiveRequestQueue";

/**
 * Axios `jar` support for CommonJS type resolution.
 *
 * axios-cookiejar-support augments the ESM Axios declarations (index.d.ts), while this adapter's
 * CommonJS require("axios") resolves through the exports map to index.d.cts — a separate
 * declaration of AxiosRequestConfig that never receives that augmentation. Mirroring the `jar`
 * augmentation here restores it; without this, lib/api-client.js and lib/web-client.js fail with
 * TS2353 ("`jar` does not exist in type AxiosRequestConfig").
 *
 * Do not remove without verifying `npm run check`.
 *
 * Previously handled by a compilerOptions.paths mapping in tsconfig.json. That worked, but
 * ioBroker's repochecker treats every key in `paths` as a local path-alias prefix and therefore
 * stopped counting require("axios") as a real package usage, emitting a spurious
 * "[W5060] Package axios ... might be unused".
 */
declare module "axios" {
    interface AxiosRequestConfig<D = any> {
        jar?: CookieJar;
    }
}

/** Nameplate section of a SENEC.Connect system — the identity the state tree is keyed on. */
export interface ConnectNameplate {
    /** Identifier of the system, stable across polls */
    system_id?: string;
    /** Serial number of the appliance */
    serial_number?: string;
    /** Marketing name, e.g. "SENEC.Home P4 hybrid / 11.8" */
    model?: string;
}

/** One wallbox of a SENEC.Connect system. `id` is what the states are keyed on. */
export interface ConnectWallbox {
    id?: string;
}

/** One entry of the SENEC.Connect device-data array — one system of the account. */
export interface ConnectSystem {
    bessNameplate?: ConnectNameplate;
    /** As delivered it is an array; it is re-keyed by wallbox id before the states are written */
    evse?: ConnectWallbox[] | Record<string, unknown>;
}

/**
 * The Senec adapter instance type.
 *
 * Extends the ioBroker AdapterClass with every dynamic property that
 * the Senec class sets at runtime (constructor + onReady + module code).
 * This gives lib modules full IDE autocomplete and compile-time typo
 * detection on all property accesses.
 */
export interface SenecAdapter extends AdapterClass {
    // ── Connection flags ──────────────────────────────────────────────
    apiConnected: boolean;
    lalaConnected: boolean;
    webConnected: boolean;
    connectEnabled: boolean;
    connectConnected: boolean;
    openapiConnected: boolean;
    _localTlsMode: "user" | "cached" | "tofu" | "none";
    _localTofuFingerprint: string | null;
    _localCertFetchFailed: boolean;
    unloaded: boolean;
    connectVia: string;

    // ── Rebuild state ─────────────────────────────────────────────────
    rebuildRunning: boolean;
    rebuildStepsPerCycle: number;
    rebuildStepMaxRetries: number;
    rebuildRetryBaseDelayMs: number;
    rebuildFailures: Map<string, { attempts: number; nextTryAt: number; lastError: string }>;
    rebuildCompletedSteps: Set<string>;
    lastLoggedRebuildPendingSummary: string;
    rebuildInitializedForRun: boolean;
    rebuildForceFullRunActive: boolean;

    // ── API polling timing ────────────────────────────────────────────
    lastApiDashboardPoll: number;
    lastApiDetailsPoll: number;
    lastApiHeavyPoll: number;
    dashboardInterval: number;
    detailsInterval: number;
    heavyInterval: number;
    baseTime: number;
    timerAPI: ioBroker.Timeout | null;
    apiPollRunning: boolean;
    apiFailureCount: number;

    // ── API clients & infrastructure ──────────────────────────────────
    apiQueue: AdaptiveRequestQueue | null;
    apiAgent: import("node:https").Agent | null;
    apiClient: AxiosInstance | null;
    authClient: AxiosInstance | null;
    jar: any; // CookieJar — typed as any to avoid CJS/ESM type mismatch
    apiKnownSystems: Set<string>;
    abortController: AbortController;

    // ── API token state ───────────────────────────────────────────────
    currentToken: string | null;
    refreshToken: string | null;
    tokenExpiresAt: number;
    timerTokenRefresh: ioBroker.Timeout | null;
    tokenFailureCount: number;
    refreshPromise: Promise<void> | null;
    authBlocked: boolean;
    tokenBackoff: { baseDelayMs: number; maxDelayMs: number; maxMultiplier: number };

    // ── API wallbox state ─────────────────────────────────────────────
    apiWallboxCount: number;
    apiWallboxUuids: string[];
    apiWallboxObjects: Record<string, any>[];
    apiWallboxSystemId: string | null;

    // ── API logging dedup ─────────────────────────────────────────────
    lastLoggedRecommendedConcurrency: number | null;
    lastLoggedQueueSnapshot: string | null;
    // Fingerprint of the last logged login page; a successful login clears it, so it spans a run of
    // failed attempts rather than one attempt or the adapter lifetime.
    lastLoggedAuthPage: string | null;

    // ── Web logging dedup ────────────────────────────────────────────
    _lastLoggedWebRecommendedConcurrency: number | null;
    _lastLoggedWebQueueSnapshot: string | null;

    // ── Local (lala.cgi) state ────────────────────────────────────────
    localAgent: import("node:https").Agent | null;
    localClient: AxiosInstance | null;
    socketCount: number | undefined;
    socketControlsCreated: boolean;
    wallboxCount: number | undefined;
    wallboxControlsCreated: boolean;
    highPrioObjects: Map<string, Set<string>>;
    lowPrioForm: string;
    highPrioForm: string;
    knownObjects: Map<string, object>;
    /** Sections to poll on this device: the shipped baseline plus anything discovery added. Unset until discovery has run. */
    knownSections?: Set<string>;

    // ── External energy sources ───────────────────────────────────────
    /** Foreign state id → every consumer of it. A state may legitimately feed several. */
    _externalSourceMap: Record<string, Array<{ kind: "simple" | "soc" | "formula"; [key: string]: any }>>;
    _externalFormulas: Array<Record<string, any>>;

    // ── Web (mein-senec.de) state ─────────────────────────────────────
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    webJar: any;
    webAuthenticated: boolean;
    webMasterPlantNumber: number | null;
    /** Control-unit number of the master plant, so another connector can tell which appliance it is */
    webMasterPlantSerial: string | null;
    /** How many borrowers hold the shared mein-senec.de session; the last one out drops it */
    webSessionHolders: number;
    /** In-flight sign-in, so concurrent borrowers collapse onto one login instead of racing jars */
    webSessionLogin: Promise<boolean> | null;
    webSecondaryPlants: Map<string, { anlageNummer: number; produktName: string }>;
    webAbilities: Record<string, boolean>;
    webStatusIntervalMs: number;
    webMediumIntervalMs: number;
    webSlowIntervalMs: number;
    webQueue: AdaptiveRequestQueue | null;
    _webLastEmergencyPowerPoll: number | undefined;
    _webLastAccuStatePoll: number | undefined;
    _webLastPeakShavingPoll: number | undefined;
    _webLastSgReadyStatePoll: number | undefined;
    _webLastSgReadyConfPoll: number | undefined;
    _webLastSocketsPoll: number | undefined;
    _webLastMeasurementsMediumPoll: number | undefined;
    _webLastMeasurementsSlowPoll: number | undefined;
    webSocketData: object[] | null;
    webSocketControlsCreated: boolean;
    /** Day tag the sampled SOC values belong to; undefined until read from state */
    _webSocDay: string | null | undefined;
    /** Running mean of the current hour's SOC samples */
    _webSocBucket: { day: string; hour: number; sum: number; count: number } | null | undefined;
    /** The portal's running daily mean SOC (acculevel.today), kept for the rollover */
    _webSocDayMean: number | null | undefined;
    /** The running day's 24 hourly SOC means, cached to keep the status poll free of state reads */
    _webSocHours: Array<number | null> | undefined;

    // ── SENEC.Connect state ───────────────────────────────────────────
    connectClient: AxiosInstance | null;
    /** System key → channel name, so the poll does not read the object of every system */
    connectSystemNames: Map<string, string>;
    /** System keys of the last reconciled poll; null until one succeeded this session */
    connectKnownKeys: Set<string> | null;
    /** Every identifier a system answers to → its path segment, so a partial response still resolves */
    connectIdentityAliases: Map<string, string>;
    /** Conditions already warned about, so a persistent one logs on entry instead of every poll */
    loggedConditions: Set<string>;

    // ── Local OpenAPI (port 4424) state ───────────────────────────────
    openapiClient: AxiosInstance | null;
    openapiHttpsAgent: import("node:https").Agent | null;
    /** SHA-256 of the certificate this listener presented, pinned on first contact */
    openapiFingerprint: string | null;
    /**
     * The appliance this connector is allowed to talk to, as the bare digits of its device id.
     * Taken from FACTORY.DEVICE_ID when the local connector has run, otherwise from the
     * nameplate. Set once; a certificate naming a different appliance stops the connector.
     */
    openapiExpectedDeviceId: string | null;
    /** True once the certificate named an appliance other than the configured one */
    openapiIdentityMismatch: boolean;
    /** Bounded count of automatic-approval attempts this session, so a hopeless case stops retrying */
    openapiApproveAttempts: number;
    /** The one pending poll timer, cleared before a new one is set so no second chain can start */
    openapiPollTimer: any;
    /** True while a registration or withdrawal is in flight, so a second press cannot overlap it */
    openapiBusy: boolean;
    /**
     * True while any local-OpenAPI cycle is running — a poll or a registration sequence.
     * One flag for both, because both lead into the portal approval and must not overlap there.
     */
    openapiCycleRunning: boolean;
    /** Consecutive transport failures, so the retry interval grows during a long outage */
    openapiTransportFailures: number;
    /**
     * True once the wallbox states have been swept since `evse` left the include list.
     * The sweep walks every object the instance owns, so it must not run once per poll.
     */
    openapiEvseCleared: boolean;
    /** Slot keys of the last swept /v1/evse read; null until one has been read at all */
    openapiEvseSlots: string | null;
    /** Slot signature seen once, awaiting a second agreeing cycle before anything is deleted */
    openapiEvsePending: string | null;

    // ── GUI / misc ────────────────────────────────────────────────────
    guiLang: string;

    // ── Shared adapter methods (defined in main.js class body) ────────
    evalPoll(obj: Record<string, any> | Record<number, any>, pfx: string, keyPrefix?: string): Promise<void>;
    doState(name: string, value: any, description: string, unit: string, write: boolean, read?: boolean): Promise<void>;
    logError(e: Error | string, prefix?: string): void;
    /** True when senecip names a host: it ships empty, and legacy instances may hold "0.0.0.0" */
    localHostConfigured(): boolean;
    updateLastPoll(stateId: string, description: string): Promise<void>;
    updateConnectionStatus(): Promise<void>;
    initTlsStates(): Promise<void>;
    negotiateLocalTls(): Promise<void>;
    attemptCertDownload(): Promise<void>;
    tlsProbe(agent: import("node:https").Agent): Promise<{ valid: boolean; fingerprint: string }>;
    swapLocalAgent(newAgent: import("node:https").Agent): void;
    verifyTofuFingerprint(fingerprint: string): Promise<void>;
    delay(ms: number): Promise<void>;
    createSocketControlsForIndex(idx: number): Promise<void>;
    cleanupControlChannels(pattern: string, label: string): Promise<void>;
    buildUserAgent(): string;
    applyDefaultHeaders(client: AxiosInstance, userAgent: string): void;
    checkConfig(): void;
    refreshGuiLangCache(): Promise<void>;
    doDecode(name: string, value: string | number): Promise<void>;

    // ── Stub methods (delegated to lib modules, still on adapter during Phase 1) ──
    apiGet(url: string, config?: object): Promise<any>;
    apiPost(url: string, data?: object, config?: object): Promise<any>;
    apiPatch(url: string, data?: object, config?: object): Promise<any>;
    insertIntoAllTimeValueStore(sums: Record<string, number>, anlagenId: string | number, year: number): Promise<void>;
    readAllTimeValueStore(valueStore: string): Promise<Record<string, number> | object>;
    updateAllTimeHistory(anlagenId: string | number): Promise<void>;
    doMeasurementsYear(anlagenId: string | number, year: number, months: boolean, wallbox?: { uuid: string; index: number }): Promise<{ status: string }>;
    doMeasurementsMonth(anlagenId: string | number, date: Date, period: string, wallbox?: { uuid: string; index: number }): Promise<{ status: string }>;
    doMeasurementsDay(anlagenId: string | number, date: Date, period: string, wallbox?: { uuid: string; index: number }): Promise<{ status: string }>;
    doSumMeasurements(data: object, anlagenId: string | number, pfx: string, period: string): Promise<void>;
    summarizeMeasurementResults(results: Array<{ label: string; status: string }>): { success: number; no_data: number; skipped_existing: number; total: number };
    formatMeasurementSummary(summary: { success: number; no_data: number; skipped_existing: number; total: number }): string;
    classifyMeasurementSummary(summary: { success: number; no_data: number; skipped_existing: number; total: number }): string;
    formatMeasurementClassification(classification: string): string;
    doRebuild(anlagenId: string): Promise<void>;
    initializeForcedRebuildIfNeeded(): Promise<void>;
    getRebuildStartYear(): number;
    isRebuildEnabled(): boolean;
    isForceFullRebuildRequested(): boolean;
    getAllRebuildStepsForSystem(anlagenId: string): Array<{ year: number; monthly: boolean; wallbox?: { uuid: string; index: number } }>;
    getTotalRebuildStepsPerSystem(): number;
    clampEndDateToNow(endDate: Date): Date;
    buildMeasurementUrlAndPrefix(anlagenId: string | number, resolution: string, start: string, end: string, tier: string, wallbox?: { uuid: string; index: number }): { url: string; pfx: string };
    isControlSyncProtected(controlId: string): boolean;
    localSendControl(stateId: string, payload: string, description: string, sentValue: boolean | number | string): Promise<boolean>;
    webLogin(deps?: object): Promise<boolean>;
    connectPoll(): Promise<void>;
    localPoll(isHighPrio: boolean, retry: number): Promise<void>;
    apiPoll(): Promise<void>;
    webInit(): Promise<void>;
}

/**
 * The body Keycloak returns on a rejected token request.
 */
export interface SsoErrorBody {
    error?: string;
    error_description?: string;
    errorDescription?: string;
}

/**
 * The part of an axios error that describeAuthFailure reads. Kept as a local shape rather than
 * the axios error type: the same describer is used on errors that never came from axios.
 */
export interface AuthFailure {
    message?: string;
    response?: { status?: number; data?: string | SsoErrorBody };
}
