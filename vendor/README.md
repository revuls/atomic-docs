# vendor/

Everything the app loads, so it works offline and behind corporate filters.

| File | From |
|---|---|
| `codemirror.bundle.js` | CodeMirror 6 + d3-force (see below) |
| `marked.min.js` | marked 12.0.2 |
| `highlight.min.js`, `highlight-atom-one-dark.css` | @highlightjs/cdn-assets 11.9.0 |
| `purify.min.js` | dompurify 3.4.18 (see below) |
| `fontawesome/` | @fortawesome/fontawesome-free 6.4.0: solid style only (`fontawesome.min.css` + `solid.min.css`) |
| `tailwind.css` | Generated with Tailwind 3.4.19 |

## tailwind.css

It only has the classes used in `index.html` and the `.js` files. **Rebuild it after using a new
class**, from the root of the repository (`node --test` fails if one is missing):

```bash
npx tailwindcss@3.4.19 --content './index.html,./*.js' --minify -o vendor/tailwind.css
```

## DOMPurify

`purify.min.js` is DOMPurify 3.4.18 (`dist/purify.min.js` of the npm package, without the source map
line). It cleans the HTML of pages before showing them; keep it up to date.

## CodeMirror

`codemirror.bundle.js` is a local, minified IIFE bundle that exposes `window.CM` with
CodeMirror 6 (editor) and d3-force (graph layout). It is vendored so the app works offline
and without CDN version conflicts between CodeMirror packages.

- Entry point: `codemirror.entry.js`
- Exact versions: `codemirror.versions.txt`

To rebuild it (only needed to upgrade CodeMirror):

```bash
mkdir /tmp/cm-build && cp codemirror.entry.js /tmp/cm-build/entry.js && cd /tmp/cm-build
npm init -y
npm install @codemirror/state@6 @codemirror/view@6 @codemirror/language@6 @codemirror/commands@6 @codemirror/autocomplete@6 @codemirror/search@6 @codemirror/lang-markdown@6 @lezer/highlight@1 d3-force@3 esbuild@0.24
npx esbuild entry.js --bundle --format=iife --global-name=CM --minify --legal-comments=eof --outfile=codemirror.bundle.js
```
