---
id: adr-bm25-before-embeddings
type: adr
title: BM25 + índice antes que embeddings
summary: Decisión de buscar con BM25 sobre título/resumen/tags/cuerpo y un índice generado, sin base vectorial, mientras la wiki tenga menos de ~1.000 páginas.
tags: [busqueda, arquitectura]
sources: [src-karpathy-llm-wiki]
updated: 2026-10-16
---

# BM25 + índice antes que embeddings

## Context

Las wikis son pequeñas (cientos de páginas) y los resúmenes ya están escritos por un LLM.

## Decision

Búsqueda léxica BM25 con pesos por campo (título ×3, resumen ×2, tags ×2, cuerpo ×1) + expansión por prefijo + vecinos del grafo. Sin dependencias ni servicios externos.

## Consequences

- Funciona offline, en el navegador y en la CLI con el mismo código.
- Sinónimos no compartidos no se encuentran: se mitiga con buenos `tags` y `summary`.

## Related

- [[con-rag]] · [[con-progressive-disclosure]]
