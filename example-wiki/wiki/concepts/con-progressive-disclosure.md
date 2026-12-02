---
id: con-progressive-disclosure
type: concept
title: Revelación progresiva de contexto
summary: Estrategia de lectura por niveles (índice → resumen → página → fuente raw) para que el LLM gaste el mínimo de tokens.
aliases: [progressive disclosure, carga progresiva]
tags: [llm, tokens, busqueda]
sources: [src-karpathy-llm-wiki]
updated: 2026-12-02
---

# Revelación progresiva de contexto

| Nivel | Qué lee el LLM | Coste aproximado |
|---|---|---|
| 1 | `wiki/index.md` (y `wiki.mjs search` si la wiki es grande) | 200–2.000 tokens |
| 2 | 1–3 páginas completas | 300–1.500 tokens |
| 3 | Vecinos vía `[[links]]` / backlinks | según necesidad |
| 4 | Fuente en `raw/` | solo si falta detalle |

El campo `summary` del frontmatter es lo que hace funcionar el nivel 1.

## Related

- [[con-atomic-notes]] · [[con-llm-wiki]] · [[adr-bm25-before-embeddings]]
