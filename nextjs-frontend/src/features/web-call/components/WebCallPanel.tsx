"use client";
import { useEffect, useRef } from "react";
import { Spinner } from "@/components/ui";
import { useWebCall } from "../hooks/useWebCall";
import type { AgentState, CallStatus, TranscriptMessage, WebCallParams, WebCallReport } from "../types";

type WebCallPanelProps = {
  /** What to call with. Read when the call starts, so later edits apply to the next call. */
  params: WebCallParams;
  /** Heading shown above the call, e.g. the campaign name. */
  title?: string;
  subtitle?: string;
  /** Blocks starting (e.g. nothing selected yet), with the reason shown on the button. */
  disabledReason?: string;
  /** Fixed height for the transcript (the panel grows otherwise). */
  compact?: boolean;
};

const fmt = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;

const AGENT_LABEL: Record<AgentState, string> = {
  listening: "Listening…",
  thinking: "Thinking…",
  speaking: "Speaking…",
};

const END_REASON: Record<string, string> = {
  "customer-ended-call": "You ended the call",
  "max-duration": "Maximum test-call length reached",
  "connection-closed": "Connection closed",
};

/**
 * Talk to the AI agent from the browser, the way Vapi's dashboard "Talk to
 * Assistant" test call works: one button starts a web call, the orb follows
 * who is talking, the transcript streams in live, and mute / end call sit
 * at the bottom. When the call ends you see what the campaign would record.
 */
export function WebCallPanel({ params, title = "Test call", subtitle, disabledReason, compact }: WebCallPanelProps) {
  const call = useWebCall();
  const { status } = call;
  const live = status === "active" || status === "ending";

  return (
    <div className="rounded-2xl border border-ink-600/60 bg-ink-900 overflow-hidden">
      {/* Header */}
      <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-ink-600/50">
        <div className="min-w-0">
          <div className="font-display font-semibold text-mist-100 truncate">{call.session?.campaignName || title}</div>
          <div className="text-xs text-mist-500 font-body truncate">
            {call.session?.leadName ? `Calling as lead: ${call.session.leadName}` : subtitle || "Web call · nothing is dialled or saved"}
          </div>
        </div>
        <StatusPill status={status} seconds={call.seconds} />
      </div>

      <div className="grid md:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
        {/* Call area */}
        <div className="flex flex-col items-center justify-center gap-5 px-5 py-8 md:border-r border-ink-600/50">
          <Orb
            status={status}
            agentState={call.agentState}
            userSpeaking={call.userSpeaking}
            level={call.agentState === "speaking" ? call.agentLevel * 3 : call.micLevel * 4}
          />
          <div className="text-sm font-body text-mist-400 h-5">
            {status === "connecting" && "Preparing the agent’s script…"}
            {status === "active" && (call.userSpeaking ? "You’re speaking…" : AGENT_LABEL[call.agentState])}
            {status === "ending" && "Ending call & writing the report…"}
            {status === "ended" && (END_REASON[call.endReason] || "Call ended")}
            {status === "idle" && "Click to start a web call with your agent"}
            {status === "error" && "Call failed"}
          </div>

          {/* Controls */}
          {live || status === "connecting" ? (
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={() => call.setMuted(!call.muted)}
                disabled={status !== "active"}
                title={call.muted ? "Unmute microphone" : "Mute microphone"}
                className={`btn-press w-12 h-12 rounded-full flex items-center justify-center border transition-all disabled:opacity-40 ${
                  call.muted ? "bg-neon-amber/15 border-neon-amber/40 text-neon-amber" : "bg-ink-800 border-ink-600 text-mist-300 hover:text-mist-100"
                }`}
              >
                <MicIcon off={call.muted} />
              </button>
              <button
                type="button"
                onClick={call.stop}
                disabled={status === "ending"}
                className="btn-press flex items-center gap-2 h-12 px-6 rounded-full bg-neon-red hover:bg-neon-red/90 text-white font-display font-semibold text-sm disabled:opacity-50 transition-all"
              >
                {status === "ending" ? <Spinner className="w-4 h-4" /> : <PhoneIcon down />}
                {status === "connecting" ? "Cancel" : "End Call"}
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => call.start(params)}
              disabled={!!disabledReason}
              className="btn-press flex items-center gap-2 h-12 px-7 rounded-full bg-neon-green hover:bg-neon-green/90 text-white font-display font-semibold text-sm shadow-glow-green disabled:opacity-40 transition-all"
            >
              <PhoneIcon />
              {disabledReason || (status === "ended" ? "Call Again" : "Talk to Assistant")}
            </button>
          )}

          {call.error && <p className="text-xs text-neon-red font-body text-center max-w-xs" role="alert">{call.error}</p>}
          {call.notice && <p className="text-xs text-neon-amber font-body text-center max-w-xs">{call.notice}</p>}
          {!live && status !== "ended" && (
            <p className="text-[11px] text-mist-600 font-body text-center max-w-xs">
              Uses your microphone. Headphones give the most realistic result (no echo). Speak, pause, and the agent replies — you can interrupt it like a real caller.
            </p>
          )}
        </div>

        {/* Transcript + report */}
        <div className="flex flex-col min-h-0">
          <div className="px-5 pt-4 pb-2 text-[10px] font-mono uppercase tracking-wider text-mist-500">Transcript</div>
          <Transcript messages={call.messages} status={status} thinking={status === "active" && call.agentState === "thinking"} compact={compact} />
          {status === "ended" && call.report && <Report report={call.report} />}
        </div>
      </div>
    </div>
  );
}

