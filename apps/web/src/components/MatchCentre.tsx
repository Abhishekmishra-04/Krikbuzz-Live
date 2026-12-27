"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Bell,
  BellOff,
  Bot,
  MessageSquare,
  Mic,
  MicOff,
  Radio,
  Send,
  ShieldCheck,
  Sparkles,
  Target,
  Trophy,
  User,
  WifiOff,
  X,
} from "lucide-react";
import type {
  LeaderboardRow,
  PredictionBucket,
  ScoreboardSnapshot,
  UserPublic,
} from "@krikbuzz/shared";
import {
  ApiError,
  askMatchApi,
  fetchBallsSince,
  fetchChatHistory,
  fetchLeaderboard,
  fetchMatches,
  fetchMyPredictions,
  loginApi,
  placePredictionApi,
  sendChatApi,
  signupApi,
  type ChatItem,
  type FeedBall,
  type MatchSummary,
  type MyPredictionItem,
} from "@/lib/api";
import { KrikbuzzLiveClient, type ConnectionStatus } from "@/lib/ws-client";

type TabId = "feed" | "predict" | "board" | "chat" | "ask";

const TABS: { id: TabId; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
  { id: "feed", label: "Feed", icon: Activity },
  { id: "predict", label: "Predict", icon: Target },
  { id: "board", label: "Board", icon: Trophy },
  { id: "chat", label: "Chat", icon: MessageSquare },
  { id: "ask", label: "Ask", icon: Bot },
];

const QUICK_ASK_CHIPS = [
  "What is the current score?",
  "Top scorer?",
  "Best bowler?",
  "Partnership?",
  "Last over?",
  "Who will win?",
];

function formatWicketLabel(kind: string | null): string {
  switch (kind) {
    case "run_out":
      return "Run out";
    case "hit_wicket":
      return "Hit wicket";
    case "caught":
      return "Caught";
    case "stumped":
      return "Stumped";
    case "bowled":
      return "Bowled";
    case "lbw":
      return "LBW";
    default:
      return "Wicket";
  }
}

function formatFallbackCommentary(ball: FeedBall): string {
  if (ball.isWicket) {
    return `${formatWicketLabel(ball.wicketKind)}!`;
  }
  if (ball.extraType === "wide") {
    return `${ball.extraRuns} wide${ball.extraRuns === 1 ? "" : "s"}`;
  }
  if (ball.extraType === "no_ball") {
    return ball.batRuns > 0 ? `No-ball, ${ball.batRuns} run${ball.batRuns === 1 ? "" : "s"} off the bat` : "No-ball";
  }
  if (ball.extraType === "bye") {
    return `${ball.extraRuns} bye${ball.extraRuns === 1 ? "" : "s"}`;
  }
  if (ball.extraType === "leg_bye") {
    return `${ball.extraRuns} leg bye${ball.extraRuns === 1 ? "" : "s"}`;
  }
  if (ball.batRuns === 6) return "SIX! Into the stands.";
  if (ball.batRuns === 4) return "FOUR! Racing to the boundary.";
  if (ball.batRuns === 0) return "Dot ball";
  return `${ball.batRuns} run${ball.batRuns === 1 ? "" : "s"}`;
}

function tokenBadgeClasses(ball: FeedBall): string {
  if (ball.isWicket) {
    return "bg-red-500/20 text-red-300 border-red-400/50 ring-1 ring-red-500/30";
  }
  if (ball.batRuns === 6) {
    return "bg-emerald-500/20 text-emerald-300 border-emerald-400/60 ring-1 ring-emerald-400/30";
  }
  if (ball.batRuns === 4) {
    return "bg-amber-400/20 text-amber-200 border-amber-400/60 ring-1 ring-amber-400/30";
  }
  if (ball.extraType !== "none") {
    return "bg-sky-500/15 text-sky-300 border-sky-400/40";
  }
  if (ball.batRuns === 0) {
    return "bg-emerald-950/60 text-[#98b5a9] border-[#1d4436]";
  }
  return "bg-[#143328] text-[#f2f7f4] border-[#245644]";
}

