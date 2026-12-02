# GitHub Copilot Instructions - Atomic Docs System

## Project Context
Este es un sistema de documentación atómica diseñado para ser consumido por IAs, basado en el patrón LLM Wiki de Karpathy.
Se basa en la filosofía "One Concept = One File". Ver `README.md` y `.agent/context.md`.

## Coding Guidelines
- **HTML/JS/CSS**: Usar Vanilla JS y clases de Tailwind CSS. Sin dependencias npm ni CDN: todo va en `vendor/`. Al usar una clase nueva de Tailwind hay que regenerar `vendor/tailwind.css` (comando en `vendor/README.md`; `node --test` lo comprueba).
- **Separación de concerns**:
  - Lógica de dominio (parseo, grafo, búsqueda, lint, plantillas) en `wiki-core.js`, compartida con la CLI.
  - UI y eventos en `app.js`; editor Live Preview en `editor.js`; grafo en `graph.js`.
  - CLI en `wiki.mjs`.
  - Estilos en `style.css`; estructura en `index.html`.
- **Estructura de Datos**:
  - Las páginas son ficheros markdown (`.md`, `.markdown`) en disco (File System Access API); el resto de ficheros se muestra y se abre, pero no forma parte del grafo. `localStorage` solo guarda preferencias de UI (modo de vista, panel derecho, filtros del grafo).
  - En memoria: `fileIndex` (todos los ficheros por ruta) y `documents` (solo páginas): `{ id, name, path, handle, content, indexed, kind }`.
- **Previsiones de IA**:
  - Cada página empieza con frontmatter YAML: `id`, `type`, `title`, `summary`, `tags`, `sources` (o `raw` en `src-`), `updated`.
  - Los enlaces usan doble corchete `[[slug]]`, `[[slug|alias]]` o `[[slug#Heading]]`.
  - Escapar con `escapeHtml()` todo texto de ficheros que se inserte en HTML.

## Naming Conventions
- Tipos de documentos: `moc-` (map), `con-` (concept), `ent-` (entity), `gde-` (guide), `ref-` (reference), `adr-` (decision), `syn-` (synthesis), `src-` (source).
- Carpeta según el tipo, dentro de `wiki/`: `maps/`, `concepts/`, `entities/`, `guides/`, `references/`, `decisions/`, `syntheses/`, `sources/` (`WikiCore.pagePath`). Solo `index.md` (punto de entrada, generado) y `log.md` van sueltos en `wiki/`.
- Slugs en lowercase y separados por guiones.
