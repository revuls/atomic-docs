// Graph view (Obsidian-like) on canvas with d3-force (window.CM.d3force).
// Nodes are pages coloured by type and sized by connections; hovering highlights
// neighbours, clicking opens the page, wheel zooms, dragging pans or moves nodes.
(function () {
  const { forceSimulation, forceLink, forceManyBody, forceCenter, forceCollide, forceX, forceY } = CM.d3force;

  const TYPE_COLORS = {
    moc: '#60a5fa',
    concept: '#c084fc',
    entity: '#f472b6',
    guide: '#4ade80',
    reference: '#f87171',
    adr: '#facc15',
    synthesis: '#22d3ee',
    source: '#fb923c',
    other: '#9ca3af',
  };

  class GraphView {
    constructor(container, { onOpen, compact = false } = {}) {
      this.container = container;
      this.onOpen = onOpen;
      this.compact = compact;
      this.canvas = document.createElement('canvas');
      this.canvas.className = 'graph-canvas';
      container.appendChild(this.canvas);
      this.ctx = this.canvas.getContext('2d');
      this.nodes = [];
      this.links = [];
      this.neighbours = new Map();
      this.transform = { x: 0, y: 0, k: 1 };
      this.hover = null;
      this.focus = null;
      this.pointer = null;
      this.sim = null;

      new ResizeObserver(() => this.resize()).observe(container);
      this.bindEvents();
      this.resize();
    }

    resize() {
      const rect = this.container.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const dpr = window.devicePixelRatio || 1;
      const centreShift = { x: rect.width / 2 - (this.width || rect.width) / 2, y: rect.height / 2 - (this.height || rect.height) / 2 };
      this.width = rect.width;
      this.height = rect.height;
      this.canvas.width = rect.width * dpr;
      this.canvas.height = rect.height * dpr;
      this.canvas.style.width = rect.width + 'px';
      this.canvas.style.height = rect.height + 'px';
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      if (!this.placed) {
        this.transform = { x: rect.width / 2, y: rect.height / 2, k: 1 };
      } else {
        this.transform.x += centreShift.x;
        this.transform.y += centreShift.y;
      }
      this.draw();
    }

    // nodes: [{ id, title, type, missing }], links: [{ source, target }]
    setData({ nodes, links }, focus = null) {
      const previous = new Map(this.nodes.map(n => [n.id, n]));
      const isNewLayout = !this.nodes.length || nodes.some(n => !previous.has(n.id));
      this.focus = focus;
      this.nodes = nodes.map(n => {
        const old = previous.get(n.id);
        return old ? Object.assign(old, n) : { ...n };
      });
      const ids = new Set(this.nodes.map(n => n.id));
      this.links = links.filter(l => ids.has(l.source) && ids.has(l.target)).map(l => ({ ...l }));

      this.neighbours = new Map(this.nodes.map(n => [n.id, new Set()]));
      for (const l of this.links) {
        this.neighbours.get(l.source).add(l.target);
        this.neighbours.get(l.target).add(l.source);
      }
      for (const n of this.nodes) {
        n.degree = this.neighbours.get(n.id).size;
        n.r = (this.compact ? 3 : 4) + Math.sqrt(n.degree) * (this.compact ? 1.5 : 2.2);
      }

      if (this.sim) this.sim.stop();
      this.sim = forceSimulation(this.nodes)
        .force('link', forceLink(this.links).id(d => d.id).distance(this.compact ? 45 : 70).strength(0.4))
        .force('charge', forceManyBody().strength(this.compact ? -110 : -180))
        .force('center', forceCenter(0, 0))
        .force('x', forceX(0).strength(0.06))
        .force('y', forceY(0).strength(0.06))
        .force('collide', forceCollide(d => d.r + 3))
        .on('tick', () => this.draw());

      if (this.compact && focus && this.neighbours.has(focus)) {
        const f = this.nodes.find(n => n.id === focus);
        f.fx = 0; f.fy = 0;
        this.nodes.forEach(n => { if (n !== f) { n.fx = null; n.fy = null; } });
      } else {
        this.nodes.forEach(n => { if (!n.pinned) { n.fx = null; n.fy = null; } });
      }

      if (isNewLayout) {
        this.sim.alpha(1);
        this.sim.stop();
        for (let i = 0; i < 200; i++) this.sim.tick();
        this.fit();
        this.sim.alpha(0.05).restart();
      } else {
        this.sim.alpha(0.2).restart();
      }
      this.placed = true;
      this.draw();
    }

    fit() {
      if (!this.nodes.length || !this.width) return;
      const xs = this.nodes.map(n => n.x), ys = this.nodes.map(n => n.y);
      const minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
      const pad = this.compact ? 40 : 80;
      const k = Math.min(2, (this.width - pad * 2) / Math.max(maxX - minX, 1), (this.height - pad * 2) / Math.max(maxY - minY, 1));
      this.transform = { k, x: this.width / 2 - k * (minX + maxX) / 2, y: this.height / 2 - k * (minY + maxY) / 2 };
      this.draw();
    }

    toWorld(x, y) {
      const { x: tx, y: ty, k } = this.transform;
      return { x: (x - tx) / k, y: (y - ty) / k };
    }

    nodeAt(x, y) {
      const p = this.toWorld(x, y);
      let best = null, bestDist = Infinity;
      for (const n of this.nodes) {
        const d = Math.hypot(n.x - p.x, n.y - p.y);
        if (d < n.r + 4 / this.transform.k && d < bestDist) { best = n; bestDist = d; }
      }
      return best;
    }

    bindEvents() {
      const c = this.canvas;
      const local = (e) => { const r = c.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

      c.addEventListener('mousedown', (e) => {
        const p = local(e);
        const node = this.nodeAt(p.x, p.y);
        this.pointer = { start: p, last: p, node, moved: false };
        if (node) { node.fx = node.x; node.fy = node.y; this.sim && this.sim.alphaTarget(0.2).restart(); }
      });

      window.addEventListener('mousemove', (e) => {
        if (!this.canvas.isConnected) return;
        const p = local(e);
        if (this.pointer) {
          const dx = p.x - this.pointer.last.x, dy = p.y - this.pointer.last.y;
          if (Math.hypot(p.x - this.pointer.start.x, p.y - this.pointer.start.y) > 3) this.pointer.moved = true;
          if (this.pointer.node) {
            const w = this.toWorld(p.x, p.y);
            this.pointer.node.fx = w.x; this.pointer.node.fy = w.y;
          } else {
            this.transform.x += dx; this.transform.y += dy;
          }
          this.pointer.last = p;
          this.draw();
          return;
        }
        if (e.target !== c) { if (this.hover) { this.hover = null; this.draw(); } return; }
        const node = this.nodeAt(p.x, p.y);
        if (node !== this.hover) {
          this.hover = node;
          c.style.cursor = node ? 'pointer' : 'grab';
          this.draw();
        }
      });

      window.addEventListener('mouseup', () => {
        if (!this.pointer) return;
        const { node, moved } = this.pointer;
        this.pointer = null;
        if (this.sim) this.sim.alphaTarget(0);
        if (node && !(this.focus === node.id)) { node.fx = null; node.fy = null; }
        if (node && !moved && this.onOpen) this.onOpen(node.id, node);
      });

      c.addEventListener('wheel', (e) => {
        e.preventDefault();
        const p = local(e);
        const k = Math.min(6, Math.max(0.15, this.transform.k * Math.exp(-e.deltaY * 0.0015)));
        const w = this.toWorld(p.x, p.y);
        this.transform = { k, x: p.x - w.x * k, y: p.y - w.y * k };
        this.draw();
      }, { passive: false });

      c.addEventListener('mouseleave', () => { if (!this.pointer && this.hover) { this.hover = null; this.draw(); } });
    }

    draw() {
      const ctx = this.ctx;
      if (!this.width) return;
      const { x, y, k } = this.transform;
      ctx.save();
      ctx.clearRect(0, 0, this.width, this.height);
      ctx.translate(x, y);
      ctx.scale(k, k);

      const active = this.hover ? this.hover.id : null;
      const near = active ? this.neighbours.get(active) : null;
      const lit = (id) => !active || id === active || near.has(id);

      // Links
      ctx.lineWidth = 1 / k;
      for (const l of this.links) {
        const hot = active && (l.source.id === active || l.target.id === active);
        ctx.strokeStyle = hot ? 'rgba(96, 165, 250, 0.9)' : active ? 'rgba(75, 85, 99, 0.15)' : 'rgba(107, 114, 128, 0.45)';
        ctx.beginPath();
        ctx.moveTo(l.source.x, l.source.y);
        ctx.lineTo(l.target.x, l.target.y);
        ctx.stroke();
      }

      // Nodes
      for (const n of this.nodes) {
        const colour = TYPE_COLORS[n.type] || TYPE_COLORS.other;
        ctx.globalAlpha = lit(n.id) ? 1 : 0.15;
        ctx.beginPath();
        ctx.arc(n.x, n.y, n.r, 0, Math.PI * 2);
        if (n.missing) {
          ctx.setLineDash([2 / k, 2 / k]);
          ctx.strokeStyle = '#9ca3af';
          ctx.lineWidth = 1.5 / k;
          ctx.stroke();
          ctx.setLineDash([]);
        } else {
          ctx.fillStyle = colour;
          ctx.fill();
        }
        if (n.id === this.focus || n.id === active) {
          ctx.strokeStyle = '#f9fafb';
          ctx.lineWidth = 2 / k;
          ctx.stroke();
        }
      }

      // Labels: always for hovered/neighbours/focus, otherwise once zoomed in enough
      const showAll = this.compact ? this.nodes.length <= 6 || k > 1.6 : k > 1.1 || this.nodes.length <= 25;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      ctx.font = `${12 / Math.max(k, 0.8)}px ui-sans-serif, system-ui, sans-serif`;
      for (const n of this.nodes) {
        const important = n.id === active || n.id === this.focus || (near && near.has(n.id));
        if (!showAll && !important) continue;
        ctx.globalAlpha = lit(n.id) ? (important ? 1 : 0.75) : 0.12;
        ctx.fillStyle = n.missing ? '#9ca3af' : '#e5e7eb';
        ctx.fillText(n.title || n.id, n.x, n.y + n.r + 3 / k);
      }
      ctx.globalAlpha = 1;
      ctx.restore();
    }
  }

  window.GraphView = GraphView;
  window.GraphView.TYPE_COLORS = TYPE_COLORS;
})();
