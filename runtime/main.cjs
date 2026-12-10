const { app, BrowserWindow, ipcMain, shell, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const { createLan } = require('./lan.cjs');
const { initCrashLog, watchWindow } = require('./crashlog.cjs');

// ── Config ────────────────────────────────────────────────────────────────────
// dev:      full config passed by the CLI via env (absolute paths)
// packaged: read from the staged app's package.json "steamElectronBuild" block

const cfg = process.env.STEAM_ELECTRON_BUILD_CONFIG
    ? JSON.parse(process.env.STEAM_ELECTRON_BUILD_CONFIG)
    : require(path.join(app.getAppPath(), 'package.json')).steamElectronBuild;

// Opt-in LAN PeerServer + UDP discovery. Default off so games that never
// call it never open ports or load `peer`.
const lanEnabled = cfg.lan === true;

// Opt-in frame-mirrored Steam overlay (steamworks-ffi-node addElectronSteamOverlay).
// Default stays off — use STEAM_ELECTRON_NATIVE_OVERLAY=1 or `dev --overlay`.
// This is a probe path (see example/): Chromium cannot host Steam's injector, so
// ffi-node opens a second borderless Metal/GL mirror window. Enable it on every
// OS so you can see whether the current stack works on this machine.
const nativeOverlayEnabled = process.env.STEAM_ELECTRON_NATIVE_OVERLAY === '1'
    || cfg.nativeOverlay === true;
if (nativeOverlayEnabled) process.env.STEAM_ELECTRON_NATIVE_OVERLAY = '1';
else delete process.env.STEAM_ELECTRON_NATIVE_OVERLAY;

/** Probe status for the example HUD — requested vs actually attached. */
const nativeOverlayStatus = {
    requested: nativeOverlayEnabled,
    attached: false,
    available: null,
    platform: process.platform,
    error: null,
};

const indexHtml = process.env.STEAM_ELECTRON_BUILD_CONFIG
    ? path.join(cfg.distDir, 'index.html')
    : path.join(app.getAppPath(), 'dist', 'index.html');

app.setName(cfg.productName);
// Deterministic save location (same in dev and packaged builds)
app.setPath('userData', path.join(app.getPath('appData'), cfg.appId));
// the log (userData/logs/) and crash reports — first, so everything after is in it
initCrashLog(cfg);

// ── Resolve Steamworks SDK redistributables ───────────────────────────────────
// steamworks-ffi-node cannot legally ship libsteam_api; we stage Valve's
// redistributable_bin under steamworks_sdk/ (package root in dev, next to
// resources in packaged builds).

function resolveSteamSdkPath() {
    const candidates = [];
    if (cfg.steamSdkPath) candidates.push(cfg.steamSdkPath);
    if (app.isPackaged) {
        candidates.push(path.join(process.resourcesPath, 'steamworks_sdk'));
        candidates.push(path.join(process.resourcesPath, 'app.asar.unpacked', 'steamworks_sdk'));
    } else {
        if (cfg.packageRoot) candidates.push(path.join(cfg.packageRoot, 'steamworks_sdk'));
        candidates.push(path.join(__dirname, '..', 'steamworks_sdk'));
        candidates.push(path.join(process.cwd(), 'steamworks_sdk'));
    }
    for (const p of candidates) {
        if (p && fs.existsSync(path.join(p, 'redistributable_bin'))) return p;
    }
    return null;
}

// ── Linux: fix library search path before any native modules load ─────────────
if (process.platform === 'linux') {
    const dirs = [];
    const sdk = resolveSteamSdkPath();
    if (sdk) dirs.push(path.join(sdk, 'redistributable_bin', 'linux64'));
    if (app.isPackaged) {
        dirs.push(path.join(process.resourcesPath, 'app.asar.unpacked',
            'node_modules', 'steamworks-ffi-node', 'prebuilds', 'linux-x64'));
    }
    dirs.push(path.dirname(process.execPath));
    if (process.env.LD_LIBRARY_PATH) dirs.push(process.env.LD_LIBRARY_PATH);
    process.env.LD_LIBRARY_PATH = dirs.join(':');

    // Required for Steam Linux runtime: sandbox and zygote process model fail there.
    app.commandLine.appendSwitch('no-sandbox');
    app.commandLine.appendSwitch('disable-gpu-sandbox');
    app.commandLine.appendSwitch('in-process-gpu');
    app.commandLine.appendSwitch('disable-dev-shm-usage');
    app.commandLine.appendSwitch('no-zygote');
}

// ── Launch options ────────────────────────────────────────────────────────────
// Chromium switches only work before the app is ready, so a game setting that
// needs one is written by the game (storage.save(…, 'launch.json')) and applies
// from the next start. Machine-specific like window-state.json, never a .sav.
//   { "vsync": false }   uncapped frame rate (no VSync, no refresh-rate limit)
//                        Windows/Linux only: on macOS (Electron 43 / Chrome 150) these
//                        switches crash the GPU process at start (exit_code=11) and
//                        leave a blank white window, so they are ignored there.
//
// Safety net for VSync off, since a crash there would otherwise leave a game the
// player can't fix (launch.json is out of reach for most):
//   1. the GPU process dies within LAUNCH_CHECK_MS of the start → launch.json gets
//      vsync:true for the next start (a GPU crash leaves the main process alive —
//      Windows, macOS; no automatic restart);
//   2. the whole app dies (Linux runs in-process-gpu, so a GPU crash takes the main
//      process with it) → launch-check.json, written before the start, is still
//      there next time: vsync:true before any switch.
// No loop: both turn VSync back on, and with VSync on neither of them is armed.
const LAUNCH_FILE = 'launch.json';
const LAUNCH_CHECK_FILE = 'launch-check.json';
const LAUNCH_CHECK_MS = 10_000;
const launchPath = (file) => path.join(app.getPath('userData'), file);
let vsyncOffArmed = false; // this start runs with VSync off and is still being checked

function readLaunch() {
    try { return JSON.parse(fs.readFileSync(launchPath(LAUNCH_FILE), 'utf8')) || {}; }
    catch { return {}; } // absent or corrupt: defaults
}

/** VSync back on (other launch options kept) and the check marker gone */
function resetVsync(why) {
    try {
        fs.mkdirSync(app.getPath('userData'), { recursive: true });
        fs.writeFileSync(launchPath(LAUNCH_FILE), JSON.stringify({ ...readLaunch(), vsync: true }), 'utf8');
    } catch (e) { console.warn('[launch] could not reset VSync:', e.message); }
    try { fs.rmSync(launchPath(LAUNCH_CHECK_FILE), { force: true }); } catch { /* gone */ }
    console.log(`[launch] VSync off ${why} — turned back on`);
}

{
    let launch = readLaunch();
    if (launch.vsync === false && fs.existsSync(launchPath(LAUNCH_CHECK_FILE))) {
        // the last VSync-off start never passed its check: it died (layer 2)
        resetVsync('did not survive the last start');
        launch = readLaunch();
    }
    if (launch.vsync === false && process.platform === 'darwin') {
        console.log('[launch] VSync off ignored on macOS (crashes the GPU process)');
    } else if (launch.vsync === false) {
        try {
            fs.mkdirSync(app.getPath('userData'), { recursive: true });
            fs.writeFileSync(launchPath(LAUNCH_CHECK_FILE), JSON.stringify({ started: Date.now() }), 'utf8');
        } catch { /* no marker: layer 1 still guards */ }
        vsyncOffArmed = true;
        app.commandLine.appendSwitch('disable-frame-rate-limit');
        app.commandLine.appendSwitch('disable-gpu-vsync');
        console.log('[launch] VSync off: frame rate uncapped');
    }
}

// layer 1: a GPU crash while the VSync-off start is still being checked
app.on('child-process-gone', (_e, details) => {
    if (!vsyncOffArmed || details.type !== 'GPU') return;
    vsyncOffArmed = false;
    // no restart: this session keeps its switches, the next start is back to VSync on
    resetVsync(`crashed the GPU process (${details.reason}, exit ${details.exitCode})`);
});

/** the page has loaded: once it stays up for LAUNCH_CHECK_MS, VSync off passed its check */
function passLaunchCheckSoon() {
    if (!vsyncOffArmed) return;
    setTimeout(() => {
        if (!vsyncOffArmed) return;
        vsyncOffArmed = false;
        try { fs.rmSync(launchPath(LAUNCH_CHECK_FILE), { force: true }); } catch { /* gone */ }
        console.log('[launch] VSync off: start check passed');
    }, LAUNCH_CHECK_MS);
}

// ── Steam ─────────────────────────────────────────────────────────────────────

let SteamworksSDK = null; // module
let steam = null;         // SteamworksSDK instance after init

function initSteam() {
    try {
        SteamworksSDK = require(cfg.steamFfiPath ?? 'steamworks-ffi-node');
    } catch (e) {
        console.warn('[Steam] Load failed:', e.message);
        return;
    }

    const sdkPath = resolveSteamSdkPath();
    if (!sdkPath) {
        console.warn('[Steam] steamworks_sdk/redistributable_bin not found — Steam disabled');
        return;
    }

    try {
        const SteamClass = SteamworksSDK.SteamworksSDK || SteamworksSDK.default || SteamworksSDK;
        steam = SteamClass.getInstance();

        if (typeof steam.setSdkPath === 'function') {
            steam.setSdkPath(sdkPath);
        }

        // Steam sets SteamAppId to whichever app it launched us as, which is a
        // different id for a playtest or demo than the one baked into the build.
        // Trusting the environment lets one binary serve all of them; the config
        // value is the fallback for running outside the Steam client.
        const launchedAs = Number(process.env.SteamAppId || process.env.SteamGameId);
        const ok = steam.init({ appId: launchedAs || Number(cfg.steamAppId) || 480 });
        if (!ok) {
            console.warn('[Steam] Init returned false');
            steam = null;
            return;
        }
        const status = steam.getStatus?.() ?? {};
        console.log('[Steam] Initialized:', steam.friends?.getPersonaName?.() ?? status.steamId ?? 'ok');
        initNetworking();
        startSteamPumps();
        emitConnectLobbyFromArgv();
        listenForLobbyJoinRequests();
    } catch (e) {
        console.warn('[Steam] Init failed:', e.message);
        steam = null;
    }
}

// ── Networking (lobbies + Networking Sockets) ─────────────────────────────────

let currentLobbyId = null; // string steam id
let listenSocket = null;
let pollGroup = null;
/** @type {Map<string, number>} steamId64 -> connection handle */
const connBySteamId = new Map();
/** @type {Map<number, string>} connection handle -> steamId64 */
const steamIdByConn = new Map();
/** @type {Map<string, object[]>} queued payloads until Connected */
const pendingBySteamId = new Map();
/** @type {Set<string>} last known lobby members for join/leave diffs */
let lastLobbyMembers = new Set();
let steamPumpTimer = null;

function steamEnums() {
    try {
        return require(cfg.steamFfiPath ?? 'steamworks-ffi-node');
    } catch {
        return {};
    }
}

const LOBBY_TYPE = { private: 0, public: 2 }; // ELobbyType Private=0 Public=2
const CONN_CONNECTED = 3;
const CONN_CLOSED_BY_PEER = 5;
const CONN_PROBLEM = 6;
const ERESULT_OK = 1;
/** Steamworks: invalid HSteamNetConnection / listen socket / poll group handle */
const HCONN_INVALID = 0;

function initNetworking() {
    if (!steam?.networkingSockets) return;

    try {
        pollGroup = steam.networkingSockets.createPollGroup();
    } catch (e) {
        console.warn('[Steam] createPollGroup failed:', e.message);
    }

    steam.networkingSockets.onConnectionRequest((request) => {
        try {
            const result = steam.networkingSockets.acceptConnection(request.connection);
            if (result !== ERESULT_OK) {
                console.warn('[Steam] acceptConnection failed:', result);
                return;
            }
            rememberConnection(request.connection, normalizeSteamId(request.identityRemote));
        } catch (e) {
            console.warn('[Steam] Connection request handler failed:', e.message);
        }
    });

    steam.networkingSockets.onConnectionStateChange((change) => {
        const steamId = normalizeSteamId(change.identityRemote)
            || steamIdByConn.get(change.connection)
            || null;
        if (change.newState === CONN_CONNECTED) {
            if (steamId) {
                rememberConnection(change.connection, steamId);
                flushPending(steamId);
            }
        } else if (
            change.newState === CONN_CLOSED_BY_PEER
            || change.newState === CONN_PROBLEM
        ) {
            forgetConnection(change.connection);
            // Tell the renderer, not just ourselves. Without this the only
            // evidence a peer is gone is that packets stop arriving, so a game
            // has to wait out its own keepalive timeout before reacting to a
            // quit Steam already told us about. A hard kill (power loss,
            // SIGKILL) still produces no callback at all, so this shortens the
            // common cases rather than replacing anyone's timeout.
            if (steamId) {
                safeSend('steam:p2pClosed', {
                    steamId64: steamId,
                    graceful: change.newState === CONN_CLOSED_BY_PEER,
                });
            }
        }
    });
}

function normalizeSteamId(identity) {
    if (identity == null) return null;
    const s = String(identity);
    const m = s.match(/(\d{17,})/);
    return m ? m[1] : (s && s !== '0' ? s : null);
}

function rememberConnection(connection, steamId64) {
    if (!connection || connection === HCONN_INVALID || !steamId64) return;
    connBySteamId.set(steamId64, connection);
    steamIdByConn.set(connection, steamId64);
    if (pollGroup != null) {
        try { steam.networkingSockets.setConnectionPollGroup(connection, pollGroup); } catch { /* ignore */ }
    }
}

function forgetConnection(connection) {
    const steamId = steamIdByConn.get(connection);
    steamIdByConn.delete(connection);
    if (steamId && connBySteamId.get(steamId) === connection) connBySteamId.delete(steamId);
}

function ensureListenSocket() {
    if (!steam?.networkingSockets || listenSocket != null) return;
    try {
        const sock = steam.networkingSockets.createListenSocketP2P(0);
        if (!sock || sock === HCONN_INVALID) {
            console.warn('[Steam] createListenSocketP2P failed');
            return;
        }
        listenSocket = sock;
    } catch (e) {
        console.warn('[Steam] listen socket error:', e.message);
    }
}

function ensureConnection(steamId64) {
    if (!steam?.networkingSockets || !steamId64) return null;
    const existing = connBySteamId.get(steamId64);
    if (existing != null && existing !== HCONN_INVALID
        && steam.networkingSockets.isConnectionActive?.(existing) !== false) {
        return existing;
    }
    try {
        const conn = steam.networkingSockets.connectP2P(steamId64, 0);
        if (!conn || conn === HCONN_INVALID) return null;
        rememberConnection(conn, steamId64);
        return conn;
    } catch (e) {
        console.warn('[Steam] connectP2P failed:', e.message);
        return null;
    }
}

function flushPending(steamId64) {
    const q = pendingBySteamId.get(steamId64);
    if (!q?.length) return;
    pendingBySteamId.delete(steamId64);
    for (const payload of q) sendOnConnection(steamId64, payload);
}

function sendOnConnection(steamId64, payload) {
    const conn = connBySteamId.get(steamId64);
    if (conn == null) return false;
    const info = steam.networkingSockets.getConnectionInfo?.(conn);
    const connected = !info || info.state === CONN_CONNECTED;
    if (!connected) {
        const q = pendingBySteamId.get(steamId64) ?? [];
        q.push(payload);
        pendingBySteamId.set(steamId64, q);
        return true; // accepted into queue
    }
    try {
        const result = steam.networkingSockets.sendReliable(conn, Buffer.from(JSON.stringify(payload), 'utf8'));
        return !!(result && result.success);
    } catch (e) {
        console.warn('[Steam] sendReliable failed:', e.message);
        return false;
    }
}

function closeNetworking() {
    pendingBySteamId.clear();
    connBySteamId.clear();
    steamIdByConn.clear();
    if (steam?.networkingSockets) {
        try { steam.networkingSockets.closeAll(); } catch { /* ignore */ }
    }
    listenSocket = null;
    // poll group is destroyed by closeAll; recreate on next lobby
    pollGroup = null;
    try {
        if (steam?.networkingSockets) pollGroup = steam.networkingSockets.createPollGroup();
    } catch { /* ignore */ }
}

function describeLobby(lobbyId) {
    const mm = steam.matchmaking;
    const limit = mm.getLobbyMemberLimit(lobbyId);
    return {
        id: String(lobbyId),
        memberCount: Number(mm.getNumLobbyMembers(lobbyId)),
        memberLimit: limit === 0 || limit == null ? null : Number(limit),
        owner: String(mm.getLobbyOwner(lobbyId)),
        data: mm.getAllLobbyData(lobbyId) ?? {},
    };
}

function afterLobbyReady(lobbyId) {
    currentLobbyId = String(lobbyId);
    lastLobbyMembers = new Set(steam.matchmaking.getLobbyMembers(lobbyId).map(String));
    ensureListenSocket();
    const owner = String(steam.matchmaking.getLobbyOwner(lobbyId));
    const self = String(steam.getStatus?.().steamId ?? '');
    if (owner && self && owner !== self) ensureConnection(owner);
}

/** lobby id from `+connect_lobby`, held until the renderer collects it */
let pendingConnectLobby = null;

function emitConnectLobbyFromArgv() {
    // Steam launches with `+connect_lobby <id>` when the user accepts a
    // Join Game invite that starts the app (an already-running instance gets
    // GameLobbyJoinRequested instead — see listenForLobbyJoinRequests).
    const args = process.argv;
    for (let i = 0; i < args.length; i++) {
        let lobbySteamId = null;
        if (args[i] === '+connect_lobby' && args[i + 1]) lobbySteamId = String(args[i + 1]);
        else {
            const m = String(args[i]).match(/^\+connect_lobby[=:]?(\d+)/);
            if (m) lobbySteamId = m[1];
        }
        if (!lobbySteamId) continue;
        // Held, not just fired: the renderer subscribes only after its own
        // startup (asset loading included), which can easily outlast any fixed
        // delay — an invite dropped there leaves the friend sitting in the menu
        // wondering why accepting did nothing. It still gets pushed for a
        // renderer that is already listening; whoever gets there first wins,
        // and takePendingLobby clears it so a join can never run twice.
        pendingConnectLobby = lobbySteamId;
        setTimeout(() => safeSend('steam:lobbyJoinRequested', { lobbySteamId }), 500);
        return;
    }
}

/**
 * An invite accepted while the game is already running: Steam fires
 * GameLobbyJoinRequested_t instead of relaunching with +connect_lobby. Routed
 * through the same channel as the launch case, so the renderer handles both
 * alike (held for takePendingLobby too, in case it is not listening yet).
 */
function listenForLobbyJoinRequests() {
    if (typeof steam?.matchmaking?.onGameLobbyJoinRequested !== 'function') return;
    try {
        steam.matchmaking.onGameLobbyJoinRequested((event) => {
            const lobbySteamId = String(event?.lobbyId ?? event?.lobbySteamId ?? '');
            if (!lobbySteamId || lobbySteamId === '0') return;
            pendingConnectLobby = lobbySteamId;
            safeSend('steam:lobbyJoinRequested', { lobbySteamId });
        });
    } catch (e) {
        console.warn('[Steam] onGameLobbyJoinRequested failed:', e.message);
    }
}

function startSteamPumps() {
    if (steamPumpTimer) return;
    steamPumpTimer = setInterval(() => {
        if (!steam) return;
        try { steam.runCallbacks(); } catch { /* ignore */ }
        pollSteamInput();
        try { steam.networkingSockets?.runCallbacks?.(); } catch { /* ignore */ }

        // Lobby member join/leave (ffi-node has no LobbyChatUpdate push callback)
        if (currentLobbyId) {
            try {
                const members = steam.matchmaking.getLobbyMembers(currentLobbyId).map(String);
                const now = new Set(members);
                for (const id of now) {
                    if (!lastLobbyMembers.has(id)) {
                        safeSend('steam:lobbyChatUpdate', {
                            lobby: currentLobbyId,
                            userChanged: id,
                            memberStateChange: 1, // Entered
                        });
                        // Non-owners: ensure a socket to the lobby owner.
                        const owner = String(steam.matchmaking.getLobbyOwner(currentLobbyId));
                        const self = String(steam.getStatus?.().steamId ?? '');
                        if (owner && self && owner !== self) ensureConnection(owner);
                    }
                }
                for (const id of lastLobbyMembers) {
                    if (!now.has(id)) {
                        safeSend('steam:lobbyChatUpdate', {
                            lobby: currentLobbyId,
                            userChanged: id,
                            memberStateChange: 2, // Left
                        });
                    }
                }
                lastLobbyMembers = now;
            } catch { /* ignore */ }
        }

        // Drain Networking Sockets messages
        try {
            const ns = steam.networkingSockets;
            if (!ns) return;
            const messages = pollGroup != null
                ? ns.receiveMessagesOnPollGroup(pollGroup, 32)
                : ns.getActiveConnections().flatMap((c) => ns.receiveMessages(c, 16));
            for (const msg of messages) {
                const steamId64 = steamIdByConn.get(msg.connection)
                    || normalizeSteamId(msg.identityPeer)
                    || null;
                if (!steamId64) continue;
                let data;
                try {
                    data = JSON.parse(Buffer.from(msg.data).toString('utf8'));
                } catch {
                    continue;
                }
                safeSend('steam:p2pData', { steamId64, data });
            }
        } catch { /* ignore */ }
    }, 16);
}

// ── Storage ───────────────────────────────────────────────────────────────────

// Callers may name their own file (settings, replays, …) so a Steam Auto-Cloud
// rule can match some and skip others. basename() keeps a crafted name from
// escaping the app-data dir.
function getSavePath(file) {
    const dataDir = app.getPath('userData');
    fs.mkdirSync(dataDir, { recursive: true });
    const name = typeof file === 'string' && file.trim() ? path.basename(file.trim()) : 'save.json';
    return path.join(dataDir, name);
}

// ── Window state ──────────────────────────────────────────────────────────────
// Remembered across launches in the app-data dir. Deliberately NOT a .sav:
// geometry is machine-specific, and a desktop's 2560x1440 bounds arriving on a
// 1280x800 Steam Deck via Steam Cloud would put the window off the screen.

const WINDOW_STATE_FILE = 'window-state.json';
const DEFAULT_BOUNDS = { width: 1280, height: 720 };

function readWindowState() {
    try {
        const raw = fs.readFileSync(path.join(app.getPath('userData'), WINDOW_STATE_FILE), 'utf8');
        const s = JSON.parse(raw);
        return s && typeof s === 'object' ? s : {};
    } catch {
        return {};   // absent or corrupt: first launch behaviour
    }
}

function writeWindowState(state) {
    try {
        fs.writeFileSync(
            path.join(app.getPath('userData'), WINDOW_STATE_FILE),
            JSON.stringify(state),
            'utf8',
        );
    } catch { /* read-only home, quota — never worth failing a quit over */ }
}

/**
 * Saved bounds are only usable if they still fit a display that exists now.
 * Guards against unplugged monitors, resolution changes and moving an install
 * (or a synced file) onto a smaller screen such as the Deck.
 */
function usableBounds(saved) {
    if (!saved || typeof saved.width !== 'number' || typeof saved.height !== 'number') return null;
    if (saved.width < 640 || saved.height < 480) return null;
    if (typeof saved.x !== 'number' || typeof saved.y !== 'number') {
        return { width: saved.width, height: saved.height };
    }
    const area = screen.getDisplayMatching(saved).workArea;
    const visible = saved.x < area.x + area.width && saved.x + saved.width > area.x
        && saved.y < area.y + area.height && saved.y + saved.height > area.y;
    if (!visible) return null;
    return {
        x: saved.x,
        y: saved.y,
        width: Math.min(saved.width, area.width),
        height: Math.min(saved.height, area.height),
    };
}

// ── High-DPI UI scaling ───────────────────────────────────────────────────────
// On a 4K display with OS scaling at 100% (common on Windows), HTML UI renders
// at tiny physical sizes while the 3D canvas is unaffected. Scale the page to a
// 1280x800 reference, never below 1 — the same policy DICEPTION uses.
//
// Chromium's zoom applies beneath the coordinate system, so layout, pointer
// coordinates, getBoundingClientRect and devicePixelRatio stay consistent with
// each other. A CSS transform on <body> achieves the same look but desyncs
// element rects from canvas pixels, which silently breaks pointer-to-world math
// in games that subtract rect origins without dividing by the scale.
//
// Trade-off: the canvas now sizes to the zoomed (smaller) CSS viewport, so the
// 3D backing store is cssSize x devicePixelRatio. Games capping DPR below the
// zoom factor render below native resolution — sharper UI, slightly softer 3D.

const UI_SCALE_REF = { width: 1280, height: 800 };

/** Player-chosen multiplier on top of the automatic factor (1 = untouched). */
let uiScaleUser = 1;

function applyUiZoom() {
    if (cfg.uiScale === false) return;   // opt out: game handles its own scaling
    if (!mainWin || mainWin.isDestroyed()) return;
    const { width, height } = mainWin.getContentBounds();
    if (!width || !height) return;
    const auto = Math.max(1, Math.min(width / UI_SCALE_REF.width, height / UI_SCALE_REF.height));
    const scale = auto * uiScaleUser;
    const rounded = Math.round(scale * 100) / 100;
    try {
        if (mainWin.webContents.getZoomFactor() !== rounded) {
            mainWin.webContents.setZoomFactor(rounded);
            // Zoom changes the CSS viewport without a window 'resize' on some
            // platforms (esp. entering macOS fullscreen) — tell the game to
            // remeasure so canvases/filters don't keep a stale size.
            safeSend('win:resized');
        }
    } catch { /* window torn down mid-resize */ }
}

// ── Window ────────────────────────────────────────────────────────────────────

let mainWin = null;
/** the game asked to be told before the window closes (see win:before-quit) */
let quitHookWanted = false;
let quitting = false;
let quitTimer = null;
/** upper bound on how long a goodbye may take before we close anyway */
const QUIT_GRACE_MS = 1500;

function finishQuit() {
    if (quitTimer) clearTimeout(quitTimer);
    quitTimer = null;
    mainWin?.destroy();   // destroy, not close: the close handler already ran
}

function safeSend(channel, data) {
    if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, data);
}

