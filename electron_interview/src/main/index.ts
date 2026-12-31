import { loadEnvFiles, saveEnvValue } from "./envFiles";
import log from "electron-log/main";
import { resolve, join } from "path";
import { existsSync, statfsSync, writeFileSync } from "fs";
import { execFileSync, spawn } from "child_process";
import { cpus, homedir, totalmem, version } from "os";
import {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  session,
  globalShortcut,
  Menu,
  screen,
  shell,
} from "electron";
import { electronApp, optimizer, is } from "@electron-toolkit/utils";
import { AudioService } from "./audio/AudioService";
import { LlmOrchestrator } from "./llm/LlmOrchestrator";
import { Orchestrator } from "./orchestrator/Orchestrator";
import { HistoryService } from "./history/HistoryService";
import { TrayService } from "./tray/TrayService";
import { ProjectCatalogService } from "./docs/ProjectCatalogService";
import { IPC } from "../shared/ipcChannels";
import type { ProjectsChange } from "../shared/projectsChange";
import { latencyTracer } from "./telemetry/LatencyTracer";
import { generationOptionsFromEnv } from "./llm/generationOptions";
import { describeError } from "./llm/errors";
import { sttDebugEnabled } from "./sttDebug";
import { createSttService } from "./stt/SttService";
import { OllamaService } from "./llm/OllamaService";
import { runSetup, SETUP_FAILED } from "./setup";
import { LicenseService, windowsStores } from "./license/LicenseService";

// The installer runs the app once like this to download and test everything.
const setupMode = app.commandLine.hasSwitch("setup");

// Installs from before the rename keep their data (.env, history, projects.json)
// in the old folder. Must run before anything resolves userData.
const legacyUserData = join(app.getPath("appData"), "Lenvo-vantage-service");
if (!app.commandLine.hasSwitch("user-data-dir") && existsSync(legacyUserData)) {
  app.setPath("userData", legacyUserData);
}

// A second copy would compete for the database, the shortcut and the GPU. The
// lock is per user-data folder, so it must come after the path is chosen.
if (!app.requestSingleInstanceLock()) app.exit(setupMode ? SETUP_FAILED : 0);
app.on("second-instance", () => {
  mainWindow?.show();
  mainWindow?.focus();
});

// Persist every console.* call (main + renderer) to a rotating file so packaged
// builds, which have no attached terminal, keep their diagnostics:
// Windows %APPDATA%\<app>\logs\main.log, macOS ~/Library/Logs/<app>/main.log.
if (setupMode) log.transports.file.fileName = "install.log";
log.initialize({ preload: false, spyRendererConsole: true });
Object.assign(console, log.functions);

function loadDotEnv(): void {
  // `resolve(__dirname, "../../.env")` only exists in dev (project root). In the
  // packaged app __dirname lives inside app.asar; there the per-user file
  // (%APPDATA%\<app>\.env -- API keys, personal overrides) is layered over the
  // secret-free defaults bundled as resources/.env (config/app.env). dotenv
  // never overrides a variable that is already set, so the first file to
  // define a key wins and later files only fill in what is missing. (It used
  // to stop at the first file found, so adding a user .env just for a key
  // silently dropped every bundled setting.)
  const candidates = [
    resolve(__dirname, "../../.env"),
    resolve(app.getPath("userData"), ".env"),
    resolve(process.resourcesPath, ".env"),
  ];
  const loaded = loadEnvFiles(candidates);
  for (const path of loaded) console.log("[env] Loaded config from", path);
  if (loaded.length === 0) {
    console.warn(
      "[env] No .env found — Groq will be unavailable; answers use local Ollama",
    );
  }
}

loadDotEnv();

interface WhisperPaths {
  modelPath: string;
  cliBinaryPath: string;
  serverBinaryPath: string;
}

function whisperDirCandidates(): string[] {
  // An installed app uses only its own files, whatever folder it starts in.
  if (app.isPackaged) return [resolve(process.resourcesPath, "whisper.cpp")];
  const cwd = process.cwd();
  const appPath = app.getAppPath();
  return [
    cwd,
    appPath,
    resolve(cwd, ".."),
    resolve(appPath, ".."),
    resolve(__dirname, "..", "..", "..", ".."),
    resolve(__dirname, "..", "..", ".."),
    resolve(__dirname, "..", ".."),
  ].map((base) => resolve(base, "whisper.cpp"));
}

