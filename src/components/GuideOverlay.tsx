import { useEffect, useState } from "react";

interface GuideBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface GuideAnnotationPayload {
  visible: boolean;
  targetBounds?: GuideBounds | null;
  displayBounds?: GuideBounds | null;
  step?: number;
  label?: string;
  stepCue?: string;
}

type GuideElectronAPI = {
  onGuideAnnotationUpdate?: (callback: (payload: GuideAnnotationPayload) => void) => () => void;
};

export default function GuideOverlay() {
  const [annotation, setAnnotation] = useState<GuideAnnotationPayload | null>(null);

  useEffect(() => {
    const prevHtmlBg = document.documentElement.style.background;
    const prevBodyBg = document.body.style.background;
    document.documentElement.style.background = "transparent";
    document.body.style.background = "transparent";

    return () => {
      document.documentElement.style.background = prevHtmlBg;
      document.body.style.background = prevBodyBg;
    };
  }, []);

  useEffect(() => {
    const api = window.electronAPI as unknown as GuideElectronAPI | undefined;
    const dispose = api?.onGuideAnnotationUpdate?.((payload) => {
      setAnnotation(payload);
    });
    return () => {
      if (typeof dispose === "function") {
        dispose();
      }
    };
  }, []);

  if (!annotation?.visible || !annotation.targetBounds) {
    return <div className="fixed inset-0 pointer-events-none select-none bg-transparent" />;
  }

  const { targetBounds, displayBounds, step, label, stepCue } = annotation;
  const left = targetBounds.x - (displayBounds?.x || 0);
  const top = targetBounds.y - (displayBounds?.y || 0);
  const width = Math.max(0, targetBounds.width);
  const height = Math.max(0, targetBounds.height);

  const viewportWidth =
    displayBounds?.width || (typeof window !== "undefined" ? window.innerWidth : 1920);
  const viewportHeight =
    displayBounds?.height || (typeof window !== "undefined" ? window.innerHeight : 1080);

  const cardMaxWidth = 300;
  const cardEstimatedHeight = 88;
  const gap = 12;
  const margin = 8;

  const placeAbove = top >= cardEstimatedHeight + gap + margin;
  const rawCardTop = placeAbove ? top - cardEstimatedHeight - gap : top + height + gap;
  const cardTop = Math.max(
    margin,
    Math.min(rawCardTop, Math.max(margin, viewportHeight - cardEstimatedHeight - margin))
  );
  const cardLeft = Math.max(
    margin,
    Math.min(left, Math.max(margin, viewportWidth - cardMaxWidth - margin))
  );

  return (
    <div className="fixed inset-0 pointer-events-none select-none overflow-hidden bg-transparent">
      <div
        className="absolute rounded-lg border-2 border-cyan-400 bg-cyan-400/10 shadow-[0_0_20px_rgba(34,211,238,0.8),inset_0_0_12px_rgba(34,211,238,0.25)] animate-pulse"
        style={{
          left: `${left}px`,
          top: `${top}px`,
          width: `${width}px`,
          height: `${height}px`,
        }}
      />

      <div
        className="absolute max-w-[300px] rounded-xl border border-cyan-400/50 bg-zinc-950/90 px-3.5 py-2.5 text-zinc-50 shadow-2xl backdrop-blur-md"
        style={{
          left: `${cardLeft}px`,
          top: `${cardTop}px`,
        }}
      >
        <div className="flex items-center gap-2">
          {step !== undefined && (
            <span className="inline-flex shrink-0 items-center rounded-md bg-cyan-400/20 px-1.5 py-0.5 text-[11px] font-semibold text-cyan-300">
              Step {step}
            </span>
          )}
          {label && (
            <span className="truncate text-xs font-semibold text-zinc-100">{label}</span>
          )}
        </div>
        {stepCue && (
          <p className="mt-1 text-xs leading-snug text-zinc-300">{stepCue}</p>
        )}
      </div>
    </div>
  );
}
