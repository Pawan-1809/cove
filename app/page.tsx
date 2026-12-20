"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import s from "./page.module.css";
import { Mark } from "@/components/Mark";

// room codes read as <word>-<number>, short enough to say out loud
const WORDS = ["bay", "reef", "tide", "dune", "fern", "grove", "moss", "ridge", "stone", "wave"];

function makeCode() {
  const a = WORDS[Math.floor(Math.random() * WORDS.length)];
  const n = Math.floor(100 + Math.random() * 900);
  return `${a}-${n}`;
}

export default function Home() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [code, setCode] = useState("");
  const [mode, setMode] = useState<"open" | "restricted">("open");

  const room = code.trim().toLowerCase().replace(/\s+/g, "-");
  const canJoin = room.length > 0;

  function openRoom(target: string) {
    // the name is stored on this device, never carried in the link: an invite
    // should ask the other person who they are, not tell them
    const chosen = name.trim();
    try {
      if (chosen) localStorage.setItem("cove:name", chosen);
      sessionStorage.setItem("cove:newmode", mode);
    } catch {
      // private mode may refuse; the lobby asks for the name again
    }
    router.push(`/room/${target}`);
  }

  function start() {
    openRoom(makeCode());
  }

  function join() {
    if (!canJoin) return;
    openRoom(room);
  }

  return (
    <div className={s.page}>
      <header className={s.top}>
        <span className={s.brand}>
          <Mark size={22} />
          <span className={s.wordmark}>Cove</span>
        </span>
        <span className={s.topNote}>No sign-up, no install</span>
      </header>

      <main className={s.main}>
        <div>
          <h1 className={s.title}>
            A room to <em>sit</em> and talk.
          </h1>
          <p className={s.lede}>
            Video, screen share, a whiteboard everyone can draw on, and minutes that write
            themselves while the meeting is still going.
          </p>
          <div className={s.points}>
            <span className={s.point}>
              <span className={s.tick}>01</span>
              <span><b>Board on the call.</b> Excalidraw inside the room, shared live.</span>
            </span>
            <span className={s.point}>
              <span className={s.tick}>02</span>
              <span><b>Minutes without a button.</b> The transcript runs, the summary follows.</span>
            </span>
            <span className={s.point}>
              <span className={s.tick}>03</span>
              <span><b>Nothing to install.</b> Send the link, people click it.</span>
            </span>
          </div>
        </div>

        <section className={`${s.card} frost`}>
          <div className={s.field}>
            <label className={s.label} htmlFor="your-name">Your name</label>
            <input
              id="your-name"
              className="field-input"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="What should people call you"
              autoComplete="off"
            />
          </div>
          <div className={s.field}>
            <div className={s.label}>Who can join</div>
            <div className={s.seg} role="group" aria-label="Who can join">
              <button
                type="button"
                className={`${s.segBtn} ${mode === "open" ? s.segOn : ""}`}
                aria-pressed={mode === "open"}
                onClick={() => setMode("open")}
              >
                Anyone with the link
              </button>
              <button
                type="button"
                className={`${s.segBtn} ${mode === "restricted" ? s.segOn : ""}`}
                aria-pressed={mode === "restricted"}
                onClick={() => setMode("restricted")}
              >
                Only if I let them in
              </button>
            </div>
          </div>
          <div className={s.actions}>
            <button className="btn btn-primary" onClick={start}>
              New room
            </button>
          </div>
          <div className={s.or}>or join one</div>
          <div className={s.field}>
            <label className={s.label} htmlFor="room-code">Room code</label>
            <input
              id="room-code"
              className="field-input"
              value={code}
              onChange={(e) => setCode(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && join()}
              placeholder="bay-412"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div className={s.actions}>
            <button className="btn" onClick={join} disabled={!canJoin}>
              Join room
            </button>
          </div>
          <p className={s.foot}>
            {mode === "restricted"
              ? "The room link is the invite. You let each person in yourself."
              : "The room link is the invite. Anyone with it can join."}
          </p>
        </section>
      </main>
    </div>
  );
}
