import { useCallback, useEffect, useRef, useState } from "react";
import { spoken, voiceStep, type Voice, type VoiceEvent } from "./gesture.ts";
import { noteName, type Mark } from "./marks.ts";
import { draftNotes, type Place } from "./outbox.ts";
import { transcripts } from "./transcribe.ts";

/** `recorder` is absent on a note kept from an earlier visit; `soFar` is what is recorded up to now. */
interface Take { recorder?: MediaRecorder; stream?: MediaStream; done: Promise<Blob>; soFar: () => Blob }

/** While recording, the note is written to this device this often, so a closed page loses at most this much. */
const KEEP_MS = 5000;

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

/** Stops the recorder and lets the microphone go; the whole note once it is written. */
async function close(t: Take): Promise<Blob> {
  if (t.recorder && t.recorder.state !== "inactive") t.recorder.stop();
  const blob = await t.done;
  t.stream?.getTracks().forEach((track) => track.stop());
  return blob;
}

/**
 * The voice recorder (D5, D10): MediaRecorder driven by `voiceStep`. The recording lives here until `send` hands it
 * to the chat, which keeps it until the server has it (0.5.1). Lifting a finger has no event at all, so it can never stop a note.
 * Leaving the chat stops the note and keeps it on this device under `draft`, where it waits to be sent or discarded (1.0.0 item 21).
 */
