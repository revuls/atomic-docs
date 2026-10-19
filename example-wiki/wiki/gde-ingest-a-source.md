---
id: gde-ingest-a-source
type: guide
title: Cómo ingerir una fuente
summary: Pasos para convertir un documento de raw/ en una página src- y actualizar los conceptos y entidades afectados.
tags: [flujo, ingest]
sources: [src-karpathy-llm-wiki]
updated: 2026-10-16
---

# Cómo ingerir una fuente

## When to use

Cada vez que se añade un fichero a `raw/` (lint lo marca como `not-ingested`).

## Steps

1. Leer la fuente y comentar los puntos clave con la persona.
2. Crear `src-<slug>.md` con `raw:` apuntando al fichero.
3. Actualizar las páginas `con-`/`ent-` afectadas y añadir la fuente a sus `sources:`.
4. Enlazar las páginas nuevas desde un [[moc-llm-wiki|MOC]].
5. `node .wiki/bin/wiki.mjs index` y `log ingest "<título>"`.

## Related

- [[con-llm-wiki]] · [[con-mcp-server]]
