# Atomic Docs System — LLM Wiki

Editor local de documentación atómica que implementa el patrón **LLM Wiki** de
[Karpathy](https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f): en lugar de hacer
RAG sobre documentos crudos en cada pregunta, un LLM **compila** el conocimiento en páginas
markdown atómicas, enlazadas e indexadas, y las mantiene al día. Cualquiera puede crear su wiki;
cualquier LLM (Claude Code, Codex, Cursor, un chat) la consulta gastando el mínimo de tokens.

## Estructura de una wiki

```
mi-wiki/
├── AGENTS.md            # Esquema: convenciones + flujos ingest / query / lint (lo lee el LLM)
├── CLAUDE.md            # "@AGENTS.md" para que Claude Code lo cargue solo
├── raw/                 # Fuentes inmutables (PDF, artículos, transcripciones). El LLM no las edita
│   └── assets/
├── wiki/                # Páginas atómicas mantenidas por el LLM
│   ├── moc-home.md      # Punto de entrada (la app lo abre al cargar la carpeta)
│   ├── gde-way-of-working.md  # Cómo trabajan personas y LLM: roles, ciclo, cadencia, prompts
│   ├── index.md         # Generado: una línea por página (id — summary · tags · tokens)
│   ├── log.md           # Append-only: "## [2026-10-16] ingest | Título"
│   ├── moc-*.md  con-*.md  ent-*.md  gde-*.md  ref-*.md  adr-*.md  syn-*.md  src-*.md
└── .wiki/
    ├── graph.json       # Generado: links, backlinks, summary y tokens de cada página
    └── bin/wiki.mjs     # CLI de búsqueda para agentes (Node 18+, sin dependencias)
```

Cada página lleva frontmatter con un `summary` de una frase y `aliases` (sinónimos, siglas,
traducciones): es lo que permite al LLM decidir qué abrir leyendo el índice y encontrar la página
aunque la pregunta use otras palabras (**revelación progresiva**: índice → resumen → página → raw).

## Qué dice AGENTS.md (resumen)

- **Reglas de oro**: `raw/` es de solo lectura, buscar antes de escribir, toda afirmación citada,
  un concepto por fichero, no tocar ficheros generados, pedir permiso para borrar/fusionar,
  escribir en el idioma de la wiki.
- **Ingesta**: comprobar → leer entera → explorar la wiki → **proponer plan de ficheros** y esperar
  OK → escribir → conectar → `index` + `lint` + `log` → informe. Tabla de qué crear: siempre un
  `src-` por fichero de `raw/`; `ent-`/`con-`/`ref-`/`gde-`/`adr-`/`syn-`/`moc-` según el contenido;
  y actualizar las páginas existentes afectadas.
- **Búsqueda** sin límites fijos: varias búsquedas con sinónimos y traducciones, filtros, `grep`
  para cadenas exactas, leer todo lo relevante, seguir enlaces los saltos necesarios, ir a la
  fuente cuando hace falta, parar cuando las búsquedas no aportan nada nuevo.
- **Lint** en dos pasadas: mecánica (cada código con su arreglo) y semántica (contradicciones,
  duplicados, páginas largas, tags incoherentes, huecos de cobertura).

`CLAUDE.md` importa `AGENTS.md` y añade instrucciones para Claude Code: reconocer la intención
(ingest / pregunta / lint), consultar la wiki antes que el conocimiento general, herramientas a usar,
listas de tareas y subagentes para fuentes largas.

## Way of working

*Init Wiki* (o `wiki.mjs init`) crea `wiki/gde-way-of-working.md`, la guía para personas:

- **Roles**: la persona cura fuentes, pregunta y revisa; el LLM escribe y mantiene; la app sirve
  para leer, navegar y revisar.
- **Ciclo**: capturar en `raw/` → *ingest* → consultar → archivar respuestas útiles (`syn-`) → *lint*.
- **Cadencia**: ingerir cada fuente el mismo día; lint y revisión del grafo semanal; reestructurar
  mensualmente.
- Qué tipo de página usar, reglas de escritura, atajos de la app y prompts listos para copiar.

Es una página más de la wiki: edítala para adaptarla a tu equipo.

## Cómo encuentra la información el LLM

1. `node .wiki/bin/wiki.mjs search "pregunta"` → ranking BM25 (título ×3, resumen/tags ×2,
   cuerpo ×1, sin acentos, expansión por prefijo) con resumen, fragmento y páginas vecinas.
   Coste típico: 300–800 tokens, frente a leer la wiki entera.
2. Abre solo 1–3 páginas y sigue `[[links]]` un salto si hace falta.
3. Las respuestas valiosas se archivan como `syn-` para que el conocimiento se acumule.

`wiki.mjs context "pregunta" --budget 4000` empaqueta las mejores páginas dentro de un
presupuesto de tokens; en la app, el botón **Copy LLM context** de la búsqueda hace lo mismo
para pegarlo en cualquier chat.

