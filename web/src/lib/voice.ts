import { useCallback, useEffect, useRef, useState } from "react";
import { VOICE_LIMIT_MS, voiceStep, type Voice, type VoiceEvent } from "./gesture.ts";

interface Take { recorder: MediaRecorder; stream: MediaStream; done: Promise<Blob> }

/** Opus in WebM where the browser has it, MP4/AAC on iOS Safari (§9). */
function pickType(): string {
  for (const t of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) if (MediaRecorder.isTypeSupported?.(t)) return t;
  return "";
}

function extension(type: string): string {
  if (type.includes("mp4") || type.includes("aac")) return "m4a";
  if (type.includes("ogg")) return "ogg";
  return "webm";
}

/**
 * The voice recorder (D5, D10): MediaRecorder driven by `voiceStep`. The recording lives here until `send` hands it
 * to the chat, which keeps it until the server has it (0.5.1). Lifting a finger has no event at all, so it can never stop a note.
 */
export function useVoice(deliver: (note: Blob, name: string) => void) {
  const [voice, setVoice] = useState<Voice>({ mode: "off" });
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const state = useRef<Voice>(voice);
  const take = useRef<Promise<Take | null> | null>(null);
  // The chat may change while a note records; it goes where the composer is when it is sent.
  const send = useRef(deliver);
  send.current = deliver;

  const finish = async (keep: boolean) => {
    const pending = take.current;
    take.current = null;
    const t = await pending;
    if (!t) return;
    if (t.recorder.state !== "inactive") t.recorder.stop();
    const blob = await t.done;
    t.stream.getTracks().forEach((track) => track.stop());
    if (keep && blob.size) send.current(blob, `voice-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${extension(blob.type)}`);
  };

  const begin = () => {
    setError(null);
    take.current = (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const type = pickType();
        const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
        const chunks: Blob[] = [];
        recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
        const done = new Promise<Blob>((resolve) => { recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || type || "audio/webm" })); });
        recorder.start(1000);
        return { recorder, stream, done };
      } catch (e) {
        setError(`microphone: ${(e as Error).message}`);
        state.current = { mode: "off" };
        setVoice(state.current);
        return null;
      }
    })();
  };

  const dispatch = useCallback((type: VoiceEvent["type"]) => {
    const [next, effect] = voiceStep(state.current, { type, t: Date.now() });
    state.current = next;
    setVoice(next);
    if (effect === "record") { setNow(Date.now()); begin(); }
    // At the limit the recorder stops but keeps its take, waiting for a swipe (D10).
    if (effect === "stop") void take.current?.then((t) => { if (t && t.recorder.state !== "inactive") t.recorder.stop(); });
    if (effect === "upload") void finish(true);
    if (effect === "drop") void finish(false);
  }, []);

  useEffect(() => {
    if (voice.mode !== "recording") return;
    const timer = setInterval(() => { setNow(Date.now()); dispatch("tick"); }, 250);
    return () => clearInterval(timer);
  }, [voice.mode, dispatch]);

  useEffect(() => () => { void finish(false); }, []);

  const elapsed = voice.mode === "off" ? 0 : Math.max(0, (voice.mode === "held" ? voice.since + VOICE_LIMIT_MS : now) - voice.since);
  return { voice, elapsed, error, start: () => dispatch("start"), send: () => dispatch("send"), discard: () => dispatch("discard") };
}
