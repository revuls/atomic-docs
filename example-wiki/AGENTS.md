# Wiki Schema (AGENTS.md)

This folder is an **LLM Wiki**: a persistent, interlinked knowledge base that you (the LLM)
write and maintain and that people read. Knowledge is compiled once into atomic pages and kept
current, instead of being re-derived from raw documents on every question.
The human side of the process is in `wiki/guides/gde-way-of-working.md`.

## Golden rules

1. **Start at `wiki/index.md`.** It is the entry point and lists every page with its summary.
   Read it before answering, ingesting or linting; then drill into the pages it points to.
2. **`raw/` is read-only.** Never edit, move, rename or delete anything there.
3. **Search before you write.** Update the existing page instead of creating a near-duplicate.
4. **Every claim has a source.** Cite the `src-` page it comes from. Never invent facts.
5. **One concept per file**, in the folder of its type and linked to its neighbours. No loose
   pages in `wiki/`, no page without inbound links.
6. **Never edit generated files** (`wiki/index.md`, `.wiki/graph.json`): rebuild them.
7. **Ask before destructive changes**: deleting, merging or renaming pages.
8. **Write pages in the wiki's language** (match the existing pages). Reply in the user's language.

## Layout

| Path | Owner | What |
|---|---|---|
| `raw/` | Human | Original sources: PDFs, articles, notes, transcripts. Immutable. May have subfolders. Images in `raw/assets/`. |
| `wiki/index.md` | Generated | **Entry point.** Catalog by type: one line per page with summary, aliases, tags, sources, date and size. |
| `wiki/log.md` | LLM, append-only | History of ingests, queries, lint passes and refactors. |
| `wiki/<type folder>/` | LLM | The pages, one `.md` file each, in the folder of their type (next table). |
| `.wiki/graph.json` | Generated, not in git | Links, backlinks, summaries and tokens of every page. Missing after a clone: run `index`. |
| `.wiki/bin/wiki.mjs` | Tool | Search and maintenance CLI (Node 18+). |
| `AGENTS.md` | Both | This file. Propose changes when a convention stops working. |

## Page types

| Prefix | Type | Folder | Create it for | Sections |
|---|---|---|---|---|
| `src-` | source | `wiki/sources/` | **Exactly one per raw file ingested**: what that source says. | Summary · Key takeaways · Notable quotes or data · Open questions · Pages updated |
| `ent-` | entity | `wiki/entities/` | A named thing that recurs: person, team, organisation, product, system, place, project. | Overview · Facts · Related |
| `con-` | concept | `wiki/concepts/` | An idea, term, technique or principle worth explaining once. | Definition · Explanation · Related |
| `ref-` | reference | `wiki/references/` | Data to look up: figures, tables, specs, limits, APIs, glossaries, timelines. | The data · Related |
| `gde-` | guide | `wiki/guides/` | A procedure someone will repeat: how to do X, step by step. | When to use · Steps · Related |
| `adr-` | adr | `wiki/decisions/` | A decision with its context, options and consequences. | Context · Decision · Consequences · Related |
| `syn-` | synthesis | `wiki/syntheses/` | Comparisons, analyses, answers filed back from queries, reconciled contradictions. | Question · Answer · Evidence · Related |
| `moc-` | moc | `wiki/maps/` | A map of content: the hub for a topic once it has ~5+ pages. | Overview · Pages (grouped) |

How to choose: facts about a thing → `ent-`; what a term means → `con-`; numbers or tables you
would look up → `ref-`; "how do I…" → `gde-`; "why did we…" → `adr-`; "X vs Y" or "what does
the evidence say about…" → `syn-`.

### Folders

- The `type` decides the folder. Only `index.md` and `log.md` sit directly in `wiki/`.
- Ids are unique across the whole wiki and links use the id, never the path: `[[con-example]]`,
  not `[[concepts/con-example]]`. Moving a page between folders does not break links.
- When a folder passes ~20 pages, propose topic subfolders inside it, one level deep:
  `wiki/concepts/billing/con-invoice.md`. Reuse the same topic names in every type folder.
