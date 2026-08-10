'use strict';

// Инструменты рисования поверх графика: трендовые линии, уровни, зоны,
// текст и измеритель. Объекты привязаны к данным (логический индекс бара + цена),
// поэтому живут вместе с графиком при прокрутке и зуме.

const TOOLS = {
  cursor:  { title: 'Курсор',              icon: 'M4 2l10 7-4 1 2.5 5-2 1L8 11l-4 3z' },
  trend:   { title: 'Трендовая линия',     icon: 'M2 14L14 2M2 14h.01M14 2h.01', stroke: true, pts: 2 },
  ray:     { title: 'Луч',                 icon: 'M2 14L14 2M2 14h.01', stroke: true, pts: 2 },
  hline:   { title: 'Горизонтальный уровень', icon: 'M1 8h14', stroke: true, pts: 1 },
  vline:   { title: 'Вертикальная линия',  icon: 'M8 1v14', stroke: true, pts: 1 },
  rect:    { title: 'Зона',                icon: 'M2 4h12v8H2z', stroke: true, pts: 2 },
  fib:     { title: 'Сетка Фибоначчи',     icon: 'M2 3h12M2 7h12M2 11h12M2 14h9', stroke: true, pts: 2 },
  text:    { title: 'Текст',               icon: 'M3 3h10M8 3v11', stroke: true, pts: 1 },
  measure: { title: 'Измерить движение',   icon: 'M2 10l5-5 3 3 4-4M2 14h12', stroke: true, pts: 2 }
};

const FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];

class Drawings {
  constructor(pane) {
    this.pane = pane;
    this.items = [];
    this.tool = 'cursor';
    this.draft = null;       // объект в процессе создания
    this.hover = null;
    this.sel = null;
    this.drag = null;
    this.visible = true;
    this.locked = false;
    this.needsDraw = true;

    this.cv = document.createElement('canvas');
    this.cv.className = 'overlay';
    pane.elMain.appendChild(this.cv);
    this.ctx = this.cv.getContext('2d');

    this.buildToolbar();
    this.bindMouse();

    pane.chart.timeScale().subscribeVisibleLogicalRangeChange(() => this.needsDraw = true);
    new ResizeObserver(() => { this.resize(); }).observe(pane.elMain);
    this.resize();

    const tick = () => { if (this.needsDraw || this.draft || this.drag) this.draw(); requestAnimationFrame(tick); };
    requestAnimationFrame(tick);
  }

  get storeKey() { return `draw:${this.pane.symbol}:${this.pane.tf}`; }

  // ---------- панель кнопок ----------

  buildToolbar() {
    const bar = this.pane.root.querySelector('.tools');
    const mk = (html, title, cls = '') => {
      const b = document.createElement('button');
      b.className = 'tool ' + cls;
      b.title = title;
      b.innerHTML = html;
      bar.appendChild(b);
      return b;
    };
    const svg = d => `<svg viewBox="0 0 16 16" width="17" height="17" fill="none"
        stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`;

    this.buttons = {};
    for (const [key, t] of Object.entries(TOOLS)) {
      const b = mk(svg(t.icon), t.title);
      b.addEventListener('click', () => this.setTool(key));
      this.buttons[key] = b;
    }
    this.buttons.cursor.classList.add('on');

    const sep = document.createElement('div');
    sep.className = 'tsep';
    bar.appendChild(sep);

    this.btnLock = mk(svg('M4 7V5a4 4 0 018 0v2M3 7h10v7H3z'), 'Заблокировать объекты');
    this.btnLock.addEventListener('click', () => {
      this.locked = !this.locked;
      this.btnLock.classList.toggle('on', this.locked);
    });

    this.btnEye = mk(svg('M1 8s2.5-4.5 7-4.5S15 8 15 8s-2.5 4.5-7 4.5S1 8 1 8zM8 6.2A1.8 1.8 0 108 9.8 1.8 1.8 0 008 6.2z'), 'Скрыть объекты');
    this.btnEye.addEventListener('click', () => {
      this.visible = !this.visible;
      this.btnEye.classList.toggle('on', !this.visible);
      this.needsDraw = true;
    });

    this.btnDel = mk(svg('M3 4h10M6 4V2.5h4V4M5 4l.6 9h4.8L11 4'), 'Удалить всё');
    this.btnDel.addEventListener('click', () => {
      if (this.items.length && confirm('Удалить все объекты на этом графике?')) {
        this.items = []; this.sel = null; this.save(); this.needsDraw = true;
      }
    });
  }

