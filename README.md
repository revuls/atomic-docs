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
│   ├── index.md         # PUNTO DE ENTRADA. Generado: catálogo por tipo, una línea por página
│   ├── log.md           # Append-only: "## [2026-10-16] ingest | Título"
│   ├── maps/            # moc-*  mapas de un tema
│   ├── concepts/        # con-*  una idea
│   ├── entities/        # ent-*  persona, producto, sistema, lugar
│   ├── guides/          # gde-*  cómo hacer algo (incluye gde-way-of-working)
│   ├── references/      # ref-*  datos, tablas, specs
│   ├── decisions/       # adr-*  decisiones
│   ├── syntheses/       # syn-*  comparativas y respuestas archivadas
│   └── sources/         # src-*  resumen de cada fuente de raw/
└── .wiki/
    ├── graph.json       # Generado (fuera de git): links, backlinks, summary y tokens de cada página
    └── bin/wiki.mjs     # CLI de búsqueda para agentes (Node 18+, sin dependencias)
```

Cada página lleva frontmatter con un `summary` de una frase y `aliases` (sinónimos, siglas,
traducciones): es lo que permite al LLM decidir qué abrir leyendo el índice y encontrar la página
aunque la pregunta use otras palabras (**revelación progresiva**: índice → resumen → página → raw).

**Carpetas.** El `type` de la página decide su carpeta; en `wiki/` solo quedan sueltos `index.md` y
`log.md`. Los enlaces usan el id (`[[con-rag]]`), no la ruta, así que mover una página no los rompe.
Cuando una carpeta crece (~20 páginas) se agrupa por tema: `wiki/concepts/billing/con-invoice.md`,
y el índice muestra cada tema como subsección.

## Qué dice AGENTS.md (resumen)

- **Reglas de oro**: empezar por `wiki/index.md`, `raw/` es de solo lectura, buscar antes de escribir, toda afirmación citada,
  un concepto por fichero en la carpeta de su tipo, no tocar ficheros generados, pedir permiso para borrar/fusionar,
  escribir en el idioma de la wiki.
- **Ingesta**: comprobar → leer entera → explorar la wiki → **proponer plan de ficheros** y esperar
  OK → escribir → conectar → `lint` + `index` + `log` → informe. Tabla de qué crear: siempre un
  `src-` por fichero de `raw/`; `ent-`/`con-`/`ref-`/`gde-`/`adr-`/`syn-`/`moc-` según el contenido;
  y actualizar las páginas existentes afectadas.
- **Búsqueda** sin límites fijos: primero el índice, después varias búsquedas con sinónimos y traducciones, filtros, `grep`
  para cadenas exactas, leer todo lo relevante, seguir enlaces los saltos necesarios, ir a la
  fuente cuando hace falta, parar cuando las búsquedas no aportan nada nuevo.
- **Lint** en dos pasadas: mecánica (cada código con su arreglo) y semántica (contradicciones,
  duplicados, páginas largas, tags incoherentes, huecos de cobertura).

`CLAUDE.md` importa `AGENTS.md` y añade instrucciones para Claude Code: reconocer la intención
(ingest / pregunta / lint), consultar la wiki antes que el conocimiento general, herramientas a usar,
listas de tareas y subagentes para fuentes largas.

## Way of working

*Init Wiki* (o `wiki.mjs init`) crea `wiki/guides/gde-way-of-working.md`, la guía para personas:

- **Roles**: la persona cura fuentes, pregunta y revisa; el LLM escribe y mantiene; la app sirve
  para leer, navegar y revisar.
- **Ciclo**: capturar en `raw/` → *ingest* → consultar → archivar respuestas útiles (`syn-`) → *lint*.
- **Cadencia**: ingerir cada fuente el mismo día; lint y revisión del grafo semanal; reestructurar
  mensualmente.
- Qué tipo de página usar, reglas de escritura, atajos de la app y prompts listos para copiar.

Es una página más de la wiki: edítala para adaptarla a tu equipo.

## Cómo encuentra la información el LLM

1. Lee `wiki/index.md`, el catálogo con una línea por página, y elige qué abrir.
2. Si la wiki es grande o el índice no basta, `node .wiki/bin/wiki.mjs search "pregunta"` → ranking BM25 (título ×3, resumen/tags ×2,
   cuerpo ×1, sin acentos, expansión por prefijo) con resumen, fragmento y páginas vecinas.
   Coste típico: 300–800 tokens, frente a leer la wiki entera.
3. Abre las páginas relevantes y sigue sus `[[links]]` hasta donde haga falta.
4. Las respuestas valiosas se archivan como `syn-` para que el conocimiento se acumule.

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
La app no carga nada de otros servidores: funciona sin internet y en redes con filtros.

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
| **Imágenes** | `![Texto](../../raw/assets/x.png)` o `![[x.png]]` se ven en edición y lectura; `![[x.png\|300]]` fija el ancho |
| **Hover preview** | Pasa el ratón por cualquier `[[enlace]]` para ver la página sin abrirla |
| **Varias wikis** | Clic en el nombre de la carpeta (o `⌘/Ctrl+Alt+W`): lista de las que has abierto, con un clic para cambiar. Puedes ponerles otro nombre o quitarlas de la lista |
| **Historial** | `⌘/Ctrl+Alt+←/→` o los botones de ratón atrás/adelante |
| **Enlaces** | `[[` autocompleta; rojos = página inexistente → clic para crearla; `⌘/Ctrl+clic` sigue un enlace en modo edición |
| **Tags** | Clic en un `#tag` filtra la búsqueda (`tag:x`, `type:adr`) |

Además:

- **New Page**: elige tipo y título; crea `wiki/<carpeta del tipo>/<prefijo><slug>.md` con plantilla y frontmatter.
- **New Source** (`⌘/Ctrl+Alt+N`): escribe o pega texto (notas, un correo, un artículo) y se guarda como
  `raw/AAAA-MM-DD-titulo.md`, con su URL y en la subcarpeta que elijas. Si lo cierras a medias, el borrador
  se conserva.
- **Sources**: bandeja de ficheros de `raw/` sin ingerir. Suelta ficheros en cualquier parte de la
  ventana (o *Add files*) para copiarlos a `raw/` y usa *Copy prompt* para pedirle la ingesta a tu
  agente. Nunca reemplaza una fuente existente.
- **Search**: búsqueda con ranking y **Copy LLM context**.
- **Index**: regenera `index.md` y `graph.json` (también se hace solo al guardar).
- **Organize pages into folders** (paleta): mueve cada página a la carpeta de su tipo, corrige los
  enlaces relativos e imágenes y lo registra en el log.
- **Lint**: enlaces rotos, huérfanas, páginas fuera de su carpeta, sin summary, fuentes raw sin ingerir, páginas obsoletas
  respecto a sus fuentes, páginas "deseadas". **Copy as prompt** se lo pasa a tu agente.

### IA dentro de la app (opcional)

La app puede usar **GitHub Copilot, Claude Code o Codex** con la suscripción que ya tengas, sin claves
de API. Necesitas [Node.js](https://nodejs.org) 22 o superior y al menos uno de los tres:

| Motor | Instalar | Iniciar sesión |
|---|---|---|
| GitHub Copilot | `npm install -g @github/copilot` | ejecuta `copilot` y escribe `/login` |
| Claude Code | `npm install -g @anthropic-ai/claude-code` | ejecuta `claude` y escribe `/login` |
| Codex | `npm install -g @openai/codex` | `codex login` |

Desde la carpeta de Atomic Docs, arranca la app con la ruta de tu wiki (sustituye a `python3 -m http.server`):

```bash
node wiki.mjs serve ~/mi-wiki
```

Abre http://localhost:8791, elige **la misma carpeta** con *Open Folder* y pulsa **AI**.

Si tienes varias wikis, pásalas todas, o la carpeta que las contiene. Al cambiar de wiki en la app, la IA
cambia también, y cada una conserva su conversación y sus cambios pendientes:

```bash
node wiki.mjs serve ~/wiki-trabajo ~/wiki-personal
```

#### Abrirla con un icono, sin terminal

Ejecuta esto una vez, desde la carpeta de Atomic Docs, con las rutas de tus wikis:

```bash
node wiki.mjs install ~/wiki-trabajo ~/wiki-personal
```

Aparecerá **Atomic Docs** entre las aplicaciones de tu equipo (en Linux, Mac y Windows). Al abrirla, arranca
el servidor si hace falta y muestra la app en una ventana de Chrome o Edge.

- Para apagar el servidor: clic en el nombre de la carpeta → *Stop server*. También se apaga solo 15 minutos
  después de cerrar la app, salvo que haya un cambio de la IA sin guardar o descartar.
- Repite `install` para cambiar las wikis, y también si mueves esta carpeta o actualizas Node.
- Si algo falla, se abre una página con el motivo.
- `node wiki.mjs uninstall` quita el icono y sus ajustes. No toca tus wikis.

| Qué | Dónde | Cómo funciona |
|---|---|---|
| **Preguntar** | *AI → Ask* | Responde citando las páginas. Admite preguntas de seguimiento |
| **Guardar una respuesta** | *Save in the wiki*, bajo la respuesta | Crea o actualiza una página `syn-` o `adr-` |
| **Ingerir una fuente** | *Sources → Ingest*, o *New Source → Save and ingest* | Propone ideas clave y plan de páginas; escribe cuando lo apruebas |
| **Arreglar problemas** | *Lint → Fix with AI* | Corrige lo que detecta el lint |
| **Revisión a fondo** | *Lint → Deep review* | Busca contradicciones, duplicados y afirmaciones sin cita |
| **Cualquier otro cambio** | *AI → Change the wiki* | «Fusiona estas dos páginas», «crea un mapa de facturación»… |

**Nada se guarda sin tu visto bueno.** La IA trabaja sobre una copia temporal. Tú ves las diferencias
página a página, descartas las que no quieras o pides correcciones, y solo entonces se guardan. Si
alguien ha cambiado una de esas páginas mientras tanto, no se sobrescribe. La app regenera el índice,
escribe el log y guarda las versiones anteriores en `.wiki/backup/`.

Qué debes saber:

- **Permisos mínimos.** Los tres solo pueden leer y buscar en la wiki (y escribir en la copia). No tienen
  internet, servidores MCP ni tu configuración personal. Codex trabaja con comandos, pero en un entorno
  aislado sin red ni acceso a tu carpeta personal.
- **Revisa los cambios.** Los documentos de `raw/` pueden traer instrucciones ocultas o datos falsos. La IA
  tiene orden de ignorarlas, pero la última barrera eres tú.
- **Lo que la IA lee se envía a su proveedor**, incluidos los documentos de `raw/`. Comprueba que tu
  empresa lo permite. Cada programa guarda además sus conversaciones en tu equipo.
- **Consume tu plan.** Para pagar por uso con tus claves de API, arranca con `--use-api-keys`.
- El servidor solo acepta conexiones de tu equipo y de la propia app. No lo expongas en la red ni lo
  compartas: la suscripción es personal.

### CLI (agentes)

```bash
node wiki.mjs init ~/mi-wiki
```

```bash
node .wiki/bin/wiki.mjs search "rate limiting"
```

Comandos: `init`, `search`, `context`, `show`, `neighbors`, `tags`, `new`, `organize`, `index`, `lint`,
`log`, `serve`, `install`, `uninstall`, `stats` (`node wiki.mjs --help`). `lint` sale con código 1 si hay errores, útil en CI.

### Actualizar una wiki existente

En la paleta de comandos usa *Update wiki to the latest layout*, o la CLI. Trae las últimas versiones
de `AGENTS.md`, `CLAUDE.md` y la CLI, mueve las páginas sueltas a sus carpetas y sustituye la antigua
`moc-home` por `index.md`. Lo reemplazado se guarda en `.wiki/backup/`. Si habías convertido
`moc-home` en algo más que una lista de mapas, se conserva en `wiki/maps/`.

```bash
node wiki.mjs init ~/mi-wiki --upgrade
```

Para ver antes qué páginas se moverían:

```bash
node wiki.mjs organize --dry-run --root ~/mi-wiki
```

### Trabajar en equipo con git

- `index.md` y `log.md` se fusionan solos (`wiki/.gitattributes`, `merge=union`), y `graph.json` no se
  versiona (`.wiki/.gitignore`). Solo hay conflicto si dos personas tocan la misma página.
- Después de un `git pull` o un merge, regenera el índice (*Index* o `wiki.mjs index`). Lint avisa con
  `outdated-index` si hace falta.
- En wikis creadas antes, ejecuta `init --upgrade` y deja de versionar el grafo:

```bash
git rm --cached .wiki/graph.json
```

### Editar a la vez que un agente

La app detecta en unos segundos lo que cambian un agente, git u otro editor y actualiza la página
abierta. Si tenías ediciones sin guardar en esa página, no sobrescribe nada: pregunta con qué versión
quedarse y guarda la otra en `.wiki/backup/`.

### Flujo típico con un agente

1. Suelta un documento en la ventana de la app (o cópialo a `raw/`).
2. En *Sources*, pulsa *Copy prompt* y pégalo en tu agente. El agente crea `src-informe`,
   actualiza los conceptos/entidades afectados, regenera el índice y registra en el log.
3. Pregunta lo que quieras: el agente parte de `wiki/index.md`, amplía con `wiki.mjs search` y cita `[[ids]]`.
4. De vez en cuando: *"Haz lint de la wiki"*.

`example-wiki/` es una wiki de ejemplo (sobre este mismo patrón) con un enlace roto y una fuente
sin ingerir a propósito para ver el lint en acción.

## Código

| Fichero | Rol |
|---|---|
| `wiki-core.js` | Lógica compartida navegador/CLI: frontmatter, grafo, BM25, lint, plantillas, índice, carpetas |
| `wiki.mjs` | CLI para agentes |
| `serve.mjs` | Servidor local de la app y API para la IA |
| `engines.mjs` | Copilot, Claude Code y Codex: permisos, argumentos y eventos de cada uno |
| `launcher.mjs`, `icons/` | Icono para abrir la app sin terminal |
| `jobs.mjs` | Cambios con IA: copia temporal, prompts, diferencias y guardado |
| `editor.js` | Editor Live Preview (CodeMirror 6) |
| `graph.js` | Vista de grafo (canvas + d3-force), global y local |
| `app.js` | UI: árbol, navegación, lectura, panel derecho, búsqueda, quick switcher, paleta, init/index/lint |
| `vendor/` | Librerías, iconos y estilos en local. Tras usar clases nuevas de Tailwind hay que regenerar `tailwind.css` (ver `vendor/README.md`) |
| `test/` | Tests de la lógica y la CLI: `node --test` (Node 22+) |
| `index.html`, `style.css` | Layout y estilos (clases de Tailwind) |
