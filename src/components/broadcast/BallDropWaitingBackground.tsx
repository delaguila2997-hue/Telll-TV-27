import { useEffect, useRef } from 'react';

/**
 * Decorative, non-interactive 2D physics background for the private master
 * waiting screen. It is intentionally self-contained: no network, no controls,
 * no external assets, and no connection to upload or broadcast state.
 */
export function BallDropWaitingBackground() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const context = canvas?.getContext('2d', { alpha: false });
    if (!canvas || !context) return;

    let raf = 0;
    let width = 1;
    let height = 1;
    let lastTime = 0;
    let segments: Array<{ ax: number; ay: number; bx: number; by: number }> = [];
    const balls: Array<{ x: number; y: number; vx: number; vy: number; r: number; color: string; bornAt: number }> = [];
    const colors = ['#e33b35', '#f4d33e', '#3c9b59', '#397bd7', '#b64acb', '#f28a35', '#f1eee2'];
    const gravity = 920;
    const maxBalls = 34;

    const makeTrack = () => {
      segments = [];
      const rowGap = Math.max(155, width * 0.47);
      const rowCount = Math.ceil(height / rowGap) + 2;
      const line = (ax: number, ay: number, bx: number, by: number) => {
        segments.push({ ax, ay, bx, by });
      };
      const curve = (startX: number, startY: number, controlX: number, controlY: number, endX: number, endY: number) => {
        let previous = { x: startX, y: startY };
        for (let step = 1; step <= 22; step += 1) {
          const t = step / 22;
          const inv = 1 - t;
          const point = {
            x: inv * inv * startX + 2 * inv * t * controlX + t * t * endX,
            y: inv * inv * startY + 2 * inv * t * controlY + t * t * endY,
          };
          line(previous.x, previous.y, point.x, point.y);
          previous = point;
        }
      };
      const addX = (cx: number, cy: number, size: number) => {
        line(cx - size, cy - size, cx + size, cy + size);
        line(cx - size, cy + size, cx + size, cy - size);
      };
      const addV = (cx: number, cy: number, size: number) => {
        line(cx - size, cy - size * 0.65, cx, cy + size * 0.65);
        line(cx, cy + size * 0.65, cx + size, cy - size * 0.65);
      };
      const addZigzag = (cx: number, cy: number, size: number) => {
        line(cx - size * 1.5, cy - size * 0.55, cx - size * 0.5, cy + size * 0.55);
        line(cx - size * 0.5, cy + size * 0.55, cx + size * 0.5, cy - size * 0.55);
        line(cx + size * 0.5, cy - size * 0.55, cx + size * 1.5, cy + size * 0.55);
      };

      for (let row = -1; row < rowCount; row += 1) {
        const y = row * rowGap + 90;
        const gapCenter = width * (row % 2 === 0 ? 0.52 : 0.34);
        const gap = Math.max(38, width * 0.12);
        const leftEnd = gapCenter - gap;
        const rightStart = gapCenter + gap;
        curve(-18, y, width * 0.08, y + rowGap * 0.8, leftEnd, y + rowGap * 0.58);
        curve(rightStart, y + rowGap * 0.58, width * 0.92, y + rowGap * 0.8, width + 18, y);

        // Ramp layout inspired by the user's sketch: open diagonal rails and
        // broad curved ramps, with gaps so balls can keep progressing downward.
        const obstacleY = y + rowGap * 0.27;
        const obstacleSize = Math.max(15, Math.min(27, width * 0.075));
        const leftX = width * 0.24;
        const rightX = width * 0.76;
        switch (Math.abs(row) % 4) {
          case 0:
            addX(leftX, obstacleY, obstacleSize);
            addX(rightX, obstacleY + rowGap * 0.12, obstacleSize);
            curve(width * 0.42, obstacleY + rowGap * 0.3, width * 0.49, obstacleY + rowGap * 0.08, width * 0.58, obstacleY + rowGap * 0.02);
            break;
          case 1:
            curve(width * 0.12, obstacleY, width * 0.2, obstacleY + rowGap * 0.18, width * 0.34, obstacleY + rowGap * 0.3);
            curve(width * 0.72, obstacleY + rowGap * 0.24, width * 0.82, obstacleY + rowGap * 0.02, width * 0.9, obstacleY - rowGap * 0.08);
            line(width * 0.42, obstacleY + rowGap * 0.34, width * 0.57, obstacleY + rowGap * 0.08);
            break;
          case 2:
            curve(width * 0.18, obstacleY + rowGap * 0.2, width * 0.08, obstacleY + rowGap * 0.38, width * 0.28, obstacleY + rowGap * 0.58);
            curve(width * 0.58, obstacleY + rowGap * 0.48, width * 0.76, obstacleY + rowGap * 0.28, width * 0.9, obstacleY + rowGap * 0.04);
            addX(width * 0.5, obstacleY, obstacleSize * 0.85);
            break;
          default:
            line(width * 0.12, obstacleY, width * 0.34, obstacleY + rowGap * 0.24);
            curve(width * 0.6, obstacleY + rowGap * 0.36, width * 0.72, obstacleY + rowGap * 0.2, width * 0.84, obstacleY + rowGap * 0.02);
            curve(width * 0.18, obstacleY + rowGap * 0.52, width * 0.08, obstacleY + rowGap * 0.7, width * 0.32, obstacleY + rowGap * 0.88);
            line(width * 0.64, obstacleY + rowGap * 0.86, width * 0.9, obstacleY + rowGap * 0.48);
            break;
        }
      }
    };

    const spawnBall = (initial = false) => {
      const radius = 5 + Math.random() * 5;
      balls.push({
        x: radius + Math.random() * Math.max(1, width - radius * 2),
        y: initial ? Math.random() * height : -radius - Math.random() * 70,
        vx: (Math.random() - 0.5) * 55,
        vy: initial ? Math.random() * 100 : 0,
        r: radius,
        color: colors[Math.floor(Math.random() * colors.length)],
        bornAt: performance.now(),
      });
    };

    // Reuse each ball when it exits the bottom: the visible population stays
    // constant without repeatedly allocating and deleting physics objects.
    const recycleBall = (ball: (typeof balls)[number]) => {
      ball.x = ball.r + Math.random() * Math.max(1, width - ball.r * 2);
      ball.y = -ball.r - Math.random() * 70;
      ball.vx = (Math.random() - 0.5) * 55;
      ball.vy = 0;
      ball.color = colors[Math.floor(Math.random() * colors.length)];
      ball.bornAt = performance.now();
    };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
      width = Math.max(1, rect.width);
      height = Math.max(1, rect.height);
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      context.setTransform(dpr, 0, 0, dpr, 0, 0);
      makeTrack();
      if (balls.length === 0) {
        for (let i = 0; i < maxBalls; i += 1) spawnBall(true);
      } else {
        balls.forEach((ball) => { ball.x = Math.min(width - ball.r, Math.max(ball.r, ball.x)); });
      }
    };

    const collide = (ball: (typeof balls)[number], segment: (typeof segments)[number]) => {
      const dx = segment.bx - segment.ax;
      const dy = segment.by - segment.ay;
      const lengthSquared = dx * dx + dy * dy || 1;
      const t = Math.max(0, Math.min(1, ((ball.x - segment.ax) * dx + (ball.y - segment.ay) * dy) / lengthSquared));
      const px = segment.ax + t * dx;
      const py = segment.ay + t * dy;
      const nx = ball.x - px;
      const ny = ball.y - py;
      const distance = Math.hypot(nx, ny);
      if (distance >= ball.r || distance < 0.001) return;
      const ux = nx / distance;
      const uy = ny / distance;
      const overlap = ball.r - distance;
      ball.x += ux * overlap;
      ball.y += uy * overlap;
      const velocityAlongNormal = ball.vx * ux + ball.vy * uy;
      if (velocityAlongNormal < 0) {
        ball.vx -= 1.55 * velocityAlongNormal * ux;
        ball.vy -= 1.55 * velocityAlongNormal * uy;
        ball.vx *= 0.985;
        ball.vy *= 0.985;
      }
    };

    const draw = (time: number) => {
      if (document.hidden) {
        lastTime = 0;
        raf = window.requestAnimationFrame(draw);
        return;
      }
      const delta = lastTime ? Math.min(0.032, (time - lastTime) / 1000) : 1 / 60;
      lastTime = time;
      const steps = 2;
      const dt = delta / steps;

      for (let sub = 0; sub < steps; sub += 1) {
        for (const ball of balls) {
          // Give every ball an independent 60-second lifetime, even if it gets stuck.
          if (time - ball.bornAt >= 60_000) {
            recycleBall(ball);
            continue;
          }
          ball.vy = Math.min(760, ball.vy + gravity * dt);
          ball.x += ball.vx * dt;
          ball.y += ball.vy * dt;
          if (ball.x < ball.r) { ball.x = ball.r; ball.vx = Math.abs(ball.vx) * 0.72; }
          if (ball.x > width - ball.r) { ball.x = width - ball.r; ball.vx = -Math.abs(ball.vx) * 0.72; }
          for (const segment of segments) collide(ball, segment);
        }
      }

      for (const ball of balls) {
        if (ball.y > height + 20) recycleBall(ball);
      }

      context.fillStyle = '#b99a38';
      context.fillRect(0, 0, width, height);

      context.save();
      context.strokeStyle = 'rgba(20, 18, 15, 0.88)';
      context.lineWidth = Math.max(12, Math.min(23, width * 0.045));
      context.lineCap = 'round';
      context.lineJoin = 'round';
      for (const segment of segments) {
        context.beginPath();
        context.moveTo(segment.ax, segment.ay);
        context.lineTo(segment.bx, segment.by);
        context.stroke();
      }
      context.restore();

      for (const ball of balls) {
        context.beginPath();
        context.arc(ball.x, ball.y, ball.r, 0, Math.PI * 2);
        context.fillStyle = ball.color;
        context.fill();
        context.lineWidth = 1.2;
        context.strokeStyle = 'rgba(25, 20, 15, 0.72)';
        context.stroke();
        context.beginPath();
        context.arc(ball.x - ball.r * 0.28, ball.y - ball.r * 0.3, Math.max(1.2, ball.r * 0.2), 0, Math.PI * 2);
        context.fillStyle = 'rgba(255,255,255,0.52)';
        context.fill();
      }

      raf = window.requestAnimationFrame(draw);
    };

    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    resize();
    raf = window.requestAnimationFrame(draw);

    return () => {
      observer.disconnect();
      window.cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 h-full w-full"
    />
  );
}