  setTool(key) {
    this.tool = key;
    this.draft = null;
    Object.entries(this.buttons).forEach(([k, b]) => b.classList.toggle('on', k === key));
    this.cv.style.pointerEvents = key === 'cursor' ? 'none' : 'auto';
    this.cv.style.cursor = key === 'cursor' ? 'default' : 'crosshair';
    // В режиме курсора overlay не перехватывает мышь, но выделять объекты всё равно нужно
    if (key === 'cursor') this.cv.style.pointerEvents = this.items.length ? 'auto' : 'none';
    this.needsDraw = true;
  }

  // ---------- координаты ----------

  toPix(p) {
    const x = this.pane.chart.timeScale().logicalToCoordinate(p.logical);
    const y = this.pane.candles.priceToCoordinate(p.price);
    return (x === null || y === null) ? null : { x, y };
  }

  toData(x, y) {
    const logical = this.pane.chart.timeScale().coordinateToLogical(x);
    const price = this.pane.candles.coordinateToPrice(y);
    return (logical === null || price === null) ? null : { logical, price };
  }

  // ---------- мышь ----------

  bindMouse() {
    const pos = e => {
      const r = this.cv.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    this.cv.addEventListener('mousedown', e => {
      const p = pos(e);

      if (this.tool === 'cursor') {
        if (this.locked) return;
        const hit = this.hitTest(p);
        this.sel = hit ? hit.item : null;
        if (hit) this.drag = { item: hit.item, handle: hit.handle, start: p, orig: JSON.parse(JSON.stringify(hit.item.pts)) };
        this.needsDraw = true;
        return;
      }

      const d = this.toData(p.x, p.y);
      if (!d) return;
      const cfg = TOOLS[this.tool];

      if (this.tool === 'text') {
        const t = prompt('Текст:');
        if (t) { this.items.push({ type: 'text', pts: [d], text: t, color: '#ffb020' }); this.save(); }
        this.setTool('cursor');
        return;
      }

      if (cfg.pts === 1) {
        this.items.push({ type: this.tool, pts: [d], color: '#2196f3' });
        this.save();
        this.setTool('cursor');
        return;
      }

      if (!this.draft) this.draft = { type: this.tool, pts: [d, d], color: '#2196f3' };
      else {
        this.draft.pts[1] = d;
        this.items.push(this.draft);
        this.draft = null;
        this.save();
        this.setTool('cursor');
      }
      this.needsDraw = true;
    });

    this.cv.addEventListener('mousemove', e => {
      const p = pos(e);
      if (this.drag) {
        const d0 = this.toData(this.drag.start.x, this.drag.start.y);
        const d1 = this.toData(p.x, p.y);
        if (d0 && d1) {
          const dl = d1.logical - d0.logical, dp = d1.price - d0.price;
          this.drag.item.pts = this.drag.orig.map((pt, i) =>
            (this.drag.handle === null || this.drag.handle === i)
              ? { logical: pt.logical + dl, price: pt.price + dp } : { ...pt });
        }
        this.needsDraw = true;
        return;
      }
      if (this.draft) {
        const d = this.toData(p.x, p.y);
        if (d) { this.draft.pts[1] = d; this.needsDraw = true; }
        return;
      }
      if (this.tool === 'cursor' && !this.locked) {
        const hit = this.hitTest(p);
        const next = hit ? hit.item : null;
        if (next !== this.hover) { this.hover = next; this.needsDraw = true; }
        this.cv.style.cursor = hit ? (hit.handle !== null ? 'pointer' : 'move') : 'default';
      }
    });

    window.addEventListener('mouseup', () => {
      if (this.drag) { this.save(); this.drag = null; }
    });

    window.addEventListener('keydown', e => {
      if (e.key === 'Escape') { this.draft = null; this.setTool('cursor'); }
      if ((e.key === 'Delete' || e.key === 'Backspace') && this.sel &&
          !/input|textarea/i.test(document.activeElement.tagName)) {
        this.items = this.items.filter(i => i !== this.sel);
        this.sel = null; this.save(); this.needsDraw = true;
      }
    });
  }

  hitTest(p) {
    const near = (a, b, t = 6) => Math.hypot(a.x - b.x, a.y - b.y) < t;
    for (let i = this.items.length - 1; i >= 0; i--) {
      const it = this.items[i];
      const px = it.pts.map(pt => this.toPix(pt));
      if (px.some(v => !v)) continue;

      for (let h = 0; h < px.length; h++) if (near(p, px[h])) return { item: it, handle: h };

      if (it.type === 'hline' && Math.abs(p.y - px[0].y) < 5) return { item: it, handle: null };
      if (it.type === 'vline' && Math.abs(p.x - px[0].x) < 5) return { item: it, handle: null };
      if (it.type === 'text' && near(p, px[0], 26)) return { item: it, handle: null };
      if (it.type === 'rect') {
        const [a, b] = px;
        const inX = p.x > Math.min(a.x, b.x) - 4 && p.x < Math.max(a.x, b.x) + 4;
        const inY = p.y > Math.min(a.y, b.y) - 4 && p.y < Math.max(a.y, b.y) + 4;
        if (inX && inY) return { item: it, handle: null };
      }
      if ((it.type === 'trend' || it.type === 'ray' || it.type === 'measure' || it.type === 'fib') && px.length === 2) {
        if (this.distToSeg(p, px[0], px[1]) < 6) return { item: it, handle: null };
      }
    }
    return null;
  }

  distToSeg(p, a, b) {
    const dx = b.x - a.x, dy = b.y - a.y;
    const len = dx * dx + dy * dy;
    const t = len ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len)) : 0;
    return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
  }

  // ---------- отрисовка ----------

  resize() {
    const dpr = window.devicePixelRatio || 1;
    const w = this.pane.elMain.clientWidth, h = this.pane.elMain.clientHeight;
    this.cv.width = w * dpr; this.cv.height = h * dpr;
    this.cv.style.width = w + 'px'; this.cv.style.height = h + 'px';
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.needsDraw = true;
  }

  draw() {
    const ctx = this.ctx;
    const w = this.cv.clientWidth, h = this.cv.clientHeight;
    ctx.clearRect(0, 0, w, h);
    this.needsDraw = false;
    if (!this.visible) return;

    const all = this.draft ? [...this.items, this.draft] : this.items;
    for (const it of all) {
      const px = it.pts.map(p => this.toPix(p));
      if (px.some(v => !v)) continue;
      const active = it === this.sel || it === this.hover || it === this.draft;
      ctx.save();
      ctx.strokeStyle = it.color;
      ctx.fillStyle = it.color;
      ctx.lineWidth = active ? 2 : 1.5;
      ctx.font = '11px system-ui';

      switch (it.type) {
        case 'trend': this.line(px[0], px[1]); break;

        case 'ray': {
          const dx = px[1].x - px[0].x, dy = px[1].y - px[0].y;
          const k = 4000 / (Math.hypot(dx, dy) || 1);
          this.line(px[0], { x: px[0].x + dx * k, y: px[0].y + dy * k });
          break;
        }

        case 'hline': {
          this.line({ x: 0, y: px[0].y }, { x: w, y: px[0].y });
          const label = it.pts[0].price.toFixed(1);
          const tw = ctx.measureText(label).width + 8;
          ctx.fillRect(w - tw - 2, px[0].y - 8, tw, 16);
          ctx.fillStyle = '#0d0e12';
          ctx.fillText(label, w - tw + 2, px[0].y + 4);
          break;
        }

        case 'vline': this.line({ x: px[0].x, y: 0 }, { x: px[0].x, y: h }); break;

        case 'rect': {
          const x = Math.min(px[0].x, px[1].x), y = Math.min(px[0].y, px[1].y);
          const rw = Math.abs(px[1].x - px[0].x), rh = Math.abs(px[1].y - px[0].y);
          ctx.globalAlpha = 0.12; ctx.fillRect(x, y, rw, rh);
          ctx.globalAlpha = 1; ctx.strokeRect(x, y, rw, rh);
          break;
        }

        case 'fib': {
          const p0 = it.pts[0].price, p1 = it.pts[1].price;
          const x0 = Math.min(px[0].x, px[1].x), x1 = Math.max(px[0].x, px[1].x);
          ctx.setLineDash([4, 3]);
          for (const lvl of FIB) {
            const price = p0 + (p1 - p0) * lvl;
            const y = this.pane.candles.priceToCoordinate(price);
            if (y === null) continue;
            ctx.globalAlpha = 0.85;
            this.line({ x: x0, y }, { x: x1, y });
            ctx.fillText(`${(lvl * 100).toFixed(1)}%  ${price.toFixed(1)}`, x1 + 4, y - 2);
          }
          ctx.setLineDash([]);
          break;
        }

        case 'text':
          ctx.font = '13px system-ui';
          ctx.fillText(it.text, px[0].x + 4, px[0].y - 4);
          break;

        case 'measure': {
          const [a, b] = it.pts;
          const pct = a.price ? (b.price - a.price) / a.price * 100 : 0;
          const barsCount = Math.round(b.logical - a.logical);
          const up = b.price >= a.price;
          ctx.strokeStyle = ctx.fillStyle = up ? '#26a69a' : '#ef5350';
          const x = Math.min(px[0].x, px[1].x), y = Math.min(px[0].y, px[1].y);
          const rw = Math.abs(px[1].x - px[0].x), rh = Math.abs(px[1].y - px[0].y);
          ctx.globalAlpha = 0.14; ctx.fillRect(x, y, rw, rh);
          ctx.globalAlpha = 1; ctx.strokeRect(x, y, rw, rh);
          this.arrow(px[0], px[1]);
          const label = `${up ? '+' : ''}${pct.toFixed(2)}%  ${(b.price - a.price).toFixed(1)}  ·  ${barsCount} бар.`;
          const tw = ctx.measureText(label).width + 10;
          ctx.fillRect(px[1].x - tw / 2, px[1].y + (up ? -26 : 12), tw, 17);
          ctx.fillStyle = '#0d0e12'; ctx.font = '11px system-ui';
          ctx.fillText(label, px[1].x - tw / 2 + 5, px[1].y + (up ? -14 : 24));
          break;
        }
      }

      if (active && it.type !== 'hline' && it.type !== 'vline') {
        ctx.fillStyle = '#fff';
        for (const q of px) { ctx.beginPath(); ctx.arc(q.x, q.y, 3.5, 0, 7); ctx.fill(); }
      }
      ctx.restore();
    }
  }

  line(a, b) { const c = this.ctx; c.beginPath(); c.moveTo(a.x, a.y); c.lineTo(b.x, b.y); c.stroke(); }

  arrow(a, b) {
    const c = this.ctx;
    this.line(a, b);
    const ang = Math.atan2(b.y - a.y, b.x - a.x);
    c.beginPath();
    c.moveTo(b.x, b.y);
    c.lineTo(b.x - 8 * Math.cos(ang - 0.4), b.y - 8 * Math.sin(ang - 0.4));
    c.moveTo(b.x, b.y);
    c.lineTo(b.x - 8 * Math.cos(ang + 0.4), b.y - 8 * Math.sin(ang + 0.4));
    c.stroke();
  }

  // ---------- хранение ----------

  save() {
    try { localStorage.setItem(this.storeKey, JSON.stringify(this.items)); } catch {}
    this.cv.style.pointerEvents = (this.tool === 'cursor' && !this.items.length) ? 'none' : 'auto';
  }

  restore() {
    try {
      this.items = JSON.parse(localStorage.getItem(this.storeKey) || '[]');
    } catch { this.items = []; }
    this.sel = this.hover = null;
    this.cv.style.pointerEvents = (this.tool === 'cursor' && !this.items.length) ? 'none' : 'auto';
    this.needsDraw = true;
  }
}
