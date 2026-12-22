<picture class="cttir-readme-logo"><source class="cttir-logo-dark-source" media="(prefers-color-scheme: dark)" srcset="assets/branding/logo-with-name-dark.png" /><img src="assets/branding/logo-with-name.png" alt="metadata-mender logo" align="right" width="120" height="120" /></picture>

# Metadata Mender

[![DOI](https://zenodo.org/badge/DOI/10.5281/zenodo.21889980.svg)](https://doi.org/10.5281/zenodo.21889980)

A Zotero 9–11 plugin that reconciles and completes item metadata by looking up the
item's **DOI**, **PMID**, or **CRAN package id** against eight free databases —
**PubMed (NCBI E-utilities)**, **OpenAlex**, **Crossref**, **Semantic Scholar**,
**OpenAIRE** (grey literature), **Unpaywall**, **CORE**, and **CRAN** (R
packages, via METACRAN) — and merges the results back onto the item. It also
records the current **citation count** and **OpenAlex 2-year mean
citedness** with a date stamp, and surfaces the **Open Access PDF link** when
available.

## What it does

- Right-click one or more items → **Mend metadata (DOI/PMID lookup)**.
  The menu item is hidden automatically when no regular item is selected.
- For each item it reads the DOI (from the DOI field or `Extra`) and PMID
  (from `Extra`), queries the configured sources, and fills in or corrects:
  title, date, journal/publication title, volume, issue, pages, ISSN,
  abstract, URL, publisher, and authors.
- If the item has neither a DOI nor a PMID, the plugin can optionally fall
  back to a Crossref bibliographic search. This is **off by default**. Adoption
  requires one distinct DOI among candidates with a near-identical title
  (Jaccard ≥ 0.92), matching first-author surname, publication title and item
  type, and publication year within one year. Missing evidence means no match.
- Items are processed in parallel (configurable, default 4 workers). Per-source
  rate limits are still respected, so a batch only goes faster where one source
  is idle while another is waiting.
- A progress popup ticks per item and can be cancelled with **Esc**.
- Items that get changes are tagged according to the configured tag policy:
  - *Latest run* (default) — single `mended:YYYY-MM-DD` tag, replacing any
    previous automatic date tag on that item. Manual tags are preserved.
  - *Full history* — accumulates one `mended:YYYY-MM-DD` tag per run date.
  - *Stable* — a single `mended` tag without a date.
- Per-item errors (after retries) are shown inline in the progress popup —
  up to five with their failure reasons, plus a "…and N more" line when
  truncated. Sanitized failure details go to **Help → Debug Output**.

### Extra-field lines written

The plugin writes these structured lines to `Extra`. Stable identifiers are
appended once; temporal data is rewritten on every run with today's date.

| Line               | Behaviour | Source |
|--------------------|-----------|--------|
| `PMID: <id>`       | Append once | discovered from PubMed or Semantic Scholar |
| `PMCID: PMC<id>`   | Append once | OpenAlex, PubMed, or Semantic Scholar |
| `arXiv: <id>`      | Append once | Semantic Scholar |
| `OpenAlex: W<id>`  | Append once | OpenAlex |
| `Citations: <n> [<source>, YYYY-MM-DD]` | Rewritten every run | OpenAlex preferred; falls back to Crossref or Semantic Scholar |
| `OpenAlex 2yr mean citedness: <x.xx> [OpenAlex 2yr mean citedness, YYYY-MM-DD]` | Rewritten every run | Identity-checked OpenAlex venue lookup; refreshed each UTC day |
| `OA-URL: <url>`    | Rewritten every run | Cascade — OpenAlex → Unpaywall → OpenAIRE → CORE |
| `Provenance: YYYY-MM-DD — field:source, …` | Rewritten on any change | derived from the actual merges performed |

Citation count is pinned to OpenAlex (with a fallback) so the time series
stays comparable across runs.

## Sources, keys, and rate limits

All keys are **optional**. Configure them in
**Zotero → Settings → Metadata Mender**.

| Source           | Works without a key?              | What a key/email buys you |
|------------------|-----------------------------------|---------------------------|
| PubMed           | Yes (3 requests/sec)              | An NCBI API key raises the limit to 10 requests/sec. |
| OpenAlex         | Single DOI/PMID lookups are free  | An API key is required beyond the free daily allowance and raises throughput. |
| Crossref         | Yes                               | A contact email (`mailto`) joins the faster *polite pool*. A *Crossref Plus* token unlocks the premium pool. |
| Semantic Scholar | Yes (~1 req/sec, shared)          | An API key reserves headroom and raises the throttle. |
| OpenAIRE         | Yes                               | Broad coverage of grey literature (theses, reports, working papers, repository deposits) — especially European/funded research. |
| Unpaywall        | Requires the contact email only   | Best-in-class discovery of open-access PDFs (especially repository copies). No API key. |
| CORE             | **No** (anonymous budget is too small to be useful) | A free API key unlocks the 10 tokens/minute tier and gives access to direct full-text PDF URLs. |
| CRAN (METACRAN)  | Yes                               | Resolves R-package metadata (Title, Description, Version, Authors, Date, License, URL). |

## Source priority

Default order: `pubmed,openalex,crossref,semanticscholar,openaire,unpaywall,core,cran`.

The first verified source with a non-empty value for a field wins. If providers
return conflicting stable identifiers, the item is left unchanged for review.
Only an explicit **Overwrite** setting allows replacing reviewed fields.
OpenAIRE uses the [Graph v3 API](https://graph.openaire.eu/docs/apis/graph-api/overview/). PubMed and
OpenAlex are queried first because they have the highest signal for the
biomedical items most users curate; the others fill gaps. Citation count is
pinned to OpenAlex regardless of priority (with a fallback). The separately
labelled 2-year mean citedness comes from OpenAlex; it is not a journal impact
factor. Existing manual or legacy `Impact Factor:` lines are preserved. Conflicting
  stable identifiers in Extra are retained in fill mode, including duplicate lines.

The plugin adapts its request pacing automatically based on which keys are
present. On HTTP **429** or **5xx** it retries up to twice, honouring
`Retry-After` up to 30 seconds per retry. Longer server delays stop that lookup.
Each request times out after 30 seconds; redirects are refused. **404** means
"no record". Exact returned identifiers are checked before any merge.

Where to get keys:

- **OpenAlex** — free account at <https://openalex.org/settings/api>
- **NCBI** — free, under your account at <https://www.ncbi.nlm.nih.gov/account/>
- **Semantic Scholar** — request at <https://www.semanticscholar.org/product/api>
- **CORE** — free, register at <https://core.ac.uk/services/api>
- **Crossref Plus** — paid; only if you have a subscription
- **Unpaywall** — no key; uses the contact email you already set for Crossref
- **OpenAIRE** — no key required
- **CRAN (METACRAN)** — no key required

## R packages (CRAN)

To mend a software item that represents an R package, give it one of:

- A URL like `https://cran.r-project.org/package=ggplot2` in the Zotero **URL**
  field; the package name is parsed automatically.
- A line `CRAN: ggplot2` in **Extra**.

The plugin then queries METACRAN (`crandb.r-pkg.org`) for the package's
DESCRIPTION and fills in title (package name), abstract (Description), date
(Date/Publication), authors (parsed from the DESCRIPTION Author field, with
`[role]` tags and ORCID parentheticals stripped), version, programming
language ("R"), publisher (CRAN), and URL (the CRAN package page). It also
writes `License:`, `Upstream-URL:`, and `CRAN:` lines to Extra.

If your item type isn't `computerProgram`, the version is stashed as a
`Version:` line in Extra rather than dropped.

## Settings

- **Contact email (mailto)** — used in the User-Agent, Crossref's polite-pool
  query, and as the required identifier for Unpaywall. Setting it also enables
  the Unpaywall source.
- **Source priority** — comma-separated, highest first. Default
  `pubmed,openalex,crossref,semanticscholar,openaire,unpaywall,core,cran`. The first
  verified source that supplies a field wins. Citation metrics are special: see above.
- **Update mode**
  - *Fill empty fields only* (default) — never touches standard fields you
    already have.
  - *Overwrite existing fields* — replaces existing values with the
    highest-priority source's value.
- **Look up DOI by title when item has no DOI/PMID** — off by default. Enable
  only for records with an author, year, publication title and supported type.
- **Abbreviate author first names to initials** — off by default. Fill mode
  preserves existing creator names even when this option is enabled.
- **Mended-tag policy** — *latest* / *history* / *stable* (see above).
- **Parallel items per batch** — 1 to 12, default 4. Higher is only helpful
  when you have keys that raise the per-source RPS budgets.
- Citation count, mean citedness, OA URL, and provenance are updated on each
  run regardless of update mode (they are time-stamped readings, not stable
  bibliographic metadata).
- For item types that don't expose a Zotero `DOI` field (books, theses, …) a
  discovered DOI is written as `DOI:` in `Extra` instead of being silently
  dropped.

## Run summary

After each batch the progress popup reports:

`Done. N updated, N unchanged, N skipped, N not found, N errored.`

- **updated** — at least one field or Extra line changed (and a
  `mended:YYYY-MM-DD` tag was added).
- **unchanged** — sources answered but had nothing new to add.
- **skipped** — no usable identifier, a protected or edited item, or cancellation.
- **not found** — every queried source returned 404 (work not indexed).
- **errored** — no verified metadata was available, identity checks failed, or a
  save failed. Partial source failures also appear even when another source updated the item.

Press **Esc** to cancel pending work. A response arriving after cancellation
will not be applied; a save already underway may finish. The summary reads
"Cancelled. …" with whatever was accumulated so far.

Read-only libraries, trashed items, and items with pending edits are skipped.
If an item changes while metadata is fetched, it is skipped for review. Failed
saves reload the original stored state. Existing saved settings are preserved
on upgrade: check **Update mode** if an earlier version enabled overwrite.

## Install

The **0.6.2** candidate targets Zotero 9 through 11. Linux desktop checks
covered all three major versions using disposable libraries. Start with **Fill
empty fields only** in a test profile. The GitHub installer is unpublished.

1. Build and verify `metadata-mender-0.6.2.xpi` as described in **Build from source**.
2. In Zotero: **Tools → Plugins → gear icon → Install Plugin From File…**
3. Select the `.xpi`. Restart Zotero if prompted.

## Documentation

Published guide: <https://cttir.github.io/metadata-mender/>. The local
`docs/index.qmd` includes the current candidate changes until the site is published.

## Build from source

Prerequisites: Python 3.9 or later for packaging; Node.js 24 or later for tests.
No dependency installation is needed. From the repository root:

```bash
node --test tests/*.test.js
python3 -m unittest discover -s tests -p 'test_*.py' -v
./build.sh
python3 tools/build.py --check metadata-mender-0.6.2.xpi
```

Produces the current XPI deterministically and verifies its runtime files against source.
`--check-source` reports whether the checksum also matches existing update metadata; it does not qualify a release.
CI and the tag-triggered release job both require a matching checksum.
The root `update.json` describes the candidate. Identical rebuilds reuse the existing
artifact. A different artifact at the same path is preserved and causes an error.
Use a separate output directory or increment the version after source changes.
Runtime symlinks and output directories inside source subdirectories are refused. Install this local XPI using
the steps above, then first try one disposable reference in a separate library
with **Fill empty fields only** selected.

## Tests

```bash
node --test tests/*.test.js
```

Tests exercise reconciliation, identity mismatches, stale and protected items,
cancellation, save rollback, credential-safe errors, Extra preservation, strict
title matching, helpers, and reproducible packaging. They use a VM with a Zotero
data-model stub, so they do not establish desktop UI compatibility. CI runs the
same checks and verifies the XPI; see the audit record for observed local results.

## Release

Version 0.6.2 and `update.json` describe a prepared local candidate. No release
or tag was created by this audit. After desktop qualification and release approval:

1. Run all tests, build the XPI, and run `python3 tools/build.py --check` on it.
   Confirm the version, release-tag URL and SHA-256 in `update.json` match exactly.
2. Push the matching `v0.6.2` tag. The existing CI release job builds and attaches
   the XPI. Download that actual asset and verify its SHA-256 before offering it
   as an update.
3. The Quarto site serves the separate `docs/update.json` file. Keep its update
   list empty until the released asset is verified. For the approved release,
   copy the verified offer into that file and change the feed test to check the
   released hash and URL. Render the site and verify the deployed feed and asset.

## Notes & limitations

- Only regular items (not notes/attachments) are processed.
- Items need a DOI, PMID, explicit CRAN package id, or an opted-in verified title match.
- Metadata lookups send the selected identifiers to configured services. Optional
  title search sends the title and first author to Crossref; email and keys are
  sent to their providers. Credentials remain in Zotero preferences.
- Zotero's own HTTP debug output may include lookup identifiers, titles, and
  contact email. Review logs before sharing them. Plugin error messages redact
  request URLs and credential values.
- An identifier match does not prove the local reference is correct: conflicting
  titles or authors are refused. Review source metadata before enabling overwrite.
- Conflicting native/Extra identifiers and malformed identifiers are skipped for
  review before any lookup. CRAN URL detection requires the actual CRAN host.
- Run Mender before a Zotero Library Workbench extraction/audit. Close Zotero for
  Workbench operations and regenerate correction plans after library changes.
  Do not run competing metadata writers at the same time.
- OpenAlex abstracts are reconstructed from its inverted-index format; Crossref
  abstracts are stripped of JATS XML tags.
- Author name parsing is heuristic (especially for PubMed's "Surname IN" form);
  spot-check author fields after a bulk run in *overwrite* mode.
- OpenAlex 2-year mean citedness is a distinct metric, not the Clarivate JIF.
  Items without an indexed venue do not receive this line.
- The bundled icons in `content/icons/` use the CTTIR Coder Edition v5 symbol.

## How to cite

If Metadata Mender contributes to a publication, please cite it.

**BibTeX**

```bibtex
@software{heller_metadata_mender_2026,
  author  = {Heller, Raban},
  title   = {Metadata Mender: a Zotero plugin for reconciling item
             metadata against PubMed, OpenAlex, Crossref, Semantic
             Scholar, OpenAIRE, Unpaywall, CORE, and CRAN},
  year    = {2026},
  version = {0.6.2},
  url     = {https://github.com/CTTIR/metadata-mender},
  license = {MIT}
}
```

**APA**

> Heller, R. (2026). *Metadata Mender: a Zotero plugin for reconciling item
> metadata against PubMed, OpenAlex, Crossref, Semantic Scholar, OpenAIRE,
> Unpaywall, CORE, and CRAN* (Version 0.6.2) [Computer software].
> https://github.com/CTTIR/metadata-mender

The historical citation below describes 0.1.0. The 0.6.2 candidate remains unpublished.

## Links

- Documentation: <https://cttir.github.io/metadata-mender/>
- Issues: <https://github.com/CTTIR/metadata-mender/issues>
- Releases: <https://github.com/CTTIR/metadata-mender/releases>

## License

[MIT](LICENSE).

## Archived citation

The repository records this earlier citation.

> Heller, R. (2026). *Metadata Mender: Reconciling Zotero item metadata against public bibliographic services* (Version 0.1.0) [Computer software]. Zenodo. https://doi.org/10.5281/zenodo.21889980

DOI: [10.5281/zenodo.21889980](https://doi.org/10.5281/zenodo.21889980)

## Use of LLM tools

Where applicable, LLM tools were used for narrowly defined, non-authorial tasks:
copyediting, prose refinement, Markdown/LaTeX formatting, boilerplate scaffolding
(such as CI configurations and build scripts), and code refactoring. Tools included
[Chat AI](https://kisski.gwdg.de/leistungen/2-02-llm-service/), the KISSKI
(GWDG) service, and self-hosted **Mistral Small (24B, Apache-2.0)** served through
a local **vLLM architecture** on an Ubuntu Linux workstation with Intel
processors and NVIDIA GPUs. Self-hosted use also includes models that were
further trained (fine-tuned) or weight-edited in-house for specific tasks.
All self-hosted models ran locally, with no data sent to third parties.

All scientific claims, methodological choices, analyses, interpretations and
conclusions remain the authors' own. Where applicable, LLM-generated material
must be reviewed and revised before inclusion, and references must be verified
against their DOI, arXiv ID or ISBN.

Local software setup: vLLM with Python/PyTorch, plus R and RStudio.

## Branding

The supplied CTTIR Coder Edition v5 artwork and its editable R source are in
[`tools/branding`](tools/branding/README.md). Use that renderer to reproduce
the primary badge, alternate editions, and platform icons.


### Optional native Zotero qualification

After building an XPI, run the explicit desktop check against an installed host:

```sh
python3 tools/test_zotero.py --zotero /Applications/Zotero.app/Contents/MacOS/zotero \
  --xpi /absolute/path/to/the-built-plugin.xpi --output /tmp/new-plugin-evidence
```

The output directory must be new. The runner checks packaged bytes against this checkout, creates a fresh profile and synthetic data directory, verifies those actual paths inside Zotero, exercises real database operations and addon lifecycle, then stops only its owned child process group. Existing/default profiles are refused. Logs, exact host version, source/artifact hashes and fixture results remain in the output directory. No release is created and normal tests never launch or install the plugin.

Bundled Word/LibreOffice installers, automatic sync, connector server, update checks, streaming, translator updates and retraction checks are disabled in the disposable profile. Fixture provider responses are local; these settings are not an operating-system network sandbox. The launcher supports macOS and Linux; Linux requires a display such as a separately managed Xvfb session. Actual host support must be qualified on each target version; the Linux checks included Zotero 10.0.10 and 11.0. Python/Node unit tests remain separate from this opt-in desktop check.

Fluent registration uses the constructors exposed by the actual Zotero window, retries when a window becomes available, and unregisters its source on unload. The shipped strings are English; hosts without the Fluent API retain the explicit English fallback.