## Uso

### App (navegador)

```bash
python3 -m http.server 8791
```

Abre http://localhost:8791 en Chrome/Edge (usa la File System Access API) → **Open Folder** →
**Init Wiki**. Servirla por http permite que *Init Wiki* copie también la CLI a `.wiki/bin/`.

El editor se comporta como Obsidian:

| Función | Cómo |
|---|---|
| **Live Preview** | El markdown se ve renderizado; la sintaxis aparece solo donde está el cursor. Frontmatter como *Properties*, casillas `- [ ]` clicables |
| **Todos los ficheros** | El árbol muestra todas las subcarpetas y ficheros, incluidos los ocultos. Texto y código se abren en el editor; imágenes, PDF, audio y vídeo en un visor. El grafo y la búsqueda siguen siendo solo de páginas markdown |
| **Lectura / edición** | `⌘/Ctrl+E` (o los botones de la barra: Live · Split · Reading) |
| **Scroll sincronizado** | En Split, editor y lectura muestran la misma línea al hacer scroll en cualquiera de los dos; al cambiar de modo se conserva la posición |
| **Números de línea** | A la izquierda del editor; se ocultan/muestran con *Toggle line numbers* en la paleta |
| **Quick switcher** | `⌘/Ctrl+O`: busca por id, título y resumen; si no existe, ofrece crearla |
| **Command palette** | `⌘/Ctrl+P` |
| **Graph view** | `⌘/Ctrl+G`: nodos coloreados por tipo, tamaño por conexiones; hover resalta vecinos, clic abre, filtros por texto/tag/tipo, huérfanas y páginas que faltan |
| **Panel derecho** | Backlinks, enlaces salientes, **menciones sin enlazar** (botón *Link*), Outline y **grafo local** (profundidad 1–3) |
| **Hover preview** | Pasa el ratón por cualquier `[[enlace]]` para ver la página sin abrirla |
| **Historial** | `⌘/Ctrl+Alt+←/→` o los botones de ratón atrás/adelante |
| **Enlaces** | `[[` autocompleta; rojos = página inexistente → clic para crearla; `⌘/Ctrl+clic` sigue un enlace en modo edición |
| **Tags** | Clic en un `#tag` filtra la búsqueda (`tag:x`, `type:adr`) |

Además:

- **New Page**: elige tipo y título; crea `wiki/<prefijo><slug>.md` con plantilla y frontmatter.
- **Search**: búsqueda con ranking y **Copy LLM context**.
- **Index**: regenera `index.md` y `graph.json` (también se hace solo al guardar).
- **Lint**: enlaces rotos, huérfanas, sin summary, fuentes raw sin ingerir, páginas obsoletas
  respecto a sus fuentes, páginas "deseadas". **Copy as prompt** se lo pasa a tu agente.

### CLI (agentes)

```bash
node wiki.mjs init ~/mi-wiki
```

```bash
node .wiki/bin/wiki.mjs search "rate limiting"
```

Comandos: `init`, `search`, `context`, `show`, `neighbors`, `tags`, `new`, `index`, `lint`,
`log`, `stats` (`node wiki.mjs --help`). `lint` sale con código 1 si hay errores, útil en CI.

### Actualizar el esquema de una wiki existente

`AGENTS.md` y `CLAUDE.md` evolucionan con el sistema. Para traer la última versión (la anterior se
guarda en `.wiki/backup/`), en la paleta de comandos usa *Update AGENTS.md and CLAUDE.md*, o:

```bash
node wiki.mjs init ~/mi-wiki --upgrade
```

### Flujo típico con un agente

1. Deja un documento en `raw/`.
2. Pide: *"Ingiere raw/informe.pdf siguiendo AGENTS.md"*. El agente crea `src-informe`,
   actualiza los conceptos/entidades afectados, regenera el índice y registra en el log.
3. Pregunta lo que quieras: el agente busca con `wiki.mjs search` y cita `[[ids]]`.
4. De vez en cuando: *"Haz lint de la wiki"*.

`example-wiki/` es una wiki de ejemplo (sobre este mismo patrón) con un enlace roto y una fuente
sin ingerir a propósito para ver el lint en acción.

## Código

| Fichero | Rol |
|---|---|
| `wiki-core.js` | Lógica compartida navegador/CLI: frontmatter, grafo, BM25, lint, plantillas, índice |
| `wiki.mjs` | CLI para agentes |
| `editor.js` | Editor Live Preview (CodeMirror 6) |
| `graph.js` | Vista de grafo (canvas + d3-force), global y local |
| `app.js` | UI: árbol, navegación, lectura, panel derecho, búsqueda, quick switcher, paleta, init/index/lint |
| `vendor/` | CodeMirror + d3-force empaquetados en local (sin CDN, funciona offline) |
| `index.html`, `style.css` | Layout y estilos (Tailwind vía CDN) |
