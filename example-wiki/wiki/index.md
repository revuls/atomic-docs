# Wiki Index

Entry point of the wiki: every page, grouped by type. New here? Read [[gde-way-of-working]]. Recent changes: [[log]].

> Generated 2026-12-02 · 10 pages · ~3077 tokens total. Do not edit by hand: rebuild it with the app or `node .wiki/bin/wiki.mjs index`.
>
> **LLM: read this file first.** Open every page whose summary or aliases look relevant, then follow their links as far as the question needs. Each line: `[[id]] — summary · aka aliases · tags · sources · updated · size`. A page is at `<folder of its section>/<id>.md` unless its line says otherwise.

## Maps of Content (1) — `wiki/maps/`

- [[moc-llm-wiki]] — Punto de entrada al tema LLM Wiki: conceptos, decisiones, guías y fuentes. · llm, conocimiento · 2026-10-16 · 140 tkn

## Concepts (4) — `wiki/concepts/`

- [[con-atomic-notes]] — Una idea por fichero, con id estable y enlaces explícitos, para que humanos y LLMs carguen solo lo que necesitan. · aka atomic notes, zettelkasten · escritura, conocimiento · 2026-10-16 · 154 tkn
- [[con-llm-wiki]] — Patrón en el que un LLM construye y mantiene una wiki markdown interconectada que acumula conocimiento entre consultas. · aka wiki LLM, knowledge base, base de conocimiento · llm, conocimiento · 1 source · 2026-12-02 · 252 tkn
- [[con-progressive-disclosure]] — Estrategia de lectura por niveles (índice → resumen → página → fuente raw) para que el LLM gaste el mínimo de tokens. · aka progressive disclosure, carga progresiva · llm, tokens, busqueda · 1 source · 2026-12-02 · 216 tkn
- [[con-rag]] — Técnica que recupera fragmentos de documentos en cada consulta y se los pasa al LLM; no acumula conocimiento entre preguntas. · aka Retrieval-Augmented Generation, recuperación aumentada, retrieval · llm, busqueda · 1 source · 2026-10-16 · 201 tkn

## Entities (1) — `wiki/entities/`

- [[ent-obsidian]] — Editor de notas markdown local con enlaces entre notas y vista de grafo; compatible con las wikis de este sistema. · herramienta · 2026-10-16 · 110 tkn

## Guides (2) — `wiki/guides/`

- [[gde-ingest-a-source]] — Pasos para convertir un documento de raw/ en una página src- y actualizar los conceptos y entidades afectados. · flujo, ingest · 1 source · 2026-12-02 · 236 tkn
- [[gde-way-of-working]] — How people and LLMs collaborate on this wiki: roles, the loop (capture, ingest, query, file back, lint), cadence, conventions and ready-to-use prompts. · process, wiki · 2026-12-02 · 1307 tkn

## Decisions (1) — `wiki/decisions/`

- [[adr-bm25-before-embeddings]] — Decisión de buscar con BM25 sobre título/resumen/tags/cuerpo y un índice generado, sin base vectorial, mientras la wiki tenga menos de ~1.000 páginas. · busqueda, arquitectura · 1 source · 2026-10-16 · 224 tkn

## Sources (1) — `wiki/sources/`

- [[src-karpathy-llm-wiki]] — Propuesta de que un LLM mantenga una wiki markdown enlazada en lugar de hacer RAG sobre documentos crudos en cada pregunta. · llm, conocimiento, rag · 2026-10-16 · 237 tkn
