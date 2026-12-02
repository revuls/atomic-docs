---
id: gde-ingest-a-source
type: guide
title: Cómo ingerir una fuente
summary: Pasos para convertir un documento de raw/ en una página src- y actualizar los conceptos y entidades afectados.
tags: [flujo, ingest]
sources: [src-karpathy-llm-wiki]
updated: 2026-12-02
---

# Cómo ingerir una fuente

## When to use

Cada vez que se añade un fichero a `raw/` (lint lo marca como `not-ingested`).

## Steps

1. Leer [[index]] para saber qué cubre ya la wiki.
2. Leer la fuente y comentar los puntos clave con la persona.
3. Crear `wiki/sources/src-<slug>.md` con `raw:` apuntando al fichero.
4. Crear las páginas nuevas en la carpeta de su tipo (`wiki/concepts/`, `wiki/entities/`…) y actualizar las páginas `con-`/`ent-` afectadas y añadir la fuente a sus `sources:`.
5. Enlazar las páginas nuevas desde un [[moc-llm-wiki|MOC]].
6. `node .wiki/bin/wiki.mjs index` y `log ingest "<título>"`.

## Related

- [[con-llm-wiki]] · [[con-mcp-server]]