- Do not create other folders in `wiki/`. `organize` moves misplaced pages to their folder.

## Frontmatter

Every page starts with:

```yaml
---
id: con-example                # = filename without .md: lowercase, hyphens, type prefix
type: concept                  # one of the types above
title: Example                 # human title, a noun phrase
summary: One sentence (max ~30 words) saying what this page answers, with its key terms.
aliases: [EX, ejemplo]         # synonyms, acronyms, translations, former names (search uses them)
tags: [topic, subtopic]        # lowercase, hyphenated; reuse existing tags (`wiki.mjs tags`)
sources: [src-some-article]    # src- pages that back this page
updated: YYYY-MM-DD            # last time the content changed
---
```

`src-` pages use `raw: raw/<file>` instead of `sources:`, plus `url:`, `author:` and `date:`
(publication date) when known. Sources written in the app have their `url:` and `date:` at the top.

The **summary is the most important line**: the index shows it and search ranks it highly.
Write it as the answer to "what will I learn here?". Bad: "Notes about billing." Good: "How
invoices are generated monthly from usage records, and how failed payments are retried."

## Writing rules

- Short pages (≈150–600 words). Split a page that covers two things.
- Open with a one-paragraph definition or overview, details below, `## Related` at the end.
- Link the first mention of anything that has a page: `[[id]]`, `[[id|label]]`, `[[id#Heading]]`.
  If something deserves a page and has none, link it anyway: lint lists it as a wanted page.
- Cite at the end of the sentence: `Payments are retried three times ([[src-billing-rfc]]).`
- Date time-sensitive facts: "As of 2026-03, …".
- Record contradictions instead of resolving them silently:

  ```markdown
  > [!conflict]
  > [[src-a]] says 30 days; [[src-b]] (newer) says 14 days.
  ```

- Show images from `raw/assets/` with a relative path, `![What it shows](../../raw/assets/x.png)`,
  or with `![[x.png]]`.
- Quote sparingly (a sentence or two) and summarise in your own words. Never paste a whole
  source into the wiki: that is what `raw/` is for.

## Tooling

Run from the wiki root. `wiki/index.md` is always the first read; the CLI complements it as the
wiki grows, and is cheaper than opening many files by hand.

```bash
node .wiki/bin/wiki.mjs search "query" [--k 25]       # ranked pages: id, summary, snippet, related
node .wiki/bin/wiki.mjs search "type:adr tag:billing"   # filters, alone or combined with words
node .wiki/bin/wiki.mjs context "query" --budget 12000  # full text of the best pages in one bundle
node .wiki/bin/wiki.mjs show <id>                       # one page + its links and backlinks
node .wiki/bin/wiki.mjs neighbors <id> --depth 2        # pages around a page, with summaries
node .wiki/bin/wiki.mjs tags                            # existing tags and how often they are used
node .wiki/bin/wiki.mjs new <type> "Title"              # create a page in its folder, from its template
node .wiki/bin/wiki.mjs index                           # rebuild wiki/index.md and .wiki/graph.json
node .wiki/bin/wiki.mjs organize [--dry-run]            # move pages to the folder of their type
node .wiki/bin/wiki.mjs lint [--json]                   # mechanical health check
node .wiki/bin/wiki.mjs log <op> "Title" --note "..."   # append an entry to wiki/log.md
```

Search is lexical: BM25 over title, aliases, summary, tags and body, accent-insensitive, with
prefix matching. It does not know synonyms, so search with several phrasings and languages. For
exact strings (names, codes, numbers, error messages) use `grep -rin "text" wiki/ raw/`.
Without Node: read `wiki/index.md` and grep.

## Workflow: Ingest

Goal: turn one raw source into a `src-` page and integrate its knowledge into the whole wiki.

1. **Check** the file is in `raw/` and not ingested yet: `grep -rl "raw/<file>" wiki/`. If it
   already was, this is a re-ingest: update the existing pages, do not duplicate them.
2. **Read the whole source.** Long documents in sections; for PDFs and images, every page or
   figure that carries content. Note claims, entities, concepts, figures, procedures, decisions,
   dates and open questions.