function createWindow() {
    const iconPath = app.isPackaged
        ? path.join(process.resourcesPath, 'icon.png')
        : cfg.iconPath;
    const saved = readWindowState();
    const bounds = usableBounds(saved.bounds) ?? DEFAULT_BOUNDS;
    // First launch follows the game's config (default fullscreen — what players
    // expect from Steam, and the only sensible mode on the Deck); after that the
    // player's own last choice wins.
    // Native overlay opens a second mirrored window — fullscreen on macOS stacks
    // both views; force windowed when that path is opted in.
    const startFullscreen = nativeOverlayEnabled
        ? false
        : (typeof saved.fullscreen === 'boolean'
            ? saved.fullscreen
            : cfg.fullscreen !== false);

    mainWin = new BrowserWindow({
        ...bounds,
        center: bounds.x === undefined,
        // Only ever pass this when true: Electron documents that explicitly
        // passing false hides or disables the fullscreen button on macOS, which
        // also makes setFullScreen() a silent no-op for the window's lifetime.
        ...(startFullscreen ? { fullscreen: true } : {}),
        fullscreenable: true,
        frame: true,
        resizable: true,
        minimizable: true,
        maximizable: true,
        closable: true,
        title: cfg.productName || 'Game',
        icon: iconPath && fs.existsSync(iconPath) ? iconPath : undefined,
        webPreferences: {
            preload: path.join(__dirname, 'preload.cjs'),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    // Keep the native title bar / traffic lights; only drop the app menu bar.
    mainWin.removeMenu();
    mainWin.setMenuBarVisibility(false);

    watchWindow(mainWin);
    mainWin.loadFile(indexHtml);
    // Zoom must be re-applied per load: it is a property of the loaded frame.
    mainWin.webContents.on('did-finish-load', () => {
        applyUiZoom();
        maybeAttachNativeOverlay();
        passLaunchCheckSoon();
    });

    // Remember geometry only while windowed — capturing bounds in fullscreen or
    // maximized would save the screen size and lose the restore size.
    let saveTimer = null;
    // Tracks the live windowed rect. Must not fall back to the file's value:
    // going fullscreen after moving the window would then rewrite the position
    // with the one from launch, and the next launch would open fullscreen on
    // whichever monitor the window started on rather than the one it ended on.
    let windowedBounds = usableBounds(saved.bounds) ?? null;
    const rememberWindowState = () => {
        if (!mainWin || mainWin.isDestroyed()) return;
        const state = { fullscreen: mainWin.isFullScreen() };
        if (!state.fullscreen && !mainWin.isMaximized() && !mainWin.isMinimized()) {
            windowedBounds = mainWin.getNormalBounds();
        }
        if (windowedBounds) state.bounds = windowedBounds;
        writeWindowState(state);
    };
    const scheduleRemember = () => {
        if (saveTimer) clearTimeout(saveTimer);
        saveTimer = setTimeout(rememberWindowState, 400);   // drags fire continuously
    };

    mainWin.on('move',   () => { safeSend('win:moved'); scheduleRemember(); });
    mainWin.on('resize', () => { safeSend('win:resized'); scheduleRemember(); applyUiZoom(); });
    mainWin.on('enter-full-screen', () => {
        rememberWindowState();
        applyUiZoom();
        // macOS fullscreen often skips a meaningful DOM resize for the page.
        safeSend('win:resized');
    });
    mainWin.on('leave-full-screen', () => {
        rememberWindowState();
        applyUiZoom();
        safeSend('win:resized');
    });
    mainWin.on('close', (e) => {
        if (saveTimer) clearTimeout(saveTimer);
        rememberWindowState();
        // Closing the window during a match is a decision, not a network
        // failure: without telling the game first, the other players sit
        // through a reconnect grace window for someone who is never coming
        // back. Give the renderer a moment to say goodbye over the wire, but
        // never let a hung or uninterested game block the quit.
        if (!quitHookWanted || quitting) return;
        e.preventDefault();
        quitting = true;
        safeSend('win:before-quit');
        quitTimer = setTimeout(finishQuit, QUIT_GRACE_MS);
    });
    mainWin.on('closed', () => { mainWin = null; });
}

/** Attach steamworks-ffi-node's mirrored native overlay when opted in. */
let nativeOverlayAttached = false;
function maybeAttachNativeOverlay() {
    if (nativeOverlayAttached || !nativeOverlayEnabled || !mainWin || mainWin.isDestroyed()) return;
    if (!steam) {
        nativeOverlayStatus.error = 'Steam not initialized';
        console.warn('[Steam] Native overlay requested but Steam is not initialized');
        safeSend('win:nativeOverlayStatus', { ...nativeOverlayStatus });
        return;
    }
    if (typeof steam.isOverlayAvailable !== 'function' || !steam.isOverlayAvailable()) {
        nativeOverlayStatus.available = false;
        nativeOverlayStatus.error = 'isOverlayAvailable() is false';
        console.warn('[Steam] Native overlay requested but isOverlayAvailable() is false');
        safeSend('win:nativeOverlayStatus', { ...nativeOverlayStatus });
        return;
    }
    nativeOverlayStatus.available = true;

    // Mirror + fullscreen stacks two desktops on macOS — keep windowed for the probe.
    if (mainWin.isFullScreen()) {
        mainWin.setFullScreen(false);
    }

    // ffi-node ≥0.11 uses beginFrameSubscription; disable throttling so Mac
    // occlusion (mirror covering Electron) does not freeze frame delivery.
    try { mainWin.webContents.setBackgroundThrottling(false); } catch { /* older Electron */ }

    const attach = () => {
        if (nativeOverlayAttached || !mainWin || mainWin.isDestroyed() || !steam) return;
        const { width, height } = mainWin.getContentBounds();
        if (width < 2 || height < 2) {
            setTimeout(attach, 200);
            return;
        }
        try {
            const ok = steam.addElectronSteamOverlay(mainWin, {
                title: cfg.productName || 'Game',
                fps: 60,
                vsync: true,
            });
            nativeOverlayStatus.attached = !!ok;
            nativeOverlayStatus.error = ok ? null : 'addElectronSteamOverlay returned false';
            if (ok) nativeOverlayAttached = true;
            console.log(ok
                ? `[Steam] Native overlay ATTACHED on ${process.platform} — press Shift+Tab to test injection`
                : '[Steam] Native overlay attach returned false');
            if (ok) {
                console.log('[Steam] Expect a second borderless Metal/GL mirror (required by ffi-node).');
                console.log('[Steam] If Shift+Tab does nothing: add this binary as a non-Steam game, restart Steam, launch from Steam.');
            }
            safeSend('win:nativeOverlayStatus', { ...nativeOverlayStatus });
        } catch (e) {
            nativeOverlayStatus.attached = false;
            nativeOverlayStatus.error = e.message;
            console.warn('[Steam] Native overlay failed:', e.message);
            safeSend('win:nativeOverlayStatus', { ...nativeOverlayStatus });
        }
    };

    // Wait for a real paint so the first subscribed frame is non-empty (avoids
    // "[Metal Overlay] WARNING: No texture or pipeline state! texture=0x0").
    mainWin.webContents.once('paint', () => setTimeout(attach, 100));
    // Fallback if 'paint' never fires (some Electron builds).
    setTimeout(attach, 1200);
}

function loadExtend() {
    const extendPath = app.isPackaged
        ? path.join(app.getAppPath(), 'electron', 'extend.cjs')
        : cfg.extendPath;
    if (!extendPath || !fs.existsSync(extendPath)) return;
    try {
        require(extendPath)({
            app,
            ipcMain,
            getSteam: () => steam,
            getWindow: () => mainWin,
        });
    } catch (e) {
        console.warn('[steam-electron-build] extend hook failed:', e.message);
    }
}

const lan = createLan({
    enabled: lanEnabled,
    appId: cfg.appId ?? cfg.productName ?? 'game',
    discoveryPort: cfg.lanDiscoveryPort,
});

app.whenReady().then(() => {
    if (process.platform === 'darwin' && !app.isPackaged
        && cfg.iconPath && fs.existsSync(cfg.iconPath)) {
        app.dock.setIcon(cfg.iconPath);
    }
    initSteam();
    loadExtend();
    createWindow();
});
// Once Electron has quit (will-quit ran: logs written, session closed) end the process at once.
// Chromium's gamepad thread can hang in macOS's IOServiceOpen on a virtual game controller
// (Steam Input's, seen 2026-12) and the teardown joins that thread — the app never exits.
app.on('quit', () => process.exit(0));
app.on('window-all-closed', () => {
    void lan.stopHost();
    if (steamPumpTimer) clearInterval(steamPumpTimer);
    closeNetworking();
    try { steam?.shutdown?.(); } catch { /* ignore */ }
    app.quit();
    if (process.platform === 'linux') setTimeout(() => process.exit(0), 300);
});

// ── IPC: Steam ────────────────────────────────────────────────────────────────

ipcMain.handle('steam:getUserName', () =>
    steam?.friends?.getPersonaName?.() ?? '');

ipcMain.handle('steam:getSteamId', () =>
    String(steam?.getStatus?.().steamId ?? '0'));

/**
 * Avatar for ANY steamId64 (the local user or a friend) as a data URL.
 *
 * `waitFrames` pumps callbacks while Steam loads the image into its cache —
 * worth it for the local user (one call, at startup), pointless per row in a
 * friends list, where an uncached avatar simply arrives on a later refresh.
 */
async function avatarDataUrlFor(steamId64, waitFrames = 20) {
    if (!steam || !steamId64 || steamId64 === '0') return null;
    try {
        // Prefer native Steam image cache (no network). Avatar may need a
        // few frames to load into the cache after the first request.
        let handle = 0;
        for (let i = 0; i < Math.max(1, waitFrames); i++) {
            handle = steam.friends.getLargeFriendAvatar(steamId64)
                || steam.friends.getMediumFriendAvatar(steamId64)
                || 0;
            if (handle > 0 || waitFrames <= 1) break;
            steam.runCallbacks();
            await new Promise((r) => setTimeout(r, 50));
        }
        if (handle > 0) {
            const rgba = steam.utils.getImageRGBA(handle);
            if (rgba?.data?.length) {
                return rgbaToPngDataUrl(rgba.width, rgba.height, rgba.data) ?? null;
            }
        }

        // Fallback: public community avatar (same as former steamworks.js path).
        const xmlRes = await fetch(`https://steamcommunity.com/profiles/${steamId64}/?xml=1`);
        if (!xmlRes.ok) return null;
        const xml = await xmlRes.text();
        const match =
            xml.match(/<avatarFull><!\[CDATA\[(.*?)\]\]><\/avatarFull>/) ||
            xml.match(/<avatarFull>([^<]+)<\/avatarFull>/) ||
            xml.match(/<avatarMedium><!\[CDATA\[(.*?)\]\]><\/avatarMedium>/) ||
            xml.match(/<avatarMedium>([^<]+)<\/avatarMedium>/);
        const url = match?.[1]?.trim();
        if (!url || !/^https?:\/\//i.test(url)) return null;
        const imgRes = await fetch(url);
        if (!imgRes.ok) return null;
        const buf = Buffer.from(await imgRes.arrayBuffer());
        const mime = imgRes.headers.get('content-type')?.split(';')[0]?.trim() || 'image/jpeg';
        if (!mime.startsWith('image/')) return null;
        return `data:${mime};base64,${buf.toString('base64')}`;
    } catch (e) {
        console.warn('[Steam] Avatar fetch failed:', e instanceof Error ? e.message : e);
        return null;
    }
}

ipcMain.handle('steam:getAvatarDataUrl', () =>
    avatarDataUrlFor(String(steam?.getStatus?.().steamId ?? '')));

ipcMain.handle('steam:friendAvatar', (_e, steamId64) =>
    avatarDataUrlFor(String(steamId64 ?? ''), 1));

/**
 * The player's Steam friends, with a flag for those in THIS game right now.
 *
 * Steam has no "does my friend own my app" API — ownership is private — so
 * `inThisGame` is the closest signal there is, and anyone can be invited
 * regardless: Steam decides whether they can act on it.
 */
ipcMain.handle('steam:friendsList', () => {
    if (!steam) return [];
    try {
        const appId = Number(steam.utils.getAppID?.() ?? 0);
        return (steam.friends.getAllFriends() ?? []).map((f) => {
            const steamId64 = String(f.steamId);
            let inThisGame = false;
            try {
                const played = steam.friends.getFriendGamePlayed(steamId64);
                inThisGame = !!played?.gameId && Number(played.gameId) === appId;
            } catch { /* friend's state not loaded yet */ }
            return {
                steamId64,
                name: String(f.personaName ?? ''),
                // EPersonaState: 0 offline, 1 online, 2 busy, 3 away, 4 snooze,
                // 5 looking to trade, 6 looking to play
                state: Number(f.personaState ?? 0),
                inThisGame,
            };
        });
    } catch (e) {
        console.warn('[Steam] friendsList failed:', e.message);
        return [];
    }
});

/** Direct lobby invite — no overlay involved. false = we could not send it. */
ipcMain.handle('steam:lobbyInviteUser', (_e, steamId64) => {
    if (!steam || !currentLobbyId) return false;
    try {
        return !!steam.matchmaking.inviteUserToLobby(currentLobbyId, String(steamId64));
    } catch (e) {
        console.warn('[Steam] inviteUserToLobby failed:', e.message);
        return false;
    }
});

/** Minimal uncompressed PNG encoder for Steam RGBA avatars (no deps). */
function rgbaToPngDataUrl(width, height, rgba) {
    try {
        const { deflateSync } = require('zlib');
        const raw = Buffer.alloc((width * 4 + 1) * height);
        for (let y = 0; y < height; y++) {
            raw[y * (width * 4 + 1)] = 0; // filter none
            rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
        }
        const compressed = deflateSync(raw);
        const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
        const ihdr = Buffer.alloc(13);
        ihdr.writeUInt32BE(width, 0);
        ihdr.writeUInt32BE(height, 4);
        ihdr[8] = 8; ihdr[9] = 6; // 8-bit RGBA
        const crcTable = (() => {
            const t = new Uint32Array(256);
            for (let n = 0; n < 256; n++) {
                let c = n;
                for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
                t[n] = c;
            }
            return t;
        })();
        const crc = (buf) => {
            let c = 0xffffffff;
            for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
            return (c ^ 0xffffffff) >>> 0;
        };
        const chunk = (type, data) => {
            const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
            const typeB = Buffer.from(type);
            const crcB = Buffer.alloc(4);
            crcB.writeUInt32BE(crc(Buffer.concat([typeB, data])), 0);
            return Buffer.concat([len, typeB, data, crcB]);
        };
        const png = Buffer.concat([
            signature,
            chunk('IHDR', ihdr),
            chunk('IDAT', compressed),
            chunk('IEND', Buffer.alloc(0)),
        ]);
        return `data:image/png;base64,${png.toString('base64')}`;
    } catch {
        return null;
    }
}

ipcMain.handle('steam:getAppId', () =>
    steam?.utils?.getAppID?.() ?? steam?.getStatus?.().appId ?? 0);

ipcMain.handle('steam:getCurrentBetaName', () => {
    const name = steam?.apps?.getCurrentBetaName?.();
    return name && String(name).trim() ? String(name) : null;
});

/** Steamworks game UI language (per-game override, else Steam client language). */
ipcMain.handle('steam:getCurrentGameLanguage', () => {
    try {
        const lang =
            steam?.apps?.getCurrentGameLanguage?.() ??
            steam?.getCurrentGameLanguage?.();
        return lang && String(lang).trim() ? String(lang) : null;
    } catch (e) {
        console.warn('[Steam] getCurrentGameLanguage failed:', e.message);
        return null;
    }
});

ipcMain.handle('steam:isDev', () =>
    !app.isPackaged);

ipcMain.handle('steam:quit', () =>
    app.quit());

ipcMain.handle('steam:activateOverlay', (_e, dialog) => {
    if (!steam) return;
    try {
        steam.overlay.activateGameOverlay(dialog || 'Friends');
    } catch (e) {
        console.warn('[Steam] activateOverlay failed:', e.message);
    }
});

ipcMain.handle('steam:openStore', () => {
    if (!steam) return;
    try {
        const appId = steam.utils.getAppID();
        steam.overlay.activateGameOverlayToStore(appId, 0);
    } catch (e) {
        console.warn('[Steam] openStore failed:', e.message);
    }
});

// ── IPC: controller (Steam Input) ─────────────────────────────────────────────

// Steam's on-screen keyboard over a text field (rect in CSS pixels of the page; Steam wants
// window pixels). Works where Steam shows it: Big Picture, the Deck, a controller in use.
// False when Steam isn't there or wouldn't show one.
ipcMain.handle('steam:showFloatingKeyboard', (e, rect, multiline) => {
    if (!steam) return false;
    try {
        const zoom = e.sender.getZoomFactor?.() ?? 1;
        const display = mainWin && !mainWin.isDestroyed() ? screen.getDisplayMatching(mainWin.getBounds()) : screen.getPrimaryDisplay();
        const k = zoom * (display?.scaleFactor || 1);
        const r = rect || { x: 0, y: 0, width: 0, height: 0 };
        return !!steam.utils.showFloatingGamepadTextInput(
            multiline ? 1 : 0,
            Math.round(r.x * k), Math.round(r.y * k), Math.round(r.width * k), Math.round(r.height * k),
        );
    } catch (err) {
        console.warn('[Steam] showFloatingKeyboard failed:', err.message);
        return false;
    }
});

ipcMain.handle('steam:dismissFloatingKeyboard', () => {
    if (!steam) return false;
    try { return !!steam.utils.dismissFloatingGamepadTextInput(); } catch { return false; }
});

// ── Steam Input API (actions instead of buttons) ──────────────────────────────
//
// The page hands over its action manifest (the game_actions .vdf text) and the names of its
// action set and actions; from then on Steam reads every controller it handles (Steam
// Controller, Deck, opted-in pads) through the bindings made for those actions, trackpads and
// gyro included. The pump reads them every tick: buttons are pressed when any controller has
// them pressed, sticks take the furthest pushed, mouse-like actions (a trackpad as mouse) add up
// their movement until the page polls.

/** { setName, set, digital: Map<name, handle>, analog: Map<name, handle>, state } once initialised */
let steamInput = null;

function steamInputHandles() {
    const si = steamInput;
    const input = steam.input;
    if (!si.set) si.set = input.getActionSetHandle(si.setName) || 0n;
    for (const [name, handle] of si.digital) if (!handle) si.digital.set(name, input.getDigitalActionHandle(name) || 0n);
    for (const [name, handle] of si.analog) if (!handle) si.analog.set(name, input.getAnalogActionHandle(name) || 0n);
}

function pollSteamInput() {
    if (!steamInput || !steam?.input) return;
    try {
        const input = steam.input;
        input.runFrame();
        steamInputHandles();
        const si = steamInput;
        const controllers = input.getConnectedControllers() || [];
        si.controllers = controllers;
        // one line whenever what Steam reports changes: the set + action handles and controllers
        const diag = `set ${si.set} · actions ${[...si.digital.values(), ...si.analog.values()].filter(Boolean).length}`
            + `/${si.digital.size + si.analog.size} · controllers ${controllers.length}`;
        if (diag !== si.diag) {
            si.diag = diag;
            console.log('[Steam] input:', diag);
        }
        const digital = {};
        const sticks = {};
        for (const name of si.digital.keys()) digital[name] = false;
        for (const handle of controllers) {
            if (si.set) input.activateActionSet(handle, si.set);
            for (const [name, action] of si.digital) {
                if (!action) continue;
                const d = input.getDigitalActionData(handle, action);
                if (d?.state) digital[name] = true;
            }
            for (const [name, action] of si.analog) {
                if (!action) continue;
                const a = input.getAnalogActionData(handle, action);
                if (!a || !a.active) continue;
                // 4 absolute mouse, 5 relative mouse, 9 scroll wheel: movement since the last read
                if (a.mode === 4 || a.mode === 5 || a.mode === 9) {
                    const acc = si.deltas[name] || (si.deltas[name] = { x: 0, y: 0 });
                    acc.x += a.x;
                    acc.y += a.y;
                } else {
                    const s = sticks[name];
                    if (!s || Math.hypot(a.x, a.y) > Math.hypot(s.x, s.y)) sticks[name] = { x: a.x, y: a.y };
                }
            }
        }
        si.digitalNow = digital;
        si.sticksNow = sticks;
    } catch (err) {
        if (!steamInput.warned) console.warn('[Steam] input poll failed:', err.message);
        steamInput.warned = true;
    }
}

/** steam_input/action_manifest.txt (or .vdf) at the depot root (beside Melodan.app on macOS, beside the
 *  executable elsewhere) or, unpackaged, in the project folder — null when there is none */
function shippedInputManifest() {
    const exeDir = path.dirname(process.execPath);
    const roots = app.isPackaged
        ? [process.platform === 'darwin' ? path.resolve(exeDir, '..', '..', '..') : exeDir]
        : [process.cwd()];
    // .txt first: game-ci's Steam upload (CLI <= v0.1.77) drops every *.vdf from the depots
    for (const root of roots) {
        for (const name of ['action_manifest.txt', 'action_manifest.vdf']) {
            const file = path.join(root, 'steam_input', name);
            if (fs.existsSync(file)) return file;
        }
    }
    return null;
}

// opts: { manifest: string (vdf text), actionSet: string, digital: string[], analog: string[] }
ipcMain.handle('steam:inputInit', (_e, opts) => {
    if (!steam?.input || !opts?.manifest) return false;
    try {
        // a shipped manifest (steam_input/action_manifest.vdf at the depot root, or in the project
        // while developing) wins: its binding configs sit beside it, under paths relative to it
        let file = shippedInputManifest();
        if (!file) {
            const appId = Number(steam.utils?.getAppID?.() ?? 0) || 0;
            const dir = path.join(app.getPath('userData'), 'steam_input');
            fs.mkdirSync(dir, { recursive: true });
            file = path.join(dir, `game_actions_${appId}.vdf`);
            fs.writeFileSync(file, opts.manifest);
        }
        // the manifest goes in before Init as well, so Steam Input starts with the actions known
        let early = false;
        if (!steamInput) {
            try { early = !!steam.input.setInputActionManifestFilePath(file); } catch { /* needs Init */ }
            if (!steam.input.init(true)) return false;
        }
        const ok = steam.input.setInputActionManifestFilePath(file) || early;
        console.log('[Steam] input: manifest before Init', early ? 'taken' : 'not taken');
        steamInput = {
            setName: String(opts.actionSet || ''),
            set: 0n,
            digital: new Map((opts.digital || []).map((n) => [String(n), 0n])),
            analog: new Map((opts.analog || []).map((n) => [String(n), 0n])),
            deltas: {},
            digitalNow: {},
            sticksNow: {},
            controllers: [],
            warned: false,
        };
        if (!ok) console.warn('[Steam] input: the action manifest was not taken:', file);
        else console.log('[Steam] input: action manifest set:', file);
        return true;
    } catch (err) {
        console.warn('[Steam] inputInit failed:', err.message);
        return false;
    }
});

// the state since the last poll: { controllers, digital: {name: bool}, analog: {name: {x, y}},
// deltas: {name: {x, y}} } — null before inputInit
ipcMain.handle('steam:inputPoll', () => {
    if (!steamInput) return null;
    const out = {
        controllers: steamInput.controllers.length,
        digital: steamInput.digitalNow,
        analog: steamInput.sticksNow,
        deltas: steamInput.deltas,
    };
    steamInput.deltas = {};
    return out;
});

// a short haptic tick on every controller: side 'left' | 'right' | 'both', intensity 0…1
ipcMain.handle('steam:inputHaptic', (_e, side, intensity) => {
    if (!steamInput || !steam?.input) return;
    const location = side === 'left' ? 1 : side === 'right' ? 2 : 3;
    const amount = Math.max(0, Math.min(255, Math.round((Number(intensity) || 0) * 255)));
    try {
        for (const handle of steamInput.controllers) steam.input.triggerSimpleHapticEvent(handle, location, amount, 0, 0, 0);
    } catch { /* not every controller has haptics */ }
});

// Steam's binding panel for the first controller (the in-game way to the bindings)
ipcMain.handle('steam:inputBindingPanel', () => {
    if (!steamInput || !steam?.input) return false;
    const handle = steamInput.controllers[0];
    if (!handle) return false;
    try { return !!steam.input.showBindingPanel(handle); } catch { return false; }
});

ipcMain.handle('steam:isSteamDeck', () => {
    try { return !!steam?.utils?.isSteamRunningOnSteamDeck?.(); } catch { return false; }
});

ipcMain.handle('steam:isBigPicture', () => {
    try { return !!steam?.utils?.isSteamInBigPictureMode?.(); } catch { return false; }
});

// Steam's controller configurator for this game (layouts, official and community ones)
ipcMain.handle('steam:openControllerConfig', () => {
    if (!steam) return false;
    try {
        const appId = steam.utils.getAppID();
        if (!appId) return false;
        shell.openExternal(`steam://controllerconfig/${appId}`);
        return true;
    } catch (err) {
        console.warn('[Steam] openControllerConfig failed:', err.message);
        return false;
    }
});

ipcMain.handle('steam:unlockAchievement', async (_e, id) => {
    if (!steam) return;
    await steam.achievements.unlockAchievement(id);
});

ipcMain.handle('steam:getUnlockedAchievements', async (_e, ids) => {
    if (!steam) return [];
    const out = [];
    for (const id of ids) {
        if (await steam.achievements.isAchievementUnlocked(id)) out.push(id);
    }
    return out;
});

ipcMain.handle('steam:getStatI32', async (_e, name) => {
    if (!steam) return 0;
    const stat = await steam.stats.getStatInt(name);
    return stat?.value ?? 0;
});

ipcMain.handle('steam:setStat', async (_e, name, value) => {
    if (!steam) return;
    await steam.stats.setStatInt(name, value);
});

ipcMain.handle('steam:clearAchievement', async (_e, id) => {
    if (!steam) return;
    await steam.achievements.clearAchievement(id);
});

ipcMain.handle('steam:resetAllStats', async (_e, achievementsToo) => {
    if (!steam) return false;
    return !!(await steam.achievements.resetAllStats(!!achievementsToo));
});

// ── IPC: Lobbies ──────────────────────────────────────────────────────────────

ipcMain.handle('steam:lobbyCreate', async (_e, type, maxMembers) => {
    if (!steam) return null;
    const result = await steam.matchmaking.createLobby(
        LOBBY_TYPE[type] ?? LOBBY_TYPE.private,
        maxMembers,
    );
    if (!result?.success || !result.lobbyId) {
        console.warn('[Steam] lobbyCreate failed:', result?.error);
        return null;
    }
    afterLobbyReady(result.lobbyId);
    return describeLobby(result.lobbyId);
});

ipcMain.handle('steam:lobbyJoin', async (_e, lobbyIdStr) => {
    if (!steam) return null;
    const result = await steam.matchmaking.joinLobby(String(lobbyIdStr));
    if (!result?.success || !result.lobbyId) {
        console.warn('[Steam] lobbyJoin failed:', result?.error ?? result?.response);
        return null;
    }
    afterLobbyReady(result.lobbyId);
    return describeLobby(result.lobbyId);
});

ipcMain.handle('steam:lobbyLeave', () => {
    if (steam && currentLobbyId) {
        try { steam.matchmaking.leaveLobby(currentLobbyId); } catch { /* ignore */ }
    }
    currentLobbyId = null;
    lastLobbyMembers = new Set();
    closeNetworking();
});

ipcMain.handle('steam:lobbyGetMembers', () =>
    currentLobbyId ? steam.matchmaking.getLobbyMembers(currentLobbyId).map(String) : []);

ipcMain.handle('steam:lobbyGetOwner', () =>
    currentLobbyId ? String(steam.matchmaking.getLobbyOwner(currentLobbyId)) : null);

ipcMain.handle('steam:lobbySetData', (_e, key, value) =>
    currentLobbyId ? steam.matchmaking.setLobbyData(currentLobbyId, key, value) : false);

ipcMain.handle('steam:lobbyGetData', (_e, key) =>
    currentLobbyId ? (steam.matchmaking.getLobbyData(currentLobbyId, key) || null) : null);

ipcMain.handle('steam:lobbyGetFullData', () =>
    currentLobbyId ? (steam.matchmaking.getAllLobbyData(currentLobbyId) ?? {}) : {});

ipcMain.handle('steam:lobbyMergeFullData', (_e, data) => {
    if (!currentLobbyId || !data) return false;
    let ok = true;
    for (const [k, v] of Object.entries(data)) {
        if (!steam.matchmaking.setLobbyData(currentLobbyId, k, String(v))) ok = false;
    }
    return ok;
});

ipcMain.handle('steam:lobbySetJoinable', (_e, flag) =>
    currentLobbyId ? steam.matchmaking.setLobbyJoinable(currentLobbyId, !!flag) : false);

/**
 * Rich presence is what makes a friend see "In a lobby (2/4)" with a working
 * Join Game button, without either player opening the overlay. Three keys carry
 * it: `connect` is the launch argument Steam hands the joining client (the same
 * +connect_lobby the runtime already parses), `status` is the human-readable
 * line, and steam_player_group makes party members appear grouped in the list.
 * Passing null for a key clears it — presence must go away when the lobby does,
 * or friends keep seeing a Join button for a game that is no longer joinable.
 */
ipcMain.handle('steam:setPresence', (_e, presence) => {
    if (!steam?.richPresence) return false;
    const { status, lobbyId, groupSize } = presence ?? {};
    try {
        steam.richPresence.setRichPresence('status', status ?? null);
        steam.richPresence.setRichPresence('connect', lobbyId ? `+connect_lobby ${lobbyId}` : null);
        steam.richPresence.setRichPresence('steam_player_group', lobbyId ?? null);
        steam.richPresence.setRichPresence(
            'steam_player_group_size',
            lobbyId && groupSize ? String(groupSize) : null,
        );
        return true;
    } catch (e) {
        console.warn('[Steam] setRichPresence failed:', e.message);
        return false;
    }
});

ipcMain.handle('steam:clearPresence', () => {
    try {
        steam?.richPresence?.clearRichPresence();
    } catch { /* nothing to clear */ }
});

ipcMain.handle('steam:takePendingLobby', () => {
    const id = pendingConnectLobby;
    pendingConnectLobby = null;
    return id;
});

ipcMain.handle('steam:lobbyOpenInviteDialog', () => {
    // Returns whether the call was even made: with no lobby, or if the overlay
    // refuses, this used to no-op silently and a caller could not tell that
    // from success — so it told the player to pick a friend in a panel that
    // never opened.
    if (!steam || !currentLobbyId) return false;
    try {
        steam.overlay.activateGameOverlayInviteDialog(currentLobbyId);
        return true;
    } catch (e) {
        console.warn('[Steam] openInviteDialog failed:', e.message);
        return false;
    }
});

ipcMain.handle('steam:lobbyGetLobbies', async () => {
    if (!steam) return [];
    try {
        const { ELobbyDistanceFilter } = steamEnums();
        steam.matchmaking.addRequestLobbyListDistanceFilter(
            ELobbyDistanceFilter?.Worldwide ?? 3,
        );
        steam.matchmaking.addRequestLobbyListResultCountFilter(50);
    } catch { /* optional filters */ }
    const result = await steam.matchmaking.requestLobbyList();
    if (!result?.success) return [];
    return (result.lobbies ?? []).map((id) => describeLobby(id));
});

// ── IPC: P2P networking (ISteamNetworkingSockets) ─────────────────────────────

ipcMain.handle('steam:netSend', (_e, steamId64Str, payload) => {
    if (!steam) return false;
    const steamId64 = String(steamId64Str);
    ensureListenSocket();
    const conn = ensureConnection(steamId64);
    if (conn == null) return false;
    return sendOnConnection(steamId64, payload);
});

// ── IPC: Storage ──────────────────────────────────────────────────────────────

ipcMain.handle('storage:readAll', (_e, file) => {
    const p = getSavePath(file);
    return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '{}';
});

/**
 * Written to a temp file and renamed over the target, because writeFileSync
 * truncates first: there is a window on EVERY save where the real file is
 * empty or half a JSON document, and a crash or power loss inside it leaves
 * exactly that on disk. Readers survive it (a parse failure is treated as no
 * data) but the player silently loses everything in that file.
 *
 * rename is atomic on one filesystem, and the temp sits in the same directory,
 * so a reader sees the whole old file or the whole new one and never a piece of
 * either. It buys atomicity, not durability — a crash before the OS flushes can
 * still lose the NEW contents, which is fine: the previous save survives intact,
 * where before it was destroyed.
 */
ipcMain.handle('storage:writeAll', (_e, data, file) => {
    const target = getSavePath(file);
    const tmp = `${target}.tmp`;
    try {
        fs.writeFileSync(tmp, data, 'utf8');
        fs.renameSync(tmp, target);
    } catch (e) {
        // never leave our own debris behind for the next read to trip over
        try { fs.rmSync(tmp, { force: true }); } catch { /* already gone */ }
        throw e;
    }
});

ipcMain.handle('storage:getPath', (_e, file) =>
    getSavePath(file));

// ── IPC: Window management ────────────────────────────────────────────────────

ipcMain.handle('win:close',          () => mainWin?.close());
// Opt in from the renderer; without this the window closes immediately, so a
// game that does not care pays nothing.
ipcMain.handle('win:wantsQuitHook',  () => { quitHookWanted = true; });
ipcMain.handle('win:confirmQuit',    () => finishQuit());
ipcMain.handle('win:setFullscreen',  (_e, flag) => mainWin?.setFullScreen(flag));
// Player's UI-size multiplier. Kept out of the auto factor so a display change
// still rescales correctly underneath whatever the player picked.
ipcMain.handle('win:setUiScale',      (_e, factor) => {
    const f = Number(factor);
    uiScaleUser = Number.isFinite(f) && f > 0 ? Math.min(3, Math.max(0.25, f)) : 1;
    applyUiZoom();
});
ipcMain.handle('win:getUiScale',      () => uiScaleUser);
ipcMain.handle('win:isFullscreen',   () => mainWin?.isFullScreen() ?? false);
ipcMain.handle('win:nativeOverlayStatus', () => ({ ...nativeOverlayStatus }));
ipcMain.handle('win:setPosition',    (_e, pos) => mainWin?.setPosition(Math.round(pos.x), Math.round(pos.y)));
ipcMain.handle('win:setSize',        (_e, sz)  => mainWin?.setSize(Math.round(sz.width), Math.round(sz.height)));
ipcMain.handle('win:outerPosition',  () => { const [x, y] = mainWin?.getPosition() ?? [0, 0]; return { x, y }; });
ipcMain.handle('win:outerSize',      () => { const [width, height] = mainWin?.getSize() ?? [800, 600]; return { width, height }; });
// Packaged builds keep devtools off for players, but a shipped build is the
// only place some bugs appear (asar paths, install dirs with odd characters).
// Steam's Launch Options pass arguments rather than environment, so accept both.
const devtoolsAllowed = !app.isPackaged
    || process.env.STEAM_ELECTRON_DEVTOOLS === '1'
    || process.argv.includes('--devtools');
ipcMain.handle('win:openDevtools',   () => { if (devtoolsAllowed) mainWin?.webContents.openDevTools(); });

ipcMain.handle('win:getMonitors', () =>
    screen.getAllDisplays().map(d => ({
        name: d.label || `Display ${d.id}`,
        position: { x: d.bounds.x, y: d.bounds.y },
        size: { width: d.bounds.width, height: d.bounds.height },
    })));

ipcMain.handle('win:getCurrentMonitor', () => {
    if (!mainWin) return null;
    const d = screen.getDisplayMatching(mainWin.getBounds());
    return {
        name: d.label || `Display ${d.id}`,
        position: { x: d.bounds.x, y: d.bounds.y },
        size: { width: d.bounds.width, height: d.bounds.height },
    };
});

// ── IPC: Open URL ─────────────────────────────────────────────────────────────

ipcMain.handle('openUrl', (_e, url) => shell.openExternal(url));

// ── IPC: LAN ──────────────────────────────────────────────────────────────────

ipcMain.handle('lan:isAvailable', () => lan.isAvailable());
ipcMain.handle('lan:startHost', (_e, options) => lan.startHost(options ?? {}));
ipcMain.handle('lan:stopHost', () => lan.stopHost());
ipcMain.handle('lan:updateHost', (_e, patch) => lan.updateHost(patch ?? {}));
ipcMain.handle('lan:listRooms', (_e, options) => lan.listRooms(options ?? {}));
ipcMain.handle('lan:getHostInfo', () => lan.getHostInfo());
