# Frugal Context: Classical Retrieval and Compression for Token-Efficient Coding Agents

Michael Kelly · December 2026 (revised 7 December 2026: read guard, cost model, faster index, model cascade, several repositories) · Implementation: this repository (`src/frugal/`, `src/readguard.mjs`, `bench/`)

## Abstract

Coding agents spend most of their input tokens on code they do not need, and much of their budget on a bigger model than the step requires. Leading compressors cut this waste with smaller language models, spending model compute to save model compute. We show how far the problem goes with no model at all. Frugal Context combines identifier-aware BM25F, retrieval of similar past commits, import-graph PageRank, query-conditioned skeletons packed by a ratio-greedy knapsack, gzip-based line pruning and a cross-turn content ledger. On 900 real commits from six open-source repositories in four languages, with strict temporal splits and leave-one-repository-out tuning, it included every changed file in a median of 2,132 tokens, against 9,729 for SWE-bench-style whole-file BM25. At a 4,000-token budget it covered 59.9% of the identifiers a commit edited, against 34.4%, and it matched whole-file BM25's coverage at 16,000 tokens using 8,000. Co-change mining, a classic signal, added nothing. Because a retrieval tool only helps when the agent calls it, we also add a read guard that needs no cooperation from the agent: a Claude Code hook that replaces the first full read of a large file with a query-conditioned skeleton and an unchanged re-read with a one-line note. Opening every file those 900 commits changed, it cut the affected reads to 51% of their tokens including follow-up reads of hidden code, and all file reads to 68%, at the price of 0.8 extra tool calls per affected file. Since most of an agent's bill is cached context re-read each turn, we give a cost model that shows when that trade pays, and the guard applies it to each read. Instead of always filling a fixed budget, a stopping rule from ranked-list truncation ends the packing when the next piece of code is worth too little per token; held out, it kept the fixed budget's coverage with 9% fewer tokens, while pseudo-relevance feedback lowered ranking quality and was dropped. Removing code names from the queries, a lower bound on bug-report wording, cut Recall@5 from 85% to 70%, so the headline figures describe well-described tasks. Agents also work across repositories, so the index follows every repository the session touches, as recorded in Claude Code's own transcripts, with a federated-search gate that admits another repository to a query only when its best matches beat the current one's. With one other repository indexed, this cost 1.3 points of Recall@5 on tasks in the current repository and found tasks in the other one at 74% Recall@5, where single-repository search finds none. Token cuts alone cannot make an Opus run as cheap as a smaller model's, so we add a model cascade judged by the project's own tests. On provider-billed Claude Code runs released by Weinberger and Hozez, a Haiku-then-Sonnet-then-Opus cascade solved all 31 tasks that Opus solved, for 41% of Opus's bill. The implementation is about 3,300 lines of dependency-free JavaScript, 1,450 of them the retrieval core, shipped as a Claude Code plugin.

## 1 Introduction

