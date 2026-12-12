"use client";

import type { VideoHTMLAttributes } from "react";

// Preview player that shows sideways camera footage upright. `rotation` is
// how far the file's picture is turned clockwise to stand up (0/90/180/270),
// the same value the worker uses when it makes the reels.
export default function TurnedVideo({
  rotation,
  className = "",
  ...props
}: VideoHTMLAttributes<HTMLVideoElement> & { rotation?: number | null }) {
  const r = ((((rotation ?? 0) % 360) + 360) % 360) as number;
  if (r === 90 || r === 270) {
    // Portrait box; the landscape video inside is turned to fill it.
    return (
      <div
        className="relative mx-auto overflow-hidden rounded-xl bg-black"
        style={{ height: "80vh", width: "calc(80vh * 9 / 16)", maxWidth: "100%" }}
      >
        <video
          {...props}
          className="absolute left-1/2 top-1/2 bg-black object-contain"
          style={{ width: "80vh", height: "calc(80vh * 9 / 16)", transform: `translate(-50%, -50%) rotate(${r}deg)` }}
        />
      </div>
    );
  }
  return <video {...props} className={className} style={r === 180 ? { transform: "rotate(180deg)" } : undefined} />;
}
