import { useEffect, useState, useCallback, useRef } from "react";
import { useAppStore } from "./store/appStore";
import {
  startCapture,
  startSystemCapture,
  stopCapture,
} from "./services/audioCapture";
import { ChatView } from "./components/ChatView";
import { TopBar } from "./components/TopBar";
import { ProjectScriptPanel } from "./components/ProjectScriptPanel";
import { ProjectsView, ProjectListPayload } from "./components/ProjectsView";
import type { ProjectDraft } from "./components/ProjectForm";
import { LicenseScreen } from "./components/LicenseScreen";
import type { LicenseStatus } from "../../shared/licenseStatus";
import type { ProjectsChange } from "../../shared/projectsChange";
import { initStealth } from "./stealth";

const EMPTY_PAYLOAD: ProjectListPayload = {
  introduction: { name: "", title: "", summary: "", skills: [] },
  projects: [],
};

function App(): JSX.Element {
  const currentQuestion = useAppStore((s) => s.currentQuestion);
  // currentAnswer is intentionally NOT subscribed here — ChatView reads it
  // directly so its ~50ms token-batch updates don't re-render all of App.
  const history = useAppStore((s) => s.history);
  const isListening = useAppStore((s) => s.isListening);
  const status = useAppStore((s) => s.status);
  const activeProjectId = useAppStore((s) => s.activeProjectId);
  const setTranscript = useAppStore((s) => s.setTranscript);
  const appendAnswerToken = useAppStore((s) => s.appendAnswerToken);
  const resetAnswer = useAppStore((s) => s.resetAnswer);
  const pushToHistory = useAppStore((s) => s.pushToHistory);
  const loadHistory = useAppStore((s) => s.loadHistory);
  const clearSession = useAppStore((s) => s.clearSession);
  const setIsListening = useAppStore((s) => s.setIsListening);
  const setStatus = useAppStore((s) => s.setStatus);
  const setActiveProjectId = useAppStore((s) => s.setActiveProjectId);
  const reset = useAppStore((s) => s.reset);

  const [sttEngine, setSttEngine] = useState("");
  const [sttError, setSttError] = useState<string | null>(null);
  const [setup, setSetup] = useState<{ text: string; percent?: number } | null>(null);
  const [codingInput, setCodingInput] = useState("");
  const [generationModel, setGenerationModel] = useState<"ollama" | "groq">(
    () =>
      (localStorage.getItem("generationModel") as "ollama" | "groq") ||
      "ollama",
  );
  const [groqAvailable, setGroqAvailable] = useState(true);
  const [listeningPaused, setListeningPaused] = useState(false);
  const [audioSilentWarning, setAudioSilentWarning] = useState(false);
  const [captureSource, setCaptureSource] = useState<"system" | "mic" | null>(
    null,
  );
  const [liveTranscript, setLiveTranscript] = useState("");
  const [generationError, setGenerationError] = useState<string | null>(null);
  const [fallbackNotice, setFallbackNotice] = useState<string | null>(null);
  const [deviceRecoveredNotice, setDeviceRecoveredNotice] = useState(false);
  const [deviceSwitchWarning, setDeviceSwitchWarning] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [view, setView] = useState<"chat" | "projects">("chat");
  const [notesOpen, setNotesOpen] = useState(false);
  const [license, setLicense] = useState<LicenseStatus | null>(null);
  const [licenseOpen, setLicenseOpen] = useState(false);
  const [isAlwaysOnTop, setIsAlwaysOnTop] = useState(false);
  const [projectsPayload, setProjectsPayload] =
    useState<ProjectListPayload>(EMPTY_PAYLOAD);
  const [projectDraft, setProjectDraft] = useState<ProjectDraft | null>(null);
  const interimDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const firstTokenSeenRef = useRef(false);
  const micFallbackRef = useRef(false);
  const startingRef = useRef(false);
  const recoveryCooldownRef = useRef(false);
  const recoveryAttemptsRef = useRef(0);
  const lostDuringCooldownRef = useRef(false);
  const codingInputRef = useRef<HTMLTextAreaElement>(null);

  // Auto-grow the coding textarea to fit multi-line content (Shift+Enter)
  useEffect(() => {
    const el = codingInputRef.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${el.scrollHeight}px`;
    }
  }, [codingInput]);

  // Screen-share stealth: strip DOM tooltips app-wide (incl. future nodes)
  useEffect(() => initStealth(), []);

  const loadLicense = (): void => {
    window.api
      .invoke("license:status")
      .then((status) => setLicense(status as LicenseStatus | null))
      .catch(() => {});
  };

  // Load persisted history + project catalog + window state on mount
  useEffect(() => {
    window.api
      .invoke("history:load")
      .then((pairs) => {
        if (Array.isArray(pairs) && pairs.length > 0) {
          loadHistory(pairs as never[]);
        }
      })
      .catch(() => {});
    window.api
      .invoke("app:config")
      .then((cfg) => {
        const config = cfg as {
          micFallbackEnabled?: boolean;
          groqAvailable?: boolean;
        };
        micFallbackRef.current = Boolean(config.micFallbackEnabled);
        const available = Boolean(config.groqAvailable);
        setGroqAvailable(available);
        if (!available && generationModel === "groq") {
          setGenerationModel("ollama");
        }
      })
      .catch(() => {});
    loadLicense();
    window.api
      .invoke("window:get-state")
      .then((state) => {
        setIsAlwaysOnTop(Boolean((state as { isAlwaysOnTop?: boolean })?.isAlwaysOnTop));
      })
      .catch(() => {});
    window.api
      .invoke("projects:list")
      .then((payload) => {
        if (payload) setProjectsPayload(payload as ProjectListPayload);
      })
      .catch(() => {});
  }, []);

  // Hot-reload projects.json changes into the UI
  useEffect(() => {
    const handler = (): void => {
      window.api
        .invoke("projects:list")
        .then((payload) => {
          if (payload) setProjectsPayload(payload as ProjectListPayload);
        })
        .catch(() => {});
    };
    window.api.on("projects:updated", handler);
    return () => window.api.removeAllListeners("projects:updated");
  }, []);

  // Sync the selected generation model to the main process + persist it
  useEffect(() => {
    localStorage.setItem("generationModel", generationModel);
    window.api.send("session:set-model", generationModel);
  }, [generationModel]);

  // Global keyboard shortcuts for window snapping / layout
  useEffect(() => {
    const handleKey = (e: KeyboardEvent): void => {
      if (!e.ctrlKey || !e.shiftKey) return;
      const key = e.key.toLowerCase();
      const snapMap: Record<string, string> = {
        "1": "top-left",
        "2": "top-right",
        "3": "bottom-left",
        "4": "bottom-right",
      };
      if (snapMap[key]) {
        e.preventDefault();
        window.api.send("window:snap", snapMap[key]);
        return;
      }
      if (key === "arrowup") {
        e.preventDefault();
        window.api.send("window:maximize");
        return;
      }
      if (key === "arrowleft") {
        e.preventDefault();
        window.api.send("window:snap", "left-half");
        return;
      }
      if (key === "arrowright") {
        e.preventDefault();
        window.api.send("window:snap", "right-half");
        return;
      }
      if (key === "m") {
        e.preventDefault();
        window.api.send("window:minimize");
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, []);

  useEffect(() => {
    const api = window.api;

    api.on("transcript:interim", (text) => {
      if (interimDebounceRef.current) clearTimeout(interimDebounceRef.current);
      interimDebounceRef.current = setTimeout(() => {
        setLiveTranscript(text as string);
      }, 200);
    });
    api.on("transcript:final", (text) => {
      if (interimDebounceRef.current) clearTimeout(interimDebounceRef.current);
      setTranscript(text as string);
      setLiveTranscript("");
    });
    api.on("answer:token", (token) => {
      if (!firstTokenSeenRef.current) {
        firstTokenSeenRef.current = true;
        window.api.invoke("latency:ui").catch(() => {});
      }
      appendAnswerToken(token as string);
    });
    api.on("answer:reset", () => {
      firstTokenSeenRef.current = false;
      setGenerationError(null);
      resetAnswer();
    });
    api.on("answer:done", (data) => {
      const state = useAppStore.getState();
      const payload = data as { question?: string };
      const q = payload?.question || state.currentQuestion;
      const a = state.currentAnswer;
      if (q && a) {
        const pair = {
          id: `qa_${Date.now()}`,
          question: q,
          answer: a,
          timestamp: Date.now(),
        };
        state.pushToHistory(q, a);
        window.api.send("history:append", pair);
      }
      setLiveTranscript("");
      setStatus("idle");
    });
    api.on("answer:fallback", (data) => {
      // The selected model stays selected; this answer just came from the
      // fallback. Groq is retried on later questions once its circuit allows.
      const payload = data as { from?: string; to?: string };
      setFallbackNotice(
        `${payload.from ?? "Selected model"} unavailable — answered with ${payload.to ?? "fallback"}.`,
      );
      if (fallbackTimerRef.current) clearTimeout(fallbackTimerRef.current);
      fallbackTimerRef.current = setTimeout(() => setFallbackNotice(null), 8000);
    });
    api.on("answer:error", (err) => {
      console.error("Generation error:", err);
      setGenerationError(String(err));
      setStatus("error");
    });
    api.on("status:update", (data) => {
      const payload = data as { status: string };
      if (payload.status === "listening") {
        startingRef.current = false;
        setIsStarting(false);
        setIsListening(true);
        setStatus("listening");
      } else if (payload.status === "processing") {
        setStatus("processing");
      } else if (payload.status === "idle") {
        // Orchestrator also sends 'idle' after an answer finishes, but capture
        // is still running - so don't clear isListening here. Only a manual
        // Stop (or a failed capture start) ends listening.
        setStatus("idle");
      }
    });

    api.on("stt:status", (data) => {
      const payload = data as { engine: string; error: string | null };
      setSttEngine(payload.engine);
      setSttError(payload.error);
    });

    api.on("setup:status", (data) => setSetup(data as typeof setup));

    const onAudioSilent = (): void => setAudioSilentWarning(true);
    window.addEventListener("audio:silent", onAudioSilent);
    const onAudioSource = (e: Event): void => {
      setCaptureSource((e as CustomEvent<"system" | "mic">).detail);
    };
    window.addEventListener("audio:source", onAudioSource);
    // Nothing is captured any more: end listening, which also enables Start.
    const giveUp = (): void => {
      setIsListening(false);
      setCaptureSource(null);
      setDeviceSwitchWarning(true);
    };
    const onTrackLost = (): void => {
      if (!useAppStore.getState().isListening) return;
      if (recoveryCooldownRef.current) {
        lostDuringCooldownRef.current = true;
        return;
      }
      if (recoveryAttemptsRef.current >= 1) {
        giveUp();
        return;
      }
      lostDuringCooldownRef.current = false;
      recoveryCooldownRef.current = true;
      recoveryAttemptsRef.current += 1;
      stopCapture();
      startSystemCapture()
        .then(() => {
          recoveryAttemptsRef.current = 0;
          setDeviceRecoveredNotice(true);
          setTimeout(() => setDeviceRecoveredNotice(false), 4000);
        })
        .catch(() => {
          if (micFallbackRef.current) {
            startCapture()
              .then(() => {
                recoveryAttemptsRef.current = 0;
                setDeviceRecoveredNotice(true);
                setTimeout(() => setDeviceRecoveredNotice(false), 4000);
              })
              .catch(giveUp);
          } else {
            giveUp();
          }
        })
        .finally(() => {
          setTimeout(() => {
            recoveryCooldownRef.current = false;
            if (lostDuringCooldownRef.current) onTrackLost();
          }, 5000);
        });
    };
    window.addEventListener("audio:track-lost", onTrackLost);

    return () => {
      window.removeEventListener("audio:silent", onAudioSilent);
      window.removeEventListener("audio:source", onAudioSource);
      window.removeEventListener("audio:track-lost", onTrackLost);
      if (fallbackTimerRef.current) clearTimeout(fallbackTimerRef.current);
      (
        [
          "transcript:interim",
          "transcript:final",
          "answer:token",
          "answer:reset",
          "answer:fallback",
          "answer:done",
          "answer:error",
          "status:update",
          "stt:status",
          "setup:status",
        ] as const
      ).forEach((ch) => api.removeAllListeners(ch));
    };
  }, []);

  const handleStart = useCallback(async (): Promise<void> => {
    if (startingRef.current) return;
    startingRef.current = true;
    recoveryAttemptsRef.current = 0;
    setIsStarting(true);
    setGenerationError(null);
    resetAnswer();
    setTranscript("");
    setLiveTranscript("");
    clearSession();
    setListeningPaused(false);
    window.api.send("audio:mute", false);
    window.api.send("session:start");
    setAudioSilentWarning(false);
    setDeviceSwitchWarning(false);
    setCaptureSource(null);
    let started = false;
    try {
      await startSystemCapture();
      started = true;
    } catch (err) {
      console.error("System audio capture failed:", err);
      const cfg = (await window.api.invoke("app:config")) as {
        micFallbackEnabled?: boolean;
      };
      if (cfg?.micFallbackEnabled) {
        try {
          await startCapture();
          started = true;
        } catch (micErr) {
          console.error("Mic access denied:", micErr);
          setIsListening(false);
          setStatus("error");
        }
      } else {
        setIsListening(false);
        setStatus("idle");
        setAudioSilentWarning(true);
      }
    } finally {
      // Once capture runs, "Starting..." stays until the main process reports
      // "listening": the speech engine may still be loading.
      if (!started) {
        startingRef.current = false;
        setIsStarting(false);
      }
    }
  }, []);

  const handleStop = (): void => {
    stopCapture();
    setIsListening(false);
    setAudioSilentWarning(false);
    setLiveTranscript("");
    setCaptureSource(null);
    setGenerationError(null);
  };

  const handleAnswerCoding = (): void => {
    if (!codingInput.trim()) return;
    resetAnswer();
    setTranscript(codingInput.trim());
    window.api.send("text:process", codingInput.trim());
    setCodingInput("");
  };

  const handleSelectProject = (id: string | null): void => {
    setActiveProjectId(id);
    window.api.send("session:set-project", id);
    if (id !== null) setView("chat"); // switch back to chat after selecting
  };

  const handleToggleProjects = (): void => {
    setView((v) => (v === "projects" ? "chat" : "projects"));
    setNotesOpen(false);
  };

  const handleToggleAlwaysOnTop = (): void => {
    setIsAlwaysOnTop((v) => !v);
    window.api.send("window:toggle-always-on-top");
  };

  const handleOpenProjectsFile = (): void => {
    window.api.invoke("projects:open").catch(() => {});
  };

  const handleSaveProjects = async (change: ProjectsChange): Promise<string | null> => {
    try {
      const error = (await window.api.invoke("projects:save", change)) as string | null;
      if (!error && "deleteId" in change && change.deleteId === activeProjectId) handleSelectProject(null);
      return error;
    } catch (err) {
      return String(err);
    }
  };

  // GPU builds report as whisper-server-cuda / whisper-server-vulkan.
  const sttHealthy =
    sttEngine.startsWith("whisper-server") || sttEngine === "deepgram";

  // No looping animations here: hardware acceleration is off, so one pulsing
  // badge over the blurred background costs a full CPU core.
  const statusColor =
    status === "listening"
      ? "bg-green-800 text-green-300"
      : status === "processing"
        ? "bg-yellow-800 text-yellow-300"
        : status === "error"
          ? "bg-red-800 text-red-300"
          : "bg-white/10 text-gray-400";

  // Build the low-frequency messages for ChatView: history + current
  // question bubble. The in-flight streamed answer is appended inside
  // ChatView itself (see its own currentAnswer subscription) so it doesn't
  // force a re-render of this component on every token batch.
  const questionBubble = currentQuestion || liveTranscript;
  const staticMessages = [
    ...history.flatMap((qa) => [
      { role: "user" as const, content: qa.question },
      { role: "assistant" as const, content: qa.answer },
    ]),
    ...(questionBubble
      ? [{ role: "user" as const, content: questionBubble }]
      : []),
  ];

  const licenseLocked = license?.state === "expired" || license?.state === "unknown";

  const activeProject = projectsPayload.projects.find(
    (p) => p.id === activeProjectId,
  );

  return (
    <>
      <div className="h-screen bg-black/30 backdrop-blur-xl text-gray-100 p-2 flex flex-col border border-white/30 rounded-lg overflow-hidden">
        <div className="max-w-4xl mx-auto w-full flex-1 flex flex-col min-h-0">
          <TopBar
            view={view}
            onToggleProjects={handleToggleProjects}
            notesOpen={notesOpen}
            onToggleNotes={() => setNotesOpen((o) => !o)}
            isAlwaysOnTop={isAlwaysOnTop}
            onToggleAlwaysOnTop={handleToggleAlwaysOnTop}
          />

          {license && (licenseLocked || licenseOpen) ? (
            <LicenseScreen
              license={license}
              onClose={licenseLocked ? undefined : () => setLicenseOpen(false)}
              onActivated={() => {
                loadLicense();
                setLicenseOpen(false);
              }}
            />
          ) : view === "projects" ? (
            <ProjectsView
              payload={projectsPayload}
              activeProjectId={activeProjectId}
              onUseProject={handleSelectProject}
              onOpenFile={handleOpenProjectsFile}
              draft={projectDraft}
              onDraft={setProjectDraft}
              onSave={handleSaveProjects}
            />
          ) : (
            <div className="flex-1 min-h-0 flex flex-col">
              <div className="relative flex-1 min-h-0">
                <div className="absolute inset-0 overflow-y-auto space-y-3 px-1">
                  {activeProject && (
                    <div className="flex justify-center">
                      <span className="text-[10px] px-2 py-0.5 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                        Project: {activeProject.title}
                      </span>
                    </div>
                  )}
                  {captureSource && (
                    <div className="flex justify-center">
                      <span
                        className={`text-[10px] px-2 py-0.5 rounded ${
                          captureSource === "system"
                            ? "bg-blue-500/20 text-blue-300"
                            : "bg-purple-500/20 text-purple-300"
                        }`}
                      >
                        Input: {captureSource === "system" ? "System" : "Mic"}
                      </span>
                    </div>
                  )}
                  {staticMessages.length === 0 &&
                    status === "idle" &&
                    !isListening && (
                      <div className="flex justify-center pt-12">
                        <div className="text-center">
                          <p className="text-gray-500 text-sm">
                            Click{" "}
                            <span className="text-emerald-400 font-medium">
                              Start
                            </span>{" "}
                            to begin
                          </p>
                          <p className="text-gray-600 text-xs mt-1">
                            The assistant will listen and answer your interview
                            questions
                          </p>
                        </div>
                      </div>
                    )}
                  {staticMessages.length === 0 && isListening && (
                    <div className="flex justify-start">
                      <div className="bg-white/10 backdrop-blur-xl rounded-2xl rounded-bl-md px-3 py-2 border border-white/20">
                        <p className="text-gray-400 text-xs italic">
                          Listening...
                        </p>
                      </div>
                    </div>
                  )}
                  <ChatView staticMessages={staticMessages} />
                </div>
                <ProjectScriptPanel
                  open={notesOpen}
                  title={activeProject?.title ?? ""}
                  script={activeProject?.script ?? null}
                  notes={activeProject?.notes ?? ""}
                  onClose={() => setNotesOpen(false)}
                />
              </div>

              <div className="space-y-2 shrink-0 pt-2">
                <div className="flex gap-2">
                  <button
                    onClick={handleStart}
                    disabled={isListening || isStarting}
                    className="px-4 py-1.5 bg-emerald-600/30 hover:bg-emerald-500/50 disabled:bg-white/5 disabled:text-gray-500 backdrop-blur-md rounded-lg transition-colors font-medium text-sm"
                  >
                    {isListening
                      ? "Listening..."
                      : isStarting
                        ? "Starting..."
                        : "Start"}
                  </button>
                  <button
                    onClick={handleStop}
                    disabled={!isListening}
                    className="px-4 py-1.5 bg-red-600/30 hover:bg-red-500/50 disabled:bg-white/5 disabled:text-gray-500 backdrop-blur-md rounded-lg transition-colors font-medium text-sm"
                  >
                    Stop
                  </button>
                  <button
                    onClick={() =>
                      setListeningPaused((paused) => {
                        const next = !paused;
                        window.api.send("audio:mute", next);
                        return next;
                      })
                    }
                    disabled={!isListening}
                    className={`px-4 py-1.5 backdrop-blur-md rounded-lg transition-colors font-medium text-sm ${
                      listeningPaused
                        ? "bg-amber-600/40 hover:bg-amber-500/60 text-amber-200"
                        : "bg-blue-600/30 hover:bg-blue-500/50"
                    } disabled:bg-white/5 disabled:text-gray-500`}
                  >
                    {listeningPaused ? "Resume" : "Pause"}
                  </button>
                  {status === "error" && (
                    <button
                      onClick={reset}
                      className="px-4 py-1.5 bg-blue-600/30 hover:bg-blue-500/50 backdrop-blur-md rounded-lg transition-colors font-medium text-sm"
                    >
                      Reset
                    </button>
                  )}
                </div>

                <div className="flex gap-2">
                  <textarea
                    ref={codingInputRef}
                    value={codingInput}
                    onChange={(e) => setCodingInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        handleAnswerCoding();
                      }
                    }}
                    placeholder="Paste the coding question... (Enter to submit)"
                    className="flex-1 bg-white/10 backdrop-blur-xl border border-white/20 rounded-lg p-2 text-xs text-gray-100 resize-none min-h-12 max-h-28 overflow-y-auto focus:outline-none focus:border-emerald-500"
                  />
                  <button
                    onClick={handleAnswerCoding}
                    disabled={!codingInput.trim() || status === "processing"}
                    className="px-4 py-1.5 bg-emerald-600/30 hover:bg-emerald-500/50 disabled:bg-white/5 disabled:text-gray-500 backdrop-blur-md rounded-lg transition-colors font-medium text-sm self-end"
                  >
                    Answer
                  </button>
                </div>

                {setup && (
                  <div
                    role="status"
                    className="bg-blue-500/10 backdrop-blur-md text-blue-200 text-xs px-3 py-2 rounded-lg border border-blue-500/30"
                  >
                    <div className="flex justify-between gap-2">
                      <span>{setup.text}</span>
                      {setup.percent !== undefined && <span>{setup.percent}%</span>}
                    </div>
                    {setup.percent !== undefined && (
                      <div className="mt-1.5 h-1 rounded bg-white/10">
                        <div className="h-1 rounded bg-blue-400" style={{ width: `${setup.percent}%` }} />
                      </div>
                    )}
                  </div>
                )}

                {audioSilentWarning && (
                  <div className="flex items-center gap-2 bg-yellow-500/10 backdrop-blur-md text-yellow-300 text-xs px-3 py-2 rounded-lg border border-yellow-500/30">
                    <span>
                      No audio captured. Switch to speakers or set
                      AUDIO_MIC_FALLBACK=1.
                    </span>
                    <button
                      onClick={() => setAudioSilentWarning(false)}
                      className="ml-auto text-yellow-400 hover:text-yellow-200 font-medium"
                    >
                      ✕
                    </button>
                  </div>
                )}

                {deviceSwitchWarning && (
                  <div className="flex items-center gap-2 bg-yellow-500/10 backdrop-blur-md text-yellow-300 text-xs px-3 py-2 rounded-lg border border-yellow-500/30">
                    <span>
                      Audio output changed. Please click Start to share audio
                      again.
                    </span>
                    <button
                      onClick={() => setDeviceSwitchWarning(false)}
                      className="ml-auto text-yellow-400 hover:text-yellow-200 font-medium"
                    >
                      ✕
                    </button>
                  </div>
                )}

                {deviceRecoveredNotice && (
                  <div className="flex items-center gap-2 bg-emerald-500/10 backdrop-blur-md text-emerald-300 text-xs px-3 py-2 rounded-lg border border-emerald-500/30">
                    <span>Audio device changed. Recovered.</span>
                  </div>
                )}

                {fallbackNotice && (
                  <div className="flex items-center gap-2 bg-amber-500/10 backdrop-blur-md text-amber-300 text-xs px-3 py-2 rounded-lg border border-amber-500/30">
                    <span>{fallbackNotice}</span>
                    <button
                      onClick={() => setFallbackNotice(null)}
                      aria-label="Dismiss"
                      className="ml-auto text-amber-400 hover:text-amber-200 font-medium"
                    >
                      ✕
                    </button>
                  </div>
                )}

                {generationError && (
                  <div className="bg-red-500/10 backdrop-blur-md text-red-300 text-xs px-3 py-2 rounded-lg border border-red-500/30">
                    {generationError}
                  </div>
                )}

                <div className="flex items-center gap-3 text-xs pt-1">
                  <span
                    className={`px-2 py-0.5 rounded ${statusColor}`}
                  >
                    {status}
                  </span>
                  <span
                    title={
                      sttEngine && sttEngine !== "none" && !sttHealthy
                        ? "Degraded: GPU whisper-server is unavailable, transcription has fallen back to a slower engine"
                        : undefined
                    }
                    className={`px-2 py-0.5 rounded ${
                      sttEngine === "none"
                        ? "bg-red-500/20 text-red-300"
                        : sttHealthy
                          ? "bg-green-500/20 text-green-300"
                          : sttEngine
                            ? "bg-amber-500/20 text-amber-300"
                            : "bg-white/10 text-gray-500"
                    }`}
                  >
                    STT: {sttEngine || "..."}
                  </span>
                  <button
                    onClick={() => setGenerationModel("ollama")}
                    className={`px-2 py-0.5 rounded text-xs border transition-colors ${
                      generationModel === "ollama"
                        ? "bg-emerald-600/30 text-emerald-300 border-emerald-500/50"
                        : "bg-white/10 text-gray-300 border-white/20 hover:bg-white/20"
                    }`}
                  >
                    ollama/granite
                  </button>
                  <button
                    onClick={() => setGenerationModel("groq")}
                    disabled={!groqAvailable}
                    title={
                      groqAvailable
                        ? "Use Groq (cloud) for answers"
                        : "Groq key not configured — add GROQ_API_KEY to your .env"
                    }
                    className={`px-2 py-0.5 rounded text-xs border transition-colors ${
                      !groqAvailable
                        ? "bg-white/5 text-gray-600 border-white/10 cursor-not-allowed"
                        : generationModel === "groq"
                          ? "bg-emerald-600/30 text-emerald-300 border-emerald-500/50"
                          : "bg-white/10 text-gray-300 border-white/20 hover:bg-white/20"
                    }`}
                  >
                    {groqAvailable ? "groq/qwen" : "groq (no key)"}
                  </button>
                  {license?.state === "trial" && (
                    <button
                      onClick={() => setLicenseOpen(true)}
                      className="px-2 py-0.5 rounded text-xs border transition-colors bg-white/10 text-gray-300 border-white/20 hover:bg-white/20"
                    >
                      Trial: {license.daysLeft} {license.daysLeft === 1 ? "day" : "days"} left · Enter key
                    </button>
                  )}
                  {sttError && (
                    <span className="text-red-400 font-medium">{sttError}</span>
                  )}
                  {history.length === 0 &&
                    !sttError &&
                    !isListening &&
                    status === "idle" && (
                      <span className="text-gray-500">
                        Click Start and the app will listen to your speaker
                      </span>
                    )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </>
  );
}

export default App;
