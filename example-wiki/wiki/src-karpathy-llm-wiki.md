---
id: src-karpathy-llm-wiki
type: source
title: LLM Wiki (gist de Karpathy)
summary: Propuesta de que un LLM mantenga una wiki markdown enlazada en lugar de hacer RAG sobre documentos crudos en cada pregunta.
tags: [llm, conocimiento, rag]
raw: raw/notas-karpathy-llm-wiki.md
url: https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f
updated: 2026-10-16
---

# LLM Wiki (gist de Karpathy)

Idea: el conocimiento se compila una vez en páginas atómicas y se mantiene al día, en vez de redescubrirse en cada consulta como en [[con-rag]].

## Key takeaways

- Tres capas: fuentes inmutables, wiki mantenida por el LLM y un esquema → [[con-llm-wiki]].
- El índice se lee primero y basta hasta cientos de páginas → [[con-progressive-disclosure]].
- Operaciones de ingest, query y lint → [[gde-ingest-a-source]].

## Pages updated from this source

- [[con-llm-wiki]], [[con-rag]], [[con-progressive-disclosure]], [[gde-ingest-a-source]]
