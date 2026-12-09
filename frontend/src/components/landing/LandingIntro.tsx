import { useCallback, useEffect, useRef, useState } from "react";
import BrandLogo from "../BrandLogo";
import "./LandingIntro.css";

const MIN_INTRO_MS = 1050;
const EXIT_DURATION_MS = 440;
const MAX_HOLD_MS = 8000;
const WAVE_BARS = [10, 18, 26, 15, 24, 15, 26, 18, 10];

function shouldSkipIntro(): boolean {
  if (typeof window === "undefined") return true;
  if (new URLSearchParams(window.location.search).has("access")) return true;
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

export default function LandingIntro({ ready }: { ready: boolean }) {
  const [phase, setPhase] = useState<"playing" | "leaving" | "done">(() =>
    shouldSkipIntro() ? "done" : "playing",
  );
  const startedAtRef = useRef<number | null>(null);

  const startLeave = useCallback(() => {
    setPhase((current) => (current === "playing" ? "leaving" : current));
  }, []);

  useEffect(() => {
    if (phase !== "playing") return;
    if (startedAtRef.current === null) startedAtRef.current = Date.now();
    const timers: number[] = [window.setTimeout(startLeave, MAX_HOLD_MS)];
    if (ready) {
      const remaining = Math.max(0, MIN_INTRO_MS - (Date.now() - startedAtRef.current));
      timers.push(window.setTimeout(startLeave, remaining));
    }
    return () => timers.forEach((id) => window.clearTimeout(id));
  }, [phase, ready, startLeave]);

  useEffect(() => {
    if (phase !== "leaving") return;
    const doneTimer = window.setTimeout(() => setPhase("done"), EXIT_DURATION_MS + 40);
    return () => window.clearTimeout(doneTimer);
  }, [phase]);

  useEffect(() => {
    if (phase === "done") return;
    const root = document.documentElement;
    const prevOverflow = root.style.overflow;
    if (phase === "playing") root.style.overflow = "hidden";

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") startLeave();
    };
    window.addEventListener("keydown", onKeyDown);

    return () => {
      root.style.overflow = prevOverflow;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [phase, startLeave]);

  if (phase === "done") return null;

  return (
    <div
      aria-hidden="true"
      onClick={startLeave}
      onTransitionEnd={(event) => {
        if (phase === "leaving" && event.target === event.currentTarget && event.propertyName === "opacity") {
          setPhase("done");
        }
      }}
      className={`hm-intro${phase === "leaving" ? " is-leaving" : ""}`}
    >
      <div className="hm-intro__grid" />
      <div className="hm-intro__glow" />

      <div className="hm-intro__stage">
        <div className="hm-intro__emblem">
          <span className="hm-intro__rail hm-intro__rail--left" />
          <span className="hm-intro__sonar" />
          <span className="hm-intro__sonar hm-intro__sonar--outer" />
          <div className="hm-intro__core">
            <img src="/heymint-icon.svg" alt="" width={42} height={42} draggable={false} />
          </div>
          <span className="hm-intro__rail hm-intro__rail--right" />
        </div>

        <div className="hm-intro__wave">
          {WAVE_BARS.map((height, index) => (
            <i key={index} style={{ height, animationDelay: `${index * -0.11}s` }} />
          ))}
        </div>

        <div className="hm-intro__brand">
          <BrandLogo className="w-32 sm:w-36" />
        </div>
        <span className="hm-intro__rule" />
      </div>
    </div>
  );
}