// GPU builds of whisper-server, tried before the CPU build when present:
//  - build-cuda   (NVIDIA + CUDA 13 runtime; not in the installer): ~8.2s -> ~0.2s per question on an
//    RTX 3050 (bench/ STT baseline);
//  - build-vulkan (any GPU with a Vulkan driver: NVIDIA, AMD, Intel).
// A missing runtime or unsupported GPU fails the engine's start-up self-test
// and the next engine takes over. WHISPER_GPU=0 disables both; =cuda or
// =vulkan keeps only that one. An explicitly configured
// WHISPER_SERVER_BINARY_PATH is respected as-is.
type GpuBuild = "cuda" | "vulkan";
function resolveGpuServerPath(build: GpuBuild): string | undefined {
  const gpu = (process.env.WHISPER_GPU || "").toLowerCase();
  if (gpu === "0" || gpu === "false") return undefined;
  if ((gpu === "cuda" || gpu === "vulkan") && gpu !== build) return undefined;
  const override =
    build === "cuda"
      ? process.env.WHISPER_CUDA_SERVER_BINARY_PATH
      : process.env.WHISPER_VULKAN_SERVER_BINARY_PATH;
  if (override) return override;
  if (process.env.WHISPER_SERVER_BINARY_PATH) return undefined;
  // macOS builds use Metal inside the regular binary.
  if (process.platform === "darwin") return undefined;

  const isWindows = process.platform === "win32";
  const dir = `build-${build}`;
  const binSubdir = isWindows ? [dir, "bin", "Release"] : [dir, "bin"];
  const exe = isWindows ? ".exe" : "";
  for (const whisperDir of whisperDirCandidates()) {
    const candidate = resolve(whisperDir, ...binSubdir, `whisper-server${exe}`);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

function resolveWhisperPaths(): WhisperPaths {
  const envModel = process.env.WHISPER_MODEL_PATH;
  const envCli = process.env.WHISPER_BINARY_PATH;
  const envServer = process.env.WHISPER_SERVER_BINARY_PATH;

  if (envModel && envCli && envServer) {
    console.log("[whisper] Using env paths:", envModel, envCli, envServer);
    return {
      modelPath: envModel,
      cliBinaryPath: envCli,
      serverBinaryPath: envServer,
    };
  }

  // MSVC (multi-config) builds put binaries in build/bin/Release/*.exe;
  // single-config builds (Makefiles/Ninja on macOS) put them in build/bin/.
  const isWindows = process.platform === "win32";
  const binSubdir = isWindows ? ["build", "bin", "Release"] : ["build", "bin"];
  const exeSuffix = isWindows ? ".exe" : "";

  for (const whisperDir of whisperDirCandidates()) {
    // The quantized model is what ships; a checkout may only have the original.
    const model = ["ggml-small.en-q5_1.bin", "ggml-small.en.bin"]
      .map((name) => resolve(whisperDir, "models", name))
      .find((path) => existsSync(path));
    const cliBin = resolve(whisperDir, ...binSubdir, `whisper-cli${exeSuffix}`);
    const serverBin = resolve(
      whisperDir,
      ...binSubdir,
      `whisper-server${exeSuffix}`,
    );
    if (model) {
      console.log("[whisper] Found model at:", model);
      console.log(
        "[whisper] CLI binary:",
        existsSync(cliBin) ? cliBin : "not found",
      );
      console.log(
        "[whisper] Server binary:",
        existsSync(serverBin) ? serverBin : "not found",
      );
      return {
        modelPath: envModel || model,
        cliBinaryPath: envCli || cliBin,
        serverBinaryPath: envServer || serverBin,
      };
    }
  }

  console.warn(
    "[whisper] Could not find whisper.cpp model in any candidate dir",
  );
  return {
    modelPath: envModel || "whisper.cpp/models/ggml-small.en-q5_1.bin",
    cliBinaryPath: envCli || "whisper-cli",
    serverBinaryPath: envServer || "whisper-server",
  };
}

const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY || "";
const STT_MODE = process.env.STT_MODE || "whisper";
// This app uses loopback (system) audio capture on Windows only.
const LOOPBACK_SUPPORTED = process.platform === "win32";
// Without loopback the mic is the only audio path, so default the fallback on.
const MIC_FALLBACK_ENABLED =
  process.env.AUDIO_MIC_FALLBACK === undefined
    ? !LOOPBACK_SUPPORTED
    : process.env.AUDIO_MIC_FALLBACK === "1" ||
      process.env.AUDIO_MIC_FALLBACK === "true";

const whisperPaths = resolveWhisperPaths();
console.log("[whisper] Resolved model:", whisperPaths.modelPath);
console.log("[whisper] Resolved CLI binary:", whisperPaths.cliBinaryPath);
console.log("[whisper] Resolved server binary:", whisperPaths.serverBinaryPath);
const cudaServerBinaryPath = resolveGpuServerPath("cuda");
const vulkanServerBinaryPath = resolveGpuServerPath("vulkan");
console.log("[whisper] CUDA server binary:", cudaServerBinaryPath ?? "not used");
console.log("[whisper] Vulkan server binary:", vulkanServerBinaryPath ?? "not used");

// VAD_PAD_FRAMES counted whatever chunk the capture layer happened to send
// (85ms @48kHz, 256ms @16kHz-native), so "10 frames" meant anywhere from 853ms
// to 2.5s of hangover depending on the sound card -- not the 320ms it claimed.
// The VAD now works in ms of audio. Honour the legacy var at its documented
// 32ms/frame so existing .env files keep meaning what they said.
function resolveVadHangoverMs(): number {
  const explicit = Number(process.env.VAD_HANGOVER_MS);
  if (explicit > 0) return explicit;

  const legacyFrames = Number(process.env.VAD_PAD_FRAMES);
  if (legacyFrames > 0) {
    const ms = legacyFrames * 32;
    console.warn(
      `[vad] VAD_PAD_FRAMES is deprecated; using VAD_HANGOVER_MS=${ms}. ` +
        "Set VAD_HANGOVER_MS directly (default 350)."
    );
    return ms;
  }

  return 350;
}

const sttConfig = {
  mode: (DEEPGRAM_API_KEY ? "deepgram" : STT_MODE) as
    | "whisper"
    | "deepgram",
  deepgramApiKey: DEEPGRAM_API_KEY || undefined,
  whisperModelPath: whisperPaths.modelPath,
  whisperBinaryPath: whisperPaths.cliBinaryPath,
  whisperServerBinaryPath: whisperPaths.serverBinaryPath,
  whisperCudaServerBinaryPath: cudaServerBinaryPath,
  whisperVulkanServerBinaryPath: vulkanServerBinaryPath,
  whisperServerHost: process.env.WHISPER_SERVER_HOST || "127.0.0.1",
  whisperServerPort: Number(process.env.WHISPER_SERVER_PORT) || 8080,
  whisperInitialPrompt:
    process.env.STT_PROMPT ||
    process.env.WHISPER_INITIAL_PROMPT ||
    // Style cue only — NO vocabulary. Listing tech terms ("React", "Node.js")
    // biases short-utterance decoding: whisper injects those tokens into the
    // transcript and skips low-content lead-ins ("What is …").
    "Interview question and answer conversation, clear English speech.",
  // "en" (default) | "hi" | "auto" | ... -- non-English needs a multilingual
  // model (e.g. ggml-large-v3-turbo.bin via WHISPER_MODEL_PATH).
  whisperLanguage: process.env.STT_LANGUAGE || undefined,
  whisperNoSpeechThreshold:
    Number(process.env.WHISPER_NO_SPEECH_THRESHOLD) || 0.6,
  silenceTimeoutMs: Number(process.env.SILENCE_TIMEOUT_MS) || 750,
  vadHangoverMs: resolveVadHangoverMs(),
  vadPreRollMs: Number(process.env.VAD_PREROLL_MS) || 300,
  vadMaxSegmentMs: Number(process.env.VAD_MAX_SEGMENT_MS) || 8000,
  continuationGraceMs: Number(process.env.CONTINUATION_GRACE_MS) || 900,
};

// A keyword-list STT prompt biases decoding: whisper injects those tokens into
// short-utterance transcripts ("React is AI agent") and drops lead-ins
// ("What is …"). Surface the misconfiguration at startup instead of in QA.
if (/keywords?\s*:/i.test(sttConfig.whisperInitialPrompt ?? "")) {
  console.warn(
    "[whisper] STT prompt lists keywords — known to leak terms into transcripts " +
      "of short questions. Prefer a vocabulary-free style cue (see .env.example)."
  );
}

const llmKeys = {
  groq: process.env.GROQ_API_KEY,
  groqModel: process.env.GROQ_MODEL,
};

let mainWindow: BrowserWindow | null = null;
let audioService: AudioService | null = null;
let orchestrator: Orchestrator | null = null;
let llmOrchestrator: LlmOrchestrator | null = null;
const historyService = new HistoryService();
let trayService: TrayService | null = null;
const projectCatalog = new ProjectCatalogService();
// Null: no trial and no key needed.
// shortcut: Windows only, add another way to identify the PC before shipping a macOS build.
const license =
  app.isPackaged && process.platform === "win32" && !setupMode
    ? new LicenseService(windowsStores(app.getName(), app.getPath("userData")))
    : null;
// Started here, so it runs while Electron gets ready.
const licenseLoaded = license?.load();

const DEFAULT_WIDTH = 900;
const DEFAULT_HEIGHT = 670;
const COMPACT_WIDTH = 380;
const COMPACT_HEIGHT = 500;
const SNAP_COMPACT_SIZE = { width: COMPACT_WIDTH, height: COMPACT_HEIGHT };

type SnapPosition =
  | "top-left"
  | "top-right"
  | "bottom-left"
  | "bottom-right"
  | "left-half"
  | "right-half";

// Register IPC handlers at module scope (before window renders)
ipcMain.on("text:process", (_event, text: string) => {
  // Typed input pre-empts a streaming answer; a spoken one queues behind it.
  orchestrator?.processTranscript(text, "user");
});
ipcMain.on("session:start", async () => {
  await license?.refresh();
  if (license?.locked) return restart();
  historyService.startSession();
  console.log("[index] Session started");
});
ipcMain.on("session:set-model", (_event, model: string) => {
  if (model !== "ollama" && model !== "groq") return;
  orchestrator?.setGenerationModel(model);
});
ipcMain.on("history:append", (_event, qa: unknown) => {
  historyService.append(
    qa as { id: string; question: string; answer: string; timestamp: number },
  );
});
ipcMain.handle("history:load", async () => {
  return historyService.load();
});
ipcMain.handle("app:config", () => ({
  micFallbackEnabled: MIC_FALLBACK_ENABLED,
  groqModel: process.env.GROQ_MODEL || "qwen/qwen3.8-27b",
  groqAvailable: Boolean(process.env.GROQ_API_KEY),
}));

// Trial and key (invoke)
ipcMain.handle(IPC.LICENSE_STATUS, () => license?.status() ?? null);
// Null when accepted, otherwise the message for the user.
ipcMain.handle(IPC.LICENSE_ACTIVATE, async (_event, key: unknown) => {
  if (!license) return null;
  const wasLocked = license.locked;
  const message = await license.activate(String(key));
  if (!message && wasLocked) restart(); // a locked app started none of its services
  return message;
});

// Project catalog (invoke)
ipcMain.handle(IPC.PROJECTS_LIST, () => {
  return projectCatalog.getBundleForRenderer();
});
// Null when saved, otherwise the message for the form.
ipcMain.handle(IPC.PROJECTS_SAVE, (_event, change: ProjectsChange) => {
  try {
    projectCatalog.save(change);
    return null;
  } catch (err) {
    console.error("[projects] not saved:", err);
    return err instanceof Error ? err.message : String(err);
  }
});
ipcMain.handle(IPC.PROJECTS_OPEN, async () => {
  const path = projectCatalog.getProjectsJsonPath();
  // A new Windows PC has no program for .json files.
  if (process.platform === "win32" && app.isPackaged) {
    spawn("notepad.exe", [path], { detached: true, stdio: "ignore" }).on("error", (err) =>
      console.warn("[projects] Notepad did not start:", err),
    );
    return null;
  }
  try {
    const err = await shell.openPath(path);
    return err || null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
});
ipcMain.handle(IPC.WINDOW_GET_STATE, () => ({
  isAlwaysOnTop: Boolean(mainWindow?.isAlwaysOnTop()),
}));

// Latency telemetry: renderer acknowledges first token receipt (T8)
ipcMain.handle(IPC.LATENCY_UI, () => {
  latencyTracer.mark(latencyTracer.getActive(), "T8");
});

// Pinned project selection (renderer → main)
ipcMain.on(IPC.SESSION_SET_PROJECT, (_event, projectId: string | null) => {
  orchestrator?.setActiveProject(typeof projectId === "string" ? projectId : null);
});

// Window snapping (renderer → main)
ipcMain.on(IPC.WINDOW_SNAP, (_event, position: SnapPosition) => {
  const win = mainWindow;
  if (!win) return;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const { x, y, width, height } = display.workArea;
  const isHalf = position === "left-half" || position === "right-half";
  const w = isHalf ? Math.floor(width / 2) : SNAP_COMPACT_SIZE.width;
  const h = isHalf ? height : SNAP_COMPACT_SIZE.height;

  let px = x;
  let py = y;
  if (
    position === "top-right" ||
    position === "right-half" ||
    position === "bottom-right"
  ) {
    px = isHalf ? x + Math.floor(width / 2) : x + width - w;
  }
  if (position === "bottom-left" || position === "bottom-right") {
    py = y + height - h;
  }
  win.setBounds({ x: px, y: py, width: w, height: h });
});

// Compact overlay toggle (renderer → main)
ipcMain.on(IPC.WINDOW_TOGGLE_COMPACT, () => {
  const win = mainWindow;
  if (!win) return;
  const bounds = win.getBounds();
  const isCompact =
    bounds.width <= COMPACT_WIDTH && bounds.height <= COMPACT_HEIGHT;
  win.setBounds({
    x: bounds.x,
    y: bounds.y,
    width: isCompact ? DEFAULT_WIDTH : COMPACT_WIDTH,
    height: isCompact ? DEFAULT_HEIGHT : COMPACT_HEIGHT,
  });
});

// Always-on-top toggle (renderer → main)
ipcMain.on(IPC.WINDOW_TOGGLE_ALWAYS_ON_TOP, () => {
  const win = mainWindow;
  if (!win) return;
  win.setAlwaysOnTop(!win.isAlwaysOnTop());
  trayService?.refreshMenu();
});

function restart(): void {
  // The portable version runs from a temporary folder that is deleted on exit.
  app.relaunch({
    execPath: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath,
    args: process.argv.slice(1),
  });
  app.quit();
}

async function createWindow(): Promise<void> {
  const win = new BrowserWindow({
    width: 900,
    height: 670,
    show: false,
    transparent: true,
    frame: false,
    icon: join(__dirname, "../../build/app-icon.png"),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      backgroundThrottling: false,
    },
  });
  mainWindow = win;

  // Window control IPC handlers
  ipcMain.on("window:minimize", () => mainWindow?.minimize());
  ipcMain.on("window:maximize", () => {
    if (mainWindow?.isMaximized()) {
      mainWindow.unmaximize();
    } else {
      mainWindow?.maximize();
    }
  });
  ipcMain.on("window:close", () => mainWindow?.close());

  // Remove default menu bar (File, Edit, View, Window, Help)
  Menu.setApplicationMenu(null);

  // Screen-share protection: invisible to screen recording/sharing
  win.setContentProtection(true);
  // Hide taskbar icon — access only via tray icon or Ctrl+Alt+I
  win.setSkipTaskbar(true);

  // Minimize → system tray instead of taskbar
  win.on("minimize", () => {
    win.hide();
    trayService?.refreshMenu();
  });

  win.on("show", () => {
    trayService?.refreshMenu();
  });

  win.on("hide", () => {
    trayService?.refreshMenu();
  });

  win.on("ready-to-show", () => {
    // Launch hidden to tray; reveal via tray icon or Ctrl+Alt+I
    win.show();
  });

  if (is.dev && process.env["ELECTRON_RENDERER_URL"]) {
    win.loadURL(process.env["ELECTRON_RENDERER_URL"]);
  } else {
    win.loadFile(join(__dirname, "../renderer/index.html"));
  }

  if (license?.locked) {
    trayService = new TrayService(win);
    return;
  }

  // Start Ollama in the background: it can take minutes when a model has to be
  // pulled, and Start, the tray and the shortcut must work meanwhile.
  const llm = new LlmOrchestrator(llmKeys);
  llmOrchestrator = llm;
  llm
    .initialize()
    .then(() => console.log("LLM infrastructure ready"))
    .catch((err) => console.error("LLM init failed (degraded mode):", err));

  // Initialize orchestrator (LLM classifier router is opt-in: ROUTER_LLM_ENABLED=1)
  orchestrator = new Orchestrator(llm, projectCatalog, {
    routerLlmEnabled: process.env.ROUTER_LLM_ENABLED === "1",
    ...generationOptionsFromEnv(),
  });
  orchestrator.setWindow(win);
  // An answer can still be streaming when the window closes, and sending to a
  // closed window throws: an error dialog that keeps the app from quitting.
  win.once("closed", () => {
    orchestrator?.setWindow(null);
    audioService?.setWindow(null);
  });

  await orchestrator.startInterview("Interview Session");

  // Forward projects.json hot-reload to the renderer
  projectCatalog.onUpdate(() => {
    if (!win.isDestroyed()) win.webContents.send(IPC.PROJECTS_UPDATED);
  });

  // Initialize audio service
  audioService = new AudioService(sttConfig, sttDebugEnabled());
  audioService.setWindow(win);

  // Wire: final transcript → orchestrator processing
  audioService.setOnFinalTranscript((text) => {
    orchestrator?.processTranscript(text);
  });

  // Wire: question waiting out the continuation window → start its answer early
  audioService.setOnTentativeTranscript((text) => {
    orchestrator
      ?.speculate(text)
      .catch((err) => console.warn("[speculate] failed:", describeError(err)));
  });

  // Wire: speech onset → warm the cloud socket while the question is still
  // being asked, so the TLS handshake is off the critical path.
  audioService.setOnSpeechStart(() => {
    llm.preconnect();
  });

  // Preload STT engine in the background so capture sessions start instantly.
  // After page load, or an early engine status would reach no listener.
  win.webContents.once("did-finish-load", () => {
    llm.onSetupStatus((status) => {
      if (!win.isDestroyed()) win.webContents.send(IPC.SETUP_STATUS, status);
    });
    audioService?.initStt().catch((err) => {
      console.warn("[stt] Failed to initialize STT engine:", err);
    });
  });

  // Initialize system tray
  trayService = new TrayService(win);
  console.log("[tray] System tray initialized");
}

app.disableHardwareAcceleration();

function logPcDetails(): void {
  const gb = (bytes: number): string => `${(bytes / 1e9).toFixed(1)} GB`;
  const disk = statfsSync(homedir());
  console.log(`[setup] Interview Assistant ${app.getVersion()} on ${version()} ${process.getSystemVersion()}`);
  console.log(`[setup] ${cpus()[0]?.model}, ${gb(totalmem())} RAM, ${gb(disk.bavail * disk.bsize)} disk space free`);
  try {
    const query = "Get-CimInstance Win32_VideoController | ForEach-Object { $_.Name + ', driver ' + $_.DriverVersion }";
    const cards = execFileSync("powershell.exe", ["-NoProfile", "-Command", query], { encoding: "utf8", timeout: 20000, windowsHide: true });
    console.log("[setup] Graphics:", cards.trim().split(/\r?\n/).join("; "));
  } catch (err) {
    console.warn("[setup] Graphics card unknown:", describeError(err));
  }
}

/** Resolves once the installer has created the file, which its Skip button does. */
function installerAsksToSkip(file: string): Promise<void> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      if (!existsSync(file)) return;
      clearInterval(timer);
      resolve();
    }, 300);
  });
}