Most of what a coding agent pays for is input it did not need. Every turn re-sends instructions, file contents and history, and the model bills each input token whether it helped or not. Longer inputs also cost accuracy, not just money: models use information at the start and end of a long prompt better than the middle ([Liu et al., 2024](https://arxiv.org/abs/2307.03172)), and Chroma measured reliability falling as input length grows across 18 models, even on simple tasks ([Hong et al., 2025](https://research.trychroma.com/context-rot)).

The leading answers to this problem are themselves neural. LLMLingua drops tokens using a small language model's perplexity ([Jiang et al., 2023](https://arxiv.org/abs/2310.05736)), Selective Context uses a language model's self-information ([Li et al., 2023](https://arxiv.org/abs/2310.06201)), and RAPTOR builds its summary tree with embeddings and LLM-written summaries ([Sarthi et al., 2024](https://arxiv.org/abs/2401.18059)). Each spends model compute to save model compute.

This paper asks how far the problem can be pushed with no model at all. Our thesis is that a coding agent's context can be chosen and compressed with methods that predate large language models: probabilistic retrieval, mining of version history, graph ranking, program structure, lossless compression and budgeted selection. These run in milliseconds on a laptop, are deterministic and explainable, and cost no tokens to run.

Contributions:

1. **Frugal Context**, a pipeline that selects and packs repository context under a hard token budget using only classical methods. It extends prior work in four places: identifier-aware BM25F over code fields, fusion of text retrieval with history signals mined from git and import-graph propagation, query-conditioned skeleton elision that shrinks files rather than dropping them, and gzip-based information scoring as a model-free stand-in for self-information.
2. **A context ledger** that removes repeated tokens across turns by content hash, so unchanged files and function bodies are referenced, not re-sent.
3. **A token-budget benchmark** mined from public git history with a strict temporal split. It measures how many of the files a real commit changed are present in context at a given budget, with no LLM in the loop.
4. **An open implementation** inside ctx-holder, a zero-dependency MCP server for the Claude Code CLI, with ablations for each component.
5. **A read guard** (added in this revision) that applies skeletons and deduplication to the agent's own file reads through a hook, so savings no longer depend on the agent choosing to call a retrieval tool.
6. **A billed-cost model** for context reduction under prompt caching, with the break-even context size at which an extra tool call cancels the tokens saved.
7. **A test-judged model cascade and a transcript cost analyser** (Section 7), evaluated on released provider-billed runs.

## 2 Related work

Prior work splits into five strands, and Frugal Context borrows its mechanism from each while replacing the neural parts.

**Memory architectures for agents.** MemGPT treats the context window like main memory and external storage like disk, paging information between tiers ([Packer et al., 2023](https://arxiv.org/abs/2310.08560)). Generative Agents ranks memories by an equally weighted sum of recency, importance and relevance, each min-max scaled to [0, 1]. Recency decays by a factor of 0.995 per sandbox game hour since a memory was last retrieved, importance is a 1 to 10 score from the language model, and relevance is the cosine similarity of embedding vectors ([Park et al., 2023](https://arxiv.org/pdf/2304.03442)). RAPTOR recursively clusters chunks by their embeddings and summarises each cluster with a language model, building a tree so retrieval can pick the level of detail ([Sarthi et al., 2024](https://arxiv.org/abs/2401.18059)). Our earlier ctx-holder release adopted all three ideas, but still relied on the model to write summaries.

**Prompt compression.** Selective Context prunes lexical units with low self-information under a base causal language model ([Li et al., 2023](https://arxiv.org/abs/2310.06201)). LLMLingua adds a budget controller and token-level iterative compression, reporting up to 20x compression with little performance loss ([Jiang et al., 2023](https://arxiv.org/abs/2310.05736)). For code, LongCodeZip is training-free and model-agnostic, but it still ranks code by conditional perplexity under a code language model; it reports up to 5.6x compression without degrading task performance ([Shi et al., 2025](https://arxiv.org/abs/2510.00446)). All three need a language model at compression time.

**Repository-level retrieval for agents.** SWE-bench's baseline retrieves files with BM25; at a 27,000-token limit, BM25 retrieved a superset of the gold files in only about 40% of instances ([Jimenez et al., 2024](https://arxiv.org/pdf/2310.06770)). Agentless localises hierarchically from files to classes or functions to edit locations, mixing LLM-based and classic IR-based localisation ([Xia et al., 2024](https://arxiv.org/html/2407.01489v2)). Aider's repo map uses tree-sitter to extract definitions and references, ranks files with a graph ranking algorithm ([Aider, 2023](https://aider.chat/2023/10/22/repomap.html)), implemented as PageRank personalised toward the files in the chat, under a token budget ([DeepWiki](https://deepwiki.com/Aider-AI/aider/4.1-repository-mapping)). Recent agents return code skeletons instead of bodies to save context ([SWE-Adept, 2026](https://arxiv.org/html/2603.01327v1)).

**Mining software history.** ROSE mined association rules from version histories: after one change it predicted 26% of further files, and its top three suggestions held a correct location 64% of the time ([Zimmermann et al., 2004](https://www.st.cs.uni-saarland.de/papers/icse2004/?lang=en)). In IR-based bug localisation, BugLocator combined a revised vector space model with similar past fixes ([Zhou et al., 2012](https://works.bepress.com/david_lo/73)), and priors estimated from version histories raised mean average precision by as much as 30% ([Sisman and Kak, 2012](https://bvbvf1.bib-bvb.de/vufind/PrimoRecord/cdi_ieee_primary_6224299)). Splitting identifiers such as `userId` into words is standard preprocessing for code search ([Enslen et al., 2009](https://dblp.org/rec/conf/msr/EnslenHPV09)). Its benefit is not universal: in one feature-location study, better splitting helped an IR-only technique in some cases but not a technique that also used dynamic analysis ([Dit et al., 2011](https://www.cs.wm.edu/~denys/pubs/ICPC2011-IdentifierSplitting.pdf)).

**Model-free scoring and selection.** BM25F extends BM25 to weighted fields such as titles and body text ([Robertson and Zaragoza, 2009](https://staff.city.ac.uk/~sbrp622/papers/foundations_bm25_review.pdf)). Gzip distance with nearest neighbours was reported to match non-pretrained neural classifiers on six of seven in-distribution datasets, with no training ([Jiang et al., 2022](https://arxiv.org/abs/2212.09410v1)). Those results were later found to rely on optimistic tie-breaking; corrected numbers show some loss when training data is plentiful, and simple bag-of-words matching does as well or better ([Opitz, 2023](https://arxiv.org/abs/2307.15002v2)). We use a compressor only to score lines within a file, not to classify, but the caveat stands. Maximal Marginal Relevance trades query relevance against redundancy when choosing passages ([Carbonell and Goldstein, 1998](https://people.eng.unimelb.edu.au/ammoffat/sigir98/abstracts/carbonell.html)). On the cost side, Anthropic bills cache reads at 0.1x the base input price on most models, so a stable prefix is cheap to repeat ([Anthropic pricing](https://docs.anthropic.com/en/docs/about-claude/pricing)); Section 6 uses this to price context reduction.

**Context management inside agent loops.** Retrieval decides what enters context; a second line of work trims what tool calls return. In SWE-agent on SWE-bench Verified, simply masking older observations halved cost relative to a raw agent while matching, and sometimes slightly exceeding, the solve rate of LLM summarisation ([Lindenbauer et al., 2025](https://arxiv.org/abs/2508.21433v1)). SWE-Pruner performs task-aware, line-level pruning with a separate code classifier attached to the agent ([Wang et al., 2026b](https://arxiv.org/abs/2607.18213)), reporting 23–54% token reduction on agent tasks with minimal impact on performance ([Wang et al., 2026](https://arxiv.org/pdf/2601.16746)). Squeez fine-tunes a 2B model to return the smallest verbatim evidence block from one tool output, reaching 0.86 recall while removing 92% of input tokens ([Kovács, 2026](https://arxiv.org/html/2604.04979)). In the tool ecosystem, Claude Context indexes a repository into a vector database for hybrid BM25 and dense search, and its authors report 39.4% lower token consumption in their own benchmarks ([Zhang, 2026](https://milvus.io/pt/blog/claude-context-reduce-claude-code-token-usage.md)); Serena instead extracts code at the symbol level through language servers ([Serena](https://github.com/dsyme/serena)).

**Tokens are not dollars.** The sharpest result in this area is negative. In 2,908 paired, provider-billed Claude Code runs, the most aggressive tool-output reducer cut tool-output tokens by 38.4% yet raised billed cost by 6.8% ([Weinberger and Hozez, 2026](https://arxiv.org/pdf/2607.12161)). Cache creation and reads made up about 80% of billed cost and tool outputs only about 3.3%, and the reducer's first edit came about 0.94 turns later, with downstream costs roughly four times the retrieval savings. Compression also stripped the byte-exact text that search-and-replace edits need. Any context reducer for a cached agent must therefore count extra turns, not just tokens, and must keep edit anchors verbatim.

**The gap.** History and text have been fused for bug localisation, and graphs and budgets for repo maps. We found no work that combines history, text, graph and structure-aware compression into one budgeted packer for LLM context and reports results as recall at a token budget. Tools such as DiffContext pair graph retrieval and BM25 under a budget and grade themselves on git history ([DiffContext](https://mcpservers.org/servers/trakshan-mishra/diffcontext)), the closest prior system we found. The pruning systems above all use a trained model at pruning time; we found none that applies a model-free, query-conditioned skeleton to the agent's own file reads, or that states when such savings survive prompt caching. Section 5 tests whether the combination pays off, and Section 6 prices it.

## 3 Method

Frugal Context answers one question: given a repository snapshot, a task description q and a token budget B, which rendered views of which files should the model see? It answers in two stages, ranking then packing, and uses no learned model at any step.

```mermaid
flowchart TB
  T[Task text] --> R
  S[Repository snapshot] --> R
  H["Git history (earlier commits only)"] --> R
  subgraph R[1 Rank files]
    B1[Identifier-aware BM25F] --> F[Two-stage fusion]
    B2[Similar past commits] --> F
    B3[Modification prior] --> F
    B4[Import-graph PageRank] --> F
  end
  R --> P
  subgraph P[2 Pack into the token budget B]
    K1[Skeletons] --> KS[Ratio-greedy knapsack]
    K2[Query-matched bodies] --> KS
    K3[Gzip line pruning] --> KS
  end
  P --> L[Context ledger] --> O[Context of at most B tokens]
```

*Co-change mining was tested and given weight 0 (Section 5.2).*

### 3.1 Code-aware terms

Every identifier is split at camelCase, underscores and digit boundaries, so `refreshSessionToken` yields `refresh`, `session`, `token`. Its joined form `refreshsessiontoken` is kept too, so exact names still match strongly. Parts are lower-cased and lightly stemmed (plural and -ing/-ed suffixes). English function words and shared keywords of JavaScript, TypeScript, Python and Go are dropped.

### 3.2 Identifier-aware BM25F

Each file is a document with three fields: its path, the names of its definitions, and its full text. Scores follow BM25F with field weights w and length normalisation b: path (w = 2.0, b = 0.3), definitions (1.5, 0.5), text (1.0, 0.75), and k1 = 1.2. These values were fixed before any evaluation and were not tuned.

$$\tilde{tf}_t(d)=\sum_{f}\frac{w_f\,tf_{t,f}(d)}{1-b_f+b_f\,\frac{|d_f|}{\overline{|d_f|}}}\qquad \mathrm{score}(d,q)=\sum_{t\in q}\mathrm{idf}(t)\,\frac{\tilde{tf}_t(d)}{k_1+\tilde{tf}_t(d)}$$

### 3.3 History signals

Three signals come from `git log`, using only commits made before the task.

- **Similar past commits.** Past commit messages are indexed with BM25. The 20 most similar give their score to the files they touched, split evenly across those files. Commits touching more than 20 files are not indexed. This is BugLocator's "similar bugs" idea with messages in place of bug reports.
- **Co-change.** For files a and b, confidence(a to b) is the number of commits that changed both, divided by the commits that changed a. Rules need support of at least 2, and commits touching more than 20 files are ignored, because large commits such as reformatting tie unrelated files together. Scores spread from the top 10 first-stage files.
- **Modification prior.** Each file accumulates a weight of 1 per commit that touches it, decayed by 0.995 per later commit. In the live tool, files with uncommitted changes get the maximum prior, since they are being worked on now; the benchmark has no uncommitted files.

All three switch off until a repository has 20 commits, because a near-empty history produces noise rather than signal.

### 3.4 Import graph

Imports are resolved by path rules rather than a parser: relative specifiers for JavaScript and TypeScript, dotted and relative modules for Python, and module-prefixed packages for Go (read from `go.mod`). Files in one Go package of up to 60 files are also linked weakly, because they share a namespace. Personalised PageRank runs on this undirected graph from the top 10 first-stage files, with restart probability 0.25 for 25 iterations.

### 3.5 Fusion

Each signal is divided by its maximum for the query, then combined in two stages, because co-change and PageRank need seeds.

$$s_1(d)=\mathrm{BM25F}(d)+w_h\,\mathrm{hist}(d)\qquad s(d)=s_1(d)+w_c\,\mathrm{co}(d)+w_g\,\mathrm{ppr}(d)+w_p\,\mathrm{prior}(d)$$

The four weights are chosen by grid search to maximise recall@5. In evaluation, every repository uses weights tuned on the other five only. The shipped default, tuned on all six, is w_h = 0.5, w_c = 0, w_g = 0.5, w_p = 0.4.

### 3.6 Skeletons and query-conditioned elision

A file is split into a skeleton and elidable chunks. The skeleton keeps every line outside function bodies (imports, signatures, class headers, top-level statements and comments), plus the first line of a body when that line is a docstring or comment. Each leaf definition's body becomes a chunk, shown in the skeleton as `⋯ n lines`. Bodies shorter than two lines stay in the skeleton. A run of more than 12 top-level lines (module code, large literals) also becomes a chunk after its first 3 lines.

Whole-file packing forces an all-or-nothing choice per file. Instead, skeletons and bodies are separate items in a knapsack. A file's skeleton is worth a share α of its relevance, and its bodies share the rest in proportion to how well each matches the query.

$$p_d=\left(\frac{s(d)}{\max_{d'}s(d')}\right)^{\gamma}\qquad v(\mathrm{skel}_d)=\alpha\,p_d\qquad v(\mathrm{body}_{d,j})=(1-\alpha)\,p_d\,\frac{m_j+\phi\,\bar m}{\sum_k (m_k+\phi\,\bar m)}$$

Here m_j is the body's BM25-style match to the query (idf times saturated term frequency), with γ = 2, α = 0.35 and floor φ = 0.1. A body can only be bought together with or after its file's skeleton. The packer repeatedly takes the affordable item with the best value per token, over the top 30 files. It packs to 98% of B, renders, and trims the last bodies if the real text still exceeds B.

### 3.7 Compression-based line pruning

Selective Context drops text with low self-information under a language model. We replace the model with a compressor. A line's information is the number of bytes it adds to a deflate stream that already holds the preceding 1,024 characters.

$$I(\ell\mid W)=\left|\mathrm{deflate}(W\,\Vert\,\ell)\right|-\left|\mathrm{deflate}(W)\right|$$

Inside expanded bodies, blank lines are dropped, and so are lines adding fewer than 5 bytes. Lines that start a definition or an export, or that return, raise or throw, are always kept, as are closing brackets and comment fences, which carry structure for about one token each. Costs are computed after pruning, so the freed tokens are spent on more context.

### 3.8 Context ledger

Within a session, every file block and every expanded body returned is recorded by path and content hash. If a later call would return an identical file block, it sends a one-line reference to the earlier call instead. Otherwise it sends the skeleton, and replaces each body already sent with a one-line reference. This targets stateless pipelines that rebuild context on every call. In an interactive session, the earlier text is often still in the conversation prefix, where prompt caching already makes it cheap.

### 3.9 Read guard

`context_for` saves nothing unless the agent calls it. The read guard applies the same ideas to the agent's own `Read` calls, through Claude Code's `PostToolUse` hook, which can replace a built-in tool's result via `updatedToolOutput` ([Claude Code changelog, May 2026](https://scripps-ai-enablement.github.io/sci-ai-enabler/guide/advanced/hooks.html)). It acts only on full reads of text files; a read with an offset or limit is the agent asking for specific lines and is never touched. Per session it keeps, for each path, the content hash last seen and what was sent.

1. **First full read of a large source file** (at least 3,000 estimated tokens since version 0.15, about 12 KB; 6,000 before that and in Section 5.7's table): the skeleton of Section 3.6, every shown line verbatim. Claude Code accepts a replacement only in the tool's own output shape, and for `Read` that is the file's text, which it numbers 1, 2, 3, … itself; shown lines therefore cannot keep their real numbers. Each hidden body becomes one line giving its name, its real line range and the exact `offset` and `limit` that show it, so the real position of every shown line can be recovered. An earlier version returned plain text with real line numbers; an end-to-end test (Section 4) found that Claude Code silently discards a replacement of the wrong shape and sends the original file. Bodies are opened best match first against the user's latest prompt, using BM25-style scores with idf over the file's own bodies, until the view reaches half the file's tokens. If the view would still exceed 70% of the file, the file passes through.
2. **Re-read of an unchanged file**, after a full read in the same session: a one-line note that the earlier result is still current. Claude Code returned a similar stub itself until v2.1.317 removed it ([wmedia, 2026](https://wmedia.es/en/tips/claude-code-rereading-same-file-tokens)).
3. **Everything else passes through.** In particular, a second full read after a skeleton or a note returns the whole file, so the agent can never be stuck behind the guard, and a file the agent has already seen comes back in full after it changes.

Compaction and `/clear` remove earlier reads from the conversation, so the `SessionStart` hook, which fires with source `compact` or `clear` after them, resets the per-session state. The guard never prunes lines inside what it shows (Section 3.7 applies to `context_for` only), because edits are anchored on exact text.

### 3.10 Several repositories

A session rarely stays in one repository: the agent reads a client library, edits a service next door, or is given extra folders with `--add-dir`. Claude Code records all of this in its transcripts: every tool call's paths, each step's working directory, and the session's additional working directories. ctx-holder reads those records (incrementally, from where it last stopped), maps each path to its git root, and searches up to six other repositories used in the last 14 days, plus any listed in `permissions.additionalDirectories` or `CTX_HOLDER_REPOS`. No hook runs per tool call and nothing is sent to the model. The tool's home directory, Claude Code's own folder and worktrees of the current repository are excluded, as are repositories with more than 30,000 source files.

Searching several repositories is federated search, which splits into choosing which collections to search (resource selection) and merging their results. For merging, statistics computed over all collections together work better than normalizing each collection's scores separately ([Larkey, Connell and Callan, 2000](https://maroo.cs.umass.edu/pub/web/getpdf.php?id=215)), so all repositories share one BM25F index and one set of term weights, while each keeps its own git history (scaled by 0.5 outside the current repository) and its own import graph. Files from other repositories carry a path prefix such as `../api/`.

For selection, CORI ranks collections as if each were one big document ([Callan, Lu and Croft, 1995](https://ir.webis.de/anthology/1995.sigirconf_conference-95.4)), and ReDDE estimates how many relevant documents each holds from a centralized sample index ([Si and Callan, 2003](https://ir.webis.de/anthology/2003.sigirconf_conference-2003.41)). Here every document is in the shared index, so we use a document-centric score in the spirit of the second family ([Balog, 2013](https://trec.nist.gov/pubs/trec22/papers/uis-federated.pdf)): the mean BM25F score of a repository's three best files. The current repository always takes part; another repository joins a query only if its score exceeds τ times the current one's. We fixed k = 3 and τ = 1 before measuring.

### 3.11 Knowing when to stop

A fixed budget spends the same tokens on a one-line fix as on a change that touches five files. Deciding how much of a ranked list to show is the ranked-list truncation problem. Arampatzis, Kamps and Robertson fit the score distributions of relevant and non-relevant results and cut where the expected value of a measure peaks, using nothing but the scores ([Arampatzis, Kamps and Robertson, 2009](https://dare.uva.nl/id/a874f6a0-2d62-40de-b24f-6f0608f39fbe)); Choppy learns the cut with a transformer over the scores ([Bahri et al., 2020](https://arxiv.org/abs/2004.13012)). Both weigh the usefulness of more results against the cost of reading them.

Our packer already orders its choices by that trade. Each step it takes the skeleton or body with the most relevance per token, where relevance is the file's score relative to the top file, raised to the power γ = 2, and split between skeleton and bodies (Section 3.6). So we add one rule: stop when even the best remaining piece is worth less than λ per token, with the budget kept as a ceiling. A task whose ranking falls off quickly gets a short answer; one with many strong files gets more. Because relevance is relative to the top file, λ has the same meaning in every repository. The rule needs no model and no training beyond choosing λ and the ceiling, which we do leave-one-repository-out (Section 5.9).

We also tried two ideas from the same literature. Query performance predictors such as normalized query commitment, the spread of the top retrieval scores relative to their mean, estimate how well a query will do without relevance judgments ([Shtok et al., 2012](https://doi.org/10.1145/2180868.2180873)); a good predictor could give hard queries more tokens. And pseudo-relevance feedback assumes the top results are relevant and adds their characteristic terms to the query, as in relevance models and their RM3 form ([Lavrenko and Croft, 2001](https://doi.org/10.1145/383952.383972)), which has been used on code search before ([Zhang et al., 2021](https://aclanthology.org/2021.nlp4prog-1.10)). Ours takes the ten best files of the fused ranking, scores the identifiers in their paths and definition names by rank weight, frequency and idf, adds the ten best to the query with half its weight, and ranks again; those counts and weights are Anserini's RM3 defaults ([Pyserini](https://deepwiki.com/castorini/pyserini/3.1-sparse-retrieval-(bm25))). Unlike RM3 it draws terms from code structure rather than document language models.

## 4 Implementation in ctx-holder

Frugal Context and the read guard ship as 1,317 lines of plain JavaScript inside ctx-holder, with no npm dependencies. They run on Node 22.5 or later and use only the standard library: `zlib` for deflate, `v8` to serialise the index, `node:sqlite` for session state and `child_process` for git.

| Module | Lines | Role |
| --- | --- | --- |
| `src/frugal/tokenize.mjs` | 103 | Identifier splitting (memoised), light stemmer, stop list, token estimate |
| `src/frugal/parse.mjs` | 179 | Definitions, signatures, bodies; imports for JS/TS, Python and Go |
| `src/frugal/bm25.mjs` | 85 | BM25 and BM25F with postings lists |
| `src/frugal/history.mjs` | 118 | `git log` reader, similar commits, co-change, decayed prior |
| `src/frugal/graph.mjs` | 119 | Import resolution and personalised PageRank over compressed sparse rows |
| `src/frugal/pack.mjs` | 227 | Skeletons, chunks, gzip pruning, knapsack packer |
| `src/frugal/pipeline.mjs` | 133 | Index, fusion and ranking |
| `src/frugal/index.mjs` | 206 | Live working-tree index, disk cache, incremental history, context ledger |
| `src/readguard.mjs` | 112 | Read guard (Section 3.9) |
| `hooks/read-guard.mjs` | 35 | The `PostToolUse` hook that calls it |

The parser uses regular expressions with brace matching for JavaScript, TypeScript and Go, and indentation for Python. It is not a full parser. One fix mattered in practice: the brace that opens a body is taken to be the one that ends the signature line. Otherwise TypeScript generics such as `<E extends Env = {}>` close a class after three lines. A second fix in this revision: a one-line definition such as `struct S { a: u8 }` now keeps its own braces instead of borrowing the next definition's. Java, Kotlin, C#, Rust, Swift, PHP, Scala and C/C++ get definitions and bodies from the same brace matcher, but no import resolution, and none of them is benchmarked.

The MCP server gains one tool, `context_for(task, token_budget, dedupe)`. Without `token_budget` it uses the stopping rule of Section 3.11 under an 8,000-token ceiling; with one it fills that budget as before. Each file's terms and imports are cached by path, modification time and size, and the cache is saved to disk, so a new session reloads it instead of re-parsing. Parse trees and text are reloaded only for the few files that get packed. History is read incrementally from the last cached `HEAD` when that commit is still an ancestor. The index is built in the background when the server starts, so the first call does not wait for it.

**End-to-end test.** Unit tests call the hooks directly, which cannot show what Claude Code does with their output. The repository therefore includes an end-to-end test (`test/e2e/`) that runs the real Claude Code CLI (2.1.337) with the plugin loaded, against a local stand-in for the Anthropic API. The stand-in plays a fixed script of tool calls and records every request, so the test checks what actually reached the model. It found two faults that the unit tests had missed. The read guard's replacement was being discarded for having the wrong shape, as described in Section 3.9, while its savings message still claimed the saving. And the session-start hook sometimes failed with "database is locked" when it and the MCP server opened the store at the same moment. Both are fixed, and the test now checks that the outline reaches the model, that an `Edit` anchored on an outline line succeeds, that an unchanged re-read becomes a note, that `context_for` answers through the plugin's server, and that no hook reports an error.

Speed was the main problem on large repositories, so this revision profiled it. On VS Code (22,330 tracked files, 11,024 indexed), the original code needed 33.7 s per call when started fresh. Identifier splitting took the largest share of the time. We now memoise identifier terms, score BM25F from postings lists rather than every document, skip the two benchmark-only BM25 indexes in the live tool, run PageRank over compressed sparse rows, and memoise pruned bodies. A cold call now takes about 23 to 29 s, a fresh process with the disk cache about 5 s, and a repeat call in a running server about 1 s. On express and flask, cold calls take 0.6 to 0.7 s and warm ones 0.4 to 0.5 s, including `git` and process start-up. All published rankings and packed results are unchanged by these optimisations; we re-ran the benchmark at pinned revisions (`bench/revs.json`) and the summary differs only in a mean token count's third decimal place.

The benchmark (`bench/run.mjs`, `tune.mjs`, `report.mjs`) and its raw results live in the same repository, so every number in Section 5 can be regenerated with three commands.

## 5 Evaluation

On 900 real commits from six repositories, Frugal Context put the code a change needed into context with far fewer tokens than whole-file BM25. It needed a median of 2,132 tokens to include every changed file, against 9,729. At any fixed budget it covered more files and more of the edited code. Replayed on the same commits, the read guard cut the agent's own reads of the changed files to 68% of their tokens, follow-up reads included.

### 5.1 Setup

The benchmark replays git history. For each test commit, the repository is indexed as it stood at the commit's parent, and history signals see only earlier commits. The query is the commit message, with trailers, issue numbers and URLs removed. The gold set is the non-test source files the commit modified.

Test commits are the 150 most recent qualifying commits per repository, drawn from the last 70% of history. A commit qualifies if it modifies 1 to 6 non-test source files, touches at most 10 source files in total, is not a merge, release, version bump or revert, and has a message with at least three content terms. Test files are excluded from the index for every method, since the gold set excludes them.

| Repository | Language | Test window | Indexed files (mean) | Gold files per commit (mean) |
| --- | --- | --- | --- | --- |
| [expressjs/express](https://github.com/expressjs/express) | JavaScript | Nov 2015 to Oct 2026 | 55 | 1.26 |
| [pallets/flask](https://github.com/pallets/flask) | Python | Feb 2022 to Oct 2026 | 33 | 1.67 |
| [spf13/cobra](https://github.com/spf13/cobra) | Go | Jun 2019 to Apr 2026 | 19 | 1.41 |
| [honojs/hono](https://github.com/honojs/hono) | TypeScript | Aug 2026 to Nov 2026 | 241 | 1.30 |
| [psf/requests](https://github.com/psf/requests) | Python | Dec 2018 to Jun 2026 | 19 | 1.28 |
| [gin-gonic/gin](https://github.com/gin-gonic/gin) | Go | Mar 2024 to Oct 2026 | 55 | 1.25 |

Two measures need no language model:

- **File recall at budget B**: the share of gold files present in the packed context, as a skeleton or more.
- **Evidence recall at budget B**: the share of identifiers (3 or more characters, keywords excluded) on the lines the commit removed or edited that appear in the packed text of their own file. For pure insertions, the neighbouring old lines are used. 887 of the 900 commits have evidence identifiers.

Evidence recall is the stricter test. A skeleton puts a file in front of the model, but only an expanded body shows the code being changed.

The baseline is the SWE-bench retriever: BM25 over plain lower-case tokens, with whole files packed in rank order and any file that no longer fits skipped. Tokens are estimated at 4 characters per token for every method. Fusion weights are tuned leave-one-repository-out, so each repository is scored with weights chosen on the other five. Intervals are paired bootstrap 95% intervals over the 900 commits.

### 5.2 Ranking

Full fusion raised recall@5 from 75.5% to 85.2% over plain BM25, a gain of 9.6 points (95% interval 7.2 to 12.3). MRR rose by 9.6 points (7.1 to 12.1).

| Ranking | Recall@1 | Recall@5 | Recall@10 | MRR |
| --- | --- | --- | --- | --- |
| Recency prior only | 20.4% | 52.4% | 71.2% | 0.402 |
| BM25, plain tokens (SWE-bench) | 41.1% | 75.5% | 86.4% | 0.624 |
| BM25 + identifier splitting | 44.6% | 81.8% | 90.8% | 0.662 |
| BM25F (path, definitions, text) | 47.1% | 83.2% | 91.7% | 0.683 |
| BM25F + similar past commits | 50.4% | 85.0% | 94.3% | 0.720 |
| BM25F + co-change | 47.3% | 83.1% | 92.2% | 0.688 |
| BM25F + import graph | 45.3% | 82.5% | 92.3% | 0.674 |
| BM25F + modification prior | 49.2% | 84.5% | 93.9% | 0.707 |
| **Full fusion** | **50.6%** | **85.2%** | **94.3%** | **0.721** |
| Full minus similar commits | 46.0% | 82.9% | 93.2% | 0.686 |
| Full minus co-change | 51.0% | 85.2% | 94.6% | 0.724 |
| Full minus import graph | 49.1% | 84.6% | 94.1% | 0.709 |
| Full minus prior | 51.0% | 85.5% | 94.3% | 0.721 |

Two cheap changes did most of the work. Identifier splitting alone added 6.3 points of recall@5, and similar past commits added the most of any history signal. Co-change, the classic ROSE signal, added nothing once text retrieval was present: removing it left recall@5 unchanged. The tuner set its weight to zero for five of six held-out repositories.

### 5.3 Recall at a token budget

At every budget, Frugal Context held more of the needed files and more of the edited code than whole-file packing. At 4,000 tokens it held 72.4% of gold files against 34.6% for BM25 with whole files, and 59.9% of evidence identifiers against 34.4%. The evidence gain was 25.1 points (22.1 to 28.3).

![Recall against token budget](figures/recall-vs-budget.png)

The gain is not just better ranking. With the same fused ranking, whole-file packing still trailed Frugal Context by 16.2 evidence points at 4,000 tokens (13.4 to 19.1). Seen as savings, Frugal Context at 8,000 tokens matched the evidence recall of whole-file BM25 at 16,000 (74.1% against 73.5%). At 2,000 tokens it held more gold files (59.3%) than whole-file BM25 did at 8,000 (49.7%).

### 5.4 Tokens until every needed file is present

Walking down each ranking until every gold file is included, skeletons from the fused ranking needed a median of 2,132 tokens. Whole files ranked by BM25 needed 9,729, about 4.6 times as many. Whole files ranked by fusion needed 10,874: fusion tends to rank large, central files higher, which costs tokens when they are sent whole.

![Tokens until every changed file is in context](figures/tokens-to-full-recall.png)

The saving holds in every repository but varies widely: almost 10 times in hono and 8 times in express, but only 1.3 times in gin, where many one-line function bodies stay in the skeleton (Section 5.5).

### 5.5 Skeletons and compression-based pruning

Skeletons alone are 18% to 25% of full file size in four repositories, and 46% in gin. Gin is dense with small functions, 7.0 per 100 lines against 2.7 to 4.3 elsewhere, and 43% of them have one-line bodies, which stay in the skeleton.

| Repository | Skeleton / full file | Body tokens removed, gain 5 | Identifiers kept, gain 5 | Body tokens removed, gain 8 | Identifiers kept, gain 8 |
| --- | --- | --- | --- | --- | --- |
| express | 18.0% | 4.7% | 99.95% | 12.0% | 98.2% |
| flask | 25.0% | 4.6% | 99.8% | 10.1% | 98.5% |
| cobra | 22.0% | 6.1% | 99.6% | 12.9% | 98.0% |
| hono | 18.7% | 9.7% | 98.9% | 20.9% | 95.0% |
| requests | 21.9% | 4.8% | 99.6% | 11.7% | 97.1% |
| gin | 46.3% | 3.5% | 99.6% | 11.0% | 97.0% |

Pruning by compressed information removes 3.5% to 9.7% of body tokens at a 5-byte threshold, while keeping at least 98.9% of the distinct identifiers in each body. End to end its effect is small. With the freed tokens spent on more bodies, evidence recall at 4,000 tokens rose by 0.9 points (0.2 to 1.6), but file recall at 2,000 tokens fell by 0.6 points (0.1 to 1.3).

### 5.6 Context ledger

Over sessions of five consecutive tasks at an 8,000-token budget, the ledger as implemented saved 15.6% of packed tokens: 6.4% from file blocks identical to earlier ones, and the rest from bodies already sent. The saving ranged from 8.6% in hono, the largest and fastest-moving repository, to 23.7% in express. This is a simulation: consecutive commits stand in for the turns of one working session.

### 5.7 Read guard

To test the read guard without a model, we replay what an agent does when it opens the files it must change. For each of the 900 test commits, every changed source file is read in full at the parent commit, as `Read` would return it, and passed through the guard with the commit message as the user's request. We measure the view's tokens, the share of edited lines (removed or changed lines; for pure insertions, the two anchor lines) that the view shows verbatim, and the tokens needed to see every edited line if the agent then reads each hidden body that holds one with the `offset` and `limit` the view gives. Each such follow-up is charged 30 tokens of call overhead. Files the guard does not touch count at full size.

| | Value |
| --- | --- |
| File reads | 1,224 |
| Reads the guard changes (6,000+ tokens) | 32% of reads, 65% of read tokens |
| Mean size of those files | 10,024 tokens |
| First view, share of full tokens | 47.6% |
| Edited lines visible in the first view (mean) | 70.6% |
| Reads with every edited line visible at once | 54.9% |
| With follow-up reads of every hidden edited body | 51.4% of full tokens |
| Follow-up reads per affected file (mean) | 0.76 |
| All 1,224 reads together, with follow-ups | 68.4% of full tokens |

Conditioning on the request matters. With no request, the guard shows signatures only: the first view falls to 27.2% of the file but shows 24.7% of the edited lines, and seeing them all needs 1.65 follow-up reads per file. The 50% cap on the view trades tokens against follow-ups. At 35% the affected reads cost 42.9% of full tokens with 1.08 follow-ups; at 65% they cost 62.0% with 0.57. The 6,000-token threshold and the 50% cap were set before this measurement and not tuned; at a 3,000-token threshold the guard changes 48% of reads and all reads fall to 62.3% of their tokens, and at 12,000 it changes 8% and they fall to 87.1%.

The saving varies by repository. In flask and requests, about half the changed files are large and the guard shows 77% to 79% of edited lines up front. In cobra and gin, edited code is more often hidden (52% and 54% shown), and with follow-ups those reads cost 57% and 61% of full.

### 5.8 Several repositories

We reuse the 900 test commits. In scenario A, the task is in the current repository and other benchmark repositories are indexed too, at their pinned revisions and with their full histories, as if the session had used them. In scenario B, the session is in an unrelated repository and the task is about the one under test, which is indexed as another repository; single-repository search cannot find its code at all. We run both with one other repository, the common case, and with all five, the worst case. For each query we rank under every possible set of admitted repositories, so any τ can be scored afterwards (`bench/crossrepo.mjs`, `bench/crossrepo-report.mjs`). Recall@5 and recall at a 4,000-token budget count gold files only.

| | A: Recall@5 (change) | A: budget spent on other repos | B: Recall@5 |
| --- | --- | --- | --- |
| Current repository only | 86.8% | 0% | 0% |
| One other repository, no gate | 84.3% (−2.5) | 12.4% | 79.8% |
| One other repository, gate τ = 1 | 85.5% (−1.3; 95% CI −2.4 to −0.2) | 5.6% | 74.4% |
| Five other repositories, no gate | 78.0% (−8.7; −10.7 to −7.0) | 33.2% | 71.4% |
| Five other repositories, gate τ = 1 | 80.4% (−6.4; −8.1 to −4.7) | 20.5% | 68.3% |

Recall at the 4,000-token budget moved the same way. With one other repository, it fell 1.9 points in scenario A (72.9% to 71.0%) and reached 62.3% in scenario B. The gate admitted the right repository in 87% of scenario B queries.

The gate trades the two scenarios against each other, and τ sets the exchange rate. With five other repositories, raising τ from 1 to 1.5 and 2 lifts A to 84.2% and 85.4% but drops B to 55.6% and 39.7%. Chosen leave-one-repository-out to maximize the mean of A and B Recall@5, τ came out at 0.5 to 0.75 with five other repositories and 0.5 with one, slightly below our prior choice. Weighting A three times as heavily, on the view that most tasks concern the repository the session is in, gives 0.75 with one other repository and 1.25 with five. We kept τ = 1 and expose it as `CTX_HOLDER_REPO_GATE`.

An earlier, ungated version of this feature is worth recording. Indexing five unrelated repositories without selection cost 8.7 points of Recall@5 and put a third of the budget into other repositories; even with their history signals switched off, it cost 4.3 points. Text matches in an unrelated codebase are common enough that a plain union of repositories does not scale.

### 5.9 Adaptive budget and query expansion

We packed all 900 queries at fixed budgets and under the stopping rule for 17 values of λ and ceilings of 4,000, 8,000 and 16,000 tokens (`bench/adaptive.mjs`, `bench/adaptive-report.mjs`). Each repository's λ and ceiling were chosen on the other five, in two ways: the setting with the fewest tokens whose evidence recall matched the fixed 4,000-token budget, and the setting with the best evidence recall that spent no more tokens than it.

| Held out, against a fixed 4,000 tokens | Mean tokens (change) | Evidence recall (change) | File recall (change) |
| --- | --- | --- | --- |
| Fixed budget, 4,000 | 3,906 | 59.9% | 72.4% |
| Stop rule, chosen to match recall | 3,555 (−9.0%; 95% CI −12.4% to −5.5%) | 59.5% (−0.4; −2.1 to +1.3) | 71.4% (−1.0; −2.6 to +0.6) |
| Stop rule, chosen to match tokens | 3,684 (−5.7%; −9.4% to −2.0%) | 60.7% (+0.8; −0.9 to +2.5) | 72.1% (−0.3; −1.9 to +1.2) |

Held out, the rule kept the fixed budget's coverage with 9% fewer tokens. It does this by spreading tokens unevenly: a tenth of tasks got under 770 tokens and another tenth over 6,800, against a near-constant 3,900. In the recall-matched protocol, four of six folds chose λ = 0.0002 with an 8,000-token ceiling and a fifth its neighbour λ = 0.00018; we ship λ = 0.0002 with the 8,000 ceiling. Over all 900 queries that setting spent 3,519 tokens on average for 60.2% evidence recall, where a fixed budget of the same mean size reaches 56.8%. At equal tokens it beat the fixed-budget curve in five of six repositories, by 1.4 to 9.6 points, and trailed it in Requests by 2.6. Pooled over all repositories, every setting we tried lay above the fixed-budget curve between 1,000 and 16,000 tokens: by up to 8 points at small sizes, and by under a point near the ceiling, where little is left to cut.

The gain is modest because the packer was already greedy by value per token; the rule only decides where to stop. In a session it saves about 350 tokens per `context_for` call, each re-read from the cache on later turns.

The score-spread predictor did not separate easy queries from hard ones here: its rank correlation with evidence recall at 4,000 tokens was 0.06. We therefore did not use it to set budgets.

Pseudo-relevance feedback hurt. With the default settings, recall@5 fell from 85.2% to 82.8% (−2.4 points; 95% CI −4.0 to −0.7) and MRR from 0.721 to 0.684, in all six repositories, and evidence recall at 4,000 tokens fell from 59.9% to 57.4%. A cautious variant, with three feedback files, five terms and 80% of the weight on the original query, changed recall@5 by +0.4 points (−0.7 to +1.6) and MRR by −0.7 (−1.7 to +0.3), no detectable gain. A likely reason is that commit messages already name the identifiers involved, so the added terms mostly describe code next to the change rather than the change itself. Neither variant ships.

### 5.10 How many real tokens is an estimated token?

Every token count in this paper is an estimate, characters divided by four, because Claude's tokenizer is not public. We checked it against PointFive's billed runs, which record each API call's usage and the byte size of every tool result. Between two consecutive calls the prompt grows by the first call's output plus the tool results sent back, so regressing that growth on the result bytes, over calls that returned a single result of more than 800 bytes, gives bytes per real token (`bench/calibrate-aeb.mjs`).

| Model and tool | Pairs | Bytes per real token (95% CI) |
| --- | --- | --- |
| Haiku 4.5, Read | 308 | 2.94 (2.81 to 3.12) |
| Haiku 4.5, Bash | 459 | 2.30 (2.23 to 2.40) |
| Sonnet 5, Read | 17 | 2.10 (1.33 to 2.69) |
| Sonnet 5, Bash | 155 | 1.91 (1.82 to 2.03) |
| Opus 4.8, Bash | 13 | 1.77 (1.68 to 2.39) |

So a real token is closer to 2 to 3 characters than 4, and the newer models tokenize more finely. Absolute token figures in this paper are therefore 1.3 to 2 times too low; ratios between methods, which carry every conclusion here, are unaffected, since all methods are counted the same way. `ctx-holder cost` and `ctx-holder savings` now take the same reading from the user's own transcripts, which hold each call's usage and the exact text of each tool result, and report it alongside the estimates.

### 5.11 Adding code without a tool call

A retrieval tool helps only when the agent calls it, and Claude Code 2.1.339 lists plugin tools as deferred, to be loaded through a search tool before first use, which adds a step (seen in our end-to-end test against a stand-in API). The alternative is for the prompt hook to add packed code by itself. We tested whether it would be worth its tokens: for each benchmark commit we packed up to 1,500 tokens under the stopping rule and measured precision, the share of those tokens that came from files the commit changed, which the agent must read anyway (`bench/auto.mjs`).

Precision was 29.6%, and 43% of packs contained nothing from a changed file. A gate on the ranking's score margin raised precision to 40% at the cost of injecting on only 11% of tasks, and no gate generalized: a threshold chosen on five repositories to reach 50% precision injected on 2.6% of the sixth's tasks at 12.9% precision. With most of each injection likely irrelevant, adding code to every prompt is as likely to cost money and distract as to help. It ships switched off (`CTX_HOLDER_AUTO_CONTEXT=1` turns it on), and the paid comparison has an arm for it.

### 5.12 Commit messages flatter the benchmark

Commit messages are written by whoever made the change and often name the code they touch; a bug report describes a symptom. To bound the effect, we removed every code name from each query: words that are a definition or file name in the repository, and anything shaped like code, such as `snake_case`, `camelCase`, dotted names or text in backticks (`bench/vague.mjs`). Queries kept 20 of their 26 words on average.

| Query | Recall@5 | MRR | Evidence recall at 4,000 tokens |
| --- | --- | --- | --- |
| Commit message | 85.2% | 0.721 | 59.9% |
| Commit message without code names | 69.5% | 0.532 | 39.4% |

Recall@5 fell in every repository, most in Hono (85.8% to 54.0%) and least in Cobra (88.3% to 80.7%). This is a lower bound: real issues often quote function names and stack traces. It means the headline numbers hold for well-described tasks and overstate what to expect from vague ones. We also retried pseudo-relevance feedback here, where a vocabulary gap is exactly what it is meant to bridge. It still hurt: recall@5 −2.4 points (95% CI −4.2 to −0.7) with the default settings and −0.3 (−1.6 to +1.0) with the cautious ones, and worse in all six repositories with the defaults. The paid harness can prompt with the GitHub issue a commit fixes (`--prompt issue`) where one is linked: 26 of its 144 tasks name an issue they fix, and 25 more name a pull request that may link one.

### 5.13 Function-level ranking

The packer values a body by its file's relevance times the body's share of that file's match. We tried also crediting a body's own match against the best body anywhere, so a strongly matching function in a lower-ranked file could beat weak ones above it, and looking at the top 60 files instead of 30 (`bench/chunks.mjs`). Evidence recall fell steadily as the body's own match got more weight: at 4,000 tokens from 59.9% with none to 59.4%, 57.7% and 56.3% at a quarter, half and three quarters. Chosen leave-one-repository-out, the best setting changed held-out evidence recall by −0.6 points (−1.1 to −0.1) at 4,000 tokens. Doubling the files considered changed nothing. A body that matches the request's words in a file that ranks low is usually not the code being changed; file-level evidence such as history and imports is the better guide, so file-level ranking stays.

### 5.14 Planning with one model and building with another

Claude Code's `opusplan` setting answers with Opus in plan mode and with Sonnet once the plan is approved ([Claude Code model configuration](https://code.claude.com/docs/en/model-config)). Two things follow for context. First, prompt caches belong to one model, so at the switch the whole conversation is written again into Sonnet's cache, and Sonnet then re-reads it every turn. A token kept out during planning is saved on each Opus turn, at the switch, and on each building turn. The read guard's cost model (Section 6) gains a term for this, S × (w′ + r′T)/p, where w′ and r′ are Sonnet's cache-write and cache-read prices and p is Opus's input price. It is applied when a Read happens in plan mode on Opus, unless the configured model is plain Opus. `ctx-holder cost` measures the same quantity after the fact: at each change of model in a transcript, it counts the new model's cache write, up to the size of the previous prompt, as the rewrite. Second, planning mostly needs to know which files and functions exist. A signatures-only pack (the packer with no value on bodies, α = 1) under the stopping rule averaged 1,203 tokens and 7.9 files on the benchmark, and contained 58.8% of the files each commit changed (65% of maps had at least one), against 51.1% for a code pack of the same size (`bench/auto.mjs`). Whether that is worth adding to planning prompts unasked is not something file coverage can settle. Since version 0.13 it is on by default in plan mode only, where it costs one pack per task. The same goes for the cascade's planning step, which runs by default and is capped at $1. The paid comparison will tell whether these defaults should stay. The paid harness has arms for `opusplan` with and without ctx-holder, and for a cascade preceded by one read-only Opus plan (`run --plan opus`): like the advisor strategy of Section 7, a strong model's judgement steers cheaper executors, but given once up front, with the check from the cascade still deciding. In headless mode Claude Code refuses the plan-approval tool, so the harness plans in one run and builds in a resumed run of the same session.

### 5.15 Command output

File reads are not the only large observations. In PointFive's billed Claude Code runs, Bash output was 50.1% of all tool-output bytes, against 40.5% for Read. Bash outputs over 8KB made up 15.7% of all tool-output bytes, and repeated Bash retrievals another 7.9%. Lindenbauer et al. found that simply masking old environment observations halves an agent's cost while matching LLM summarization's solve rate ([Lindenbauer et al., 2025](https://arxiv.org/abs/2508.21433)). Claude Code lets a hook replace a tool's output before the model sees it, so the guard applies the same idea as output arrives: it shortens the observation instead of dropping it, and keeps the full text in a file.

We first checked what Claude Code 2.1.339 does by itself. Output up to 30,000 characters reaches the model whole. Longer output is saved to a file, and the model gets a note and a 2KB preview of its start; the hook is told the file's path. The guard therefore works in two bands. Between 2,000 estimated tokens and 30,000 characters it shortens by kind: logs keep their first 15 and last 40 lines, every test-status line, and every error-like line with its context, and collapse runs of lines that differ only in numbers; searches keep five matches per file for the first 60 files and name every other file with its count; listings are grouped by directory. Above 30,000 characters it reads the whole output from Claude Code's file and puts a digest of at most 1,800 characters in the preview's place, with the summary and failures first. A repeat of the same command with identical output in the same session gets a short note with the last lines.

On 107 real outputs (`bench/outputs.mjs`): file listings, recursive searches for five common words and full `pytest -v` runs from five Python projects, plus test runs at the parent commit of every fourth A/B task, which fail, run both with and without `-v`. Of these, 39 fell in the first band. The guard shortened 36 of them, keeping 44.1% of their tokens (searches 45.4%, test logs 43.5%). In every shortened output, each failing test (28 of 28 logs), final summary line, matching file and listed directory was still there. In the second band (22 outputs), Claude Code's own 2KB preview contained the failing tests in 0 of 8 failing runs and the summary line in 0 of 9; the digest contained both in all of them. No tokens are saved there, since the preview is already small. The gain is that the failure is shown at once rather than in a file Claude has to go and read. Whether shortened output changes how often tasks are solved is for the paid comparison to show.

### 5.16 Pointing at files instead of adding code

Section 5.11 found that adding packed code to a prompt unasked wastes most of its tokens. A list of file names costs a tenth as much, so it can afford to be wrong more often. Since version 0.15, when a request names no file, the prompt hook adds up to five ranked paths, each with up to three definitions that share a word with the request, and their line numbers. Files scoring under 40% of the best are left out. Nothing is added when the best file shares no word with the request in its path or definitions and fewer than two in its text.

On the 900 test commits (`bench/pointers.mjs`, weights tuned on the other five repositories, tests not listed):

| | Commit message | Code names removed (5.12) |
| --- | --- | --- |
| Requests given pointers | 92.7% | 78.0% |
| of those, a changed file is listed | 89.7% | 77.6% |
| of those, the first file is a changed one | 59.2% | 42.2% |
| Mean estimated tokens | 101 | 90 |

The 40% cut-off, the limit of five and the word test were set by hand, and the word test was added after a first run on the same commits. This measures whether the right file is listed. It does not show that Claude then searches less or that the bill falls. The hook counts how often Claude opens a listed file, so each user can check the first of these.

## 6 Discussion, limitations and threats to validity

The largest saving comes from refusing the all-or-nothing choice of whole-file packing. Most of a file's tokens sit in bodies unrelated to the task. A skeleton buys breadth at 18% to 25% of a file's tokens in five of six repositories, and query-matched bodies buy depth only where the task points. Better ranking helps too, but in Section 5.3 the packing change was worth more than the ranking change at every budget.

**Why co-change failed.** We expected co-change to help, given ROSE's results. Two explanations fit the data. Similar-commit retrieval already captures much of the same coupling, because files that change together tend to appear under similar messages. And 91% of test commits change one or two files, which leaves little room for "what else changes with this" to help. We report the signal as ineffective here, not as harmful, and ship it with weight zero.

**Threats to validity.**

- *Queries are commit messages.* They are written after the change and may name the files or functions involved. Real issue reports are often vaguer, so absolute recall here is likely optimistic for every method. The relative ordering may also shift.
- *Proxy metrics.* File and evidence recall measure whether the needed code is in context, not whether a model then solves the task. No language model was run, by design. An end-to-end test of task success and cost is the obvious next step.
- *Estimated tokens.* No BPE tokenizer was available offline, so all counts use 4 characters per token. Real tokenizers merge runs of whitespace, so indented code may cost fewer tokens than estimated. The bias applies to every method, but not necessarily equally.
- *Small repositories.* Five of the six index fewer than 60 files on average. Monorepos with thousands of files are untested; retrieval will be harder there, and the advantage of skeletons may grow with file size.
- *Uneven windows.* Hono's 150 test commits span four months; Express's span eleven years. Signals that depend on history density behave differently across these windows.
- *Approximate parsing.* The parser is regular expressions plus brace and indentation matching, benchmarked for four languages only. It can misplace a body; one such bug (TypeScript generics) was found and fixed during development.
- *Tuning.* Weights come from a coarse grid over six repositories. Leave-one-out tuning keeps test repositories out of their own tuning, but the BM25F field weights were set by hand once and never tuned.

**Where the ledger matters.** In an interactive Claude Code session, earlier tool results usually remain in the conversation prefix, where cache reads cost 0.1x the base input price on most models. The ledger's 15.6% saving applies mainly to stateless pipelines that rebuild context on every call.

**When fewer tokens means a smaller bill.** In a cached agent loop, a token placed in the conversation is paid once as a cache write and again as a cache read on every later turn, while an extra tool call costs a whole turn: the cached prefix is read again and the call itself is output. Let S be the tokens a reduction keeps out of context, T the turns left in the session, E the extra calls it causes, P the cached prefix at that point, r the cache-read multiplier and o the output-to-input price ratio. With 5-minute caching, writes cost 1.25 times base input ([Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing?hl=en)), so the reduction pays when

$$S\,(1.25 + r\,T) > E\,(r\,P + o\,c)$$

where c is the output tokens per extra call. Cache reads cost 0.1x base input on most models, 0.05x on Claude Opus 5.5 and Sonnet 5.5, and 0.025x on the Fable and Mythos 5.x models ([Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing?hl=en)). For the read guard's measured means (S = 4,868, E = 0.76), with c = 60 output tokens at o = 5, the break-even prefix is:

| Cache-read multiplier r | Session ends right after (T = 0) | T = 10 | T = 30 |
| --- | --- | --- | --- |
| 0.1 | 77k tokens | 141k | 269k |
| 0.05 | 154k | 218k | 346k |
| 0.025 | 308k | 372k | 499k |

Below these prefix sizes the guard lowers the bill, above them it raises it. Since version 0.11 the hook applies this rule to each large first read: it reads the latest call's prompt size and model from the transcript, estimates the turns left as the turns so far (the median guess for a process of unknown length), converts the outline's saving to real tokens at 3 characters per token (the most conservative reading in Section 5.10), and passes the full file through when the outline would cost more. In PointFive's billed runs no prompt exceeded 72,000 tokens, so there the rule would never have switched the guard off; it matters in long sessions. On these assumptions it is most likely to pay early in a session and on models with cheaper cache reads, where an extra turn costs less, and least likely near a full context window in a session about to end. The model leaves out two effects that Weinberger and Hozez found to dominate: changes in the agent's trajectory beyond the follow-up reads we count, and latency. Only a billed end-to-end run can settle them, which is why it heads the future work. The `context_for` savings in Section 5.4 face the same arithmetic. There the extra cost is one tool call that may replace several reads, which would make E negative; we have not measured how often it does.

**Read guard threats.** The guard benchmark assumes the agent needs exactly the edited lines and follows the offsets it is given. An agent may need surrounding code that the view hides and the edit does not touch, which would raise follow-ups. It may also read files it never edits, where a skeleton is often all it needs, which would lower them. We have not measured either.

**Relation to neural compressors.** Frugal Context does not compete with LLMLingua or LongCodeZip so much as precede them. It decides which code enters the prompt at zero model cost. A neural compressor could still run on the result, now over a smaller and more relevant input.

## 7 Beyond tokens: making an Opus run cost what a cheaper model's does

Sections 3 to 6 cut the tokens a model reads. That cannot close the gap between models on its own. At list prices Opus 5.5 costs $4 per million input tokens and $20 per million output, Sonnet 5.5 $2 and $10, and Haiku 5.5 $0.10 and $0.50 for prompts up to 100,000 tokens ([Anthropic pricing](https://platform.claude.com/docs/en/about-claude/pricing?hl=en)). Matching Sonnet means halving an Opus bill; matching Haiku means cutting it by 97.5%. No context reduction in Section 5 comes close. The remaining lever is which model does the work.

### 7.1 Prior work on routing

Routing and cascades are the classic answers. FrugalGPT calls models from cheapest to dearest and stops when a learned scorer accepts an answer; it reports matching the best individual model with up to 98% cost reduction ([Chen et al., 2023](https://arxiv.org/abs/2305.05176)). RouteLLM trains a router on preference data to choose between a strong and a weak model per query, cutting costs by over 2 times without sacrificing response quality on public benchmarks ([Ong et al., 2025](https://arxiv.org/abs/2406.18665v4)). Anthropic's advisor tool takes a third route: a cheaper executor consults a stronger advisor mid-task, with each billed at its own rates. Anthropic reports that Sonnet with an Opus advisor scored 2.7 points higher than Sonnet alone on SWE-bench Multilingual while cutting cost per agentic task by 11.9%, and that Haiku with an Opus advisor scored 41.2% on BrowseComp against 19.7% for Haiku alone ([Anthropic, 2026](https://claude.com/resources/articles/the-advisor-strategy)). Claude Code exposes it as the `advisorModel` setting ([Claude Code docs](https://code.claude.com/docs/en/settings-reference)).

Coding has something most routing tasks lack: a cheap, model-free judge. A test suite, a build or a type checker decides whether a change works. That makes the FrugalGPT cascade practical with no learned scorer at all, in keeping with the rest of this paper.

### 7.2 Three tools

- **`ctx-holder cost`** reads Claude Code's local transcripts and prices every API call from its own usage record. It splits the bill into cache writes, cache reads, output and uncached input, separates subagents and each session's first call, and reprices the same tokens at other models' prices. It also charges each tool result for what it really costs: one cache write, plus a cache read on every later call until compaction.
- **`ctx-holder run --verify`** is a FrugalGPT cascade with the user's own check as the judge. Each tier runs headless Claude Code (`claude -p`) in a throwaway git worktree made from a snapshot of the working tree, uncommitted and untracked files included. The check then runs in that worktree. The first passing tier's diff is applied to the user's tree with a three-way merge; a failing tier passes the last 40 lines of the check's output to the next. A tier can name an advisor (`sonnet+opus`), and each tier can be capped in dollars.
- **Guards against false passes.** A cascade is only as good as its judge, and a review of the first version found three ways to fool it. If the check already passes before any change, it cannot tell a fix from no change, so the cascade now runs the check on the snapshot first and stops if it passes. A tier that changes nothing is a failure. A tier that edits or deletes an existing test file is also a failure, because a cheap model must not pass the check by changing the check; new test files are allowed. Each guard can be switched off.
- **Adaptive start.** Outcomes are logged per repository. Starting at tier i costs E_i = c_i + (1 − p_i) E_{i+1}, so a tier is worth skipping when c_i > p_i E_{i+1}. To avoid skipping on noise, a tier must have at least 10 recorded attempts, every tier above it must have a known cost, and p_i is taken optimistically, as its Beta posterior mean plus one standard deviation.
- **`ctx-holder profile`** writes `model`, `advisorModel` and `CLAUDE_CODE_SUBAGENT_MODEL` for the interactive case, keeping the user's own values for `profile off`.

### 7.3 Evaluation on provider-billed runs

We did not run Claude here; we re-analyse released data. Weinberger and Hozez published every run of their study, with provider-billed cost, token usage, turns and a deterministic success judge per task ([PointFive, 2026](https://github.com/PointFiveLabs/ai-efficiency-benchmark)). We use only its baseline arm: plain Claude Code 2.1.201 at high effort. On 31 task instances, all three models ran the same task. On 221 instances (105 distinct tasks), Haiku 4.5 and Sonnet 5 both ran. We first checked that repricing each run's token counts at its model's list price, with five-minute cache writes, reproduces the bill. The median ratio was 0.993 for Opus 4.8, 0.990 for Sonnet 5 and 0.974 for Haiku 4.5. A cascade's cost is the sum of the billed cost of every tier it runs until one succeeds. Intervals are 95% bootstrap intervals clustered by task.

| Same 31 tasks | Solved | Billed cost | Share of Opus | Median turns |
| --- | --- | --- | --- | --- |
| Opus 4.8 | 31 | $3.68 | 100% | 3 |
| Sonnet 5 | 31 | $3.11 | 85% | 3 |
| Haiku 4.5 | 27 | $1.28 | 35% | 6 |
| Cascade Haiku, Sonnet, Opus | 31 | $1.50 | 41% (32% to 50%) | |
| Cascade Haiku, Opus | 31 | $1.60 | 44% (34% to 56%) | |

The three-tier cascade solved every task Opus solved for 41% of Opus's bill, close to Haiku alone. Haiku finished 27 tasks and Sonnet the other 4; Opus was never needed. On the larger set of 221 instances, escalating from Haiku to Sonnet solved 218, against 216 for Sonnet alone and 205 for Haiku alone, at 51% of Sonnet's bill (43% to 60%).

Two findings temper the price list. First, Opus 4.8 cost only 18% more than Sonnet 5 on the same tasks, although its list price is 67% higher, because it read less cached context per task (median 52,619 tokens against 87,343). Second, lowering effort saved less than switching model. Low effort cost 88% of high effort for Opus (8 pairs), 84% for Sonnet (20) and 90% for Haiku (152), with equal success in every pair set.

For Opus, cache writes were the largest share of the bill: 37% at the billed prices and 44% at Opus 5.5 prices, against 32% and 19% for cache reads, 18% and 22% for output, and 13% and 15% for uncached input. Writes are new context entering the conversation, which is what Sections 3 to 5 reduce.

**Repriced at 5.5 prices.** If Opus 5.5, Sonnet 5.5 and Haiku 5.5 used the same tokens and succeeded as often as their predecessors, the three-tier cascade would cost 10.4% of Opus 5.5 (6.2% to 16.4%), and Haiku-then-Sonnet would cost 14.4% of Sonnet 5.5 (9.8% to 20.5%). This is a what-if, not a measurement: newer models behave differently, and Haiku 5.5's price fell further than its predecessors' did.

**How weak tests change the result.** If a failed cheap attempt is wrongly accepted with probability f, the cascade stops on a wrong answer. Applying that to the 31 shared tasks, the expected number solved falls from 31 at f = 0 to 30.6 at f = 0.1, 30 at f = 0.25 and 29 at f = 0.5, while cost falls slightly, from 41% to 38% of Opus. The loss is bounded by how often the cheap tier fails, which here was 4 tasks in 31.

**Adaptive start, replayed.** We replayed the 221 Haiku and Sonnet runs in task order through the start rule. An earlier, eager version (5 attempts, no optimism) skipped Haiku 12 times on early noise and cost 4% more than always starting at Haiku. The shipped version never skipped Haiku on this data, which is the right call, because Haiku solved 93% of these tasks. The rule exists for repositories where the cheap tier keeps failing; this data cannot show that it helps there.

**The start-up tax.** Every Claude Code session first writes its system prompt, tool definitions and project instructions to the cache. In the runs with per-call ledgers, that first prompt had a median of 20,024 tokens for Opus, 31,916 for Sonnet and 24,038 for Haiku, and its cost was a median 19%, 38% and 25% of the whole run. A cascade pays this tax again at every tier it reaches, and every always-on tool definition adds to it in every session. Accordingly, this revision cut ctx-holder's own tool definitions from about 911 tokens to about 497, by shortening descriptions and folding two rarely used tools into `recall`.

### 7.4 Limits

The tasks were short and mostly easy. Every model solved at least 87% of the 31, so a cascade rarely had to pay for a failed cheap attempt. On hard tasks a cheap model fails more often, and each failure costs its full run before the escalation. The judge here was the benchmark's own, which is exact; a real test suite can pass a wrong change, and the cascade then stops at a wrong answer. The cascade suits tasks with a trustworthy check. For open-ended work the advisor pattern is the better fit, and its published numbers are Anthropic's own. Thirty-one shared tasks is a small sample, as the width of the intervals shows. We did not run `ctx-holder run` against the paid API, because the session that built it had no Claude Code sign-in; its tests use a stand-in for `claude`.

**Changes in version 0.15.** Until then the cascade's scratch copy lacked installed dependencies, so in projects that need them every tier failed the check; and the tiers could not run the check themselves. Neither affects the results above, which re-analyse other people's runs, but both meant the tool did not deliver them. Since 0.13 the tool had also bought an Opus plan before every task. If a plan costs a share x of an Opus run and changes no outcome, planning first costs 41% + x of Opus on the 31 tasks, and planning only after Haiku fails costs 41% + (4/31)x, so the plan now waits for a failure. When the check passes before any work, a strong model first writes a failing test, which then cannot be edited. We have not measured how good those tests are; a weak one lets wrong work through, as in the f analysis above.

**Changes in version 0.16.** The default order is now Haiku, then Opus at low effort, then Opus at high effort, with no separate plan. The reason is published measurement, not ours. On 478 SWE-bench Pro problems, Opus 5.5 solved 87.4% at low effort for $0.11 a task, 92.8% at its default for $0.21 and 95.3% at high for $0.29; running at low and repeating only the failures at high came to about 97% for about $0.17, worked out task by task from the fixed-effort runs ([Anthropic, 2026](https://platform.claude.com/docs/en/about-claude/models/optimizing-for-cost-and-intelligence)). The same page puts Sonnet 5.5 and Opus 5.5 at low effort within 7% of each other in cost per solved task, so a Sonnet step between Haiku and Opus has little left to save. Our own re-analysis pulls the other way on effort: for Opus 4.8 on easy tasks, low effort cost 88% of high (8 pairs). The gap between the two suggests that effort matters most on hard tasks, which are the ones that reach these steps. In the 31 shared tasks, Haiku then Opus solved all 31 for 44% of Opus's bill, against 41% with Sonnet in between; those intervals overlap almost entirely. Nobody has measured Haiku 5.5 in front of the two Opus steps.

Two changes address the start-up tax. Attempts now start with eight tools instead of twelve and without the text that describes subagents, skills and workflows, which cuts the first prompt from 52,962 to 26,151 characters for Haiku (49%) and from 50,113 to 23,523 for Opus (47%), measured on the real CLI (`bench/startup.mjs`, Claude Code 2.1.357). If the start-up share of a run in Section 7.3 carries over, that is roughly 10% of an Opus attempt and 13% of a Haiku one; this is arithmetic, not a bill. And attempts ask for the five-minute prompt cache, whose writes cost 1.25 times base input rather than the 2 times of the one-hour cache that Claude Code uses by default on a subscription, because an unattended attempt has no long pauses.

## 8 Conclusion and future work

Classical methods go a long way. Identifier-aware BM25F, similar past commits, an import graph, skeletons and a ratio-greedy knapsack, all running in about 50 ms per benchmark task with no model, put the code a change needs into context with roughly a quarter of the tokens of whole-file retrieval. At a fixed budget they cover far more of it. Each component is old; what is new is combining them under a hard token budget and measuring the result in tokens. Applied to the agent's own file reads through a hook, the same skeletons need no cooperation from the agent and cut those reads by about a third. Whether that lowers the bill depends on cache pricing and on the extra turns it causes, and the cost model in Section 6 says where the line falls; a billed end-to-end test is the next step.

Future work, in order of expected value:

1. **End-to-end billed cost and success.** Run Claude Code with and without ctx-holder, and the cascade against Opus alone, on real issues and measure task success, billed cost and turns, following the paired, provider-billed protocol of Weinberger and Hozez. The harness for the first comparison is built (`bench/agent/`) but has not been run, because it needs a paid API key. Its 144 tasks (106 from click, 26 from jinja, 6 from requests, 3 each from flask and markupsafe) are real commits in which at least one new test fails before the change and passes after it, and no touched test breaks (the FAIL_TO_PASS recipe of SWE-bench; [Jimenez et al., 2024](https://arxiv.org/pdf/2310.06770)). We dropped tasks where more than ten tests flip, since that usually means the old code no longer imports against current dependencies, and test ids that embed the checkout's own path. Werkzeug and itsdangerous gave no usable tasks offline. To check the harness rather than the model, we ran every task through the real Claude Code CLI against a stand-in API scripted to write the known fix: all 144 scored as solved, and a script that changes nothing scored as unsolved. The commit message is the task, the new tests stay hidden until scoring, and each run starts from a fresh clone with history up to the parent commit and an empty Claude Code configuration. We fix the analysis now, before any data. The primary outcome is the paired difference in mean cost per task (ctx-holder minus plain Claude Code), each task's runs averaged first, with a 95% bootstrap interval over tasks. Every run counts, including runs that time out or fail, which count as unsolved at whatever they cost. We will say ctx-holder lowers the bill only if that interval lies below zero and the interval for the difference in success rate lies above −10 points; if the cost interval lies above zero it raises the bill; otherwise the result is inconclusive. The default design is Sonnet, the first 30 tasks in round-robin order across repositories (9 from click, 9 from jinja, 6 from requests, 3 each from flask and markupsafe), and two runs per task and arm. Commit messages are terse and models may have seen these public fixes; both arms share those limits.
2. **A guard that learns its follow-up rate.** The cost-aware guard (Section 6) uses the benchmark's mean of 0.76 follow-up reads. The hook can count, per session, how often an outline is followed by a read of a hidden body and use that rate instead.
3. **A better stopping signal.** The stopping rule uses only the packer's own value per token, and a score-spread predictor added nothing (Section 5.9). A truncation model trained on evidence labels, in the manner of Choppy, could set the stop per query. Pseudo-relevance feedback, tried here on commit messages, may still help vaguer issue text, which is where it should be re-tested.
4. **Symbol-level ranking.** Rank and pack individual definitions across files, not only bodies within chosen files.
5. **A real tokenizer, larger repositories and more languages.** Re-measure budgets with a BPE tokenizer and on monorepos with thousands of files, and add import graphs and a benchmark for the brace languages added in this revision.
6. **Adaptive skeleton share.** Let α vary per query: broad questions favour skeletons, pinpointed bugs favour bodies.

## References

1. Carbonell, J. and Goldstein, J. (1998). [The Use of MMR, Diversity-Based Reranking for Reordering Documents and Producing Summaries](https://people.eng.unimelb.edu.au/ammoffat/sigir98/abstracts/carbonell.html). SIGIR.
2. Dit, B., Guerrouj, L., Poshyvanyk, D. and Antoniol, G. (2011). [Can Better Identifier Splitting Techniques Help Feature Location?](https://www.cs.wm.edu/~denys/pubs/ICPC2011-IdentifierSplitting.pdf) ICPC.
3. Enslen, E., Hill, E., Pollock, L. and Vijay-Shanker, K. (2009). [Mining Source Code to Automatically Split Identifiers for Software Analysis](https://dblp.org/rec/conf/msr/EnslenHPV09). MSR.
4. Hong, K., Troynikov, A. and Huber, J. (2025). [Context Rot: How Increasing Input Tokens Impacts LLM Performance](https://research.trychroma.com/context-rot). Chroma technical report.
5. Jiang, H., Wu, Q., Lin, C.-Y., Yang, Y. and Qiu, L. (2023). [LLMLingua: Compressing Prompts for Accelerated Inference of Large Language Models](https://arxiv.org/abs/2310.05736). EMNLP.
6. Jiang, Z., Yang, M. Y. R., Tsirlin, M., Tang, R. and Lin, J. (2022). [Less is More: Parameter-Free Text Classification with Gzip](https://arxiv.org/abs/2212.09410v1). arXiv:2212.09410. Published with Y. Dai as ["Low-Resource" Text Classification: A Parameter-Free Classification Method with Compressors](https://aclanthology.org/2023.findings-acl.426), Findings of ACL 2023.
7. Jimenez, C. E., Yang, J., Wettig, A., et al. (2024). [SWE-bench: Can Language Models Resolve Real-World GitHub Issues?](https://arxiv.org/pdf/2310.06770) ICLR.
8. Li, Y., Dong, B., Lin, C. and Guerin, F. (2023). [Compressing Context to Enhance Inference Efficiency of Large Language Models](https://arxiv.org/abs/2310.06201). EMNLP.
9. Liu, N. F., Lin, K., Hewitt, J., et al. (2024). [Lost in the Middle: How Language Models Use Long Contexts](https://arxiv.org/abs/2307.03172). TACL.
10. Opitz, J. (2023). [Gzip versus Bag-of-Words for Text Classification with KNN](https://arxiv.org/abs/2307.15002v2). arXiv.
11. Packer, C., Wooders, S., Lin, K., et al. (2023). [MemGPT: Towards LLMs as Operating Systems](https://arxiv.org/abs/2310.08560). arXiv.
12. Park, J. S., O'Brien, J. C., Cai, C. J., et al. (2023). [Generative Agents: Interactive Simulacra of Human Behavior](https://arxiv.org/pdf/2304.03442). UIST.
13. Robertson, S. and Zaragoza, H. (2009). [The Probabilistic Relevance Framework: BM25 and Beyond](https://staff.city.ac.uk/~sbrp622/papers/foundations_bm25_review.pdf). Foundations and Trends in IR.
14. Sarthi, P., Abdullah, S., Tuli, A., et al. (2024). [RAPTOR: Recursive Abstractive Processing for Tree-Organized Retrieval](https://arxiv.org/abs/2401.18059). ICLR.
15. Shi, Y., Qian, Y., Zhang, H., Shen, B. and Gu, X. (2025). [LongCodeZip: Compress Long Context for Code Language Models](https://arxiv.org/abs/2510.00446). ASE.
16. Sisman, B. and Kak, A. C. (2012). [Incorporating Version Histories in Information Retrieval Based Bug Localization](https://bvbvf1.bib-bvb.de/vufind/PrimoRecord/cdi_ieee_primary_6224299). MSR.
17. Xia, C. S., Deng, Y., Dunn, S. and Zhang, L. (2024). [Agentless: Demystifying LLM-based Software Engineering Agents](https://arxiv.org/html/2407.01489v2). arXiv.
18. Zhou, J., Zhang, H. and Lo, D. (2012). [Where Should the Bugs Be Fixed? More Accurate Information Retrieval-Based Bug Localization Based on Bug Reports](https://works.bepress.com/david_lo/73). ICSE.
19. Zimmermann, T., Weißgerber, P., Diehl, S. and Zeller, A. (2004). [Mining Version Histories to Guide Software Changes](https://www.st.cs.uni-saarland.de/papers/icse2004/?lang=en). ICSE.
20. Aider (2023). [Building a better repository map with tree sitter](https://aider.chat/2023/10/22/repomap.html). Blog post.
21. DeepWiki. [Aider: repository mapping](https://deepwiki.com/Aider-AI/aider/4.1-repository-mapping). Third-party code walkthrough of `aider/repomap.py`.
22. Anthropic. [Pricing: prompt caching](https://docs.anthropic.com/en/docs/about-claude/pricing). Documentation.
23. SWE-Adept (2026). [Two-agent localisation and resolution with code skeletons](https://arxiv.org/html/2603.01327v1). arXiv.
24. DiffContext. [Context compiler for LLM coding agents](https://mcpservers.org/servers/trakshan-mishra/diffcontext). MCP server listing.
25. Lindenbauer, T., Slinko, I., Felder, L., Bogomolov, E. and Zharov, Y. (2025). [The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management](https://arxiv.org/abs/2508.21433). DL4C workshop.
26. Wang, Y., et al. (2026). [SWE-Pruner: Self-Adaptive Context Pruning for Coding Agents](https://arxiv.org/abs/2601.16746). arXiv:2601.16746. Its successor, SWE-Pruner Pro (Wang et al., 2026b, [arXiv:2607.18213](https://arxiv.org/abs/2607.18213)), describes it as attaching a separate code classifier.
27. Kovács, Á. (2026). [Squeez: Task-Conditioned Tool-Output Pruning for Coding Agents](https://arxiv.org/abs/2604.04979). arXiv:2604.04979.
28. Weinberger, S. and Hozez, A. (2026). [Token Reduction Is Not Cost Reduction: An Empirical Study of End-to-End Efficiency in API-Based Coding Agents](https://arxiv.org/pdf/2607.12161). arXiv:2607.12161.
29. Zhang, C. (2026). [Claude Context: Reduce Claude Code Token Usage with Milvus-Powered Code Retrieval](https://milvus.io/pt/blog/claude-context-reduce-claude-code-token-usage.md). Milvus blog (vendor benchmark).
30. Serena. [Semantic code retrieval and editing toolkit for coding agents](https://github.com/dsyme/serena). GitHub repository.
31. wmedia (2026). [Claude Code keeps rereading the same file: cut the repeated tokens](https://wmedia.es/en/tips/claude-code-rereading-same-file-tokens). Claude Code Hub tip #271.
32. Claude Code hooks: `updatedToolOutput` for all tools, as summarised in [Scripps AI enablement guide: hooks](https://scripps-ai-enablement.github.io/sci-ai-enabler/guide/advanced/hooks.html), citing the Claude Code changelog (May 2026).
33. Anthropic. [Pricing](https://platform.claude.com/docs/en/about-claude/pricing?hl=en) (model prices and cache-read multipliers). Documentation, accessed 5 December 2026.
34. Chen, L., Zaharia, M. and Zou, J. (2023). [FrugalGPT: How to Use Large Language Models While Reducing Cost and Improving Performance](https://arxiv.org/abs/2305.05176). arXiv:2305.05176.
35. Ong, I., Almahairi, A., Wu, V., et al. (2025). [RouteLLM: Learning to Route LLMs with Preference Data](https://arxiv.org/abs/2406.18665v4). ICLR.
36. Anthropic (2026). [The advisor strategy: Give agents an intelligence boost](https://claude.com/resources/articles/the-advisor-strategy). Article.
37. Claude Code documentation. [Settings reference](https://code.claude.com/docs/en/settings-reference) (`advisorModel`, `effortLevel`, `promptCacheTtl`).
38. PointFive (2026). [AI Efficiency Benchmark: runs, ledgers and costs](https://github.com/PointFiveLabs/ai-efficiency-benchmark). Dataset, CC BY 4.0.
39. Callan, J. P., Lu, Z. and Croft, W. B. (1995). [Searching Distributed Collections with Inference Networks](https://ir.webis.de/anthology/1995.sigirconf_conference-95.4). SIGIR, 21–28.
40. Si, L. and Callan, J. (2003). [Relevant Document Distribution Estimation Method for Resource Selection](https://ir.webis.de/anthology/2003.sigirconf_conference-2003.41). SIGIR.
41. Larkey, L. S., Connell, M. E. and Callan, J. (2000). [Collection Selection and Results Merging with Topically Organized U.S. Patents and TREC Data](https://maroo.cs.umass.edu/pub/web/getpdf.php?id=215). CIKM.
42. Balog, K. (2013). [Collection and Document Language Models for Resource Selection](https://trec.nist.gov/pubs/trec22/papers/uis-federated.pdf). TREC Federated Web Search track.
43. Arampatzis, A., Kamps, J. and Robertson, S. (2009). [Where to Stop Reading a Ranked List? Threshold Optimization using Truncated Score Distributions](https://dare.uva.nl/id/a874f6a0-2d62-40de-b24f-6f0608f39fbe). SIGIR.
44. Bahri, D., Tay, Y., Zheng, C., Metzler, D. and Tomkins, A. (2020). [Choppy: Cut Transformer for Ranked List Truncation](https://arxiv.org/abs/2004.13012). SIGIR.
45. Shtok, A., Kurland, O., Carmel, D., Raiber, F. and Markovits, G. (2012). [Predicting Query Performance by Query-Drift Estimation](https://doi.org/10.1145/2180868.2180873). ACM Transactions on Information Systems 30(2).
46. Lavrenko, V. and Croft, W. B. (2001). [Relevance-Based Language Models](https://doi.org/10.1145/383952.383972). SIGIR.
47. Zhang, X., Xin, J., Yates, A. and Lin, J. (2021). [Bag-of-Words Baselines for Semantic Code Search](https://aclanthology.org/2021.nlp4prog-1.10). NLP4Prog workshop.
48. Pyserini documentation: [sparse retrieval and RM3 defaults](https://deepwiki.com/castorini/pyserini/3.1-sparse-retrieval-(bm25)) (`set_rm3(fb_terms=10, fb_docs=10, original_query_weight=0.5)`).
49. Lindenbauer, T., Slinko, I., Felder, L., Bogomolov, E. and Zharov, Y. (2025). [The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management](https://arxiv.org/abs/2508.21433). DL4C workshop at NeurIPS.
