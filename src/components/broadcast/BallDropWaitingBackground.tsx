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
    const maxBalls = 30;

    const makeTrack = () => {
      segments = [];
      const rowGap = Math.max(155, width * 0.47);
      const rowCount = Math.ceil(height / rowGap) + 2;
      const line = (ax: number, ay: number, bx: number, by: number) => {
        segments.push({ ax, ay, bx, by });
      };
      const addX = (cx: number, cy: number, size: number) => {
        line(cx - size, cy - size, cx + size, cy + size);
        line(cx - size, cy + size, cx + size, cy - size);
      };
      const addCircle = (cx: number, cy: number, radius: number) => {
        const points = 32;
        for (let i = 0; i < points; i += 1) {
          const a1 = (i / points) * Math.PI * 2;
          const a2 = ((i + 1) / points) * Math.PI * 2;
          line(
            cx + Math.cos(a1) * radius,
            cy + Math.sin(a1) * radius,
            cx + Math.cos(a2) * radius,
            cy + Math.sin(a2) * radius,
          );
        }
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
        const obstacleY = y + rowGap * 0.24;
        const s = Math.max(22, Math.min(38, width * 0.105));
        const left = width * 0.22;
        const center = width * 0.5;
        const right = width * 0.78;

        // Only straight ramps and X-shaped deflectors, matching the sketch.
        // Open spacing avoids pockets where a ball could remain trapped.
        switch (Math.abs(row) % 4) {
          case 0:
            addCircle(left, obstacleY, s * 0.78);
            addCircle(right, obstacleY + rowGap * 0.08, s * 0.78);
            line(center - s * 1.7, obstacleY + rowGap * 0.46, center + s * 1.5, obstacleY + rowGap * 0.18);
            break;
          case 1:
            line(width * 0.08, obstacleY, width * 0.31, obstacleY + rowGap * 0.24);
            line(width * 0.69, obstacleY + rowGap * 0.26, width * 0.91, obstacleY - rowGap * 0.02);
            addCircle(center, obstacleY + rowGap * 0.52, s * 0.72);
            break;
          case 2:
            addCircle(left + s * 0.5, obstacleY + rowGap * 0.12, s * 0.72);
            line(width * 0.54, obstacleY + rowGap * 0.42, width * 0.9, obstacleY + rowGap * 0.12);
            line(width * 0.1, obstacleY + rowGap * 0.64, width * 0.38, obstacleY + rowGap * 0.86);
            break;
          default:
            line(width * 0.12, obstacleY + rowGap * 0.08, width * 0.38, obstacleY + rowGap * 0.34);
            addCircle(right - s * 0.4, obstacleY + rowGap * 0.42, s * 0.72);
            line(width * 0.18, obstacleY + rowGap * 0.72, width * 0.46, obstacleY + rowGap * 0.48);
            line(width * 0.58, obstacleY + rowGap * 0.82, width * 0.88, obstacleY + rowGap * 0.58);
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

    // A screen tap acts like a simple pinball bat: it hits the nearest ball
    // within reach and launches it upward. This stays entirely local.
    const onPointerDown = (event: PointerEvent) => {
      const rect = canvas.getBoundingClientRect();
      const tapX = event.clientX - rect.left;
      const tapY = event.clientY - rect.top;
      let target: (typeof balls)[number] | null = null;
      let nearestDistance = Number.POSITIVE_INFINITY;

      for (const ball of balls) {
        const distance = Math.hypot(ball.x - tapX, ball.y - tapY);
        if (distance < nearestDistance) {
          nearestDistance = distance;
          target = ball;
        }
      }

      const hitRadius = Math.max(76, Math.min(124, width * 0.24));
      if (!target || nearestDistance > hitRadius) return;

      const side = target.x === tapX
        ? (target.x < width / 2 ? -1 : 1)
        : Math.sign(target.x - tapX);
      target.vx = Math.max(-560, Math.min(560, target.vx + side * 280));
      target.vy = Math.max(-720, target.vy - 390);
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
    canvas.addEventListener('pointerdown', onPointerDown);
    resize();
    raf = window.requestAnimationFrame(draw);

    return () => {
      observer.disconnect();
      canvas.removeEventListener('pointerdown', onPointerDown);
      window.cancelAnimationFrame(raf);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-label="Animación interactiva de pelotas: toca cerca de una pelota para impulsarla"
      className="pointer-events-auto absolute inset-0 h-full w-full touch-none cursor-pointer"
    />
  );
}