export function useVoice(draft: string, deliver: (note: Blob, name: string) => void, newest: () => Mark | null, write: (transcript: string) => void) {
  const [voice, setVoice] = useState<Voice>({ mode: "off" });
  const [now, setNow] = useState(() => Date.now());
  const [error, setError] = useState<string | null>(null);
  const state = useRef<Voice>(voice);
  const take = useRef<Promise<Take | null> | null>(null);
  // The chat may change while a note records; it goes where the composer is when it is sent.
  const send = useRef(deliver);
  send.current = deliver;

  // Item 22: when the note went off to become text.
  const [transcribing, setTranscribing] = useState(() => transcripts.since(draft));
  const [seconds, setSeconds] = useState(0);
  const wrote = useRef(write);
  wrote.current = write;
  const spent = useRef(false);

  // Item 27: the newest message when it began, and when he stopped speaking.
  const place = useRef<Place | null>(null);
  const where = useRef(newest);
  where.current = newest;
  const [began, setBegan] = useState<number | null>(null);

  const finish = async (keep: boolean) => {
    const pending = take.current, p = place.current, sent = where.current(), to = p?.to !== undefined ? p.to : sent;
    take.current = null;
    place.current = null;
    setBegan(null);
    const t = await pending;
    if (!t) return;
    const blob = await close(t);
    if (keep && blob.size) send.current(blob, noteName(p?.t ?? Date.now(), p?.from ?? null, p ? to : null, extension(blob.type), p ? sent : null)); // no place kept: no marks
    draftNotes.remove(draft).catch(() => {});
  };

  /** The note's text is in the box: the recording has done its work. */
  const drop = () => {
    take.current = null;
    place.current = null;
    setBegan(null);
    state.current = { mode: "off" };
    setVoice(state.current);
    draftNotes.remove(draft).catch(() => {});
  };
  useEffect(() => transcripts.listen(draft, (r) => {
    setTranscribing(null);
    if ("error" in r) return setError(`not transcribed: ${r.error}. The recording is kept.`);
    spent.current = true;
    wrote.current(r.text);
    drop();
  }), [draft]);
  useEffect(() => {
    if (transcribing === null) return;
    const count = () => setSeconds(Math.floor((Date.now() - transcribing) / 1000));
    count();
    const timer = setInterval(count, 1000);
    return () => clearInterval(timer);
  }, [transcribing]);

  const begin = () => {
    setError(null);
    place.current = { t: Date.now(), from: where.current() };
    setBegan(place.current.t);
    take.current = (async () => {
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const type = pickType();
        const recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
        const chunks: Blob[] = [];
        recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
        const done = new Promise<Blob>((resolve) => { recorder.onstop = () => resolve(new Blob(chunks, { type: recorder.mimeType || type || "audio/webm" })); });
        recorder.start(1000);
        return { recorder, stream, done, soFar: () => new Blob(chunks, { type: recorder.mimeType || type || "audio/webm" }) };
      } catch (e) {
        setError(`microphone: ${(e as Error).message}`);
        state.current = { mode: "off" };
        setVoice(state.current);
        place.current = null;
        setBegan(null);
        return null;
      }
    })();
  };

  const dispatch = useCallback((type: VoiceEvent["type"]) => {
    const [next, effect] = voiceStep(state.current, { type, t: Date.now() });
    state.current = next;
    setVoice(next);
    setNow(Date.now());
    if (effect === "record") begin();
    if ((effect === "pause" || effect === "stop") && place.current) place.current.to = where.current();
    if (effect === "resume" && place.current) delete place.current.to;
    if (effect === "pause") void take.current?.then((t) => { if (t?.recorder?.state === "recording") t.recorder.pause(); });
    if (effect === "resume") void take.current?.then((t) => { if (t?.recorder?.state === "paused") t.recorder.resume(); });
    // At the limit the recorder stops but keeps its take, waiting for a swipe (D10).
    if (effect === "stop") void take.current?.then((t) => { if (t) void close(t); });
    if (effect === "transcribe" && take.current) {
      setError(null);
      transcripts.start(draft, take.current.then((t) => (t ? close(t) : new Blob())));
      setTranscribing(transcripts.since(draft));
    }
    if (effect === "upload" || effect === "drop") { transcripts.cancel(draft); setTranscribing(null); setError(null); }
    if (effect === "upload") void finish(true);
    if (effect === "drop") void finish(false);
  }, []);

  useEffect(() => {
    if (voice.mode !== "recording") return;
    const timer = setInterval(() => { setNow(Date.now()); dispatch("tick"); }, 250);
    return () => clearInterval(timer);
  }, [voice.mode, dispatch]);

  // A note left here earlier comes back, held: its recorder is gone, so it can be sent, transcribed or discarded but not continued.
  const loaded = useRef(false);
  useEffect(() => {
    let gone = false;
    const patience = setTimeout(() => { loaded.current = true; }, 2000);
    draftNotes.get(draft).then((n) => {
      if (gone || spent.current || !n || state.current.mode !== "off") return;
      take.current = Promise.resolve({ done: Promise.resolve(n.note), soFar: () => n.note });
      place.current = n.place ?? null;
      setBegan(n.place?.t ?? null);
      state.current = { mode: "held", ms: n.ms };
      setVoice(state.current);
    }, () => { /* no storage on this device */ }).finally(() => { loaded.current = true; });
    return () => { gone = true; clearTimeout(patience); };
  }, [draft]);

  // Written to this device while it records, when it pauses, and when the page is put away.
  const save = useCallback(() => {
    const pending = take.current, ms = spoken(state.current, Date.now()), p = place.current;
    if (!pending) return;
    const kept = p ? { ...p, to: p.to !== undefined ? p.to : where.current() } : undefined;
    draftNotes.put(async () => {
      const t = await pending;
      const note = t?.recorder && take.current === pending ? (t.recorder.state === "inactive" ? await t.done : t.soFar()) : null;
      return note?.size ? { id: draft, note, ms, place: kept } : null;
    }).catch(() => {});
  }, [draft]);
  useEffect(() => {
    if (voice.mode === "off") return;
    save();
    const timer = voice.mode === "recording" ? setInterval(save, KEEP_MS) : undefined;
    const away = () => { if (document.visibilityState === "hidden") save(); };
    document.addEventListener("visibilitychange", away);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", away); };
  }, [voice.mode, save]);

  useEffect(() => () => {
    const pending = take.current, ms = spoken(state.current, Date.now()), p = place.current;
    take.current = null;
    if (!pending || state.current.mode === "off") return;
    const kept = p ? { ...p, to: p.to !== undefined ? p.to : where.current() } : undefined;
    draftNotes.put(async () => {
      const t = await pending;
      if (!t?.recorder) return null; // it came from here
      const note = await close(t);
      return note.size ? { id: draft, note, ms, place: kept } : null;
    }).catch(() => {});
  }, [draft]);

  return {
    voice, elapsed: spoken(voice, now), error, /** When the note in hand began. */ began,
    start: () => { if (loaded.current) dispatch("start"); },
    pause: () => dispatch("pause"), send: () => dispatch("send"), discard: () => dispatch("discard"),
    transcribe: () => dispatch("transcribe"), /** Seconds since the note went off to become text, or null. */ transcribing: transcribing === null ? null : seconds,
  };
}
