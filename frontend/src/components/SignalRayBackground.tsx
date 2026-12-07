import { useEffect, useRef } from 'react';

export type RayMode = 'normal' | 'subtle' | 'paused';

interface RouteDef {
  pts: [number, number][];
  speed: number;
  tail: number;
  phase: number;
}

const BASE_ROUTES: RouteDef[] = [
  {
    pts: [
      [0.02, 0.16],
      [0.24, 0.16],
      [0.27, 0.21],
      [0.5, 0.21],
      [0.53, 0.27],
      [0.83, 0.27],
      [0.87, 0.22],
      [0.98, 0.22],
    ],
    speed: 112,
    tail: 185,
    phase: 0.08,
  },
  {
    pts: [
      [0.97, 0.43],
      [0.74, 0.43],
      [0.7, 0.48],
      [0.44, 0.48],
      [0.4, 0.54],
      [0.14, 0.54],
      [0.1, 0.49],
      [0.02, 0.49],
    ],
    speed: 98,
    tail: 170,
    phase: 0.42,
  },
  {
    pts: [
      [0.14, 0.03],
      [0.14, 0.34],
      [0.19, 0.39],
      [0.19, 0.72],
      [0.24, 0.77],
      [0.65, 0.77],
      [0.69, 0.84],
      [0.96, 0.84],
    ],
    speed: 90,
    tail: 170,
    phase: 0.25,
  },
  {
    pts: [
      [0.86, 0.04],
      [0.86, 0.29],
      [0.82, 0.34],
      [0.82, 0.65],
      [0.77, 0.7],
      [0.37, 0.7],
      [0.32, 0.76],
      [0.04, 0.76],
    ],
    speed: 106,
    tail: 160,
    phase: 0.68,
  },
  {
    pts: [
      [0.03, 0.91],
      [0.35, 0.91],
      [0.39, 0.85],
      [0.58, 0.85],
      [0.62, 0.61],
      [0.96, 0.61],
    ],
    speed: 120,
    tail: 155,
    phase: 0.55,
  },
  {
    pts: [
      [0.52, 0.02],
      [0.52, 0.18],
      [0.56, 0.23],
      [0.56, 0.53],
      [0.61, 0.58],
      [0.95, 0.58],
    ],
    speed: 86,
    tail: 150,
    phase: 0.84,
  },
];

interface PolyGeom {
  pxPts: [number, number][];
  cum: number[];
  total: number;
}

function buildGeom(pts: [number, number][], w: number, h: number): PolyGeom {
  const pxPts: [number, number][] = pts.map(([x, y]) => [x * w, y * h]);
  const cum = [0];
  for (let i = 1; i < pxPts.length; i++) {
    const dx = pxPts[i][0] - pxPts[i - 1][0];
    const dy = pxPts[i][1] - pxPts[i - 1][1];
    cum.push(cum[i - 1] + Math.hypot(dx, dy));
  }
  return { pxPts, cum, total: cum[cum.length - 1] };
}

function pointAtDist(geom: PolyGeom, d: number): [number, number] {
  const { pxPts, cum, total } = geom;
  const clamped = Math.max(0, Math.min(total, d));
  for (let i = 1; i < pxPts.length; i++) {
    if (clamped <= cum[i] || i === pxPts.length - 1) {
      const segLen = cum[i] - cum[i - 1] || 1;
      const t = (clamped - cum[i - 1]) / segLen;
      return [
        pxPts[i - 1][0] + (pxPts[i][0] - pxPts[i - 1][0]) * t,
        pxPts[i - 1][1] + (pxPts[i][1] - pxPts[i - 1][1]) * t,
      ];
    }
  }
  return pxPts[0];
}

function drawPolySpan(
  ctx: CanvasRenderingContext2D,
  geom: PolyGeom,
  dA: number,
  dB: number,
  headAtB: boolean,
  colorRgb: string,
  maxAlpha: number,
  lineWidth: number,
) {
  const lo = Math.max(0, Math.min(dA, dB));
  const hi = Math.min(geom.total, Math.max(dA, dB));
  if (hi - lo < 1) return;
  const steps = 16;
  ctx.lineCap = 'round';
  ctx.lineWidth = lineWidth;
  for (let s = 0; s < steps; s++) {
    const t0 = s / steps;
    const t1 = (s + 1) / steps;
    const p0 = pointAtDist(geom, lo + (hi - lo) * t0);
    const p1 = pointAtDist(geom, lo + (hi - lo) * t1);
    const prog = headAtB ? t1 : 1 - t0;
    const alpha = Math.pow(prog, 1.9) * maxAlpha;
    ctx.strokeStyle = `rgba(${colorRgb}, ${alpha.toFixed(3)})`;
    ctx.beginPath();
    ctx.moveTo(p0[0], p0[1]);
    ctx.lineTo(p1[0], p1[1]);
    ctx.stroke();
  }
}

