"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { getErrorMessage } from "@/lib/http";
import { webCallApi, webCallSocketUrl } from "../api";
import { requestMicrophone, startMicCapture, type MicCapture } from "../lib/micCapture";
import type {
  AgentState, CallStatus, TranscriptMessage, WebCallParams, WebCallReport, WebCallSession,
} from "../types";

/** How long to wait for the post-call report before closing anyway. */
const END_TIMEOUT_MS = 20_000;

/**
 * A browser test call with the campaign's AI agent, modelled on Vapi's web
 * SDK: start/stop, mute, live transcript, volume levels and call-end.
 */
export function useWebCall() {
  const [status, setStatus] = useState<CallStatus>("idle");
  const [agentState, setAgentState] = useState<AgentState>("listening");
  const [userSpeaking, setUserSpeaking] = useState(false);
  const [messages, setMessages] = useState<TranscriptMessage[]>([]);
  const [muted, setMutedState] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const [micLevel, setMicLevel] = useState(0);
  const [agentLevel, setAgentLevel] = useState(0);
  const [session, setSession] = useState<WebCallSession | null>(null);
  const [report, setReport] = useState<WebCallReport | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [endReason, setEndReason] = useState("");

  const wsRef = useRef<WebSocket | null>(null);
  const ctxRef = useRef<AudioContext | null>(null);
  const micRef = useRef<MicCapture | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const sourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const playheadRef = useRef(0);
  const mutedRef = useRef(false);
  const timersRef = useRef<{ tick?: number; raf?: number; end?: number }>({});
  const msgIdRef = useRef(0);
  const statusRef = useRef<CallStatus>("idle");

  const setStatusBoth = (s: CallStatus) => { statusRef.current = s; setStatus(s); };

  /** Stop all agent audio now (barge-in or hang-up). */
  const stopPlayback = useCallback(() => {
    for (const src of sourcesRef.current) {
      src.onended = null;
      try { src.stop(); } catch { /* not started */ }
    }
    sourcesRef.current.clear();
    playheadRef.current = 0;
  }, []);

  const teardown = useCallback(() => {
    const t = timersRef.current;
    if (t.tick) window.clearInterval(t.tick);
    if (t.raf) cancelAnimationFrame(t.raf);
    if (t.end) window.clearTimeout(t.end);
    timersRef.current = {};
    stopPlayback();
    micRef.current?.stop();
    micRef.current = null;
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws && ws.readyState <= WebSocket.OPEN) ws.close();
    ctxRef.current?.close().catch(() => {});
    ctxRef.current = null;
    analyserRef.current = null;
    setMicLevel(0);
    setAgentLevel(0);
    setUserSpeaking(false);
  }, [stopPlayback]);

  useEffect(() => teardown, [teardown]);

  const addMessage = (role: TranscriptMessage["role"], text: string) =>
    setMessages((m) => [...m, { id: ++msgIdRef.current, role, text, at: Date.now() }]);

  /** Queue one WAV of agent speech after anything still playing. */
  const playAudio = useCallback(async (data: ArrayBuffer) => {
    const ctx = ctxRef.current;
    const analyser = analyserRef.current;
    if (!ctx || !analyser) return;
    let buffer: AudioBuffer;
    try {
      buffer = await ctx.decodeAudioData(data);
    } catch {
      setNotice("Could not play the agent's audio in this browser.");
      wsRef.current?.send(JSON.stringify({ type: "playback-ended" }));
      return;
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(analyser);
    const startAt = Math.max(ctx.currentTime, playheadRef.current);
    playheadRef.current = startAt + buffer.duration;
    sourcesRef.current.add(src);
    src.onended = () => {
      sourcesRef.current.delete(src);
      if (sourcesRef.current.size === 0) {
        const ws = wsRef.current;
        if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "playback-ended" }));
      }
    };
    src.start(startAt);
  }, []);

  const handleEvent = useCallback((msg: any) => {
    switch (msg?.type) {
      case "call-start":
        setStatusBoth("active");
        timersRef.current.tick = window.setInterval(() => setSeconds((s) => s + 1), 1000);
        return;
      case "message":
        if (msg.text) addMessage(msg.role === "user" ? "user" : "assistant", msg.text);
        return;
      case "status":
        setAgentState(msg.status);
        return;
      case "speech-start":
        setUserSpeaking(true);
        stopPlayback(); // barge-in: the caller talks over the agent
        return;
      case "speech-end":
        setUserSpeaking(false);
        return;
      case "notice":
        setNotice(msg.message);
        return;
      case "call-end":
        setReport(msg.report ?? null);
        setEndReason(msg.reason ?? "");
        setStatusBoth("ended");
        teardown();
        return;
    }
  }, [stopPlayback, teardown]);

  const start = useCallback(async (params: WebCallParams) => {
    if (statusRef.current === "connecting" || statusRef.current === "active" || statusRef.current === "ending") return;
    teardown();
    setStatusBoth("connecting");
    setMessages([]); setReport(null); setNotice(""); setError(""); setEndReason("");
    setSeconds(0); setAgentState("thinking"); setMutedState(false); mutedRef.current = false;

    try {
      // Mic first: a blocked permission should fail before the AI prepares anything.
      const stream = await requestMicrophone();
      const ctx = new AudioContext();
      ctxRef.current = ctx;
      await ctx.resume();

      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.connect(ctx.destination);
      analyserRef.current = analyser;

      let sess: WebCallSession;
      try {
        sess = await webCallApi.createSession(params);
      } catch (e) {
        stream.getTracks().forEach((t) => t.stop());
        throw e;
      }
      setSession(sess);
      // Re-read: stop() may have cancelled while the session was being prepared.
      if ((statusRef.current as CallStatus) !== "connecting") { stream.getTracks().forEach((t) => t.stop()); return; } // cancelled

      // Mic pipeline first, so it is ready the moment the call starts. The
      // socket is opened afterwards and its handlers attached in the same tick:
      // the server sends `call-start` immediately, and an event that arrives
      // before `onmessage` is set is lost.
      micRef.current = await startMicCapture(ctx, stream, (pcm, level) => {
        setMicLevel(mutedRef.current ? 0 : level);
        const live = wsRef.current;
        if (!mutedRef.current && live?.readyState === WebSocket.OPEN && statusRef.current === "active") live.send(pcm);
      });
      // Cancelled while the worklet was loading: release the mic straight away.
      if ((statusRef.current as CallStatus) !== "connecting") { micRef.current?.stop(); micRef.current = null; return; }

      const ws = new WebSocket(webCallSocketUrl(sess));
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      ws.onmessage = (e) => {
        if (typeof e.data === "string") {
          try { handleEvent(JSON.parse(e.data)); } catch { /* ignore junk */ }
        } else {
          playAudio(e.data as ArrayBuffer);
        }
      };
      ws.onclose = (e) => {
        if (statusRef.current === "ended") return;
        const wasLive = statusRef.current === "active" || statusRef.current === "ending";
        teardown();
        if (wasLive) {
          setStatusBoth("ended");
          setEndReason(e.reason || "connection-closed");
        } else {
          setStatusBoth("error");
          setError(e.code === 1008
            ? "The call link expired. Please try again."
            : "Could not connect to the call server. Check the backend is running and reachable over WebSocket.");
        }
      };

      // Agent voice level for the visualiser.
      const levels = new Uint8Array(analyser.fftSize);
      const loop = () => {
        const a = analyserRef.current;
        if (!a) return;
        a.getByteTimeDomainData(levels);
        let sum = 0;
        for (let i = 0; i < levels.length; i++) { const v = (levels[i] - 128) / 128; sum += v * v; }
        setAgentLevel(Math.sqrt(sum / levels.length));
        timersRef.current.raf = requestAnimationFrame(loop);
      };
      timersRef.current.raf = requestAnimationFrame(loop);
    } catch (e) {
      teardown();
      setStatusBoth("error");
      setError(getErrorMessage(e, "Could not start the call"));
    }
  }, [teardown, handleEvent, playAudio]);

  /** Hang up and wait for the call report. */
  const stop = useCallback(() => {
    const ws = wsRef.current;
    if (statusRef.current === "connecting") {
      setStatusBoth("idle");
      teardown();
      return;
    }
    if (!ws || ws.readyState !== WebSocket.OPEN) { teardown(); setStatusBoth("ended"); return; }
    setStatusBoth("ending");
    stopPlayback();
    micRef.current?.stop();
    micRef.current = null;
    setMicLevel(0);
    ws.send(JSON.stringify({ type: "end" }));
    timersRef.current.end = window.setTimeout(() => {
      teardown();
      setStatusBoth("ended");
    }, END_TIMEOUT_MS);
  }, [teardown, stopPlayback]);

  const setMuted = useCallback((value: boolean) => {
    mutedRef.current = value;
    setMutedState(value);
  }, []);

  const reset = useCallback(() => {
    teardown();
    setStatusBoth("idle");
    setMessages([]); setReport(null); setNotice(""); setError(""); setSeconds(0); setSession(null);
  }, [teardown]);

  return {
    status, agentState, userSpeaking, messages, muted, seconds, micLevel, agentLevel,
    session, report, notice, error, endReason,
    start, stop, setMuted, reset,
  };
}

export type WebCall = ReturnType<typeof useWebCall>;