/** Percent, text, log file and "skip" (when the download can be skipped), one per line, in the encoding NSIS reads. */
function writeSetupStatus(file: string, lines: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      return writeFileSync(file, lines, "utf16le");
    } catch (err) {
      // The installer locks the file while it reads it.
      if (attempt === 50) return console.warn("[setup] installer window not updated:", err);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
}

/** Keeps the key typed into the installer; false when it could not be saved. */
function saveInstallerGroqKey(): boolean {
  const key = process.env.INSTALLER_GROQ_KEY;
  delete process.env.INSTALLER_GROQ_KEY; // not for the programs started below
  if (!key) return true;
  try {
    saveEnvValue(join(app.getPath("userData"), ".env"), "GROQ_API_KEY", key);
    console.log("[setup] Groq key saved");
    return true;
  } catch (err) {
    console.error("[setup] Groq key not saved:", err);
    return false;
  }
}

async function setUp(): Promise<void> {
  logPcDetails();
  const keySaved = saveInstallerGroqKey();
  const statusFile = app.commandLine.getSwitchValue("setup-status");
  const report = (text: string, percent?: number, canSkip?: boolean): void => {
    console.log("[setup]", text);
    if (statusFile) writeSetupStatus(statusFile, `${percent ?? ""}\r\n${text}\r\n${log.transports.file.getFile().path}\r\n${canSkip ? "skip" : ""}\r\n`);
  };
  let code = await runSetup({
    stt: createSttService(sttConfig),
    createOllama: (onSetup) => new OllamaService(undefined, onSetup),
    skipDownload: statusFile ? installerAsksToSkip(`${statusFile}.skip`) : undefined,
    report,
  });
  if (!keySaved && code !== SETUP_FAILED) {
    report("The Groq key could not be saved. Interview Assistant works without it. To try again, run this setup again.");
    code = SETUP_FAILED;
  }
  console.log("[setup] finished with code", code);
  app.exit(code);
}

