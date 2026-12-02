---
id: con-rag
type: concept
title: RAG (Retrieval-Augmented Generation)
summary: Técnica que recupera fragmentos de documentos en cada consulta y se los pasa al LLM; no acumula conocimiento entre preguntas.
aliases: [Retrieval-Augmented Generation, recuperación aumentada, retrieval]
tags: [llm, busqueda]
sources: [src-karpathy-llm-wiki]
updated: 2026-10-16
---

# RAG (Retrieval-Augmented Generation)

Se trocean los documentos (chunks), se indexan (normalmente con embeddings) y en cada pregunta se recuperan los fragmentos más parecidos.

**Limitación**: el LLM redescubre y reensambla el conocimiento en cada consulta; las contradicciones entre fuentes no se resuelven nunca.

## Related

- [[con-llm-wiki]] — la alternativa que compila el conocimiento una vez.
- [[adr-bm25-before-embeddings]]
