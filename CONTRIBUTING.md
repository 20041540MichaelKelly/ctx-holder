# Contributing to ctx-holder

Thanks for helping. ctx-holder has one rule above the others: **no runtime dependencies and no AI in the context pipeline.** Everything in `src/` uses only Node's standard library, so it installs instantly and runs anywhere Node 22.5+ does.

## Set up

```bash
git clone https://github.com/20041540MichaelKelly/ctx-holder.git
cd ctx-holder
npm test
```

To try your changes inside Claude Code, load the plugin straight from your clone: `claude --plugin-dir .`

New here, or a coding agent? [`AGENTS.md`](AGENTS.md) has the commands and rules, and [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) explains how it fits together and why.

## Making a change

- Keep pull requests focused, with a test in `test/` for any behaviour change.
- If a change could affect retrieval or packing, rerun the benchmark (see the README) and put the before and after numbers in the PR. Changes that improve one repo but hurt the pooled results need a good reason.
- Don't hand-edit numbers in `docs/PAPER.md` or the README. They come from `bench/results/`; regenerate them.
- Run `claude plugin validate .` if you touch anything under `.claude-plugin/` or `hooks/hooks.json`.

## Good first contributions

- **A new language** in `src/frugal/parse.mjs` (Rust, Java, Ruby): definition patterns, body detection and imports, with a test.
- **An end-to-end evaluation:** run Claude Code with and without `context_for` on real issues and compare success and cost.
- **Benchmark repos:** add a larger repository to `bench/run.mjs` and report results.

## Reporting bugs

Open an issue with your OS, `node --version`, `claude --version`, the output of `node src/cli.mjs doctor`, and the steps to reproduce.