app.whenReady().then(async () => {
  if (setupMode) {
    return setUp().catch((err) => {
      console.error("[setup] failed:", err);
      app.exit(SETUP_FAILED);
    });
  }
  electronApp.setAppUserModelId("com.interview-answer");

  // Auto-grant getDisplayMedia requests (no picker) for system audio capture
  session.defaultSession.setDisplayMediaRequestHandler(
    async (_request, callback) => {
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: { width: 0, height: 0 },
      });
      // Elsewhere the stream has no audio track, so the renderer's
      // startSystemCapture() rejects and the mic fallback takes over.
      callback({
        audio: LOOPBACK_SUPPORTED ? "loopback" : undefined,
        video: sources[0]
          ? { id: sources[0].id, name: sources[0].name }
          : undefined,
      });
    },
  );

  app.on("browser-window-created", (_, window) => {
    optimizer.watchWindowShortcuts(window);
  });

  await licenseLoaded;
  await createWindow();

  // Register global shortcut: Ctrl+Alt+I to toggle visibility
  const registered = globalShortcut.register("CommandOrControl+Alt+I", () => {
    trayService?.toggleVisibility();
  });
  if (registered) {
    console.log("[tray] Global shortcut Ctrl+Alt+I registered");
  } else {
    console.warn("[tray] Failed to register global shortcut");
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

// Every quit path ends here; app.quit() (tray) skips window-all-closed.
app.on("will-quit", () => {
  audioService?.destroy();
  orchestrator?.destroy();
  llmOrchestrator?.stop();
  globalShortcut.unregisterAll();
  trayService?.destroy();
  projectCatalog.destroy();
});

app.on("window-all-closed", () => {
  // Quit on every platform, macOS included: re-running createWindow() on
  // "activate" would re-register IPC handlers.
  app.quit();
});
