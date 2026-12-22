/* eslint-disable no-undef */
// Metadata Mender — core module.
// Loaded into the plugin sandbox by bootstrap.js; `Zotero` and `rootURI` are injected.

Zotero.MetadataMender = {
  id: null,
  version: null,
  rootURI: null,
  initialized: false,
  addedElementIDs: [],
  _sourceCache: {},
  _popupHandlers: [],
  _cancelRequested: false,
  _running: false,
  _processing: new Set(),

  PREFS: {
    openalexKey: "extensions.metadata-mender.openalexKey",
    ncbiKey: "extensions.metadata-mender.ncbiKey",
    crossrefMailto: "extensions.metadata-mender.crossrefMailto",
    crossrefPlusToken: "extensions.metadata-mender.crossrefPlusToken",
    semanticScholarKey: "extensions.metadata-mender.semanticScholarKey",
    coreKey: "extensions.metadata-mender.coreKey",
    sourcePriority: "extensions.metadata-mender.sourcePriority",
    overwriteMode: "extensions.metadata-mender.overwriteMode",
    initialsGivenNames: "extensions.metadata-mender.initialsGivenNames",
    titleFallback: "extensions.metadata-mender.titleFallback",
    tagPolicy: "extensions.metadata-mender.tagPolicy",
    concurrency: "extensions.metadata-mender.concurrency",
  },

  init({ id, version, rootURI }) {
    if (this.initialized) return;
    this.id = id;
    this.version = version;
    this.rootURI = rootURI;
    this._stopped = false;
    this._setDefaultPrefs();
    this.RateLimiter.reset();
    this._sourceCache = {};
    this._popupHandlers = [];
    this.initialized = true;
  },

  shutdown() {
    this._stopped = true;
    this._cancelRequested = true;
    this.initialized = false;
  },

  _setDefaultPrefs() {
    const setIfUnset = (key, val) => {
      if (Zotero.Prefs.get(key, true) === undefined) {
        Zotero.Prefs.set(key, val, true);
      }
    };
    setIfUnset(this.PREFS.openalexKey, "");
    setIfUnset(this.PREFS.ncbiKey, "");
    setIfUnset(this.PREFS.crossrefMailto, "");
    setIfUnset(this.PREFS.crossrefPlusToken, "");
    setIfUnset(this.PREFS.semanticScholarKey, "");
    setIfUnset(this.PREFS.coreKey, "");
    setIfUnset(
      this.PREFS.sourcePriority,
      "pubmed,openalex,crossref,semanticscholar,openaire,unpaywall,core,cran"
    );
    setIfUnset(this.PREFS.overwriteMode, "fill");
    setIfUnset(this.PREFS.initialsGivenNames, false);
    setIfUnset(this.PREFS.titleFallback, false);
    setIfUnset(this.PREFS.tagPolicy, "latest");
    setIfUnset(this.PREFS.concurrency, 4);

    // Existing choices are preserved; an update must never enable overwrites.

  },

  getPref(key) {
    return Zotero.Prefs.get(key, true);
  },

  // =========================================================================
  // Rate limiting — per source. Token-spacing scheduler with adaptive RPS.
  // =========================================================================
  RateLimiter: {
    _queues: {},

    _rps(source) {
      const M = Zotero.MetadataMender;
      switch (source) {
        case "openalex":
          return 10;
        case "pubmed":
          return M.getPref(M.PREFS.ncbiKey) ? 10 : 3;
        case "crossref":
          return M.getPref(M.PREFS.crossrefPlusToken) ? 50 : 20;
        case "semanticscholar":
          return M.getPref(M.PREFS.semanticScholarKey) ? 5 : 1;
        case "openaire":
          // OpenAIRE doesn't publish a public per-second cap; stay courteous.
          return 10;
        case "core":
          // CORE: ~10 tokens/minute unauthenticated (effectively unusable);
          // 10 tokens/minute on the free tier with a key. Stay well under.
          return 1 / 6;
        case "unpaywall":
          // Generous limits; stay polite.
          return 10;
        case "cran":
          // METACRAN (crandb.r-pkg.org) is community-hosted; stay conservative.
          return 5;
        default:
          return 2;
      }
    },

    reset() {
      this._queues = {};
    },

    async schedule(source, fn) {
      const minInterval = 1000 / this._rps(source);
      if (!this._queues[source]) {
        this._queues[source] = { last: 0, chain: Promise.resolve() };
      }
      const q = this._queues[source];
      const run = q.chain.then(async () => {
        const now = Date.now();
        const wait = Math.max(0, q.last + minInterval - now);
        if (wait > 0) await Zotero.Promise.delay(wait);
        q.last = Date.now();
        return fn();
      });
      q.chain = run.catch(() => {});
      return run;
    },
  },

  // =========================================================================
  // HTTP helper — 2xx → body, 404 → null, 429/5xx → retry honouring Retry-After.
  // =========================================================================
  async _get(url, headers = {}, attempt = 1) {
    if (this._cancelRequested) throw new Error("Operation cancelled");
    const host = /^https:\/\/([^/?#]+)(?:[/?#]|$)/i.exec(url);
    const allowed = new Set(["api.openalex.org", "api.crossref.org", "eutils.ncbi.nlm.nih.gov",
      "api.semanticscholar.org", "api.openaire.eu", "api.core.ac.uk", "api.unpaywall.org", "crandb.r-pkg.org"]);
    if (!host || !allowed.has(host[1].toLowerCase())) throw new Error("Unapproved metadata endpoint");
    let xhr;
    try {
      xhr = await Zotero.HTTP.request("GET", url, {
        headers: Object.assign({ "User-Agent": this._userAgent() }, headers),
        responseType: "json", timeout: 30000, successCodes: false,
        errorDelayMax: 0, noRetryOnThrottle: true, anon: true,
        followRedirects: false,
      });
    } catch (_) {
      // Transport errors may include a URL/API key; never pass their text on.
      throw new Error(`Metadata request failed (${host[1]})`);
    }
    if (this._cancelRequested) throw new Error("Operation cancelled");
    const status = xhr.status;
    if (status >= 200 && status < 300) {
      if (!xhr.response || typeof xhr.response !== "object" || Array.isArray(xhr.response)) {
        throw new Error(`Invalid metadata response (${host[1]})`);
      }
      return xhr.response;
    }
    if (status === 404) return null;
    if ((status === 429 || (status >= 500 && status < 600)) && attempt < 3) {
      const ra = xhr.getResponseHeader ? xhr.getResponseHeader("Retry-After") : null;
      const wait = this._parseRetryAfter(ra) ?? Math.pow(2, attempt) * 1000;
      if (wait <= 30000) {
        await Zotero.Promise.delay(wait);
        return this._get(url, headers, attempt + 1);
      }
    }
    throw new Error(`HTTP ${status} (${host[1]})`);
  },

  _parseRetryAfter(value) {
    if (!value) return null;
    const n = parseFloat(value);
    if (Number.isFinite(n) && /^\s*\d+(?:\.\d+)?\s*$/.test(value)) return Math.max(0, n * 1000);
    const t = Date.parse(value);
    if (!isNaN(t)) return Math.max(0, t - Date.now());
    return null;
  },

  _userAgent() {
    const mailto = this.getPref(this.PREFS.crossrefMailto);
    const tail = mailto ? `; mailto:${mailto})` : ")";
    return `MetadataMender/${this.version || "0.1.0"} (https://github.com/CTTIR/metadata-mender${tail}`;
  },

  _today() {
    return new Date().toISOString().slice(0, 10);
  },

  // Replace (or append) a `Key: value` line in an Extra blob. Case-insensitive
  // on the key. Drops duplicate keys.
  _upsertExtraLine(extra, key, value) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("^\\s*" + escaped + "\\s*:", "i");
    const separator = ((extra || "").match(/\r\n|[\n\r\u2028\u2029]/) || ["\n"])[0];
    const lines = (extra || "").split(/\r\n|[\n\r\u2028\u2029]/);
    const out = [];
    let replaced = false;
    for (const l of lines) {
      if (re.test(l)) {
        if (!replaced) {
          out.push(`${key}: ${value}`);
          replaced = true;
        }
      } else {
        out.push(l);
      }
    }
    if (!replaced) out.push(`${key}: ${value}`);
    while (out.length && out[0] === "") out.shift();
    while (out.length && out[out.length - 1] === "") out.pop();
    return out.join(separator);
  },

  _appendExtraLineIfMissing(extra, key, value) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("^\\s*" + escaped + "\\s*:", "im");
    if (re.test(extra || "")) return extra;
    const prefix = (extra && extra.length) ? extra + "\n" : "";
    return prefix + `${key}: ${value}`;
  },

  // Drop a `Key: value` line from an Extra blob (case-insensitive on the key).
  // Used to de-duplicate once a value has been promoted to a native field.
  _removeExtraLine(extra, key) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp("^\\s*" + escaped + "\\s*:", "i");
    const separator = ((extra || "").match(/\r\n|[\n\r\u2028\u2029]/) || ["\n"])[0];
    const lines = (extra || "").split(/\r\n|[\n\r\u2028\u2029]/).filter((l) => !re.test(l));
    while (lines.length && lines[0] === "") lines.shift();
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    return lines.join(separator);
  },

  // Map common ISO 639-2 codes (as PubMed returns) to the ISO 639-1 codes
  // Zotero/CSL prefer. Anything unrecognised passes through unchanged.
  _normalizeLang(v) {
    if (!v) return v;
    const s = String(v).trim().toLowerCase();
    const map = {
      eng: "en", fre: "fr", fra: "fr", ger: "de", deu: "de", spa: "es",
      ita: "it", por: "pt", dut: "nl", nld: "nl", rus: "ru", chi: "zh",
      zho: "zh", jpn: "ja", kor: "ko", ara: "ar", pol: "pl", swe: "sv",
    };
    return map[s] || v;
  },

  // Jaccard similarity on lowercased word tokens (≥3 chars). Used by the
  // title-fallback DOI search.
  _titleSimilar(a, b) {
    const tokenize = (s) =>
      new Set(
        String(s || "")
          .toLowerCase()
          .normalize("NFKD").replace(/\p{M}/gu, "")
          .replace(/[^\p{L}\p{N}\s]/gu, " ")
          .split(/\s+/)
          .filter((t) => t.length > 2)
      );
    const ta = tokenize(a);
    const tb = tokenize(b);
    if (!ta.size || !tb.size) return 0;
    let inter = 0;
    for (const t of ta) if (tb.has(t)) inter++;
    const union = new Set([...ta, ...tb]).size;
    return union ? inter / union : 0;
  },

  // Reuse only identity-checked venue readings from the same UTC day.
  async _getOpenAlexSource(sid) {
    if (typeof sid !== "string" || !/^S\d+$/.test(sid)) return null;
    const today = this._today();
    const cached = this._sourceCache[sid];
    if (cached && cached.day === today) {
      return cached.data;
    }
    const key = this.getPref(this.PREFS.openalexKey);
    let url = `https://api.openalex.org/sources/${encodeURIComponent(sid)}`;
    const headers = key ? { Authorization: "Bearer " + key } : {};
    try {
      const data = await this.RateLimiter.schedule("openalex", () => this._get(url, headers));
      if (data && data.id !== `https://openalex.org/${sid}`) {
        throw new Error("OpenAlex source identity missing or differs");
      }
      this._sourceCache[sid] = { day: today, data: data || null };
    } catch (e) {
      Zotero.debug("Metadata Mender: openalex venue lookup failed: " + e);
      return null;
    }
    return this._sourceCache[sid].data;
  },

  // =========================================================================
  // Identifier extraction
  // =========================================================================
  _extraIdentifiers(item, field) {
    const marker = new RegExp("^\\s*" + field + "\\s*:\\s*(.*)$", "i");
    return (item.getField("extra") || "").split(/[\r\n\u2028\u2029]/)
      .map(line => marker.exec(line)).filter(Boolean).map(match => match[1].trim());
  },

  _getDOI(item) {
    const native = this._validField(item, "DOI") && item.getField("DOI");
    const doi = native || this._extraIdentifiers(item, "DOI")[0];
    return doi ? this._normalizeDOI(doi) : null;
  },

  _normalizeDOI(doi) {
    return doi
      .trim()
      .replace(/^https?:\/\/(dx\.)?doi\.org\//i, "")
      .replace(/^doi:\s*/i, "");
  },

  _getPMID(item) {
    const native = this._validField(item, "PMID") && item.getField("PMID");
    return native ? String(native).trim() : this._extraIdentifiers(item, "PMID")[0] || null;
  },

  _normalizePMCID(value) {
    if (typeof value !== "string") return null;
    const text = value.trim();
    const plain = /^PMC([1-9]\d*)$/i.exec(text);
    if (plain) return `PMC${plain[1]}`;
    // OpenAlex's explicit PMCID field also uses the old NCBI article URL
    // without the PMC prefix. Accept only the documented NCBI host/path forms.
    const article = /^https?:\/\/(?:(?:www\.)?ncbi\.nlm\.nih\.gov\/pmc|pmc\.ncbi\.nlm\.nih\.gov)\/articles\/(?:PMC)?([1-9]\d*)\/?$/i.exec(text);
    return article ? `PMC${article[1]}` : null;
  },

  // R package on CRAN — triggered explicitly via a CRAN URL in the URL field
  // or a `CRAN: <name>` line in Extra.  Names can contain dots (e.g. data.table).
  _getCRAN(item) {
    try {
      const url = item.getField("url") || "";
      const m = url.match(/^https?:\/\/cran\.r-project\.org\/(?:package=([A-Za-z][A-Za-z0-9.]*)\/?|web\/packages\/([A-Za-z][A-Za-z0-9.]*)(?:\/(?:index\.html)?)?)(?:[?#].*)?$/i);
      if (m) return m[1] || m[2];
    } catch (e) { /* item type lacks URL field — fine */ }
    return this._extraIdentifiers(item, "CRAN")[0] || null;
  },

  _identifierProblem(item) {
    for (const [field, normalize, valid] of [
      ["DOI", value => this._canonicalDOI(value), /^10\.\d{4,9}\/\S+$/],
      ["PMID", value => String(value).trim(), /^[1-9]\d*$/],
    ]) {
      const values = this._extraIdentifiers(item, field);
      const native = this._validField(item, field) && item.getField(field);
      if (native) values.push(native);
      const normalized = values.map(normalize);
      if (normalized.some(value => !valid.test(value)) || new Set(normalized).size > 1) {
        return field + " identifiers are invalid or conflict; review before lookup";
      }
    }
    const packages = this._extraIdentifiers(item, "CRAN");
    const chosen = this._getCRAN(item);
    if (chosen) packages.push(chosen);
    if (packages.some(value => !/^[A-Za-z][A-Za-z0-9.]*$/.test(value)) || new Set(packages).size > 1) {
      return "CRAN identifiers are invalid or conflict; review before lookup";
    }
    return null;
  },

  // =========================================================================
  // Source clients
  // =========================================================================

  async fetchOpenAlex({ doi, pmid }) {
    const key = this.getPref(this.PREFS.openalexKey);
    let url;
    if (doi) {
      url = `https://api.openalex.org/works/https://doi.org/${encodeURIComponent(doi)}`;
    } else if (pmid) {
      url = `https://api.openalex.org/works/pmid:${encodeURIComponent(pmid)}`;
    } else {
      return null;
    }
    const headers = key ? { Authorization: "Bearer " + key } : {};

    const data = await this.RateLimiter.schedule("openalex", () => this._get(url, headers));
    if (!data || data.error) return null;

    const rec = {
      title: data.title || data.display_name,
      DOI: data.doi ? this._normalizeDOI(data.doi) : undefined,
      date: data.publication_date,
      url: data.primary_location && data.primary_location.landing_page_url,
    };
    const host = data.primary_location && data.primary_location.source;
    if (host) {
      rec.journal = host.display_name;
      if (host.issn_l) rec.ISSN = host.issn_l;
      if (host.id) rec._sourceId = host.id.split("/").pop();
    }
    if (data.language) rec.language = this._normalizeLang(data.language);
    if (typeof data.cited_by_count === "number") rec.citedByCount = data.cited_by_count;
    if (data.ids) {
      const pmidMatch = String(data.ids.pmid || "").match(/(?:\/|^)(\d+)\/?$/);
      if (pmidMatch) rec.PMID = pmidMatch[1];
      if (data.ids.pmcid) {
        const pmcid = this._normalizePMCID(data.ids.pmcid);
        if (pmcid) rec.PMCID = pmcid;
      }
      if (data.ids.openalex) rec.openalexID = String(data.ids.openalex).split("/").pop();
    } else if (data.id) {
      rec.openalexID = String(data.id).split("/").pop();
    }
    const oaLoc = data.best_oa_location;
    if (oaLoc && oaLoc.pdf_url) rec.oaPdfUrl = oaLoc.pdf_url;
    else if (oaLoc && oaLoc.landing_page_url) rec.oaPdfUrl = oaLoc.landing_page_url;
    const bib = data.biblio || {};
    if (bib.volume) rec.volume = bib.volume;
    if (bib.issue) rec.issue = bib.issue;
    if (bib.first_page) {
      rec.pages = bib.last_page ? `${bib.first_page}-${bib.last_page}` : bib.first_page;
    }
    if (Array.isArray(data.authorships) && data.authorships.length) {
      rec.creators = data.authorships.map((a) => {
        const name = (a.author && a.author.display_name) || "";
        return this._splitName(name);
      });
    }
    if (data.abstract_inverted_index) {
      rec.abstractNote = this._reconstructAbstract(data.abstract_inverted_index);
    }
    return rec;
  },

  async fetchCrossref({ doi }) {
    if (!doi) return null;
    let url = `https://api.crossref.org/works/${encodeURIComponent(doi)}`;
    const mailto = this.getPref(this.PREFS.crossrefMailto);
    if (mailto) url += "?mailto=" + encodeURIComponent(mailto);

    const headers = {};
    const plus = this.getPref(this.PREFS.crossrefPlusToken);
    if (plus) headers["Crossref-Plus-API-Token"] = "Bearer " + plus;

    const data = await this.RateLimiter.schedule("crossref", () => this._get(url, headers));
    if (!data || data.status !== "ok" || !data.message) return null;
    const m = data.message;

    const rec = {
      DOI: m.DOI ? this._normalizeDOI(m.DOI) : undefined,
      title: Array.isArray(m.title) && m.title.length ? m.title[0] : undefined,
      journal:
        Array.isArray(m["container-title"]) && m["container-title"].length
          ? m["container-title"][0]
          : undefined,
      volume: m.volume,
      issue: m.issue,
      pages: m.page,
      publisher: m.publisher,
      url: m.URL,
    };
    if (Array.isArray(m.ISSN) && m.ISSN.length) rec.ISSN = m.ISSN[0];
    if (Array.isArray(m["short-container-title"]) && m["short-container-title"].length) {
      rec.journalAbbreviation = m["short-container-title"][0];
    }
    if (m.language) rec.language = this._normalizeLang(m.language);
    const dateParts =
      (m.published && m.published["date-parts"]) ||
      (m["published-print"] && m["published-print"]["date-parts"]) ||
      (m["published-online"] && m["published-online"]["date-parts"]);
    if (dateParts && dateParts[0]) {
      rec.date = dateParts[0]
        .map((n, i) => (i === 0 ? String(n) : String(n).padStart(2, "0")))
        .join("-");
    }
    if (Array.isArray(m.author) && m.author.length) {
      rec.creators = m.author.map((a) => ({
        firstName: a.given || "",
        lastName: a.family || a.name || "",
        creatorType: "author",
      }));
    }
    if (m.abstract) rec.abstractNote = m.abstract.replace(/<[^>]+>/g, "").trim();
    if (typeof m["is-referenced-by-count"] === "number") {
      rec.citedByCount = m["is-referenced-by-count"];
    }
    return rec;
  },

  async fetchPubMed({ pmid, doi }) {
    let id = pmid;
    const key = this.getPref(this.PREFS.ncbiKey);
    const keyParam = key ? "&api_key=" + encodeURIComponent(key) : "";

    if (!id && doi) {
      const searchUrl =
        "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json" +
        "&term=" + encodeURIComponent(doi) + "[DOI]" + keyParam;
      const s = await this.RateLimiter.schedule("pubmed", () => this._get(searchUrl));
      const list = s && s.esearchresult && s.esearchresult.idlist;
      if (list && list.length) id = list[0];
    }
    if (!id) return null;

    const summaryUrl =
      "https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json" +
      "&id=" + encodeURIComponent(id) + keyParam;
    const data = await this.RateLimiter.schedule("pubmed", () => this._get(summaryUrl));
    const doc = data && data.result && data.result[id];
    if (!doc || doc.error) return null;

    const rec = {
      title: doc.title,
      journal: doc.fulljournalname || doc.source,
      volume: doc.volume,
      issue: doc.issue,
      pages: doc.pages,
      date: doc.sortpubdate ? doc.sortpubdate.split(" ")[0].replace(/\//g, "-") : doc.pubdate,
      PMID: doc.uid ? String(doc.uid) : undefined,
    };
    if (Array.isArray(doc.articleids)) {
      const d = doc.articleids.find((x) => x.idtype === "doi");
      if (d) rec.DOI = this._normalizeDOI(d.value);
      const pmc = doc.articleids.find((x) => x.idtype === "pmc" || x.idtype === "pmcid");
      if (pmc) {
        const m = String(pmc.value).match(/PMC\d+/);
        if (m) rec.PMCID = m[0];
      }
    }
    if (doc.issn) rec.ISSN = doc.issn;
    // doc.source is the NLM title abbreviation (e.g. "Cell Transplant").
    if (doc.source) rec.journalAbbreviation = doc.source;
    if (Array.isArray(doc.lang) && doc.lang.length) {
      rec.language = this._normalizeLang(doc.lang[0]);
    }
    if (Array.isArray(doc.authors) && doc.authors.length) {
      rec.creators = doc.authors
        .filter((a) => a && ["Author", "CollectiveName"].includes(a.authtype)
          && typeof a.name === "string" && a.name.trim())
        .map((a) => a.authtype === "CollectiveName"
          ? { firstName: "", lastName: a.name.trim(), fieldMode: 1, creatorType: "author" }
          : this._splitName(a.name, true));
    }
    return rec;
  },

  async fetchSemanticScholar({ doi, pmid }) {
    let id;
    if (doi) id = "DOI:" + doi;
    else if (pmid) id = "PMID:" + pmid;
    else return null;

    const fields = [
      "externalIds", "title", "abstract", "year", "publicationDate",
      "journal", "venue", "authors", "citationCount",
    ].join(",");
    const url =
      `https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(id)}` +
      `?fields=${fields}`;

    const headers = {};
    const key = this.getPref(this.PREFS.semanticScholarKey);
    if (key) headers["x-api-key"] = key;

    const data = await this.RateLimiter.schedule("semanticscholar", () =>
      this._get(url, headers)
    );
    if (!data || data.error || !data.paperId) return null;

    const rec = {
      title: data.title,
      date: data.publicationDate || (data.year ? String(data.year) : undefined),
      abstractNote: data.abstract || undefined,
    };
    if (data.externalIds) {
      if (data.externalIds.DOI) rec.DOI = this._normalizeDOI(data.externalIds.DOI);
      if (data.externalIds.PubMed) rec.PMID = String(data.externalIds.PubMed);
      if (data.externalIds.PubMedCentral) {
        const m = String(data.externalIds.PubMedCentral).match(/PMC\d+/);
        if (m) rec.PMCID = m[0];
      }
      if (data.externalIds.ArXiv) rec.arXivID = String(data.externalIds.ArXiv);
    }
    if (data.journal && data.journal.name) {
      rec.journal = data.journal.name;
      if (data.journal.volume) rec.volume = data.journal.volume;
      if (data.journal.pages) rec.pages = data.journal.pages;
    } else if (data.venue) {
      rec.journal = data.venue;
    }
    if (Array.isArray(data.authors) && data.authors.length) {
      rec.creators = data.authors.map((a) => this._splitName(a.name || ""));
    }
    if (typeof data.citationCount === "number") rec.citedByCount = data.citationCount;
    return rec;
  },

  // OpenAIRE Graph API — broad European/funded research coverage including
  // theses, working papers, reports, and other grey literature that Crossref
  // doesn't index. See graph.openaire.eu/docs/apis/graph-api/overview/ for V3.
  async fetchOpenAIRE({ doi }) {
    if (!doi) return null;
    const url =
      `https://api.openaire.eu/graph/v3/research-products` +
      `?pid=${encodeURIComponent(doi)}&pageSize=1`;
    const data = await this.RateLimiter.schedule("openaire", () => this._get(url));
    const results = data && data.results;
    if (!Array.isArray(results) || !results.length) return null;
    const r = results[0];

    const rec = {};
    const pickStr = (v) => (Array.isArray(v) ? v[0] : v);
    if (r.mainTitle) rec.title = pickStr(r.mainTitle);
    if (r.publicationDate) rec.date = r.publicationDate;
    if (r.publisher) rec.publisher = r.publisher;
    const abstract = pickStr(r.descriptions);
    if (typeof abstract === "string") {
      rec.abstractNote = abstract.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    }

    const c = r.container;
    if (c) {
      if (c.name) rec.journal = c.name;
      if (c.vol) rec.volume = c.vol;
      if (c.iss) rec.issue = c.iss;
      if (c.sp && c.ep) rec.pages = `${c.sp}-${c.ep}`;
      else if (c.sp) rec.pages = c.sp;
      const issn = c.issnPrinted || c.issnOnline || c.issnLinking;
      if (issn) rec.ISSN = issn;
    }

    if (Array.isArray(r.authors)) {
      rec.creators = r.authors.map((a) => {
        if (a.surname) return { firstName: a.name || "", lastName: a.surname, creatorType: "author" };
        const name = a.fullName || a.name || "";
        // OpenAIRE often gives names in "Last, First" form — handle explicitly.
        if (name.includes(",")) {
          const [last, first] = name.split(",").map((s) => s.trim());
          return { firstName: first || "", lastName: last, creatorType: "author" };
        }
        return this._splitName(name);
      });
    }

    if (Array.isArray(r.pids)) {
      const doiPid = r.pids.find((p) => p.scheme === "doi");
      if (doiPid && doiPid.value) rec.DOI = this._normalizeDOI(doiPid.value);
      const pmidPid = r.pids.find((p) => p.scheme === "pmid");
      if (pmidPid && pmidPid.value) rec.PMID = String(pmidPid.value);
      const pmcPid = r.pids.find((p) => p.scheme === "pmc" || p.scheme === "pmcid");
      if (pmcPid && pmcPid.value) {
        const m = String(pmcPid.value).match(/PMC\d+/);
        if (m) rec.PMCID = m[0];
      }
    }

    // OpenAIRE's "instances" each correspond to a repository copy. Take the
    // first open-access one as our OA PDF candidate.
    if (Array.isArray(r.instances)) {
      const open = r.instances.find(
        i => i.accessRight?.label === "OPEN" && i.urls?.length
          && i.pids?.some(p => p.scheme === "doi" && this._canonicalDOI(p.value) === this._canonicalDOI(doi))
      );
      if (open) {
        const url2 = Array.isArray(open.urls) ? open.urls[0] : open.url;
        if (url2) rec.oaPdfUrl = url2;
      }
    }
    return rec;
  },

  // CORE — large open-access aggregator. Only useful with an API key (free at
  // core.ac.uk/services/api).  Without a key we short-circuit so we don't
  // burn the tiny shared anonymous budget.
  async fetchCORE({ doi }) {
    const key = this.getPref(this.PREFS.coreKey);
    if (!key || !doi) return null;
    const q = encodeURIComponent(`doi:"${doi}"`);
    const url = `https://api.core.ac.uk/v3/search/works?q=${q}&limit=1`;
    const data = await this.RateLimiter.schedule("core", () =>
      this._get(url, { Authorization: "Bearer " + key })
    );
    if (!data || !Array.isArray(data.results) || !data.results.length) return null;
    const r = data.results[0];

    const rec = {};
    if (r.title) rec.title = r.title;
    if (r.abstract) rec.abstractNote = r.abstract;
    if (r.publishedDate || r.datePublished) {
      rec.date = String(r.publishedDate || r.datePublished).split("T")[0];
    } else if (r.yearPublished) {
      rec.date = String(r.yearPublished);
    }
    if (r.publisher) rec.publisher = r.publisher;
    if (r.doi) rec.DOI = this._normalizeDOI(r.doi);
    if (r.downloadUrl) rec.coreFullTextUrl = r.downloadUrl;
    if (Array.isArray(r.authors)) {
      rec.creators = r.authors.map((a) => {
        const name = typeof a === "string" ? a : (a.name || "");
        return this._splitName(name);
      });
    }
    if (Array.isArray(r.journals) && r.journals.length) {
      const j = r.journals[0];
      if (j.title) rec.journal = j.title;
      if (Array.isArray(j.identifiers)) {
        const issn = j.identifiers.find((id) => /^issn:/i.test(id));
        if (issn) rec.ISSN = issn.replace(/^issn:/i, "");
      }
    }
    return rec;
  },

  // Unpaywall — gold standard for OA-PDF discovery. Requires a contact email
  // (we reuse the Crossref mailto pref). Without one, we don't call it.
  async fetchUnpaywall({ doi }) {
    if (!doi) return null;
    const email = this.getPref(this.PREFS.crossrefMailto);
    if (!email) return null;
    const url =
      `https://api.unpaywall.org/v2/${encodeURIComponent(doi)}` +
      `?email=${encodeURIComponent(email)}`;
    const data = await this.RateLimiter.schedule("unpaywall", () => this._get(url));
    if (!data || data.error) return null;

    const rec = { DOI: data.doi ? this._normalizeDOI(data.doi) : undefined };
    if (data.title) rec.title = data.title;
    if (data.year) rec.date = String(data.year);
    if (data.journal_name) rec.journal = data.journal_name;
    if (data.journal_issn_l) rec.ISSN = data.journal_issn_l;
    if (data.publisher) rec.publisher = data.publisher;
    if (Array.isArray(data.z_authors)) {
      rec.creators = data.z_authors.map((a) => ({
        firstName: a.given || "",
        lastName: a.family || "",
        creatorType: "author",
      }));
    }
    const oa = data.best_oa_location;
    if (oa && oa.url_for_pdf) rec.oaPdfUrl = oa.url_for_pdf;
    else if (oa && oa.url) rec.oaPdfUrl = oa.url;
    return rec;
  },

  // CRAN via METACRAN (crandb.r-pkg.org) — returns the package's DESCRIPTION
  // as JSON. Only triggered when the item has a CRAN identifier.
  async fetchCRAN({ cran }) {
    if (!cran) return null;
    const url = `https://crandb.r-pkg.org/${encodeURIComponent(cran)}`;
    const data = await this.RateLimiter.schedule("cran", () => this._get(url));
    if (!data || !data.Package) return null;

    const rec = {
      title: data.Package,
      CRAN: data.Package,
      publisher: "Comprehensive R Archive Network (CRAN)",
      url: `https://cran.r-project.org/package=${data.Package}`,
      programmingLanguage: "R",
    };
    // CRAN's DESCRIPTION has a short Title (one-liner) and a longer Description.
    // Prefer the longer one as abstract, fall back to Title.
    if (data.Description) rec.abstractNote = String(data.Description).replace(/\s+/g, " ").trim();
    else if (data.Title) rec.abstractNote = String(data.Title).replace(/\s+/g, " ").trim();

    if (data.Version) rec.versionNumber = String(data.Version);

    const pubDate = data["Date/Publication"] || data.date || data.Date;
    if (pubDate) rec.date = String(pubDate).split(/[\sT]/)[0];

    if (data.Author) rec.creators = this._parseRDescriptionAuthors(data.Author);

    // CRAN-specific augmentations consumed by _augmentExtra.
    if (data.License) rec.cranLicense = String(data.License).trim();
    if (data.URL) {
      // DESCRIPTION's URL field can list multiple URLs separated by comma.
      const upstream = String(data.URL).split(/[,\s]+/).filter(Boolean)[0];
      if (upstream) rec.cranUpstreamUrl = upstream;
    }
    return rec;
  },

  // Parse the freeform Author field of an R DESCRIPTION file. Example:
  //   "Hadley Wickham [aut, cre] (<https://orcid.org/...>), Winston Chang [aut]"
  // Splits on top-level commas (depth-aware so commas inside [...] or (...)
  // don't split), strips role tags and ORCID parentheticals, and runs each
  // residual name through _splitName.
  _parseRDescriptionAuthors(str) {
    if (!str || typeof str !== "string") return [];
    const chunks = [];
    let depth = 0;
    let buf = "";
    for (const ch of str) {
      if (ch === "[" || ch === "(") depth++;
      else if (ch === "]" || ch === ")") depth = Math.max(0, depth - 1);
      else if (ch === "," && depth === 0) {
        if (buf.trim()) chunks.push(buf.trim());
        buf = "";
        continue;
      }
      buf += ch;
    }
    if (buf.trim()) chunks.push(buf.trim());

    const creators = [];
    for (const entry of chunks) {
      const name = entry
        .replace(/\[[^\]]*\]/g, "")
        .replace(/\([^)]*\)/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (!name) continue;
      creators.push(this._splitName(name));
    }
    return creators;
  },

  // Explicitly opted-in discovery needs concordant title, author, year, type
  // and publication. Ambiguous matches are left for manual review.
  async _tryTitleFallback(item) {
    const title = item.getField("title", false, true) || "";
    const year = (String(item.getField("date", false, true) || "").match(/\b(\d{4})\b/) || [])[1];
    const authors = item.getCreators() || [];
    const author = authors.find(c => c.creatorType === "author" || c.creatorTypeID === Zotero.CreatorTypes.getID("author"));
    const journal = item.getField("publicationTitle", false, true) || "";
    const types = { journalArticle: ["journal-article"], conferencePaper: ["proceedings-article"],
      bookSection: ["book-chapter", "book-section"], preprint: ["posted-content"] };
    const allowedTypes = types[Zotero.ItemTypes.getName(item.itemTypeID)];
    if (title.length < 20 || !year || !author || !author.lastName || !journal || !allowedTypes) return null;
    let url = `https://api.crossref.org/works?query.bibliographic=${encodeURIComponent(title)}&rows=5`
      + `&query.author=${encodeURIComponent(author.lastName)}`;
    const mailto = this.getPref(this.PREFS.crossrefMailto);
    if (mailto) url += `&mailto=${encodeURIComponent(mailto)}`;
    const data = await this.RateLimiter.schedule("crossref", () => this._get(url));
    const items = data && data.message && data.message.items;
    if (!Array.isArray(items)) return null;
    const matches = new Set();
    for (const candidate of items) {
      const candidateTitle = (candidate.title || [])[0] || "";
      const years = ["published", "published-print", "published-online", "issued"]
        .map(field => candidate[field] && candidate[field]["date-parts"] && candidate[field]["date-parts"][0][0]);
      if (this._titleSimilar(title, candidateTitle) < 0.92 || !allowedTypes.includes(candidate.type)
          || !years.some(value => Number.isInteger(value) && Math.abs(value - Number(year)) <= 1)
          || this._nameKey(candidate.author?.[0]?.family || candidate.author?.[0]?.name) !== this._nameKey(author.lastName)
          || !(candidate["container-title"] || []).some(value => this._nameKey(value) === this._nameKey(journal))) continue;
      const doi = this._canonicalDOI(candidate.DOI);
      if (/^10\.\d{4,9}\/\S+$/.test(doi)) matches.add(doi);
    }
    return matches.size === 1 ? [...matches][0] : null;
  },

  // ---- name helpers ----

  // Abbreviate a given/first name to PubMed-style initials.
  //   "Raban Arved" -> "RA",  "Helena Lucia" -> "HL",  "Maximilian" -> "M",
  //   "Jean-Pierre" -> "JP". Already-abbreviated clusters ("RA", "J") pass
  //   through unchanged so the transform is idempotent.
  _toInitials(firstName) {
    if (!firstName) return "";
    const parts = String(firstName).trim().split(/[\s\-]+/).filter(Boolean);
    const out = parts.map((p) => {
      const letters = p.replace(/\./g, "");
      if (!letters) return "";
      // An all-caps run like "RA" is already initials — keep every letter.
      if (letters === letters.toUpperCase() && /^[^\d]{1,4}$/.test(letters)) {
        return letters;
      }
      return Array.from(letters)[0].toUpperCase();
    });
    return out.join("");
  },

  // Reformat the item's author/creator given names to initials (pref-gated).
  // Fill mode preserves creator names that were already present.
  _normalizeCreatorInitials(ctx) {
    const { item, changes } = ctx;
    if (!this.getPref(this.PREFS.initialsGivenNames)) return;
    if (ctx.mode === "fill" && !changes.some(c => c.field === "creators")) return;
    const existing = item.getCreators();
    if (!existing.length) return;
    let changed = false;
    const next = existing.map((c) => {
      // Single-field (institutional) names have fieldMode 1 — leave them be.
      if (c.fieldMode === 1 || !c.firstName) return c;
      const ini = this._toInitials(c.firstName);
      if (ini && ini !== c.firstName) changed = true;
      return Object.assign({}, c, { firstName: ini || c.firstName });
    });
    if (changed) {
      item.setCreators(next);
      changes.push({ field: "creators", to: "initials" });
    }
  },

  _splitName(full, lastFirst = false) {
    if (!full) return { firstName: "", lastName: "", creatorType: "author" };
    if (lastFirst) {
      const parts = full.trim().split(/\s+/);
      // PubMed summaries use "Surname Initials"; surnames can contain spaces.
      const first = parts.length > 1 ? parts.pop() : "";
      return { firstName: first, lastName: parts.join(" "), creatorType: "author" };
    }
    const parts = full.trim().split(/\s+/);
    const last = parts.pop() || "";
    return { firstName: parts.join(" "), lastName: last, creatorType: "author" };
  },

  _reconstructAbstract(inverted) {
    const positions = [];
    for (const [word, idxs] of Object.entries(inverted)) {
      for (const i of idxs) positions[i] = word;
    }
    return positions.join(" ").replace(/\s+/g, " ").trim();
  },

  // =========================================================================
  // Reconciliation
  // =========================================================================
  _mergeFields: [
    "title", "date", "DOI", "journal", "volume", "issue",
    "pages", "ISSN", "abstractNote", "url", "publisher",
    "journalAbbreviation", "language",
    // Software fields are checked against the current item type before writing.
    "versionNumber", "programmingLanguage",
  ],

  _zoteroFieldName(item, key) {
    if (key === "journal") return "publicationTitle";
    return key;
  },

  _getSourcePriority() {
    return (this.getPref(this.PREFS.sourcePriority) || "crossref,pubmed,semanticscholar,openalex")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  },

  _canonicalDOI(value) {
    return typeof value === "string" ? this._normalizeDOI(value).toLowerCase() : "";
  },

  _nameKey(value) {
    return String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  },

  _validField(item, field) {
    const id = Zotero.ItemFields.getID(field);
    if (!id) return false;
    const mapped = Zotero.ItemFields.getFieldIDFromTypeAndBase(item.itemTypeID, id) || id;
    return Zotero.ItemFields.isValidForType(mapped, item.itemTypeID);
  },

  _snapshot(item) {
    const fields = {};
    for (const key of new Set([...this._mergeFields.map(k => this._zoteroFieldName(item, k)), "extra", "PMID", "PMCID", "arXiv"])) {
      try { fields[key] = item.getField(key, false, true); } catch (_) { fields[key] = ""; }
    }
    return JSON.stringify({ fields, creators: item.getCreators(), tags: item.getTags(),
      libraryID: item.libraryID, itemTypeID: item.itemTypeID, deleted: !!item.deleted });
  },

  _writeProblem(item) {
    if (!item || !item.isRegularItem() || item.deleted) return "item is missing, trashed, or not a reference";
    const library = Zotero.Libraries.get(item.libraryID);
    if (!library || !library.editable || !item.isEditable()) return "library or item is read-only";
    if (item.hasChanged()) return "item has pending edits";
    if (this._cancelRequested || this._stopped) return "operation cancelled";
    return null;
  },

  _conflictingIdentifiers(records) {
    for (const key of ["DOI", "PMID", "PMCID", "arXivID", "openalexID"]) {
      const values = Object.values(records).map(record => record[key]).filter(Boolean)
        .map(value => key === "DOI" ? this._canonicalDOI(value) : String(value));
      if (new Set(values).size > 1) return key + " differs between providers";
    }
    return null;
  },

  _checkIdentity(ids, record, source) {
    // Secondary identifiers and values written to Extra must be safe single lines.
    for (const key of ["DOI", "PMID", "PMCID", "arXivID", "openalexID",
        "versionNumber", "cranLicense", "cranUpstreamUrl", "oaPdfUrl", "coreFullTextUrl"]) {
      const value = record[key];
      if (value != null && (typeof value !== "string" || /[\r\n\u2028\u2029]/.test(value))) {
        return "Invalid provider value for " + key;
      }
    }
    if (record.DOI && !/^10\.\d{4,9}\/\S+$/.test(this._canonicalDOI(record.DOI))) return "Malformed DOI";
    if (record.PMID && !/^[1-9]\d*$/.test(record.PMID)) return "Malformed PMID";
    if (record.PMCID && !/^PMC[1-9]\d*$/.test(record.PMCID)) return "Malformed PMCID";
    if (record.openalexID && !/^W[1-9]\d*$/.test(record.openalexID)) return "Malformed OpenAlex ID";
    for (const key of ["url", "cranUpstreamUrl", "oaPdfUrl", "coreFullTextUrl"]) {
      if (record[key] && (typeof record[key] !== "string" || !/^https?:\/\/[^\s/?#]+[^\s]*$/i.test(record[key]))) {
        return "Invalid provider URL";
      }
    }
    if (source === "cran") {
      return ids.cran && record.CRAN === ids.cran ? null : "CRAN package identity differs";
    }
    if (ids.doi && this._canonicalDOI(record.DOI) !== this._canonicalDOI(ids.doi)) return "DOI identity missing or differs";
    if (ids.pmid && record.PMID && String(record.PMID) !== String(ids.pmid)) return "PMID identity differs";
    if (!ids.doi && ids.pmid && String(record.PMID || "") !== String(ids.pmid)) return "PMID identity missing or differs";
    return null;
  },

  async _fetchAllSources(ids, priority) {
    const { doi, pmid, cran } = ids;
    const records = {};
    const errors = {};
    for (const src of priority) {
      if (this._cancelRequested) break;
      try {
        let rec = null;
        if (src === "openalex") rec = await this.fetchOpenAlex({ doi, pmid });
        else if (src === "crossref") rec = await this.fetchCrossref({ doi });
        else if (src === "pubmed") rec = await this.fetchPubMed({ pmid, doi });
        else if (src === "semanticscholar") rec = await this.fetchSemanticScholar({ doi, pmid });
        else if (src === "openaire") rec = await this.fetchOpenAIRE({ doi });
        else if (src === "core") rec = await this.fetchCORE({ doi });
        else if (src === "unpaywall") rec = await this.fetchUnpaywall({ doi });
        else if (src === "cran") rec = await this.fetchCRAN({ cran });
        if (rec) {
          const mismatch = this._checkIdentity(ids, rec, src);
          if (mismatch) throw new Error(mismatch);
          records[src] = rec;
        }
      } catch (e) {
        errors[src] = String((e && e.message) || e);
        Zotero.debug("Metadata Mender: " + src + " error: " + e);
      }
    }
    return { records, errors };
  },

  async _enrichWithVenue(records) {
    const oaRec = records.openalex;
    if (oaRec && oaRec._sourceId) {
      const venue = await this._getOpenAlexSource(oaRec._sourceId);
      const stats = venue && venue.summary_stats;
      const mc = stats && stats["2yr_mean_citedness"];
      if (Number.isFinite(mc) && mc >= 0) oaRec.impactFactor2yr = mc;
    }
  },

  _mergeStandardFields(ctx) {
    const { item, records, priority, mode, changes, provenance, extraInjects } = ctx;
    for (const key of this._mergeFields) {
      let chosen, chosenSrc;
      for (const src of priority) {
        const r = records[src];
        if (r && r[key] !== undefined && r[key] !== null && r[key] !== "") {
          chosen = r[key];
          chosenSrc = src;
          break;
        }
      }
      if (chosen === undefined) continue;

      const fieldName = this._zoteroFieldName(item, key);
      let current;
      if (!this._validField(item, fieldName)) {
        // Field not applicable to this item type. For a few keys, fall back
        // to writing the value into Extra so it isn't lost.
        if (key === "DOI") {
          extraInjects.push({ key: "DOI", value: chosen, source: chosenSrc });
        } else if (key === "versionNumber") {
          extraInjects.push({ key: "Version", value: chosen, source: chosenSrc });
        }
        continue;
      }
      current = item.getField(fieldName, false, true);
      if (mode === "fill" && current) continue;
      if (current === String(chosen)) continue;

      // Schema support was checked above. Any unexpected mutation failure must
      // reach the rollback path, rather than silently saving a partial result.
      item.setField(fieldName, chosen);
      changes.push({ field: fieldName, from: current, to: chosen, source: chosenSrc });
      provenance[fieldName] = chosenSrc;
    }
  },

  _mergeCreators(ctx) {
    const { item, records, priority, mode, changes, provenance } = ctx;
    let creators, creatorSrc;
    for (const src of priority) {
      const r = records[src];
      if (r && Array.isArray(r.creators) && r.creators.length) {
        creators = r.creators;
        creatorSrc = src;
        break;
      }
    }
    if (!creators) return;
    const existing = item.getCreators();
    if (mode !== "overwrite" && existing.length) return;

    const next = creators.map((c) => ({
      firstName: c.firstName || "",
      lastName: c.lastName || "",
      fieldMode: c.fieldMode || 0,
      creatorTypeID: Zotero.CreatorTypes.getID(c.creatorType || "author"),
    }));
    const comparable = list => list.map(c => ({ firstName: c.firstName || "", lastName: c.lastName || "",
      fieldMode: c.fieldMode || 0, creatorTypeID: c.creatorTypeID || Zotero.CreatorTypes.getID(c.creatorType || "author") }));
    if (JSON.stringify(comparable(existing)) === JSON.stringify(comparable(next))) return;
    item.setCreators(next);
    changes.push({ field: "creators", count: creators.length, source: creatorSrc });
    provenance.creators = creatorSrc;
  },

  _augmentExtra(ctx) {
    const { item, records, priority, today, changes, provenance, extraInjects, pmid, cran, mode } = ctx;
    const oaRec = records.openalex;
    let extra = item.getField("extra") || "";
    const origExtra = extra;

    // Deferred standard-field injects (e.g. DOI for item types lacking that field).
    for (const inj of extraInjects) {
      const next = this._appendExtraLineIfMissing(extra, inj.key, inj.value);
      if (next !== extra) {
        extra = next;
        changes.push({ field: "extra", to: `${inj.key}: ${inj.value}`, source: inj.source });
        provenance[inj.key] = inj.source;
      }
    }

    // Identifiers (PMID, PMCID, arXiv, OpenAlex). Prefer a native item field
    // where the item type provides one; otherwise keep the value in Extra.
    // When the native field holds the value we drop any duplicate Extra line.
    const pick = (key) => {
      for (const s of priority) {
        const r = records[s];
        if (r && r[key]) return { value: r[key], src: s };
      }
      return { value: undefined, src: undefined };
    };
    const pmidPick = pick("PMID");
    const identifiers = [
      { value: pmidPick.value || pmid, src: pmidPick.src, field: "PMID", extraKey: "PMID" },
      { ...pick("PMCID"), field: "PMCID", extraKey: "PMCID" },
      { ...pick("arXivID"), field: "arXiv", extraKey: "arXiv" },
      { ...pick("openalexID"), field: null, extraKey: "OpenAlex" },
    ];
    for (const id of identifiers) {
      if (!id.value) continue;
      const isNative = !!id.field && this._validField(item, id.field);
      const current = isNative ? item.getField(id.field) : "";
      const extraValues = [...extra.matchAll(new RegExp(
        "^[ \\t]*" + id.extraKey + "[ \\t]*:[ \\t]*(.*)$", "gim"
      ))].map(match => match[1].trim());
      if (mode === "fill" && ((current && String(current) !== String(id.value))
          || extraValues.some(value => value && value !== String(id.value)))) continue;
      if (isNative) {
        if (String(current) !== String(id.value)) {
          item.setField(id.field, id.value);
          changes.push({ field: id.field, from: current, to: id.value, source: id.src });
          if (id.src) provenance[id.field] = id.src;
        }
        const deduped = this._removeExtraLine(extra, id.extraKey);
        if (deduped !== extra) {
          extra = deduped;
          changes.push({ field: "extra", to: `moved ${id.extraKey} to native field`, source: id.src });
          if (id.src) provenance[id.extraKey] = id.src;
        }
      } else {
        const next = this._upsertExtraLine(extra, id.extraKey, id.value);
        if (next !== extra) {
          extra = next;
          changes.push({ field: "extra", to: `${id.extraKey}: ${id.value}`, source: id.src });
          if (id.src) provenance[id.extraKey] = id.src;
        }
      }
    }

    // Citation count — prefer OpenAlex for time-series consistency.
    const citationSources = {
      openalex: "OpenAlex",
      crossref: "Crossref",
      semanticscholar: "Semantic Scholar",
    };
    let citationCount, citationSrc;
    const validCount = value => Number.isSafeInteger(value) && value >= 0;
    if (oaRec && validCount(oaRec.citedByCount)) {
      citationCount = oaRec.citedByCount;
      citationSrc = "openalex";
    } else {
      for (const src of priority) {
        const r = records[src];
        if (r && validCount(r.citedByCount) && citationSources[src]) {
          citationCount = r.citedByCount;
          citationSrc = src;
          break;
        }
      }
    }
    if (validCount(citationCount)) {
      const line = `${citationCount} [${citationSources[citationSrc]}, ${today}]`;
      const next = this._upsertExtraLine(extra, "Citations", line);
      if (next !== extra) {
        extra = next;
        changes.push({ field: "extra", to: "Citations: " + line, source: citationSrc });
        provenance.citations = citationSrc;
      }
    }

    // OpenAlex's venue metric is distinct from a journal impact factor.
    if (oaRec && Number.isFinite(oaRec.impactFactor2yr) && oaRec.impactFactor2yr >= 0) {
      const v = oaRec.impactFactor2yr.toFixed(2);
      const line = `${v} [OpenAlex 2yr mean citedness, ${today}]`;
      const next = this._upsertExtraLine(extra, "OpenAlex 2yr mean citedness", line);
      if (next !== extra) {
        extra = next;
        changes.push({ field: "extra", to: "OpenAlex 2yr mean citedness: " + line, source: "openalex" });
        provenance.meanCitedness = "openalex";
      }
    }

    // OA URL — cascade across OA-aware sources. OpenAlex first (broadest),
    // then Unpaywall (best for repository copies), then OpenAIRE, then CORE.
    const oaCandidates = [
      ["openalex", oaRec && oaRec.oaPdfUrl],
      ["unpaywall", records.unpaywall && records.unpaywall.oaPdfUrl],
      ["openaire", records.openaire && records.openaire.oaPdfUrl],
      ["core", records.core && records.core.coreFullTextUrl],
    ];
    let oaUrl, oaSrc;
    for (const [src, url] of oaCandidates) {
      if (url) { oaUrl = url; oaSrc = src; break; }
    }
    if (oaUrl) {
      const next = this._upsertExtraLine(extra, "OA-URL", oaUrl);
      if (next !== extra) {
        extra = next;
        changes.push({ field: "extra", to: "OA-URL: " + oaUrl, source: oaSrc });
        provenance["OA-URL"] = oaSrc;
      }
    }

    // CRAN-specific augmentations — package id, license, upstream URL.
    const cranRec = records.cran;
    if (cran) {
      const next = this._appendExtraLineIfMissing(extra, "CRAN", cran);
      if (next !== extra) {
        extra = next;
        changes.push({ field: "extra", to: "CRAN: " + cran, source: "cran" });
        provenance.CRAN = "cran";
      }
    }
    if (cranRec && cranRec.cranLicense) {
      const next = this._appendExtraLineIfMissing(extra, "License", cranRec.cranLicense);
      if (next !== extra) {
        extra = next;
        changes.push({ field: "extra", to: "License: " + cranRec.cranLicense, source: "cran" });
        provenance.license = "cran";
      }
    }
    if (cranRec && cranRec.cranUpstreamUrl) {
      const next = this._appendExtraLineIfMissing(extra, "Upstream-URL", cranRec.cranUpstreamUrl);
      if (next !== extra) {
        extra = next;
        changes.push({ field: "extra", to: "Upstream-URL: " + cranRec.cranUpstreamUrl, source: "cran" });
        provenance["Upstream-URL"] = "cran";
      }
    }

    // Provenance line — fields actually changed this run, with sources.
    if (Object.keys(provenance).length) {
      const provLine =
        today + " — " +
        Object.entries(provenance).map(([k, v]) => `${k}:${v}`).join(", ");
      const next = this._upsertExtraLine(extra, "Provenance", provLine);
      if (next !== extra) extra = next;
    }

    if (extra !== origExtra) item.setField("extra", extra);
  },

  _applyTag(item, today) {
    const policy = this.getPref(this.PREFS.tagPolicy) || "latest";
    if (policy === "stable") {
      item.addTag("mended", 1);
      return;
    }
    if (policy === "latest") {
      const existing = item.getTags() || [];
      for (const t of existing) {
        if (t.type === 1 && (t.tag === "mended" || /^mended:\d{4}-\d{2}-\d{2}$/.test(t.tag))) {
          item.removeTag(t.tag);
        }
      }
    }
    item.addTag(`mended:${today}`, 1);
  },

  async reconcileItem(item) {
    const problem = this._writeProblem(item);
    if (problem) return { item, status: "skipped", reason: problem };
    if (this._processing.has(item)) return { item, status: "skipped", reason: "item is already being processed" };
    this._processing.add(item);
    try {
      return await this._reconcilePrepared(item, this._snapshot(item));
    } finally {
      this._processing.delete(item);
    }
  },

  async _reconcilePrepared(item, before) {
    const allowOverwrite = this.getPref(this.PREFS.overwriteMode) === "overwrite";
    const identifierProblem = this._identifierProblem(item);
    if (identifierProblem) return { item, status: "skipped", reason: identifierProblem };
    let doi = this._getDOI(item);
    const pmid = this._getPMID(item);
    const cran = this._getCRAN(item);
    let doiViaTitle = false;

    if (!doi && !pmid && !cran && this.getPref(this.PREFS.titleFallback)) {
      try {
        const found = await this._tryTitleFallback(item);
        if (found) {
          doi = found;
          doiViaTitle = true;
        }
      } catch (e) {
        return { item, status: "error", reason: "title lookup failed", errors: { crossref: e.message } };
      }
    }

    if (!doi && !pmid && !cran) {
      return { item, status: "skipped", reason: "no DOI, PMID, or CRAN id" };
    }

    const priority = this._getSourcePriority().filter(source => !cran || source === "cran");
    const { records, errors } = await this._fetchAllSources({ doi, pmid, cran }, priority);
    if (this._cancelRequested) return { item, status: "skipped", reason: "operation cancelled" };

    // A correct identifier can still be attached to the wrong local reference.
    // Conflicting title/authorship is a review outcome, not authority to overwrite.
    const currentTitle = item.getField("title", false, true) || "";
    const currentAuthor = (item.getCreators() || []).find(c => c.creatorType === "author"
      || c.creatorTypeID === Zotero.CreatorTypes.getID("author"));
    for (const [source, record] of Object.entries(records)) {
      if (source === "cran") continue;
      if ((currentTitle && record.title && this._titleSimilar(currentTitle, record.title) < 0.8)
          || (currentAuthor && currentAuthor.lastName && record.creators && record.creators.length
            && !record.creators.some(c => this._nameKey(c.lastName) === this._nameKey(currentAuthor.lastName)))) {
        errors[source] = "Metadata conflicts with the current reference; review its identifiers";
        delete records[source];
      }
    }

    if (!Object.keys(records).length) {
      if (Object.keys(errors).length) {
        return { item, status: "error", reason: "no verified source metadata; lookup or identity checks failed", errors };
      }
      return { item, status: "notfound", reason: "no source had a record" };
    }

    const conflict = this._conflictingIdentifiers(records);
    if (conflict) return { item, status: "error", reason: conflict, errors: { identity: conflict } };
    await this._enrichWithVenue(records);

    const ctx = {
      item,
      records,
      priority,
      pmid,
      cran,
      mode: allowOverwrite && this.getPref(this.PREFS.overwriteMode) === "overwrite" ? "overwrite" : "fill",
      today: this._today(),
      changes: [],
      provenance: {},
      extraInjects: [],
    };

    if (doiViaTitle) {
      ctx.provenance["DOI-via-title"] = "crossref-search";
    }

    const problem = this._writeProblem(item);
    if (problem || this._snapshot(item) !== before) {
      return { item, status: "skipped", reason: problem || "item changed during lookup; retry after review" };
    }
    try {
      this._mergeStandardFields(ctx);
      this._mergeCreators(ctx);
      this._normalizeCreatorInitials(ctx);
      this._augmentExtra(ctx);
      if (ctx.changes.length) {
        this._applyTag(item, ctx.today);
        if (this._cancelRequested) throw new Error("Operation cancelled before save");
        await item.saveTx();
        return { item, status: "updated", changes: ctx.changes, sources: Object.keys(records), errors };
      }
      return { item, status: "unchanged", sources: Object.keys(records), errors };
    } catch (_) {
      // Discard only this operation's staged changes; pending edits were refused
      // before lookup and the complete snapshot was checked immediately above.
      try {
        const dataTypes = ["primaryData", "itemData", "creators", "tags"];
        await item.reload(dataTypes, true);
        // Zotero's reload can retain staged tag values. Match its save-error
        // recovery, limited to the categories just restored. An unavailable
        // cleanup API follows the explicit recovery-failure path below.
        for (const dataType of dataTypes) item._clearChanged(dataType);
      } catch (_) {
        throw new Error("Metadata save failed and item reload failed; reopen Zotero before continuing");
      }
      throw new Error("Metadata changes were not saved; the original item was reloaded");
    }
  },

  async reconcileSelected(window) {
    if (this._stopped) return;
    if (this._running) {
      Zotero.alert(window, "Metadata Mender", "A metadata run is already active. Wait or cancel it first.");
      return;
    }
    this._running = true;
    try {
      return await this._reconcileSelectedBatch(window);
    } finally {
      this._running = false;
    }
  },

  _selectedReferences(window) {
    const pane = window.ZoteroPane;
    if (!pane || ("libraryView" in pane && (!pane.libraryView || window.Zotero_Tabs?.selectedType !== "library"))) {
      return [];
    }
    return pane.getSelectedItems().filter(it => it.isRegularItem());
  },

  async _reconcileSelectedBatch(window) {
    const items = this._selectedReferences(window);
    if (!items.length) {
      const msg = (await this._t(window, "mm-alert-no-selection")) || "No regular items selected.";
      Zotero.alert(window, "Metadata Mender", msg);
      return;
    }

    this._cancelRequested = false;
    const onKey = (e) => { if (e.key === "Escape") this._cancelRequested = true; };
    window.addEventListener("keydown", onKey, false);

    try {
      const progress = new Zotero.ProgressWindow({ closeOnClick: false });
      progress.changeHeadline("Metadata Mender");
      const icon = "chrome://zotero/skin/toolbar-advanced-search.png";
      const line = new progress.ItemProgress(icon, "");
      progress.show();

      let updated = 0, skipped = 0, errored = 0, unchanged = 0, notfound = 0;
      let done = 0;
      const failures = [];

      const concurrency = Math.max(
        1,
        Math.min(12, parseInt(this.getPref(this.PREFS.concurrency), 10) || 4)
      );

      const tick = async () => {
        const total = items.length;
        const tmpl =
          (await this._t(window, "mm-progress-tick", { done, total })) ||
          `Reconciling ${done}/${total}… (Esc to cancel)`;
        line.setText(tmpl);
        line.setProgress(total ? Math.round((100 * done) / total) : 100);
      };
      await tick();

      // Worker pool — N workers race to pull the next item index. Per-source
      // rate limits are still enforced by RateLimiter, so this only speeds up
      // items that are bottlenecked on different sources or on idle scheduler time.
      let nextIdx = 0;
      const worker = async () => {
        while (true) {
          if (this._cancelRequested) return;
          const i = nextIdx++;
          if (i >= items.length) return;
          const item = items[i];
          try {
            const res = await this.reconcileItem(item);
            if (res.status === "updated") updated++;
            else if (res.status === "skipped") skipped++;
            else if (res.status === "notfound") notfound++;
            else if (res.status === "error") {
              errored++;
              failures.push({ item, errors: res.errors || {}, reason: res.reason });
            } else unchanged++;
            if (res.status !== "error" && res.errors && Object.keys(res.errors).length) {
              failures.push({ item, errors: res.errors, reason: "some sources could not be verified" });
            }
          } catch (e) {
            errored++;
            failures.push({ item, errors: { unexpected: String(e) }, reason: "exception" });
            Zotero.debug("Metadata Mender: reconcile failed: " + e);
          }
          done++;
          await tick();
        }
      };
      const workerCount = Math.min(concurrency, items.length);
      const workers = [];
      for (let w = 0; w < workerCount; w++) {
        workers.push(worker().catch(error => {
          // A broken progress UI must stop pending mutations, and the batch lock
          // must remain held until every outstanding worker has settled.
          this._cancelRequested = true;
          throw error;
        }));
      }
      const outcomes = await Promise.allSettled(workers);
      const failure = outcomes.find(outcome => outcome.status === "rejected");
      if (failure) throw failure.reason;

      const cancelled = this._cancelRequested;

      const summaryId = cancelled ? "mm-progress-cancelled" : "mm-progress-done";
      const args = { updated, unchanged, skipped, notfound, errored };
      const summary =
        (await this._t(window, summaryId, args)) ||
        `${cancelled ? "Cancelled." : "Done."} ${updated} updated, ${unchanged} unchanged, ${skipped} skipped, ${notfound} not found, ${errored} errored.`;
      line.setText(summary);
      line.setProgress(100);

      // Surface error details inline (up to 5 items); always log full details.
      if (failures.length) {
        const errIcon = "chrome://zotero/skin/cross.png";
        const show = failures.slice(0, 5);
        for (const f of show) {
          let title = "";
          try { title = f.item.getField("title") || ""; } catch (e) { /* ignore */ }
          const shortTitle = title.length > 60 ? title.slice(0, 60) + "…" : title;
          const reasons = Object.entries(f.errors)
            .map(([s, m]) => `${s}: ${m}`)
            .join(" · ");
          const errLine = new progress.ItemProgress(
            errIcon,
            `${shortTitle || "[untitled]"} — ${reasons || f.reason || "unknown"}`
          );
          errLine.setProgress(100);
        }
        if (failures.length > 5) {
          const moreLine = new progress.ItemProgress(
            errIcon,
            `…and ${failures.length - 5} more (see Help → Debug Output for full details)`
          );
          moreLine.setProgress(100);
        }
        for (const f of failures) {
          Zotero.debug(
            `Metadata Mender failure: itemID=${f.item.id} — ${JSON.stringify(f.errors)}`
          );
        }
      }

      progress.startCloseTimer(failures.length ? 15000 : 8000);
    } catch (error) {
      this._cancelRequested = true;
      throw error;
    } finally {
      window.removeEventListener("keydown", onKey, false);
    }
  },

  async _t(window, id, args) {
    try {
      const l10n = window && window.document && window.document.l10n;
      if (!l10n) return null;
      return await l10n.formatValue(id, args);
    } catch (e) {
      return null;
    }
  },

  // =========================================================================
  // UI — right-click context menu item in the items list.
  // =========================================================================
  addToWindow(window) {
    const doc = window.document;
    const menu = doc.getElementById("zotero-itemmenu");
    if (!menu || this._popupHandlers.some(h => h.window === window)) return;

    try {
      if (window.MozXULElement && window.MozXULElement.insertFTLIfNeeded) {
        window.MozXULElement.insertFTLIfNeeded("metadata-mender.ftl");
      }
    } catch (e) {
      Zotero.debug("Metadata Mender: insertFTLIfNeeded failed: " + e);
    }

    const sep = doc.createXULElement("menuseparator");
    sep.id = "mm-separator";
    menu.appendChild(sep);
    this._storeAddedElement(sep);

    const menuitem = doc.createXULElement("menuitem");
    menuitem.id = "mm-reconcile";
    menuitem.setAttribute("label", "Mend metadata (DOI/PMID lookup)");
    menuitem.setAttribute("data-l10n-id", "mm-menu-mend");
    menuitem.addEventListener("command", () => {
      this.reconcileSelected(window).catch((e) =>
        Zotero.debug("Metadata Mender: " + e)
      );
    });
    menu.appendChild(menuitem);
    this._storeAddedElement(menuitem);

    const onShowing = () => {
      try {
        const hasRegular = this._selectedReferences(window).length > 0;
        menuitem.hidden = !hasRegular;
        sep.hidden = !hasRegular;
      } catch (e) {
        menuitem.hidden = true;
        sep.hidden = true;
      }
    };
    menu.addEventListener("popupshowing", onShowing);
    this._popupHandlers.push({ window, menu, onShowing });
  },

  removeFromWindow(window) {
    const doc = window.document;
    this._popupHandlers = this._popupHandlers.filter((h) => {
      if (h.window === window) {
        h.menu.removeEventListener("popupshowing", h.onShowing);
        return false;
      }
      return true;
    });
    for (const id of this.addedElementIDs) {
      const el = doc.getElementById(id);
      if (el) el.remove();
    }
  },

  addToAllWindows() {
    const windows = Zotero.getMainWindows();
    for (const win of windows) {
      if (win.ZoteroPane) this.addToWindow(win);
    }
  },

  removeFromAllWindows() {
    const windows = Zotero.getMainWindows();
    for (const win of windows) {
      if (win.ZoteroPane) this.removeFromWindow(win);
    }
  },

  _storeAddedElement(el) {
    if (!el.id) throw new Error("Element must have an id");
    if (!this.addedElementIDs.includes(el.id)) this.addedElementIDs.push(el.id);
  },
};
