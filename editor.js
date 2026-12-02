// Live Preview editor (Obsidian-like) on CodeMirror 6 (window.CM, see vendor/).
// Markdown syntax is hidden except where the cursor is; [[links]], frontmatter,
// checkboxes, rules and bullets render inline. Exposes window.WikiEditor.create().
(function () {
  const { EditorState, StateField, StateEffect, Annotation, Compartment, Transaction } = CM.state;
  const { EditorView, Decoration, WidgetType, keymap, drawSelection, dropCursor, placeholder, lineNumbers, highlightActiveLineGutter } = CM.view;
  const { syntaxTree, ensureSyntaxTree, syntaxHighlighting, HighlightStyle, indentOnInput } = CM.language;
  const { defaultKeymap, history, historyKeymap, indentWithTab } = CM.commands;
  const { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } = CM.autocomplete;
  const { searchKeymap, highlightSelectionMatches } = CM.search;
  const { markdown, markdownLanguage } = CM.markdown;
  const { tags } = CM.highlight;

  const External = Annotation.define(); // marks programmatic changes (no onChange)
  const refreshEffect = StateEffect.define(); // re-render after the page set changes

  // --- 1. PARSER EXTENSIONS ---

  // `---` YAML block at the very top of the document.
  const Frontmatter = {
    defineNodes: [{ name: 'Frontmatter', block: true }],
    parseBlock: [{
      name: 'Frontmatter',
      before: 'HorizontalRule',
      parse(cx, line) {
        if (cx.lineStart !== 0 || !/^---\s*$/.test(line.text)) return false;
        let end = line.text.length;
        while (cx.nextLine()) {
          end = cx.lineStart + line.text.length;
          if (/^---\s*$/.test(line.text)) {
            cx.nextLine();
            break;
          }
        }
        cx.addElement(cx.elt('Frontmatter', 0, end));
        return true;
      },
    }],
  };

  // [[target]], [[target|alias]], [[target#heading]]
  const WikiLink = {
    defineNodes: ['WikiLink', 'FileEmbed'],
    parseInline: [{
      name: 'WikiLink',
      before: 'Link',
      parse(cx, next, pos) {
        const embed = next === 33 && cx.char(pos + 1) === 91; // ![[photo.png]]
        if (embed) pos++;
        if ((next !== 91 && !embed) || cx.char(pos + 1) !== 91) return -1;
        const rest = cx.slice(pos + 2, cx.end);
        const close = rest.indexOf(']]');
        if (close <= 0 || /[\[\]\n]/.test(rest.slice(0, close))) return -1;
        if (embed && WikiCore.isFileEmbed(rest.slice(0, close))) {
          return cx.addElement(cx.elt('FileEmbed', pos - 1, pos + close + 4));
        }
        return cx.addElement(cx.elt('WikiLink', pos, pos + close + 4));
      },
    }],
  };

  function frontmatterEnd(text) {
    const m = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/.exec(text);
    return m ? m[0].length : 0;
  }

  // --- 2. LOOKS ---

  const highlightStyle = HighlightStyle.define([
    { tag: tags.processingInstruction, color: '#6b7280' },
    { tag: tags.meta, color: '#6b7280' },
    { tag: tags.url, color: '#93c5fd' },
    { tag: tags.monospace, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' },
    { tag: tags.quote, color: '#9ca3af' },
    { tag: tags.contentSeparator, color: '#6b7280' },
  ]);

  const theme = EditorView.theme({
    '&': { height: '100%', backgroundColor: '#111827', color: '#d1d5db', fontSize: '15px' },
    '&.cm-focused': { outline: 'none' },
    '.cm-scroller': {
      fontFamily: 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif',
      lineHeight: '1.7',
      // Centre gutter + text as one column (readable line length), like Obsidian
      paddingLeft: 'max(0px, calc((100% - 860px) / 2))',
    },
    '.cm-content': { maxWidth: '780px', padding: '24px 32px 40vh 16px', caretColor: '#60a5fa' },
    '.cm-gutters': { backgroundColor: '#111827', color: '#6b7280', border: 'none', paddingTop: '24px' },
    // Number aligned with the first visual row of a wrapped line (15px × 1.7)
    '.cm-lineNumbers .cm-gutterElement': {
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
      fontSize: '11px',
      lineHeight: '25.5px',
      minWidth: '36px',
      padding: '0 4px 0 8px',
      textAlign: 'right',
    },
    '.cm-activeLineGutter': { backgroundColor: 'transparent', color: '#d1d5db' },
    '.cm-cursor, .cm-dropCursor': { borderLeftColor: '#60a5fa', borderLeftWidth: '2px' },
    '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, ::selection':
      { backgroundColor: '#1e3a8a !important' },
    '.cm-selectionMatch': { backgroundColor: 'rgba(96, 165, 250, 0.15)' },
    '.cm-placeholder': { color: '#4b5563' },
    '.cm-tooltip': { backgroundColor: '#1f2937', border: '1px solid #374151', color: '#e5e7eb' },
    '.cm-tooltip-autocomplete > ul > li[aria-selected]': { backgroundColor: '#2563eb', color: 'white' },
    '.cm-completionDetail': { color: '#9ca3af', fontStyle: 'normal', marginLeft: '0.75em' },
    '.cm-completionInfo': { maxWidth: '320px', padding: '6px 10px', fontSize: '12px' },
    '.cm-panels': { backgroundColor: '#1f2937', color: '#e5e7eb' },
    '.cm-searchMatch': { backgroundColor: 'rgba(250, 204, 21, 0.25)' },
  }, { dark: true });

  const plainTheme = EditorView.theme({
    '.cm-scroller': { fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: '13px' },
    '.cm-lineNumbers .cm-gutterElement': { lineHeight: '22.1px' }, // 13px × 1.7
  });

  // --- 3. EDITOR ---

  function create(parent, opts) {
    // Widgets live here so they can reach the host callbacks in `opts`.
    class LinkWidget extends WidgetType {
      constructor(target, label, exists) { super(); Object.assign(this, { target, label, exists }); }
      eq(o) { return o.target === this.target && o.label === this.label && o.exists === this.exists; }
      toDOM() {
        const el = document.createElement('span');
        el.className = 'wikilink' + (this.exists ? '' : ' broken');
        el.dataset.target = this.target;
        el.textContent = this.label;
        return el;
      }
      ignoreEvent() { return false; }
    }

    // `key` is the file the image points to, so it is drawn again if that changes.
    class ImageWidget extends WidgetType {
      constructor(src, alt, key) { super(); Object.assign(this, { src, alt, key }); }
      eq(o) { return o.src === this.src && o.alt === this.alt && o.key === this.key; }
      toDOM(view) {
        const el = document.createElement('span');
        el.className = 'cm-image';
        const img = document.createElement('img');
        img.addEventListener('load', () => view.requestMeasure());
        el.appendChild(img);
        opts.showImage(img, this.src, this.alt);
        return el;
      }
      ignoreEvent() { return false; }
    }

    class PropertiesWidget extends WidgetType {
      constructor(source) { super(); this.source = source; }
      eq(o) { return o.source === this.source; }
      toDOM() {
        const el = document.createElement('div');
        el.className = 'cm-properties';
        el.innerHTML = opts.renderProperties(WikiCore.parseFrontmatter(this.source).data);
        el.title = 'Click to edit properties';
        return el;
      }
      ignoreEvent() { return false; }
    }

    class CheckboxWidget extends WidgetType {
      constructor(checked) { super(); this.checked = checked; }
      eq(o) { return o.checked === this.checked; }
      toDOM() {
        const el = document.createElement('input');
        el.type = 'checkbox';
        el.className = 'cm-task-checkbox';
        el.checked = this.checked;
        return el;
      }
      ignoreEvent() { return false; }
    }

    class SimpleWidget extends WidgetType {
      constructor(tag, cls, text = '') { super(); Object.assign(this, { tag, cls, text }); }
      eq(o) { return o.cls === this.cls && o.text === this.text; }
      toDOM() {
        const el = document.createElement(this.tag);
        el.className = this.cls;
        el.textContent = this.text;
        return el;
      }
    }

    function buildDecorations(state) {
      const decos = [];
      const ranges = state.selection.ranges;
      const touches = (from, to) => ranges.some(r => r.from <= to && r.to >= from);
      const lineOf = (pos) => state.doc.lineAt(pos);
      const lineTouched = (pos) => { const l = lineOf(pos); return touches(l.from, l.to); };
      const hide = (from, to) => { if (to > from) decos.push(Decoration.replace({}).range(from, to)); };
      const mark = (cls, from, to, attributes) => {
        if (to > from) decos.push(Decoration.mark({ class: cls, attributes }).range(from, to));
      };
      const lineClass = (from, to, cls) => {
        for (let pos = from; pos <= to;) {
          const line = lineOf(pos);
          decos.push(Decoration.line({ class: cls }).range(line.from));
          pos = line.to + 1;
        }
      };
      const tree = ensureSyntaxTree(state, state.doc.length, 100) || syntaxTree(state);

      tree.iterate({
        enter(node) {
          const { name, from, to } = node;
          const parent = node.node.parent;

          if (name === 'Frontmatter') {
            if (touches(from, to)) lineClass(from, to, 'cm-fm-line');
            else decos.push(Decoration.replace({ widget: new PropertiesWidget(state.sliceDoc(from, to)), block: true }).range(from, to));
            return false;
          }

          const heading = /^ATXHeading(\d)$/.exec(name);
          if (heading) { lineClass(from, from, `cm-h cm-h${heading[1]}`); return; }
          const setext = /^SetextHeading(\d)$/.exec(name);
          if (setext) { lineClass(from, from, `cm-h cm-h${setext[1]}`); return; }
          if (name === 'HeaderMark' && parent && parent.name.startsWith('ATXHeading')) {
            if (!lineTouched(from)) {
              const end = state.sliceDoc(to, to + 1) === ' ' ? to + 1 : to;
              hide(from, end);
            }
            return;
          }

          const inlineClass = { Emphasis: 'cm-em', StrongEmphasis: 'cm-strong', Strikethrough: 'cm-strike', InlineCode: 'cm-inline-code' }[name];
          if (inlineClass) { mark(inlineClass, from, to); return; }
          if ((name === 'EmphasisMark' || name === 'StrikethroughMark' || name === 'CodeMark') &&
              parent && ['Emphasis', 'StrongEmphasis', 'Strikethrough', 'InlineCode'].includes(parent.name)) {
            if (!touches(parent.from, parent.to)) hide(from, to);
            return;
          }

          if (name === 'WikiLink') {
            const link = WikiCore.parseLink(state.sliceDoc(from + 2, to - 2));
            const exists = opts.exists(link.target);
            if (touches(from, to)) {
              mark('cm-wikilink-src' + (exists ? '' : ' broken'), from, to);
            } else {
              const label = link.alias || (link.heading ? `${link.target} › ${link.heading}` : link.target);
              decos.push(Decoration.replace({ widget: new LinkWidget(link.target, label, exists) }).range(from, to));
            }
            return false;
          }

          if (name === 'FileEmbed') {
            const [target, ...alias] = state.sliceDoc(from + 3, to - 2).split('|');
            const src = target.split('#')[0].trim();
            if (!touches(from, to) && WikiCore.IMAGE_RE.test(src)) {
              decos.push(Decoration.replace({ widget: new ImageWidget(src, alias.join('|').trim(), opts.imageKey(src)) }).range(from, to));
            }
            return false;
          }

          if (name === 'Image') {
            const urlNode = node.node.getChild('URL');
            const marks = node.node.getChildren('LinkMark');
            if (!touches(from, to) && urlNode && marks.length >= 2) {
              const src = state.sliceDoc(urlNode.from, urlNode.to).replace(/^<|>$/g, '');
              const alt = state.sliceDoc(marks[0].to, marks[1].from);
              decos.push(Decoration.replace({ widget: new ImageWidget(src, alt, opts.imageKey(src)) }).range(from, to));
            }
            return false;
          }

          if (name === 'Link') {
            const marks = [];
            let url = '';
            const c = node.node.cursor();
            if (c.firstChild()) {
              do {
                if (c.name === 'LinkMark') marks.push(c.from);
                if (c.name === 'URL') url = state.sliceDoc(c.from, c.to);
              } while (c.nextSibling());
            }
            if (!touches(from, to) && marks.length >= 2 && url) {
              hide(from, marks[0] + 1);
              mark('cm-link', marks[0] + 1, marks[1], { 'data-href': url });
              hide(marks[1], to);
              return false;
            }
            return;
          }
          if (name === 'URL' && (!parent || parent.name !== 'Link')) {
            mark('cm-link', from, to, { 'data-href': state.sliceDoc(from, to).replace(/^<|>$/g, '') });
            return;
          }

          if (name === 'Blockquote') {
            const first = state.sliceDoc(from, lineOf(from).to);
            const callout = /^>\s*\[!(\w+)\]/.exec(first);
            lineClass(from, to, callout ? `cm-quote cm-callout cm-callout-${callout[1].toLowerCase()}` : 'cm-quote');
            return;
          }
          if (name === 'QuoteMark') {
            if (!lineTouched(from)) hide(from, state.sliceDoc(to, to + 1) === ' ' ? to + 1 : to);
            return;
          }

          if (name === 'FencedCode' || name === 'CodeBlock') {
            lineClass(from, to, 'cm-codeblock');
            decos.push(Decoration.line({ class: 'cm-codeblock-first' }).range(lineOf(from).from));
            decos.push(Decoration.line({ class: 'cm-codeblock-last' }).range(lineOf(to).from));
            return false;
          }

          if (name === 'HorizontalRule') {
            if (!lineTouched(from)) decos.push(Decoration.replace({ widget: new SimpleWidget('span', 'cm-hr') }).range(from, to));
            return;
          }

          if (name === 'ListMark' && parent && parent.name === 'ListItem') {
            const isTask = node.node.nextSibling && node.node.nextSibling.name === 'Task';
            const bullet = parent.parent && parent.parent.name === 'BulletList';
            if (!lineTouched(from)) {
              if (isTask) hide(from, state.sliceDoc(to, to + 1) === ' ' ? to + 1 : to);
              else if (bullet) decos.push(Decoration.replace({ widget: new SimpleWidget('span', 'cm-bullet', '•') }).range(from, to));
            }
            if (!bullet) mark('cm-list-number', from, to);
            return;
          }
          if (name === 'TaskMarker') {
            const checked = /x/i.test(state.sliceDoc(from + 1, from + 2));
            if (!touches(from, to)) decos.push(Decoration.replace({ widget: new CheckboxWidget(checked) }).range(from, to));
            if (checked) mark('cm-task-done', to, lineOf(to).to);
            return;
          }

          if (name === 'Table') { lineClass(from, to, 'cm-table-line'); return false; }
        },
      });
      return Decoration.set(decos, true);
    }

    const livePreview = StateField.define({
      create: buildDecorations,
      update(deco, tr) {
        if (tr.docChanged || tr.selection || tr.effects.some(e => e.is(refreshEffect)) ||
            syntaxTree(tr.state) !== syntaxTree(tr.startState)) {
          return buildDecorations(tr.state);
        }
        return deco;
      },
      provide: f => EditorView.decorations.from(f),
    });

    // `[[` autocompletion, ranked by the host (id, title, summary).
    function linkCompletions(context) {
      const m = context.matchBefore(/\[\[[^\[\]|#\n]*$/);
      if (!m) return null;
      const from = m.from + 2;
      const apply = (id) => (view, completion, start, end) => {
        const close = view.state.sliceDoc(end, end + 2) === ']]' ? end + 2 : end;
        view.dispatch({
          changes: { from: start, to: close, insert: `${id}]]` },
          selection: { anchor: start + id.length + 2 },
          userEvent: 'input.complete',
        });
      };
      return {
        from,
        filter: false,
        options: opts.complete(m.text.slice(2)).map(p => ({
          label: p.id,
          detail: p.title && p.title !== p.id ? p.title : undefined,
          info: p.summary || undefined,
          apply: apply(p.id),
        })),
      };
    }

    const events = EditorView.domEventHandlers({
      mousedown(e, view) {
        const t = e.target;
        const tag = t.closest('[data-tag]');
        if (tag) { e.preventDefault(); opts.onTag(tag.dataset.tag); return true; }

        const box = t.closest('.cm-task-checkbox');
        if (box) {
          e.preventDefault();
          if (view.state.readOnly) return true;
          const pos = view.posAtDOM(box);
          const done = /x/i.test(view.state.sliceDoc(pos + 1, pos + 2));
          view.dispatch({ changes: { from: pos + 1, to: pos + 2, insert: done ? ' ' : 'x' } });
          return true;
        }

        const link = t.closest('[data-target]');
        if (link) { e.preventDefault(); opts.onNavigate(link.dataset.target); return true; }

        const props = t.closest('.cm-properties');
        if (props) {
          e.preventDefault();
          view.dispatch({ selection: { anchor: Math.min(4, view.state.doc.length) } });
          view.focus();
          return true;
        }

        const href = t.closest('[data-href]');
        if (href) {
          e.preventDefault();
          if (WikiCore.isSafeUrl(href.dataset.href)) window.open(href.dataset.href, '_blank', 'noopener');
          return true;
        }

        // Ctrl/Cmd+click follows a link even while its source is revealed.
        if (e.metaKey || e.ctrlKey) {
          const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
          let node = pos == null ? null : syntaxTree(view.state).resolveInner(pos, 1);
          while (node && node.name !== 'WikiLink') node = node.parent;
          if (node) {
            e.preventDefault();
            opts.onNavigate(WikiCore.parseLink(view.state.sliceDoc(node.from + 2, node.to - 2)).target);
            return true;
          }
        }
        return false;
      },
    });

    // Line numbers can be toggled without rebuilding the editor.
    const gutter = new Compartment();
    let showLineNumbers = opts.lineNumbers !== false;
    const gutterExtension = () => showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [];

    const markdownExtensions = [
      autocompletion({ override: [linkCompletions], icons: false }),
      markdown({ base: markdownLanguage, extensions: [Frontmatter, WikiLink] }),
      syntaxHighlighting(highlightStyle),
      livePreview,
      placeholder('Start writing… type [[ to link a page'),
    ];
    // Code and other text files: shown literally, a `#` here is not a heading.
    const plainExtensions = [plainTheme];

    const commonExtensions = [
      history(),
      drawSelection(),
      dropCursor(),
      indentOnInput(),
      closeBrackets(),
      highlightSelectionMatches(),
      EditorView.lineWrapping,
      theme,
      events,
      keymap.of([...closeBracketsKeymap, ...completionKeymap, ...searchKeymap, ...historyKeymap, indentWithTab, ...defaultKeymap]),
      EditorView.updateListener.of(update => {
        if (update.docChanged && !update.transactions.some(tr => tr.annotation(External))) {
          opts.onChange(update.state.doc.toString());
        }
      }),
    ];
    let docOptions = { plain: false, readOnly: false };
    const extensions = () => [
      gutter.of(gutterExtension()),
      EditorState.readOnly.of(docOptions.readOnly),
      ...(docOptions.plain ? plainExtensions : markdownExtensions),
      ...commonExtensions,
    ];

    const view = new EditorView({ parent, state: EditorState.create({ doc: '', extensions: extensions() }) });
    if (opts.onScroll) view.scrollDOM.addEventListener('scroll', opts.onScroll, { passive: true });

    // Height (document coordinates) of the line at the top of the viewport.
    function viewportTop() {
      return view.scrollDOM.getBoundingClientRect().top - view.documentTop;
    }

    return {
      view,
      // Load a new document: fresh history, cursor just below the frontmatter.
      setDoc(text, { plain = false, readOnly = false } = {}) {
        docOptions = { plain, readOnly };
        const anchor = plain ? 0 : Math.min(frontmatterEnd(text), text.length);
        view.setState(EditorState.create({ doc: text, extensions: extensions(), selection: { anchor } }));
        view.scrollDOM.scrollTop = 0;
      },
      // Replace the content keeping the editor state (regenerated index, changes on disk).
      // Only the part that differs is touched, so the cursor and scroll stay in place.
      replaceDoc(text) {
        const next = view.state.toText(text);
        const a = view.state.doc.toString();
        const b = next.toString();
        if (a === b) return;
        let from = 0;
        while (from < a.length && from < b.length && a[from] === b[from]) from++;
        let end = 0;
        while (end < a.length - from && end < b.length - from && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
        view.dispatch({
          changes: { from, to: a.length - end, insert: next.slice(from, b.length - end) },
          annotations: [External.of(true), Transaction.addToHistory.of(false)],
        });
      },
      getDoc() { return view.state.doc.toString(); },
      refresh() { view.dispatch({ effects: refreshEffect.of(null) }); },
      focus() { view.focus(); },
      scrollToPos(pos) {
        view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: 'start', yMargin: 40 }) });
        view.focus();
      },
      setLineNumbers(on) {
        showLineNumbers = on;
        view.dispatch({ effects: gutter.reconfigure(gutterExtension()) });
      },
      // Source line at the top of the viewport, fractional (12.5 = halfway through line 12).
      // A block that hides several lines (the Properties widget) spreads them over its height.
      topLine() {
        const doc = view.state.doc;
        const h = Math.max(0, viewportTop());
        const block = view.lineBlockAtHeight(h);
        const first = doc.lineAt(block.from).number;
        const last = doc.lineAt(block.to).number;
        const f = block.height ? Math.min(1, Math.max(0, (h - block.top) / block.height)) : 0;
        return first + f * (last - first + 1);
      },
      scrollToLine(line) {
        const doc = view.state.doc;
        const n = Math.min(Math.max(1, Math.floor(line)), doc.lines);
        const block = view.lineBlockAt(doc.line(n).from);
        const first = doc.lineAt(block.from).number;
        const span = doc.lineAt(block.to).number - first + 1;
        const offset = ((n - first) + (line - Math.floor(line))) / span * block.height;
        view.scrollDOM.scrollTop += (block.top + offset) - viewportTop();
      },
    };
  }

  window.WikiEditor = { create, frontmatterEnd };
})();
