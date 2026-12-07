"use client";

// A simulated Claude conversation that shows the "Run Magic" flow. Clearly a
// demo: it's illustrative and makes no network calls. Plays once when scrolled
// into view; with reduced motion it shows the whole conversation at once.

import { useEffect, useRef, useState } from "react";

type Msg =
  | { kind: "user"; text: string }
  | { kind: "claude"; text: string }
  | { kind: "tool"; text: string; tone?: "violet" };

const SCRIPT: Msg[] = [
  { kind: "user", text: "Run Magic" },
  { kind: "claude", text: "Happy to. What would you like to build?" },
  { kind: "user", text: "A booking website for my yoga studio, Still Point. People should be able to sign up and book classes." },
  { kind: "tool", text: "magic_update_requirements · saved your answers", tone: "violet" },
  {
    kind: "claude",
    text: "Got it. You'll need GitHub for your code, Vercel to put it online, Supabase for bookings and logins, and Resend for confirmation emails. Want me to set that up?",
  },
  { kind: "user", text: "Yes please." },
  { kind: "tool", text: "Connected GitHub, Vercel, Supabase and Resend" },
  { kind: "tool", text: "Created private repository · stillpoint-yoga" },
  { kind: "tool", text: "Created database · security rules on" },
  { kind: "tool", text: "Deployed · stillpoint-yoga.vercel.app is live" },
  {
    kind: "claude",
    text: "Your website is live, and sign-up and log-in work. Shall we design the class timetable next?",
  },
];

export function ChatDemo() {
  const ref = useRef<HTMLDivElement>(null);
  const [shown, setShown] = useState(0);
  const [typing, setTyping] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduced) {
      setShown(SCRIPT.length);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let started = false;
    const step = (i: number) => {
      if (i >= SCRIPT.length) return;
      const next = SCRIPT[i];
      const wait = next.kind === "claude" ? 1100 : next.kind === "tool" ? 650 : 900;
      if (next.kind === "claude") setTyping(true);
      timer = setTimeout(() => {
        setTyping(false);
        setShown(i + 1);
        step(i + 1);
      }, wait);
    };
    const io = new IntersectionObserver(
      (entries) => {
        if (!started && entries.some((e) => e.isIntersecting)) {
          started = true;
          step(0);
        }
      },
      { threshold: 0.35 }
    );
    io.observe(el);
    return () => {
      io.disconnect();
      if (timer) clearTimeout(timer);
    };
  }, []);

  return (
    <div className="mg-chat" ref={ref}>
      <div className="mg-chat-head">
        <span className="mg-chat-dots" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
        <span>Claude · with Magic Setup connected</span>
        <span className="mg-badge plain" style={{ marginLeft: "auto" }}>
          Demo
        </span>
      </div>
      <div className="mg-chat-body" aria-live="polite">
        {SCRIPT.slice(0, shown).map((m, i) =>
          m.kind === "tool" ? (
            <div key={i} className={`mg-msg tool${m.tone === "violet" ? " violet" : ""}`}>
              <span aria-hidden="true">✓</span>
              {m.text}
            </div>
          ) : (
            <div key={i} className={`mg-msg ${m.kind}`}>
              {m.text}
            </div>
          )
        )}
        {typing && (
          <div className="mg-typing" aria-label="Claude is typing">
            <i />
            <i />
            <i />
          </div>
        )}
      </div>
    </div>
  );
}