export function MatchCentre() {
  const [match, setMatch] = useState<MatchSummary | null>(null);
  const [scoreboard, setScoreboard] = useState<ScoreboardSnapshot | null>(null);
  const [openTarget, setOpenTarget] = useState<{ cycle: number; innings: 1 | 2; over: number } | null>(null);
  const [balls, setBalls] = useState<FeedBall[]>([]);
  const [commentaries, setCommentaries] = useState<Record<number, { text: string; source: "llm" | "template" }>>({});
  const [leaderboard, setLeaderboard] = useState<LeaderboardRow[]>([]);
  const [chat, setChat] = useState<ChatItem[]>([]);
  const [myPredictions, setMyPredictions] = useState<MyPredictionItem[]>([]);
  const [summaries, setSummaries] = useState<
    { cycle: number; innings: 1 | 2; summary: string; highlights: string[] }[]
  >([]);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [activeTab, setActiveTab] = useState<TabId>("feed");
  const [announcement, setAnnouncement] = useState("");
  const [momentBanner, setMomentBanner] = useState<{ label: string; kind: "four" | "six" | "wicket"; seq: number } | null>(null);

  // Auth state
  const [authToken, setAuthToken] = useState<string | null>(null);
  const [authUser, setAuthUser] = useState<UserPublic | null>(null);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authMode, setAuthMode] = useState<"login" | "signup">("signup");
  const [authName, setAuthName] = useState("");
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);

  // Predictions state
  const [predBusy, setPredBusy] = useState(false);
  const [predFeedback, setPredFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Chat state
  const [chatDraft, setChatDraft] = useState("");
  const [chatBusy, setChatBusy] = useState(false);
  const [chatFeedback, setChatFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  // Ask state
  const [askDraft, setAskDraft] = useState("");
  const [askBusy, setAskBusy] = useState(false);
  const [askHistory, setAskHistory] = useState<
    { q: string; a: string; refused?: boolean; source?: string }[]
  >([]);
  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceSupported, setVoiceSupported] = useState(false);
  const [wicketAlerts, setWicketAlerts] = useState<"off" | "on" | "blocked" | "unsupported">("off");
  const [offlineSavedAt, setOfflineSavedAt] = useState<string | null>(null);

  const clientRef = useRef<KrikbuzzLiveClient | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const OFFLINE_CACHE_KEY = "krikbuzz_offline_snapshot_v1";

  // Detect progressive enhancement capabilities (Voice Ask + Wicket Notifications)
  useEffect(() => {
    if (typeof window === "undefined") return;
    const hasSpeech = Boolean(
      (window as unknown as { SpeechRecognition?: unknown }).SpeechRecognition ||
        (window as unknown as { webkitSpeechRecognition?: unknown }).webkitSpeechRecognition,
    );
    setVoiceSupported(hasSpeech);

    if (!("Notification" in window)) {
      setWicketAlerts("unsupported");
    } else if (Notification.permission === "granted") {
      setWicketAlerts("on");
    } else if (Notification.permission === "denied") {
      setWicketAlerts("blocked");
    }
  }, []);

  // Persist last known live scorecard for offline PWA viewing
  useEffect(() => {
    if (!match || !scoreboard) return;
    try {
      const savedAt = new Date().toISOString();
      localStorage.setItem(
        OFFLINE_CACHE_KEY,
        JSON.stringify({
          match,
          scoreboard,
          openTarget,
          balls: balls.slice(0, 30),
          commentaries,
          leaderboard,
          savedAt,
        }),
      );
      setOfflineSavedAt(savedAt);
    } catch {
      // ignore quota errors
    }
  }, [match, scoreboard, openTarget, balls, commentaries, leaderboard]);

  // Restore saved auth session (token stays in localStorage client-side only)
  useEffect(() => {
    try {
      const savedToken = localStorage.getItem("krikbuzz_token");
      const savedUser = localStorage.getItem("krikbuzz_user");
      if (savedToken && savedUser) {
        setAuthToken(savedToken);
        setAuthUser(JSON.parse(savedUser) as UserPublic);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const bootstrap = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const matches = await fetchMatches();
      const demo = matches.find((m) => m.id === "demo") ?? matches[0];
      if (!demo) {
        setLoadError("No matches available yet.");
        setLoading(false);
        return;
      }
      setMatch(demo);
      setScoreboard(demo.scoreboard);
      setOpenTarget({
        cycle: demo.openCycle,
        innings: demo.openInnings,
        over: demo.openOver,
      });

      const sinceInit = Math.max(0, demo.lastSeq - 60);
      const [recentBalls, lbRows, chatRows] = await Promise.all([
        fetchBallsSince(demo.id, sinceInit),
        fetchLeaderboard(demo.id),
        fetchChatHistory(demo.id).catch(() => [] as ChatItem[]),
      ]);

      setBalls(recentBalls.slice().reverse());
      const commMap: Record<number, { text: string; source: "llm" | "template" }> = {};
      for (const b of recentBalls) {
        if (b.commentary) {
          commMap[b.seq] = {
            text: b.commentary,
            source: b.commentarySource ?? "template",
          };
        }
      }
      setCommentaries(commMap);
      setLeaderboard(lbRows);
      setChat(chatRows);

      clientRef.current?.stop();
      const client = new KrikbuzzLiveClient(
        demo.id,
        {
          onStatus: setStatus,
          onBall: (incoming, isReplay) => {
            setBalls((prev) => {
              if (prev.some((p) => p.seq === incoming.seq)) return prev;
              return [incoming, ...prev].slice(0, 120);
            });
            if (incoming.scoreboard) {
              setScoreboard(incoming.scoreboard);
            }
            if (incoming.openCycle && incoming.openInnings && incoming.openOver) {
              setOpenTarget({
                cycle: incoming.openCycle,
                innings: incoming.openInnings,
                over: incoming.openOver,
              });
            }

            if (!isReplay) {
              const batter = incoming.batter?.name ?? "Batter";
              const bowler = incoming.bowler?.name ?? "Bowler";
              const innSnap = incoming.scoreboard
                ? incoming.innings === 1
                  ? incoming.scoreboard.innings1
                  : incoming.scoreboard.innings2
                : null;
              const scoreText = innSnap ? ` Score ${innSnap.runs} for ${innSnap.wickets}.` : "";
              setAnnouncement(
                `Over ${incoming.over}, ball ${incoming.legalBallInOver}: ${
                  incoming.isWicket
                    ? `Wicket! ${batter} out off ${bowler}.`
                    : incoming.batRuns === 6
                      ? `Six by ${batter} off ${bowler}.`
                      : incoming.batRuns === 4
                        ? `Four by ${batter} off ${bowler}.`
                        : `${incoming.totalRuns} runs off ${bowler}.`
                }${scoreText}`,
              );

              if (incoming.isWicket) {
                setMomentBanner({ label: "WICKET!", kind: "wicket", seq: incoming.seq });
                // Bonus: browser push notification on wickets if user granted permission
                if (typeof window !== "undefined" && "Notification" in window && Notification.permission === "granted") {
                  try {
                    new Notification("Krikbuzz Live — WICKET!", {
                      body: `${batter} out off ${bowler}.${scoreText}`,
                    });
                  } catch {
                    // ignore notification errors
                  }
                }
              } else if (incoming.batRuns === 6) {
                setMomentBanner({ label: "SIX! MAXIMUM", kind: "six", seq: incoming.seq });
              } else if (incoming.batRuns === 4) {
                setMomentBanner({ label: "FOUR! BOUNDARY", kind: "four", seq: incoming.seq });
              }
            }
          },
          onCommentary: ({ seq, text, source }) => {
            setCommentaries((prev) => ({ ...prev, [seq]: { text, source } }));
          },
          onChat: (msg) => {
            setChat((prev) => {
              if (prev.some((m) => m.id === msg.id)) return prev;
              return [...prev, msg].slice(-80);
            });
          },
          onLeaderboard: (rows) => {
            setLeaderboard(rows);
          },
          onInningsSummary: (s) => {
            setSummaries((prev) => {
              if (prev.some((x) => x.cycle === s.cycle && x.innings === s.innings)) return prev;
              return [s, ...prev].slice(0, 4);
            });
          },
        },
        demo.lastSeq,
      );
      clientRef.current = client;
      client.start();
    } catch (err) {
      // Offline PWA fallback: hydrate the last saved scorecard instead of blanking out
      try {
        const raw = localStorage.getItem(OFFLINE_CACHE_KEY);
        if (raw) {
          const cached = JSON.parse(raw) as {
            match: MatchSummary;
            scoreboard: ScoreboardSnapshot;
            openTarget: { cycle: number; innings: 1 | 2; over: number } | null;
            balls: FeedBall[];
            commentaries: Record<number, { text: string; source: "llm" | "template" }>;
            leaderboard: LeaderboardRow[];
            savedAt: string;
          };
          setMatch(cached.match);
          setScoreboard(cached.scoreboard);
          setOpenTarget(cached.openTarget);
          setBalls(cached.balls ?? []);
          setCommentaries(cached.commentaries ?? {});
          setLeaderboard(cached.leaderboard ?? []);
          setOfflineSavedAt(cached.savedAt);
          setStatus("offline");
          setLoadError(null);
          return;
        }
      } catch {
        // fall through to normal error banner
      }
      setLoadError(err instanceof Error ? err.message : "Failed to load match centre");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void bootstrap();
    return () => {
      clientRef.current?.stop();
    };
  }, [bootstrap]);

  // If the user booted while offline (showing cached scorecard), auto-bootstrap & reconnect when back online
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => {
      if (!clientRef.current) {
        void bootstrap();
      }
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [bootstrap]);

  useEffect(() => {
    if (!match || !authToken) {
      setMyPredictions([]);
      return;
    }
    fetchMyPredictions(match.id, authToken)
      .then(setMyPredictions)
      .catch(() => {});
  }, [match, authToken, leaderboard]);

  const playerNameById = useMemo(() => {
    const map = new Map<string, string>();
    if (!scoreboard) return map;
    for (const inn of [scoreboard.innings1, scoreboard.innings2]) {
      if (!inn) continue;
      for (const b of inn.batters) map.set(b.playerId, b.name);
      for (const bw of inn.bowlers) map.set(bw.playerId, bw.name);
    }
    return map;
  }, [scoreboard]);

  const activeInnings = useMemo(() => {
    if (!scoreboard) return null;
    return scoreboard.currentInnings === 2 && scoreboard.innings2
      ? scoreboard.innings2
      : scoreboard.innings1;
  }, [scoreboard]);

  const currentOverDeliveries = useMemo(() => {
    if (!activeInnings || activeInnings.oversSummary.length === 0) return [];
    const last = activeInnings.oversSummary[activeInnings.oversSummary.length - 1];
    return last ? last.deliveries : [];
  }, [activeInnings]);

  const handleAuthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthBusy(true);
    try {
      const res =
        authMode === "signup"
          ? await signupApi({ email: authEmail, password: authPassword, name: authName })
          : await loginApi({ email: authEmail, password: authPassword });
      setAuthToken(res.token);
      setAuthUser(res.user);
      localStorage.setItem("krikbuzz_token", res.token);
      localStorage.setItem("krikbuzz_user", JSON.stringify(res.user));
      setShowAuthModal(false);
      setAuthPassword("");
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setAuthBusy(false);
    }
  };

  const handleLogout = () => {
    setAuthToken(null);
    setAuthUser(null);
    localStorage.removeItem("krikbuzz_token");
    localStorage.removeItem("krikbuzz_user");
  };

  const handlePredict = async (bucket: PredictionBucket) => {
    if (!match || !openTarget) return;
    if (!authToken) {
      setShowAuthModal(true);
      return;
    }
    setPredBusy(true);
    setPredFeedback(null);
    try {
      const p = await placePredictionApi(match.id, authToken, {
        innings: openTarget.innings,
        over: openTarget.over,
        bucket,
      });
      setMyPredictions((prev) => [p, ...prev]);
      setPredFeedback({
        ok: true,
        text: `Locked in ${bucket} runs for Over ${p.over} (${p.innings === 1 ? "1st Innings" : "2nd Innings"}).`,
      });
    } catch (err) {
      setPredFeedback({
        ok: false,
        text: err instanceof Error ? err.message : "Could not place prediction",
      });
    } finally {
      setPredBusy(false);
    }
  };

  const handleChatSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!match || !chatDraft.trim()) return;
    if (!authToken) {
      setShowAuthModal(true);
      return;
    }
    setChatBusy(true);
    setChatFeedback(null);
    try {
      const msg = await sendChatApi(match.id, authToken, chatDraft.trim());
      setChat((prev) => (prev.some((m) => m.id === msg.id) ? prev : [...prev, msg]));
      setChatDraft("");
    } catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setChatFeedback({
          ok: false,
          text: `Rate limit hit: wait ${err.retryAfterSec ?? 5}s (max 5 messages per 10s).`,
        });
      } else {
        setChatFeedback({
          ok: false,
          text: err instanceof Error ? err.message : "Message rejected",
        });
      }
    } finally {
      setChatBusy(false);
    }
  };

  const handleAsk = async (questionText: string) => {
    if (!match || !questionText.trim()) return;
    setAskBusy(true);
    try {
      const res = await askMatchApi(match.id, questionText.trim());
      setAskHistory((prev) => [
        { q: questionText.trim(), a: res.answer, refused: res.refused, source: res.source },
        ...prev,
      ]);
      setAskDraft("");
    } catch (err) {
      setAskHistory((prev) => [
        {
          q: questionText.trim(),
          a: err instanceof Error ? err.message : "Could not answer right now.",
          refused: true,
        },
        ...prev,
      ]);
    } finally {
      setAskBusy(false);
    }
  };

  const handleToggleWicketAlerts = async () => {
    if (typeof window === "undefined" || !("Notification" in window)) {
      setWicketAlerts("unsupported");
      return;
    }
    if (Notification.permission === "granted") {
      setWicketAlerts((prev) => (prev === "on" ? "off" : "on"));
      return;
    }
    const perm = await Notification.requestPermission();
    setWicketAlerts(perm === "granted" ? "on" : perm === "denied" ? "blocked" : "off");
  };

  // Bonus: Voice Ask via Web Speech API (honest disabled state when browser lacks support)
  const handleVoiceAsk = () => {
    if (typeof window === "undefined") return;
    const SpeechRec =
      (window as unknown as { SpeechRecognition?: new () => any; webkitSpeechRecognition?: new () => any })
        .SpeechRecognition ||
      (window as unknown as { webkitSpeechRecognition?: new () => any }).webkitSpeechRecognition;
    if (!SpeechRec) return;
    const rec = new SpeechRec();
    rec.lang = "en-IN";
    rec.interimResults = false;
    setVoiceActive(true);
    rec.onresult = (event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => {
      const transcript = event.results[0]?.[0]?.transcript ?? "";
      setAskDraft(transcript);
      if (transcript.trim()) {
        void handleAsk(transcript);
      }
    };
    rec.onend = () => setVoiceActive(false);
    rec.onerror = () => setVoiceActive(false);
    rec.start();
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key === "ArrowRight") {
      e.preventDefault();
      const next = (idx + 1) % TABS.length;
      setActiveTab(TABS[next]!.id);
      tabRefs.current[next]?.focus();
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      const prev = (idx - 1 + TABS.length) % TABS.length;
      setActiveTab(TABS[prev]!.id);
      tabRefs.current[prev]?.focus();
    }
  };

  const statusMeta: Record<ConnectionStatus, { label: string; dot: string }> = {
    live: { label: "Live", dot: "bg-emerald-400 animate-pulse" },
    connecting: { label: "Connecting…", dot: "bg-amber-400 animate-pulse" },
    reconnecting: { label: "Reconnecting…", dot: "bg-amber-400 animate-bounce" },
    offline: { label: "Offline", dot: "bg-red-500" },
  };

  const striker = activeInnings?.batters.find((b) => b.playerId === activeInnings.strikerId);
  const nonStriker = activeInnings?.batters.find((b) => b.playerId === activeInnings.nonStrikerId);
  const bowler = activeInnings?.bowlers.find((b) => b.playerId === activeInnings.currentBowlerId);

  return (
    <div className="min-h-screen flex flex-col">
      {/* Polite screen-reader live region for new deliveries */}
      <div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {announcement}
      </div>

      {/* Celebration moment toast for 4, 6, Wicket (bottom-centered so it never covers the live score) */}
      {momentBanner && (
        <div
          key={momentBanner.seq}
          className={`fixed bottom-5 left-1/2 -translate-x-1/2 z-40 whitespace-nowrap rounded-full px-5 py-2 text-sm font-black tracking-wider uppercase shadow-2xl animate-moment-pop pointer-events-none ${
            momentBanner.kind === "wicket"
              ? "bg-red-600 text-white shadow-red-900/60"
              : momentBanner.kind === "six"
                ? "bg-emerald-500 text-[#04140d] shadow-emerald-900/60"
                : "bg-[#f5b942] text-[#071410] shadow-amber-900/60"
          }`}
        >
          {momentBanner.label}
        </div>
      )}

      {/* Sticky Scoreboard Header */}
      <header className="sticky top-0 z-30 border-b border-[#1d4436] bg-[#06130f]/95 backdrop-blur-md">
        <div className="mx-auto max-w-6xl px-3 sm:px-5 py-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 min-w-0">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[#f5b942] text-[#06130f] font-black text-sm">
                KB
              </div>
              <div className="min-w-0">
                <h1 className="text-sm sm:text-base font-bold tracking-tight truncate">
                  Krikbuzz Live
                </h1>
                <p className="text-[11px] text-[#98b5a9] truncate">
                  {match?.title ?? "Loading match…"}
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <span
                className="inline-flex items-center gap-1.5 rounded-full border border-[#1d4436] bg-[#0b1f18] px-2.5 py-1 text-[11px] font-medium"
                aria-label={`Connection status: ${statusMeta[status].label}`}
              >
                <span className={`h-2 w-2 rounded-full ${statusMeta[status].dot}`} />
                {statusMeta[status].label}
              </span>

              <button
                type="button"
                onClick={() => void handleToggleWicketAlerts()}
                disabled={wicketAlerts === "unsupported" || wicketAlerts === "blocked"}
                aria-label={
                  wicketAlerts === "on"
                    ? "Wicket alerts enabled"
                    : wicketAlerts === "blocked"
                      ? "Wicket alerts blocked by browser"
                      : wicketAlerts === "unsupported"
                        ? "Wicket alerts not supported"
                        : "Enable wicket alerts"
                }
                title={
                  wicketAlerts === "on"
                    ? "Wicket tab notifications ON (click to mute — works while tab is open)"
                    : wicketAlerts === "blocked"
                      ? "Notifications blocked in browser settings"
                      : wicketAlerts === "unsupported"
                        ? "Browser does not support notifications"
                        : "Enable in-tab wicket notifications (while tab is open)"
                }
                className={`rounded-full border p-1.5 transition-colors disabled:opacity-40 ${
                  wicketAlerts === "on"
                    ? "border-amber-400/60 bg-amber-400/20 text-[#f5b942]"
                    : "border-[#1d4436] bg-[#0b1f18] text-[#98b5a9] hover:text-white"
                }`}
              >
                {wicketAlerts === "on" ? (
                  <Bell className="h-3.5 w-3.5" />
                ) : (
                  <BellOff className="h-3.5 w-3.5" />
                )}
              </button>

              {authUser ? (
                <button
                  type="button"
                  onClick={handleLogout}
                  className="inline-flex items-center gap-1 rounded-full border border-[#1d4436] bg-[#112b22] px-2.5 py-1 text-[11px] font-medium text-[#f2f7f4] hover:border-[#f5b942]"
                  title="Sign out"
                >
                  <User className="h-3.5 w-3.5 text-[#f5b942]" />
                  <span className="hidden sm:inline max-w-[90px] truncate">{authUser.name}</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => setShowAuthModal(true)}
                  className="rounded-full bg-[#f5b942] px-3 py-1 text-[11px] font-bold text-[#06130f] hover:bg-[#ffc95c]"
                >
                  Sign in
                </button>
              )}
            </div>
          </div>

          {/* Main Match Card (Cricbuzz-inspired, original Krikbuzz Live design) */}
          {loading ? (
            <div className="mt-2.5 h-28 animate-pulse rounded-xl bg-[#0b1f18] border border-[#1d4436]" />
          ) : activeInnings && scoreboard ? (
            <div className="mt-2.5 rounded-xl border border-[#1d4436] bg-gradient-to-br from-[#0d241c] via-[#0a1d16] to-[#081712] overflow-hidden shadow-lg shadow-black/25">
              {/* Top match meta bar */}
              <div className="flex flex-wrap items-center justify-between gap-2 bg-[#06130f]/80 px-3 py-1.5 border-b border-[#1d4436]/80">
                <span className="inline-flex items-center gap-1.5 text-[10px] font-bold uppercase tracking-wider text-[#f5b942]">
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                  DEMO MATCH · Simulated · {scoreboard.oversPerInnings} overs a side
                </span>
                <span className="text-[10px] font-medium text-[#98b5a9]">
                  {activeInnings.innings === 1 ? "1st Innings" : "2nd Innings"}
                </span>
              </div>

              <div className="px-3 py-2.5">
                {/* Both teams and scores */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5">
                  {(() => {
                    const inn1 = scoreboard.innings1;
                    const inn2 = scoreboard.innings2;
                    const teamABatting =
                      scoreboard.status === "live" && scoreboard.currentInnings === 1;
                    const teamBBatting =
                      scoreboard.status === "live" && scoreboard.currentInnings === 2;
                    const rows = [
                      {
                        short: inn1.battingTeamShort,
                        name: inn1.battingTeamName,
                        batting: teamABatting,
                        score: `${inn1.runs}/${inn1.wickets}`,
                        overs: `(${inn1.overs} ov)`,
                        started: true,
                      },
                      {
                        short: inn2?.battingTeamShort ?? inn1.bowlingTeamShort,
                        name: inn2?.battingTeamName ?? inn1.bowlingTeamName,
                        batting: teamBBatting,
                        score: inn2 ? `${inn2.runs}/${inn2.wickets}` : "Yet to bat",
                        overs: inn2 ? `(${inn2.overs} ov)` : "",
                        started: Boolean(inn2),
                      },
                    ];
                    return rows.map((team) => (
                      <div
                        key={team.short}
                        className="flex items-center justify-between gap-2 tabular-nums"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            className={`inline-flex h-6 w-10 shrink-0 items-center justify-center rounded-md text-[10px] font-black tracking-wide ${
                              team.batting
                                ? "bg-[#f5b942] text-[#06130f]"
                                : "bg-[#143328] text-[#c7dcd2]"
                            }`}
                          >
                            {team.short}
                          </span>
                          <span
                            className={`text-xs sm:text-sm truncate ${
                              team.batting ? "font-bold text-white" : "font-medium text-[#c7dcd2]"
                            }`}
                          >
                            {team.name}
                          </span>
                          {team.batting && (
                            <span className="shrink-0 rounded-full bg-emerald-500/20 border border-emerald-400/40 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-emerald-300">
                              Batting
                            </span>
                          )}
                        </div>
                        <div className="flex items-baseline gap-1.5 shrink-0">
                          <span
                            className={`${
                              team.started
                                ? team.batting
                                  ? "text-lg sm:text-xl font-black text-white"
                                  : "text-sm font-bold text-[#c7dcd2]"
                                : "text-xs text-[#98b5a9]"
                            }`}
                          >
                            {team.score}
                          </span>
                          {team.overs && (
                            <span className="text-[11px] font-mono text-[#98b5a9]">
                              {team.overs}
                            </span>
                          )}
                        </div>
                      </div>
                    ));
                  })()}
                </div>

                {/* Result / Target / Run Rate line */}
                <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11px] tabular-nums">
                  <div className="font-semibold text-emerald-300">
                    {scoreboard.resultText ? (
                      <span>{scoreboard.resultText}</span>
                    ) : activeInnings.target !== null ? (
                      <span>
                        Target {activeInnings.target} · Need{" "}
                        {Math.max(0, activeInnings.target - activeInnings.runs)} off{" "}
                        {Math.max(0, scoreboard.oversPerInnings * 6 - activeInnings.legalBalls)} ball
                        {Math.max(0, scoreboard.oversPerInnings * 6 - activeInnings.legalBalls) === 1
                          ? ""
                          : "s"}
                      </span>
                    ) : (
                      <span className="text-[#c7dcd2]">
                        {activeInnings.battingTeamName} chose to bat · {scoreboard.oversPerInnings} overs
                      </span>
                    )}
                  </div>
                  <div className="text-[#98b5a9] font-medium">
                    CRR{" "}
                    <span className="font-mono font-bold text-[#f5b942]">
                      {activeInnings.runRate.toFixed(2)}
                    </span>
                    {activeInnings.requiredRunRate !== null && (
                      <span className="ml-2">
                        RRR{" "}
                        <span className="font-mono font-bold text-emerald-300">
                          {activeInnings.requiredRunRate.toFixed(2)}
                        </span>
                      </span>
                    )}
                  </div>
                </div>

                {/* Current batters + bowler + this over */}
                <div className="mt-2 pt-2 border-t border-[#1d4436]/80 grid grid-cols-1 sm:grid-cols-12 gap-2 text-[11px] tabular-nums">
                  <div className="sm:col-span-5 space-y-0.5">
                    {striker && (
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-semibold text-white">
                          {striker.name} <span className="text-[#f5b942]">*</span>
                        </span>
                        <span className="font-mono text-[#f2f7f4] shrink-0">
                          <strong className="text-[#f5b942]">{striker.runs}</strong> ({striker.ballsFaced}b)
                        </span>
                      </div>
                    )}
                    {nonStriker && (
                      <div className="flex items-center justify-between gap-2 text-[#c7dcd2]">
                        <span className="truncate">{nonStriker.name}</span>
                        <span className="font-mono shrink-0">
                          {nonStriker.runs} ({nonStriker.ballsFaced}b)
                        </span>
                      </div>
                    )}
                  </div>

                  <div className="sm:col-span-3 sm:border-l sm:border-[#1d4436]/80 sm:pl-3 flex flex-col justify-center gap-0.5">
                    {bowler && (
                      <>
                        <span className="hidden sm:block text-[10px] uppercase tracking-wider text-[#98b5a9]">
                          Bowling
                        </span>
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-semibold text-[#f2f7f4]">
                            <span className="sm:hidden text-[10px] uppercase tracking-wider text-[#98b5a9] font-normal mr-1.5">
                              Bowl
                            </span>
                            {bowler.name}
                          </span>
                          <span className="font-mono text-[#c7dcd2] shrink-0">
                            {bowler.wickets}-{bowler.runsConceded} ({bowler.overs})
                          </span>
                        </div>
                      </>
                    )}
                  </div>

                  {currentOverDeliveries.length > 0 && (
                    <div
                      className="sm:col-span-4 flex items-center sm:justify-end flex-wrap gap-1"
                      aria-label="This over"
                    >
                      <span className="text-[10px] uppercase text-[#98b5a9] mr-1">This over</span>
                      {currentOverDeliveries.map((tok, i) => (
                        <span
                          key={i}
                          className={`inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1 font-mono text-[10px] font-bold border ${
                            tok.includes("W")
                              ? "border-red-400/60 bg-red-500/20 text-red-300"
                              : tok === "6"
                                ? "border-emerald-400/60 bg-emerald-500/20 text-emerald-300"
                                : tok === "4"
                                  ? "border-amber-400/60 bg-amber-400/20 text-amber-200"
                                  : "border-[#1d4436] bg-[#06130f] text-[#98b5a9]"
                          }`}
                        >
                          {tok === "0" ? "•" : tok}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : null}

          {/* Mobile Tabs */}
          <nav
            role="tablist"
            aria-label="Match centre sections"
            className="mt-2.5 grid grid-cols-5 gap-1 lg:hidden"
          >
            {TABS.map((t, idx) => {
              const Icon = t.icon;
              const active = activeTab === t.id;
              return (
                <button
                  key={t.id}
                  ref={(el) => {
                    tabRefs.current[idx] = el;
                  }}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setActiveTab(t.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx)}
                  className={`flex flex-col items-center gap-0.5 rounded-lg py-1.5 text-[11px] font-semibold transition-colors ${
                    active
                      ? "bg-[#143328] text-[#f5b942] border border-[#f5b942]/40"
                      : "text-[#98b5a9] border border-transparent hover:bg-[#0b1f18]"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {t.label}
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {/* Main Content */}
      <main id="main-content" className="mx-auto w-full max-w-6xl flex-1 px-3 sm:px-5 py-4">
        {status === "offline" && (
          <div className="mb-3 flex items-center gap-2 rounded-xl border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs text-red-200">
            <WifiOff className="h-4 w-4 shrink-0" />
            <span>
              You are offline — showing last saved scorecard
              {offlineSavedAt
                ? ` (saved ${new Date(offlineSavedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })})`
                : ""}
              . Live updates will resume when you are back online.
            </span>
          </div>
        )}

        {status === "reconnecting" && (
          <div className="mb-3 flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
            <Radio className="h-4 w-4 shrink-0 animate-pulse" />
            Reconnecting to live feed and backfilling any missed balls…
          </div>
        )}

        {loadError && (
          <div className="mb-4 rounded-xl border border-red-500/50 bg-red-950/40 p-4 text-sm text-red-200">
            <p className="font-semibold">Unable to load live match data</p>
            <p className="mt-1 text-xs opacity-90">{loadError}</p>
            <button
              type="button"
              onClick={() => void bootstrap()}
              className="mt-3 rounded-lg bg-[#f5b942] px-3 py-1.5 text-xs font-bold text-[#06130f]"
            >
              Retry
            </button>
          </div>
        )}

        {/* Innings Summary Highlights (Phase 10 populated automatically when emitted) */}
        {summaries.length > 0 && (
          <section className="mb-4 rounded-xl border border-[#f5b942]/40 bg-[#0e261d] p-3">
            <div className="flex items-center gap-1.5 text-xs font-bold text-[#f5b942]">
              <Sparkles className="h-3.5 w-3.5" />
              Innings {summaries[0]!.innings} Summary
            </div>
            <p className="mt-1 text-xs text-[#f2f7f4]">{summaries[0]!.summary}</p>
            <ul className="mt-1.5 space-y-0.5 text-[11px] text-[#98b5a9] list-disc list-inside">
              {summaries[0]!.highlights.map((h, i) => (
                <li key={i}>{h}</li>
              ))}
            </ul>
          </section>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
          {/* Live Feed Column */}
          <section
            aria-label="Live ball-by-ball feed"
            className={`lg:col-span-7 ${activeTab === "feed" ? "block" : "hidden lg:block"}`}
          >
            <div className="rounded-2xl border border-[#1d4436] bg-[#0b1f18]/90 overflow-hidden">
              <div className="flex items-center justify-between px-4 py-2.5 border-b border-[#1d4436]">
                <h2 className="text-xs font-bold uppercase tracking-wider text-[#f5b942]">
                  Ball-by-Ball Feed
                </h2>
                <span className="text-[11px] font-medium text-[#98b5a9]">
                  {balls.length > 0 ? `${balls.length} recent balls` : "Waiting"}
                </span>
              </div>

              {loading ? (
                <div className="p-4 space-y-2">
                  {[1, 2, 3, 4].map((i) => (
                    <div key={i} className="h-14 animate-pulse rounded-xl bg-[#112b22]" />
                  ))}
                </div>
              ) : balls.length === 0 ? (
                <div className="p-8 text-center text-sm text-[#98b5a9]">
                  No deliveries bowled yet. Waiting for the first ball…
                </div>
              ) : (
                <ul className="divide-y divide-[#1d4436]/70 max-h-[68vh] overflow-y-auto">
                  {balls.map((ball) => {
                    const comm = commentaries[ball.seq];
                    return (
                      <li
                        key={ball.seq}
                        className="px-4 py-3 flex items-start gap-3 hover:bg-[#112b22]/50 transition-colors"
                      >
                        <div className="flex flex-col items-center shrink-0 w-11">
                          <span
                            className={`inline-flex h-8 min-w-8 items-center justify-center rounded-full border px-1.5 font-mono text-xs font-black ${tokenBadgeClasses(ball)}`}
                            aria-label={ball.batRuns === 0 && ball.extraType === "none" && !ball.isWicket ? "Dot ball" : undefined}
                          >
                            {ball.batRuns === 0 && ball.extraType === "none" && !ball.isWicket ? "•" : ball.token}
                          </span>
                          <span className="mt-1 font-mono text-[10px] text-[#98b5a9]">
                            {Math.max(0, ball.over - 1)}.{ball.legalBallInOver}
                          </span>
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="font-semibold text-[#f2f7f4] truncate">
                              {ball.bowler?.name ?? playerNameById.get(ball.bowlerId ?? "") ?? ball.bowlerId} to{" "}
                              {ball.batter?.name ?? playerNameById.get(ball.batterId ?? "") ?? ball.batterId}
                            </span>
                          </div>
                          <p className="mt-0.5 text-xs text-[#c7dcd2] leading-relaxed">
                            {comm?.text ?? formatFallbackCommentary(ball)}
                          </p>
                          {comm && (
                            <span className="mt-1 inline-block text-[10px] text-[#98b5a9]/80">
                              {comm.source === "llm" ? "AI commentary" : "Template commentary"}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </section>

          {/* Right Panel: Predict / Board / Chat / Ask */}
          <div className="lg:col-span-5 space-y-4">
            {/* Predict Card */}
            <section
              aria-label="Over predictions"
              className={`rounded-2xl border border-[#1d4436] bg-[#0b1f18]/90 p-4 ${
                activeTab === "predict" ? "block" : "hidden lg:block"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <h2 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[#f5b942]">
                  <Target className="h-3.5 w-3.5" />
                  Predict Next Over
                </h2>
                {openTarget && (
                  <span className="rounded-full bg-[#143328] border border-[#1d4436] px-2.5 py-0.5 text-[11px] font-semibold text-[#f2f7f4]">
                    Over {openTarget.over} · {openTarget.innings === 1 ? "1st Inn" : "2nd Inn"}
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-[#c7dcd2]">
                How many runs in the next over (including extras)?
              </p>
              <p className="mt-0.5 text-[11px] text-[#98b5a9]">
                <strong className="text-[#f2f7f4]">10 pts</strong> exact ·{" "}
                <strong className="text-[#f2f7f4]">3 pts</strong> close · Locks when the over starts.
              </p>

              <div className="mt-3 grid grid-cols-3 gap-2">
                {(["0-5", "6-10", "11+"] as PredictionBucket[]).map((bucket) => (
                  <button
                    key={bucket}
                    type="button"
                    disabled={predBusy || !openTarget}
                    onClick={() => void handlePredict(bucket)}
                    className="rounded-xl border border-[#1d4436] bg-[#112b22] py-3 text-center font-mono text-sm font-black text-white hover:border-[#f5b942] hover:bg-[#173a2e] disabled:opacity-50"
                  >
                    {bucket}
                    <span className="block font-sans text-[10px] font-normal text-[#98b5a9]">
                      runs
                    </span>
                  </button>
                ))}
              </div>

              {predFeedback && (
                <p
                  className={`mt-2.5 rounded-lg px-2.5 py-1.5 text-xs ${
                    predFeedback.ok
                      ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                      : "bg-red-500/15 text-red-300 border border-red-500/30"
                  }`}
                >
                  {predFeedback.text}
                </p>
              )}

              {myPredictions.length > 0 && (
                <div className="mt-3 pt-2.5 border-t border-[#1d4436]/70">
                  <h3 className="text-[10px] font-semibold uppercase tracking-wider text-[#98b5a9] mb-1.5">
                    Your recent picks
                  </h3>
                  <ul className="space-y-1 text-xs">
                    {myPredictions.slice(0, 4).map((p) => (
                      <li
                        key={p.id}
                        className="flex items-center justify-between rounded-lg bg-[#06130f]/60 px-2.5 py-1.5 text-[11px]"
                      >
                        <span>
                          Over {p.over} · {p.innings === 1 ? "1st Inn" : "2nd Inn"} ·{" "}
                          <strong className="font-mono">{p.bucket}</strong>
                        </span>
                        <span
                          className={
                            p.status === "scored"
                              ? p.pointsAwarded === 10
                                ? "text-emerald-400 font-bold"
                                : p.pointsAwarded === 3
                                  ? "text-amber-300 font-bold"
                                  : "text-[#98b5a9]"
                              : p.status === "voided"
                                ? "text-red-300"
                                : "text-sky-300"
                          }
                        >
                          {p.status === "scored"
                            ? `+${p.pointsAwarded ?? 0} pts (${p.actualRuns} runs)`
                            : p.status === "voided"
                              ? "Not bowled"
                              : "Waiting"}
                        </span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </section>

            {/* Leaderboard */}
            <section
              aria-label="Leaderboard"
              className={`rounded-2xl border border-[#1d4436] bg-[#0b1f18]/90 p-4 ${
                activeTab === "board" ? "block" : "hidden lg:block"
              }`}
            >
              <h2 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[#f5b942]">
                <Trophy className="h-3.5 w-3.5" />
                Leaderboard
              </h2>
              {leaderboard.length === 0 ? (
                <p className="mt-2 text-xs text-[#98b5a9]">
                  No scored predictions yet. Pick the next over to climb the board!
                </p>
              ) : (
                <ol className="mt-2.5 space-y-1.5">
                  {leaderboard.slice(0, 8).map((row) => (
                    <li
                      key={row.userId}
                      className="flex items-center justify-between rounded-lg bg-[#112b22]/70 px-3 py-2 text-xs tabular-nums"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span
                          className={`inline-flex h-5 w-5 items-center justify-center rounded-full font-mono text-[10px] font-black ${
                            row.rank === 1
                              ? "bg-[#f5b942] text-[#06130f]"
                              : "bg-[#06130f] text-[#98b5a9]"
                          }`}
                        >
                          {row.rank}
                        </span>
                        <span className="truncate font-semibold">{row.userName}</span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="text-[10px] text-[#98b5a9]">
                          {row.exactHits} exact, {row.adjacentHits} close
                        </span>
                        <span className="font-mono font-bold text-emerald-300">{row.points} pts</span>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            {/* Ask the Match */}
            <section
              aria-label="Ask the Match AI"
              className={`rounded-2xl border border-[#1d4436] bg-[#0b1f18]/90 p-4 ${
                activeTab === "ask" ? "block" : "hidden lg:block"
              }`}
            >
              <div className="flex items-center justify-between">
                <h2 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[#f5b942]">
                  <Bot className="h-3.5 w-3.5" />
                  Ask the Match
                </h2>
                <span className="inline-flex items-center gap-1 text-[10px] text-emerald-300">
                  <ShieldCheck className="h-3 w-3" />
                  Grounded DB only
                </span>
              </div>

              <div className="mt-2 flex flex-wrap gap-1.5">
                {QUICK_ASK_CHIPS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => void handleAsk(q)}
                    className="rounded-full border border-[#1d4436] bg-[#112b22] px-2.5 py-1 text-[10px] text-[#c7dcd2] hover:border-[#f5b942] hover:text-white"
                  >
                    {q}
                  </button>
                ))}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleAsk(askDraft);
                }}
                className="mt-2.5 flex items-center gap-2"
              >
                <input
                  type="text"
                  value={askDraft}
                  onChange={(e) => setAskDraft(e.target.value)}
                  placeholder="Ask score, top scorer, partnership…"
                  aria-label="Ask a question about the match"
                  className="flex-1 rounded-xl border border-[#1d4436] bg-[#06130f] px-3 py-2 text-xs text-white placeholder:text-[#98b5a9]/60"
                />
                <button
                  type="button"
                  onClick={handleVoiceAsk}
                  disabled={!voiceSupported}
                  aria-label={voiceSupported ? "Voice Ask" : "Voice Ask not supported in this browser"}
                  title={
                    voiceSupported
                      ? "Ask with your voice"
                      : "Voice input not supported in this browser"
                  }
                  className={`rounded-xl border p-2 disabled:opacity-40 ${
                    voiceActive
                      ? "border-red-400 bg-red-500/20 text-red-300"
                      : "border-[#1d4436] bg-[#112b22] text-[#98b5a9] hover:text-white"
                  }`}
                >
                  {voiceActive ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                </button>
                <button
                  type="submit"
                  disabled={askBusy || !askDraft.trim()}
                  className="rounded-xl bg-[#f5b942] px-3 py-2 text-xs font-bold text-[#06130f] disabled:opacity-50"
                >
                  Ask
                </button>
              </form>

              {askHistory.length > 0 && (
                <div className="mt-3 space-y-2 max-h-44 overflow-y-auto">
                  {askHistory.map((item, idx) => (
                    <div
                      key={idx}
                      className="rounded-xl border border-[#1d4436] bg-[#06130f]/80 p-2.5 text-xs"
                    >
                      <p className="font-semibold text-[#f5b942]">{item.q}</p>
                      <p className={`mt-1 ${item.refused ? "text-amber-200" : "text-[#e5f2ec]"}`}>
                        {item.a}
                      </p>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Chat */}
            <section
              aria-label="Live fan chat"
              className={`rounded-2xl border border-[#1d4436] bg-[#0b1f18]/90 p-4 ${
                activeTab === "chat" ? "block" : "hidden lg:block"
              }`}
            >
              <h2 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[#f5b942]">
                <MessageSquare className="h-3.5 w-3.5" />
                Fan Chat
              </h2>

              <div className="mt-2.5 h-44 overflow-y-auto space-y-1.5 rounded-xl bg-[#06130f]/70 border border-[#1d4436]/70 p-2.5">
                {chat.length === 0 ? (
                  <p className="text-center text-xs text-[#98b5a9] py-12">
                    No messages yet — cheer your team!
                  </p>
                ) : (
                  chat.map((m) => (
                    <div key={m.id} className="text-xs leading-snug">
                      <span className="font-bold text-[#f5b942]">{m.userName}: </span>
                      <span className="text-[#e5f2ec]">{m.text}</span>
                    </div>
                  ))
                )}
              </div>

              {chatFeedback && (
                <p
                  className={`mt-2 rounded-lg px-2.5 py-1.5 text-[11px] ${
                    chatFeedback.ok
                      ? "bg-emerald-500/15 text-emerald-300"
                      : "bg-red-500/15 text-red-300 border border-red-500/30"
                  }`}
                >
                  {chatFeedback.text}
                </p>
              )}

              <form onSubmit={handleChatSubmit} className="mt-2 flex items-center gap-2">
                <input
                  type="text"
                  value={chatDraft}
                  onChange={(e) => setChatDraft(e.target.value)}
                  placeholder={authToken ? "Say something respectful…" : "Sign in to chat"}
                  aria-label="Send chat message"
                  className="flex-1 rounded-xl border border-[#1d4436] bg-[#06130f] px-3 py-2 text-xs text-white placeholder:text-[#98b5a9]/60"
                />
                <button
                  type="submit"
                  disabled={chatBusy || !chatDraft.trim()}
                  aria-label="Send message"
                  className="rounded-xl bg-emerald-500 p-2 text-[#04140d] hover:bg-emerald-400 disabled:opacity-50"
                >
                  <Send className="h-4 w-4" />
                </button>
              </form>
            </section>
          </div>
        </div>
      </main>

      {/* Auth Modal */}
      {showAuthModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Sign in or create account"
        >
          <div className="w-full max-w-sm rounded-2xl border border-[#1d4436] bg-[#0b1f18] p-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <h2 className="text-base font-bold">
                {authMode === "signup" ? "Join Krikbuzz Live" : "Welcome back"}
              </h2>
              <button
                type="button"
                onClick={() => setShowAuthModal(false)}
                aria-label="Close sign in dialog"
                className="rounded-lg p-1 text-[#98b5a9] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form onSubmit={handleAuthSubmit} className="mt-4 space-y-3">
              {authMode === "signup" && (
                <div>
                  <label className="block text-[11px] text-[#98b5a9] mb-1">Display name</label>
                  <input
                    type="text"
                    required
                    value={authName}
                    onChange={(e) => setAuthName(e.target.value)}
                    className="w-full rounded-xl border border-[#1d4436] bg-[#06130f] px-3 py-2 text-sm text-white"
                  />
                </div>
              )}
              <div>
                <label className="block text-[11px] text-[#98b5a9] mb-1">Email</label>
                <input
                  type="email"
                  required
                  value={authEmail}
                  onChange={(e) => setAuthEmail(e.target.value)}
                  className="w-full rounded-xl border border-[#1d4436] bg-[#06130f] px-3 py-2 text-sm text-white"
                />
              </div>
              <div>
                <label className="block text-[11px] text-[#98b5a9] mb-1">
                  Password {authMode === "signup" ? "(min 8 chars)" : ""}
                </label>
                <input
                  type="password"
                  required
                  minLength={authMode === "signup" ? 8 : 1}
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                  className="w-full rounded-xl border border-[#1d4436] bg-[#06130f] px-3 py-2 text-sm text-white"
                />
              </div>
              {authError && <p className="text-xs text-red-300">{authError}</p>}
              <button
                type="submit"
                disabled={authBusy}
                className="w-full rounded-xl bg-[#f5b942] py-2.5 text-sm font-bold text-[#06130f] disabled:opacity-50"
              >
                {authBusy ? "Please wait…" : authMode === "signup" ? "Create Fan Account" : "Sign In"}
              </button>
            </form>

            <button
              type="button"
              onClick={() => {
                setAuthMode((m) => (m === "signup" ? "login" : "signup"));
                setAuthError(null);
              }}
              className="mt-3 w-full text-center text-xs text-[#98b5a9] hover:text-[#f5b942]"
            >
              {authMode === "signup"
                ? "Already have an account? Sign in"
                : "New here? Create a fan account"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
