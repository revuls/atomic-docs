# Notas: LLM Wiki (Karpathy)

Fuente: https://gist.github.com/karpathy/442a6bf555914893e9891c11519de94f

Notas propias (paráfrasis, no copia literal):
- En vez de RAG en cada consulta, el LLM compila el conocimiento en una wiki de markdown persistente.
- Tres capas: fuentes raw inmutables, la wiki (propiedad del LLM) y un esquema (CLAUDE.md / AGENTS.md).
- Operaciones: ingest, query, lint.
- index.md orientado a contenido (una línea por página); log.md cronológico y append-only.
- Las buenas respuestas se archivan de vuelta en la wiki para que el conocimiento se acumule.
- Escala moderada (~100 fuentes, cientos de páginas) funciona sin embeddings, solo con el índice.