function StatusPill({ status, seconds }: { status: CallStatus; seconds: number }) {
  if (status === "active" || status === "ending") {
    return (
      <span className="flex items-center gap-2 text-xs font-mono px-3 py-1 rounded-full bg-neon-green/10 text-neon-green border border-neon-green/25 flex-shrink-0">
        <span className="w-2 h-2 rounded-full bg-neon-green live-dot" /> {fmt(seconds)}
      </span>
    );
  }
  if (status === "connecting") {
    return <span className="text-xs font-mono px-3 py-1 rounded-full bg-ink-800 text-mist-400 border border-ink-600 flex-shrink-0">Connecting…</span>;
  }
  if (status === "ended") {
    return <span className="text-xs font-mono px-3 py-1 rounded-full bg-ink-800 text-mist-400 border border-ink-600 flex-shrink-0">Ended · {fmt(seconds)}</span>;
  }
  return null;
}

/** The pulsing circle: lime when the agent talks, green when you talk, breathing while it thinks. */
function Orb({ status, agentState, userSpeaking, level }: { status: CallStatus; agentState: AgentState; userSpeaking: boolean; level: number }) {
  const active = status === "active";
  const scale = active ? 1 + Math.min(level, 1) * 0.35 : 1;
  const color = !active
    ? "rgba(11,48,72,0.12)"
    : userSpeaking
      ? "#157A4F"
      : agentState === "speaking"
        ? "#B9F12F"
        : "rgba(11,48,72,0.25)";
  const thinking = (active && agentState === "thinking" && !userSpeaking) || status === "connecting" || status === "ending";
  return (
    <div className="relative w-36 h-36 flex items-center justify-center">
      <div
        className={`absolute inset-0 rounded-full transition-transform duration-100 ${thinking ? "animate-pulse" : ""}`}
        style={{ background: color, opacity: 0.25, transform: `scale(${scale * 1.15})` }}
      />
      <div
        className={`relative w-28 h-28 rounded-full flex items-center justify-center transition-all duration-100 shadow-lg ${thinking ? "animate-pulse" : ""}`}
        style={{ background: color, transform: `scale(${scale})` }}
      >
        <span className={`text-3xl ${active ? "text-brand-maritime" : "text-mist-500"}`}>
          {status === "connecting" || status === "ending" ? <Spinner className="w-7 h-7" /> : userSpeaking ? "🗣" : "🤖"}
        </span>
      </div>
    </div>
  );
}