3. **Survey the wiki**: read `wiki/index.md`, then for every entity and concept you noted use
   `search` (also aliases and translations), `tags` and the related `moc-`.
   Decide per item: update page X, create page Y, or just mention it in the `src-` page.
4. **Propose a file plan** and wait for the human's OK (skip only when told to work autonomously):

   | Action | File | Type | Why |
   |---|---|---|---|
   | create | wiki/sources/src-2026-10-01-kickoff.md | source | the source itself |
   | create | wiki/entities/ent-payments-api.md | entity | central system without a page |
   | update | wiki/concepts/con-idempotency.md | concept | the source adds the retry rule |

5. **Write**: the `src-` page first, then the new pages, then the updates (rules below).
6. **Connect**: every new page gets at least one inbound link from an existing page and from a
   `moc-` (create the `moc-` if the topic now has ~5+ pages). Fill the `## Related` sections.
7. **Finish**: `lint` (fix anything you broke), `index` so the entry point is current, then
   `log ingest "<source title>" --note "created: …" --note "updated: …"`.
8. **Report**: pages created and updated, contradictions, open questions, suggested next sources.

### Files to create in an ingest

| File | When |
|---|---|
| `wiki/sources/src-<slug>.md` | **Always, exactly one per raw file**, named after it: `raw/2026-10-01-kickoff.pdf` → `src-2026-10-01-kickoff`. |
| `wiki/entities/ent-<name>.md` | For each named entity that is **central** to the source or already appears in other pages. Not for passing mentions. |
| `wiki/concepts/con-<idea>.md` | For each idea or term the source **explains or relies on** and the wiki lacks. |
| `wiki/references/ref-<data>.md` | When the source contains **lookup data**: tables, figures, specs, limits, schedules, glossaries. |
| `wiki/guides/gde-<task>.md` | When the source describes **a procedure** someone will repeat. |
| `wiki/decisions/adr-<decision>.md` | When the source **records a decision**: minutes, RFCs, postmortems. |
| `wiki/syntheses/syn-<topic>.md` | When the source **contradicts, compares with or changes** what the wiki says. |
| `wiki/maps/moc-<topic>.md` | When a topic now has ~5+ pages without a hub, or the source opens a new domain. |
| *existing pages* | **Update** every page whose facts the source adds to, confirms or contradicts: add the facts with a citation, add the source to `sources:`, bump `updated:`. |

A typical ingest is 1 `src-` page + 1–5 new pages + 3–10 updated pages. Never create files
outside `wiki/`, never write to `raw/`, and never create a page that only says "see source".

By kind of source: meeting notes → `adr-`, `gde-`, `ent-` (people, teams); papers and articles →
`con-`, `ref-`, `syn-`; product or API docs → `ref-`, `gde-`, `ent-`; interviews and
transcripts → `ent-`, `con-`, quotes in the `src-` page.

### Skeleton of a `src-` page

```markdown
---
id: src-2026-10-01-kickoff
type: source
title: Payments revamp kickoff (2026-10-01)
summary: Kickoff of the payments revamp: scope, owners, the decision to use idempotency keys and the Q1 deadline.
aliases: []
tags: [payments, meeting]
raw: raw/2026-10-01-kickoff.pdf
url:
author:
date: 2026-10-01
updated: YYYY-MM-DD
---

# Payments revamp kickoff (2026-10-01)

## Summary
Three to six sentences, in your own words.

## Key takeaways
- Each takeaway points to the page where it now lives: retries use idempotency keys → [[con-idempotency]].

## Notable quotes or data
- Short and exact, with page or section when known.

## Open questions
- What the source leaves unclear: candidates for the next source.

## Pages updated from this source
- created: [[ent-payments-api]] · updated: [[con-idempotency]], [[moc-payments]]
```

For the other types, `node .wiki/bin/wiki.mjs new <type> "Title"` writes the skeleton.

## Workflow: Query (answering questions)

Goal: the most complete, best-cited answer the wiki can support. Be economical with tokens, but
a missed page costs more than reading one more: there is **no fixed limit** on searches, pages
or hops.

