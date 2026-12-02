---
id: con-llm-wiki
type: concept
title: LLM Wiki
summary: Patrón en el que un LLM construye y mantiene una wiki markdown interconectada que acumula conocimiento entre consultas.
aliases: [wiki LLM, knowledge base, base de conocimiento]
tags: [llm, conocimiento]
sources: [src-karpathy-llm-wiki]
updated: 2026-12-02
---

# LLM Wiki

Una base de conocimiento de [[con-atomic-notes|notas atómicas]] que **escribe y mantiene un LLM** y leen las personas. A diferencia de [[con-rag]], la síntesis ocurre al ingerir la fuente, no en cada pregunta.

## Capas

1. **Raw**: fuentes inmutables (artículos, PDFs, transcripciones).
2. **Wiki**: páginas atómicas enlazadas con `[[id]]`, en una carpeta por tipo. Se entra por [[index]].
3. **Esquema**: `AGENTS.md`, que define convenciones y flujos.

## Por qué es eficiente

El LLM lee `index.md` (una línea por página) y abre solo lo necesario: [[con-progressive-disclosure]].

## Related

- [[gde-ingest-a-source]] · [[ent-obsidian]] · [[adr-bm25-before-embeddings]]
