# Session records

`2026-12-10-purge-cc-port.md` is a condensed record of the port and release work:
decisions, root causes, commits, and verification results.

Raw Claude Code transcripts are deliberately not committed. A long session can be
tens of megabytes, and a transcript carries local paths, raw tool output, and
whatever those tools happened to print. This repository is public.

To keep the raw transcript of a session started in this repository, run:

```
scripts/export-sessions.sh
```

It copies `~/.claude/projects/<project>/ *.jsonl` into `sessions/raw/`, which is
gitignored. Review the files before sharing them anywhere.
