---
id: gde-way-of-working
type: guide
title: Way of working
summary: How people and LLMs collaborate on this wiki: roles, the loop (capture, ingest, query, file back, lint), cadence, conventions and ready-to-use prompts.
tags: [process, wiki]
sources: []
updated: 2026-10-16
---

# Way of working

The wiki is a **codebase of knowledge**: people curate sources and ask questions, an LLM
writes and maintains the pages, and the app is the IDE to read, navigate and review it.
The technical rules for the LLM live in `AGENTS.md`; this page is the human side.

## Roles

| Who | Does | Does not |
|---|---|---|
| Curator (you) | Chooses sources, asks questions, reviews changes, decides | Edit files in `raw/` once added |
| LLM (maintainer) | Writes and updates pages, links, index and log | Invent facts without a source, edit `raw/` |
| App | Browse, graph, edit, search, lint | — |

## The loop

1. **Capture** — drop the source in `raw/` (PDF, clipped article, meeting notes). Name it
   `YYYY-MM-DD-topic.ext`. Lint shows it as *not ingested* until step 2.
2. **Ingest** — ask the agent to ingest it (prompt below). Review what it proposes before it
   writes. One source at a time gives the best quality.
3. **Query** — ask questions. The agent searches the wiki thoroughly (several phrasings, links,
   sources when needed) and cites pages as `[[id]]`.
4. **File back** — when an answer is worth keeping (comparison, analysis, decision), it
   becomes a `syn-` or `adr-` page, so the knowledge compounds.
5. **Lint** — weekly, open *Lint* in the app and hand the report to the agent (*Copy as prompt*).

## Cadence

- **Each new source**: ingest the same day.
- **Weekly**: lint, check the graph for orphans and isolated clusters, tidy `moc-` pages.
- **Monthly**: merge or split pages that grew too much, and evolve `AGENTS.md` when a
  convention changes.

## Which page type?

| Type | Use it for | Example |
|---|---|---|
| `moc-` | A hub that organises a topic | moc-billing |
| `con-` | One idea, defined and explained | con-idempotency |
| `ent-` | A person, team, product, system or place | ent-payments-api |
| `gde-` | How to do something, step by step | gde-release-a-version |
| `ref-` | Facts to look up: specs, tables, limits | ref-api-rate-limits |
| `adr-` | A decision with context and consequences | adr-use-postgres |
| `syn-` | A comparison or an answer filed back | syn-postgres-vs-dynamo |
| `src-` | Summary of one source in `raw/` | src-2026-10-01-kickoff |

## Writing rules (people and LLM)

- One idea per page, 150–600 words. Title is a noun phrase.
- `summary:` answers *"what will this page tell me?"* in one sentence. It is what search
  and the LLM read first, so it matters more than the body.
- Link the first mention of anything that has a page. End with `## Related`.
- Facts go in `con-`/`ent-`/`ref-` with `sources:`; opinions and choices go in `adr-`/`syn-`.
- Editing by hand is fine: bump `updated:` so the LLM knows.

## Working in the app

| Action | How |
|---|---|
| Open any page | `Ctrl/Cmd+O` (quick switcher) |
| Run a command | `Ctrl/Cmd+P` (command palette) |
| Graph of all pages | `Ctrl/Cmd+G` — click a node to open it |
| Reading ⇄ editing | `Ctrl/Cmd+E` |
| Back / forward | `Ctrl/Cmd+Alt+←/→` |
| Link a page | type `[[` and pick from the list |
| Preview a link | hover it |
| Create a missing page | click a red link |
| Filter search | `tag:billing`, `type:adr` |
| Synonyms and acronyms | add them to `aliases:` so search and links find the page |

The right panel shows backlinks, unlinked mentions, the outline and the **local graph** of
the open page: the fastest way to explore its neighbourhood.

## Prompts

**Ingest**

> Ingest raw/<file> following AGENTS.md. First list the 3–5 key takeaways and the pages you
> will create or update, and wait for my OK. Then write them, rebuild the index and log it.

**Query**

> Answer from the wiki following the Query workflow in AGENTS.md: search with several phrasings,
> read every relevant page, follow links as far as needed, cite pages as `[[id]]` and say what
> the wiki does not cover. Question: <question>. If the answer is reusable, propose a syn- page.

**Lint**

> (paste the report from *Lint → Copy as prompt*)

**Restructure**

> Read wiki/index.md and .wiki/graph.json. Propose moc- pages for clusters without a hub
> and pages that should be merged or split. Do not write until I approve.

## Versioning

Keep the wiki in git and commit after each operation (`ingest: <title>`, `lint: <date>`).
Every LLM change is then reviewable and reversible.

## Related

- [[moc-home]]
