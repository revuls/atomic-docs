# Agent Architecture Context - Atomic Docs System

Este documento ayuda a los agentes IA (como Antigravity) a entender la arquitectura del sistema.
El sistema implementa el patrón LLM Wiki (ver `README.md`).

## Componentes Clave
- `wiki-core.js`: Lógica pura compartida entre navegador (`window.WikiCore`) y CLI (`require`): parseo de frontmatter, extracción de `[[links]]`, grafo con backlinks, búsqueda BM25, lint, `renderIndex`, disposición en carpetas (`TYPES[*].dir`, `pagePath`, `planOrganize`), plantillas (`AGENTS_TEMPLATE`, `pageTemplate`). Sin dependencias.
- `wiki.mjs`: CLI para agentes (`init`, `search`, `context`, `show`, `new`, `organize`, `index`, `lint`, `log`, `stats`). `init` se copia a sí misma a `<wiki>/.wiki/bin/`.
- `editor.js`: Editor Live Preview tipo Obsidian sobre CodeMirror 6 (`window.WikiEditor.create`). Extiende el parser markdown con nodos `Frontmatter` y `WikiLink`; las decoraciones ocultan la sintaxis salvo donde está el cursor.
- `graph.js`: `window.GraphView` (canvas + d3-force) para el grafo global y el local.
- `vendor/codemirror.bundle.js`: CodeMirror + d3-force empaquetados como `window.CM` (ver `vendor/README.md`).
- `app.js`: UI. Estado en memoria (`documents`, `rawFiles`, `graph`, `searchIndex`, `lintIssues`, `navHistory`, `viewMode`).
- `index.html`: Layout principal, modales (New Page, Lint) y contenedores de UI.
- `style.css`: Scrollbars, preview de Markdown, `.wikilink` / `.wikilink.broken`, resultados de búsqueda.

## Flujos Críticos
- **Carga**: `openFolder()` / `loadRecentFolder()` → `useDirectory()` → `scanAndRenderDirectory()` recorre la carpeta con la File System Access API y lee las páginas markdown → `refreshGraph()`. Un fichero ilegible se marca con un aviso y no detiene el escaneo.
- **Autoguardado**: `debounceAutosave()` dispara `saveCurrentDoc(true)` tras 1.5s; después `refreshGraph()` y `scheduleIndexRebuild()` (regenera `index.md` + `.wiki/graph.json` si la carpeta ya tiene índice).
- **Navegación**: `tryNavigate()` busca el id; si no existe y tiene prefijo conocido, abre el modal New Page prellenado. `selectFile()` mantiene `navHistory` (atrás/adelante).
- **Editor**: `editor.setDoc()` al abrir; `onChange` → `handleEditorChange()` actualiza el documento en memoria y programa el autoguardado. `editor.refresh()` tras `refreshGraph()` para repintar enlaces rotos.
- **Atajos** (fase de captura en `document`): ⌘S guardar, ⌘O quick switcher, ⌘P paleta, ⌘G grafo, ⌘E lectura/edición, ⌘⌥←/→ historial.
- **Disco compartido**: otros (agentes, git) escriben en la misma carpeta. `doc.saved` es el texto del que parte la edición; `WikiCore.syncState(saved, mine, disk)` decide si guardar, recargar o avisar (`#conflictBanner`, `resolveConflict()`). `watchDisk()` busca cambios cada pocos segundos. Toda lectura o escritura en disco pasa por `enqueue()`; no llamar a `enqueue()` desde dentro de una tarea encolada.
- **Punto de entrada**: `wiki/index.md` (`indexPath()`), generado por `renderIndex`. La app lo abre al cargar la carpeta y los agentes lo leen primero. No hay página `moc-home`.
- **Carpetas**: cada página va en `wiki/<TYPES[type].dir>/`, con subcarpetas de tema opcionales. `planOrganize()` calcula los movimientos sin escribir; la CLI (`organize`) y la app (`applyOrganize()`) los aplican. Lint avisa con `misplaced`.
- **Wiki ops**: `initWiki()`, `updateSchema()`, `organizePages()`, `rebuildIndex()`, `openLintModal()`, `copySearchContext()`.