export function SignalRayBackground({
  theme,
  mode,
}: {
  theme: 'light' | 'dark';
  mode: RayMode;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const phasesRef = useRef<number[]>(BASE_ROUTES.map((r) => r.phase));

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
    let rafId = 0;
    let lastTs = performance.now();

    const drawFrame = (dt: number, animate: boolean) => {
      const width = window.innerWidth;
      const height = window.innerHeight;
      if (width < 10 || height < 10) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(width * dpr);
      const targetH = Math.round(height * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      const isDark = theme === 'dark';
      const rayRgb = isDark ? '69, 137, 255' : '15, 98, 254';
      const gridColor = isDark
        ? 'rgba(208, 226, 255, 0.032)'
        : 'rgba(15, 98, 254, 0.042)';

      // Subtle architectural grid
      const gridStep = 40;
      ctx.strokeStyle = gridColor;
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = 0; x < width; x += gridStep) {
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, height);
      }
      for (let y = 0; y < height; y += gridStep) {
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(width, y + 0.5);
      }
      ctx.stroke();

      const effectivePaused = !animate || mode === 'paused' || motionQuery.matches;
      const alphaScale = mode === 'subtle' ? 0.44 : effectivePaused ? 0.35 : 0.9;
      const trackAlpha = mode === 'subtle' ? 0.042 : 0.072;
      const speedMult = mode === 'subtle' ? 0.62 : effectivePaused ? 0 : 1.0;

      for (let i = 0; i < BASE_ROUTES.length; i++) {
        const route = BASE_ROUTES[i];
        const geom = buildGeom(route.pts, width, height);
        if (geom.total < 1) continue;

        if (speedMult > 0 && dt > 0) {
          phasesRef.current[i] =
            (phasesRef.current[i] + (route.speed * speedMult * dt) / (geom.total * 2)) % 1;
        }

        // Dormant orthogonal guide lines
        ctx.strokeStyle = `rgba(${rayRgb}, ${trackAlpha})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        geom.pxPts.forEach(([x, y], idx) =>
          idx === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y),
        );
        ctx.stroke();

        const phase = phasesRef.current[i];
        const forward = phase <= 0.5;
        const u = forward ? phase * 2 : (1 - phase) * 2;
        const headDist = u * geom.total;
        const tailDist = forward ? headDist - route.tail : headDist + route.tail;

        // Junction crosshairs that gently light up as a ray turns
        for (let v = 1; v < geom.pxPts.length - 1; v++) {
          const [vx, vy] = geom.pxPts[v];
          const near = effectivePaused
            ? 0
            : Math.max(0, 1 - Math.abs(headDist - geom.cum[v]) / 60);
          const crossAlpha = (0.08 + near * 0.42) * alphaScale;
          ctx.strokeStyle = `rgba(${rayRgb}, ${crossAlpha.toFixed(3)})`;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(vx - 3.5, vy);
          ctx.lineTo(vx + 3.5, vy);
          ctx.moveTo(vx, vy - 3.5);
          ctx.lineTo(vx, vy + 3.5);
          ctx.stroke();
        }

        if (!effectivePaused) {
          drawPolySpan(
            ctx,
            geom,
            tailDist,
            headDist,
            forward,
            rayRgb,
            0.16 * alphaScale,
            4.2,
          );
          drawPolySpan(
            ctx,
            geom,
            tailDist,
            headDist,
            forward,
            rayRgb,
            0.85 * alphaScale,
            1.5,
          );

          const [hx, hy] = pointAtDist(geom, headDist);
          ctx.fillStyle = `rgba(${rayRgb}, ${(0.28 * alphaScale).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(hx, hy, 4.5, 0, Math.PI * 2);
          ctx.fill();

          ctx.fillStyle = `rgba(${rayRgb}, ${(0.95 * alphaScale).toFixed(3)})`;
          ctx.beginPath();
          ctx.arc(hx, hy, 1.9, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    };

    const tick = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - lastTs) / 1000));
      lastTs = now;
      if (document.visibilityState === 'visible') {
        drawFrame(dt, true);
      }
      if (mode !== 'paused' && !motionQuery.matches) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const onResize = () => {
      drawFrame(0, false);
    };

    drawFrame(0, mode !== 'paused' && !motionQuery.matches);
    if (mode !== 'paused' && !motionQuery.matches) {
      rafId = window.requestAnimationFrame(tick);
    }

    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [theme, mode]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 h-full w-full"
    />
  );
}
