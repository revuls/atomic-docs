@AGENTS.md

# Claude Code in this wiki

This folder is a knowledge wiki, not a software project. `AGENTS.md` (imported above) is the
schema: follow its workflows for every ingest, question and lint.

## Recognise the intent

| The user says… | Do |
|---|---|
| "ingest / add / process / read `raw/<file>`", or drops a file in `raw/` | **Ingest** workflow |
| Any question about the wiki's subject | **Query** workflow, before using general knowledge |
| "lint / check / clean up / tidy the wiki" | **Lint** workflow |
| "save this / file this answer" | Create a `syn-` page (Query step 8) |
| "reorganise / merge / split …" | Propose the change, then log it as `refactor` |

## How to work here

- **Start every ingest, question and lint by reading `wiki/index.md`**, the entry point of the
  wiki. Use the CLI search to widen the net, not to skip the index.
- **Answer from the wiki first** and cite `[[id]]`. If the wiki does not cover something, say
  so before adding general knowledge.
- **Tools**: run the CLI with Bash (`node .wiki/bin/wiki.mjs …`). Read PDFs in `raw/` by page
  ranges and look at images with Read. Use Grep and Glob for exact strings and file names.
- **Plan multi-file work as a todo list** (the ingest file plan, the lint fix list) and tick
  items off as you go.
- **Long or many sources**: you may use subagents to read and summarise sources, or to search
  the wiki in parallel, but write the pages yourself so style and links stay consistent. Write
  one source at a time.
- **Edits**: Edit for changes to existing pages (small, focused diffs); Write only for new pages.
  New pages go in the folder of their type (`wiki/concepts/`, `wiki/entities/`…), never loose
  in `wiki/`. Never touch `raw/`, `wiki/index.md` or `.wiki/graph.json` by hand.
- **Finish every write operation** with `lint`, `index` and `log`, then a short report.
- **Git**: if this folder is a git repository, suggest one commit per operation
  (`ingest: <title>`, `lint: <date>`), and commit only when the user asks. After a pull or merge,
  run `index`.
