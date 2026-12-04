import React, { useEffect, useRef } from 'react';
import { AUDIO_CONFIG } from '../constants';
import { audioEngine } from '../services/audioEngine';

interface VisualizerProps {
  theme?: 'dark' | 'light';
  label: string;
}

const MAX_FREQ = 4000; // Hz shown on the x axis

export const Visualizer: React.FC<VisualizerProps> = ({ theme = 'dark', label }) => {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    let raf = 0;
    let data = new Uint8Array(0);
    const bars = 96;
    const { MARK, SPACE } = AUDIO_CONFIG.FREQUENCIES;
    const bg = theme === 'dark' ? '#0f172a' : '#f8fafc';
    const idle = theme === 'dark' ? '#334155' : '#cbd5e1';
    const active = theme === 'dark' ? '#818cf8' : '#4f46e5';

    const resize = () => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
      const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
    };
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    ro?.observe(canvas);
    resize();

    const render = () => {
      const { width, height } = canvas;
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, width, height);
      const analyser = audioEngine.getAnalyser();
      const sr = audioEngine.getSampleRate();
      if (analyser) {
        if (data.length !== analyser.frequencyBinCount) data = new Uint8Array(analyser.frequencyBinCount);
        analyser.getByteFrequencyData(data);
      }
      const binHz = sr / 2 / Math.max(1, data.length);
      const barW = width / bars;
      for (let i = 0; i < bars; i++) {
        const f0 = (i / bars) * MAX_FREQ, f1 = ((i + 1) / bars) * MAX_FREQ;
        let v = 0;
        if (data.length) {
          const b0 = Math.floor(f0 / binHz), b1 = Math.max(b0 + 1, Math.ceil(f1 / binHz));
          for (let b = b0; b < b1 && b < data.length; b++) v = Math.max(v, data[b]);
        }
        const h = Math.max(2, (v / 255) * height);
        const inBand = f1 >= SPACE - 150 && f0 <= MARK + 150;
        ctx.fillStyle = inBand ? active : idle;
        ctx.fillRect(i * barW, height - h, Math.max(1, barW - 2), h);
      }
      raf = requestAnimationFrame(render);
    };
    raf = requestAnimationFrame(render);

    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
    };
  }, [theme]);

  return (
    <div className={`w-full h-24 rounded-xl overflow-hidden border ${theme === 'dark' ? 'bg-slate-900 border-slate-800' : 'bg-slate-50 border-slate-200'} shadow-inner`}>
      <canvas ref={canvasRef} role="img" aria-label={label} className="w-full h-full block" />
    </div>
  );
};