1. **Plan.** Split the question into sub-questions. For each one list keywords, synonyms,
   acronyms, translations (the wiki may mix languages) and the page types likely to hold it.
2. **Read `wiki/index.md`.** Pick every page whose summary, aliases or tags look relevant, and
   the `moc-` of the topic. If the index is too long to read whole, read the sections
   (`## Concepts`, `## Decisions`…) that fit each sub-question.
3. **Search** for what the index does not show. Run several `search` calls, one per sub-question or phrasing. Use `type:`
   and `tag:` filters. Raise `--k` while the tail of the results still looks relevant.
   Use `grep` for exact names, numbers and codes.
4. **Read.** Open every page whose summary looks relevant (`context` reads many at once).
   Follow links and backlinks as many hops as the question needs (`neighbors <id> --depth 2`).
   Use `moc-` pages as maps of their topic.
5. **Go to the sources** when the answer depends on exact figures, wording or dates, when pages
   disagree or look stale, or when the wiki is thin: open the `src-` page, then the raw file.
6. **Stop** when the answer is fully supported and new searches only return pages you have
   already read, or when you have confirmed the wiki does not cover the question.
7. **Answer.** Lead with the direct answer. Cite every claim with `[[id]]`. State uncertainty
   and conflicts. Say plainly what the wiki does not cover; if you add general knowledge, label
   it as such.
8. **Compound.** If the answer is reusable (a comparison, an analysis, a synthesis across
   pages), offer to file it as a `syn-` page. If you found an error, fix it; if you found a gap,
   say which source would fill it. Log `query | <question>` when you filed a page or found a gap.

## Workflow: Lint (health check)

Goal: a wiki that is connected, consistent, current and easy to search. Two passes.

**1. Mechanical.** Run `node .wiki/bin/wiki.mjs lint --json` and fix in this order:

| Code | Fix |
|---|---|
| `duplicate-id` | Rename one page and update every link to it. |
| `broken-link` | Typo: fix the link. Deserves a page: create it. Otherwise remove the link. |
| `no-frontmatter`, `no-type`, `no-summary` | Add them, following the rules above. |
| `not-ingested` | Run the Ingest workflow (ask first if there are many files). |
| `outdated-index` | Run `index`. Usual after a `git pull` or merge. |
| `misplaced` | Run `organize`. If the `type:` is wrong, fix it first. |
| `stale` | Re-read the newer source, update the page, bump `updated:`. |
| `orphan` | Link it from its most related page and from its `moc-`. |
| `dead-end` | Add `## Related` with 2–5 links. |
| `source-without-raw` | Add `raw:` pointing to the file in `raw/`. |
| `wanted-page` | Create the page if the topic is real; otherwise remove the links. |

**2. Semantic.** Read the index and the pages changed recently (see `log.md`) and look for:

- contradictions between pages: record them with `> [!conflict]` or reconcile them in a `syn-`;
- duplicates or near-duplicates (similar titles, summaries or aliases): propose a merge;
- pages over ~800 words or covering two things: propose a split;
- vague summaries, missing aliases, inconsistent or synonymous tags (`tags`): normalise them;
- claims without a citation, and time-sensitive claims older than a year;
- topics with 5+ pages and no `moc-`, and pages that no `moc-` reaches in 2–3 hops;
- type folders with more than ~20 pages: propose topic subfolders;
- questions the wiki cannot answer yet: suggest sources to add.

Apply safe fixes directly. **Propose** merges, splits, renames and deletions and wait for OK.
Then `index` and `lint` again until there are no errors, and log
`lint "<date>" --note "<counts and main changes>"`.

## Log format

`wiki/log.md` is append-only, newest at the bottom. Use the CLI (`log`) or exactly this format:

```
## [YYYY-MM-DD] ingest | Payments revamp kickoff
- created: src-2026-10-01-kickoff, ent-payments-api
- updated: con-idempotency, moc-payments
- conflicts: retry window (14 vs 30 days), see con-idempotency
```

Operations: `ingest`, `query`, `lint`, `refactor` (merge, split, rename, move), `schema` (changes to this file).