## IA dentro de la app
- `serve.mjs`: sirve la app (lista blanca de ficheros, CSP) y la API: `GET /api/status` y `POST /api/{ask, job/start, job/message, job/apply, job/discard}`. Solo acepta su propio Host y Origin. Los turnos de IA responden en NDJSON (`tool`, `start`, `delta`, `done`, `error`) y hay uno a la vez.
- Varias wikis: `findWikis()` las busca en las carpetas de `serve` en cada petición; cada una tiene un `id` y como mucho un `Job`. La app la reconoce por nombre y páginas (`bridgeWiki()`) y guarda la conversación de cada una (`stashAi()`/`restoreAi()`).
- `engines.mjs`: un motor = `invocation()` (argumentos con permisos mínimos) + `events()` (traduce su JSON). Se lanzan sin shell y sin claves de API. Al añadir o actualizar uno, comprobar con el programa real que no puede leer ni escribir fuera de la carpeta, ejecutar comandos ni usar la red.
- `jobs.mjs`: la IA nunca escribe en la wiki real. `Job` copia `wiki/`, `raw/` y `AGENTS.md` a una carpeta temporal, calcula los cambios (solo páginas `.md` de `wiki/`, nunca `index.md` ni `log.md`) y `apply()` guarda los aceptados si el original no ha cambiado (todo o nada). Una página vaciada es un borrado. Fases: `plan` (solo ingest) → `review`.
- `launcher.mjs`: `install` crea el acceso directo de cada sistema y guarda wikis, puerto y `PATH` (las apps gráficas no heredan el de la terminal); el icono ejecuta `wiki.mjs open`. Arranca el servidor con `--idle-exit`: se apaga tras 15 minutos sin peticiones (la app envía `ping` cada minuto). Los errores se muestran como página, porque no hay terminal.
- UI en `app.js`, sección 11.6. Con un servidor estático `/api/status` no existe: no se muestra nada de IA y el resto funciona igual. Las respuestas se muestran sin imágenes y las propuestas sin imágenes de la web.

## Consideraciones de Diseño
- Nada se carga de otros servidores: librerías, iconos y `tailwind.css` (generado) están en `vendor/`.
- Imágenes de las páginas: `sanitizeHtml()` les quita el `src` local y `loadImages()`/`showImage()` las leen de la carpeta (`WikiCore.resolveFile`). El editor usa `ImageWidget`.
- Wikis: `wikis` (IndexedDB) guarda los handles de las carpetas abiertas; `openWiki()` es la única entrada para abrir una y `useDirectory()` limpia el estado de la anterior.
- Documentos nuevos en `raw/`: `WikiCore.sourceDoc()` (nombre y contenido) y `#sourceModal`.
- Fuentes pendientes: `WikiCore.pendingSources()` e `ingestPrompt()`; UI en `openInbox()` y `addSources()` (nunca reemplaza ficheros de `raw/`).
- El HTML de las páginas pasa siempre por `sanitizeHtml()` y las URL por `WikiCore.isSafeUrl()`. Nada de `onclick` con datos interpolados: usar `data-*`.
- `renderIndex` no incluye fechas ni totales, para que git pueda fusionar el índice.
- Tests: `node --test`.
- "Local-first". No hay backend; los ficheros markdown en disco son la fuente de verdad.
- Toda la lógica de dominio va en `wiki-core.js` para que la app y la CLI den resultados idénticos.
- El árbol muestra todo lo que hay en la carpeta salvo basura del sistema (`.DS_Store`, `Thumbs.db`, `desktop.ini`). `fileIndex` guarda todos los ficheros; `documents` solo las páginas.
- Solo son páginas (grafo, índice, búsqueda, lint) los markdown que cumplen `WikiCore.isIndexedPath`: fuera quedan carpetas ocultas, `node_modules`, `venv`, `__pycache__` y `raw/assets/`. La CLI aplica la misma regla.
- Los demás ficheros se leen al abrirlos (`loadFile`): markdown y texto en el editor (modo plano para código), imágenes/PDF/audio/vídeo en `#fileViewer`, y una ficha para binarios.
- Solo lectura: lo que no es UTF-8 (para no reescribirlo en otra codificación) y `.git`, `.venv`, `node_modules`, `venv`, `__pycache__`, que además se cargan al desplegarlos. Al guardar se conservan los finales de línea CRLF.