function Transcript({ messages, status, thinking, compact }: { messages: TranscriptMessage[]; status: CallStatus; thinking: boolean; compact?: boolean }) {
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [messages.length, thinking]);

  return (
    <div className={`px-5 pb-4 space-y-3 overflow-y-auto ${compact ? "h-64" : "h-80 md:h-[22rem]"}`}>
      {messages.length === 0 && (
        <p className="text-xs text-mist-600 font-body pt-6 text-center">
          {status === "connecting" ? "The agent will greet you first, like when a lead picks up." : "The conversation will appear here as you talk."}
        </p>
      )}
      {messages.map((m) => (
        <div key={m.id} className={`flex flex-col ${m.role === "user" ? "items-end" : "items-start"} animate-fade-in`}>
          <span className="text-[10px] font-mono uppercase tracking-wider text-mist-500 mb-1">
            {m.role === "user" ? "You (lead)" : "Assistant"}
          </span>
          <div
            className={`max-w-[85%] text-sm font-body px-3.5 py-2 rounded-2xl ${
              m.role === "user" ? "bg-brand-maritime text-brand-cloud rounded-br-md" : "bg-ink-800 text-mist-100 border border-ink-600/60 rounded-bl-md"
            }`}
          >
            {m.text}
          </div>
        </div>
      ))}
      {thinking && messages.length > 0 && (
        <div className="flex items-center gap-1 text-mist-500 pl-1" aria-label="Assistant is thinking">
          <span className="w-1.5 h-1.5 rounded-full bg-mist-500 animate-bounce" />
          <span className="w-1.5 h-1.5 rounded-full bg-mist-500 animate-bounce [animation-delay:120ms]" />
          <span className="w-1.5 h-1.5 rounded-full bg-mist-500 animate-bounce [animation-delay:240ms]" />
        </div>
      )}
      <div ref={endRef} />
    </div>
  );
}

/** What the campaign would have stored on the lead after this conversation. */
function Report({ report }: { report: WebCallReport }) {
  return (
    <div className="mx-5 mb-5 rounded-xl border border-neon-teal/25 bg-neon-teal/5 p-4 space-y-2 animate-fade-in">
      <div className="flex items-center justify-between">
        <div className="text-sm font-display font-semibold text-mist-100">What this call would record</div>
        <span className="text-xs font-mono text-mist-500">{fmt(report.durationSeconds)}</span>
      </div>
      <div className="flex flex-wrap gap-2 text-xs font-body">
        {report.outcome && (
          <span className="px-2.5 py-1 rounded-full bg-ink-800 border border-ink-600 text-mist-200 capitalize">Outcome: {report.outcome}</span>
        )}
        {report.score !== null && (
          <span className="px-2.5 py-1 rounded-full bg-ink-800 border border-ink-600 text-mist-200">Lead score: {report.score}</span>
        )}
      </div>
      {report.summary && <p className="text-sm text-mist-300 font-body">{report.summary}</p>}
      {report.data.length > 0 && (
        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 pt-1">
          {report.data.map((d) => (
            <div key={d.key} className="text-xs font-body">
              <dt className="text-mist-500">{d.label}</dt>
              <dd className={d.value ? "text-mist-100" : "text-mist-600 italic"}>{d.value || "not captured"}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="text-[11px] text-mist-600 font-body">Test call only — nothing was saved to your leads or campaign stats.</p>
    </div>
  );
}

function PhoneIcon({ down }: { down?: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden style={down ? { transform: "rotate(135deg)" } : undefined}>
      <path d="M6.6 10.8a15.1 15.1 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11.4 11.4 0 0 0 3.6.57 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1c0 1.25.2 2.45.57 3.57a1 1 0 0 1-.25 1z" />
    </svg>
  );
}

function MicIcon({ off }: { off?: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <rect x="9" y="2" width="6" height="12" rx="3" />
      <path d="M5 10a7 7 0 0 0 14 0M12 17v4M8 21h8" />
      {off && <path d="M3 3l18 18" />}
    </svg>
  );
}
