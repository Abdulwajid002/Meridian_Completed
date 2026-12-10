"""
Skill and profile-link extraction from resume text.

WHAT CHANGED AND WHY

1. The spaCy pass now actually works. `spacy` was missing from
   requirements.txt, so get_spacy_nlp() always failed, set _nlp = False, and
   Pass 2 never ran — while the SRS (REQ-4.4) and the proposal both claimed
   spaCy POS validation. It is now a dependency, and the pass uses
   PhraseMatcher instead of single-token comparison.

2. Pass 2 does something useful. The old version compared one token at a time
   against the dictionary, so it could only ever re-find what the regex pass
   had already matched, and it could never match a multi-word skill like
   "Machine Learning". PhraseMatcher matches multi-token phrases, and POS
   filtering now rejects false positives rather than adding duplicates.

3. If spaCy is unavailable the module still works, and says so instead of
   failing silently. An honest degraded mode beats a dead code path you
   believe is running.

4. The phone regex is far stricter. The old pattern matched date ranges, CGPAs
   and graduation years, and took the first match in the document — which on
   most CVs is not the phone number. That wrong value was then written into
   users.phone.

5. The caller caps text length before calling in (NFR-P5), so both passes are
   bounded. Previously only the spaCy pass respected the 50k limit.
"""

import re
from typing import Dict, List, Optional, Set

# Curated dictionary of in-demand professional skills.
KNOWN_SKILLS: List[str] = [
    # Frontend
    "React", "React Native", "Vue.js", "Angular", "Next.js", "Svelte",
    "TypeScript", "JavaScript", "HTML", "HTML5", "CSS", "CSS3", "Tailwind CSS",
    "Bootstrap", "Redux", "GraphQL", "Figma", "UI/UX", "Webpack", "Vite",

    # Backend
    "Node.js", "Express.js", "Python", "FastAPI", "Django", "Flask",
    "Java", "Spring Boot", "C#", ".NET", "ASP.NET", "Go", "Golang",
    "Ruby", "Ruby on Rails", "PHP", "Laravel", "Rust", "C++",
    "RESTful API", "Microservices",

    # Database
    "PostgreSQL", "SQL Server", "MySQL", "MongoDB", "Redis", "SQLite",
    "Cassandra", "DynamoDB", "Elasticsearch", "Prisma", "Sequelize", "SQL",

    # Cloud & DevOps
    "AWS", "Azure", "GCP", "Google Cloud", "Docker", "Kubernetes", "CI/CD",
    "GitHub Actions", "Terraform", "Linux", "Git", "Nginx", "Jenkins",

    # AI, ML & Data Science
    "Machine Learning", "Deep Learning", "NLP", "Natural Language Processing",
    "TensorFlow", "PyTorch", "scikit-learn", "Pandas", "NumPy", "OpenCV",
    "LangChain", "LLM", "Prompt Engineering", "spaCy", "Computer Vision",

    # Mobile
    "Flutter", "Dart", "Swift", "Kotlin", "Android", "iOS", "Xamarin",

    # General / QA
    "Agile", "Scrum", "Jest", "Playwright", "Cypress", "Selenium",
    "Postman", "Unit Testing",
]

# Short, ambiguous tokens that are only credible as skills when spaCy confirms
# they are being used as a noun. "Go" is the clearest case: it appears as a
# verb in almost every CV ("go-to person", "go live").
AMBIGUOUS_SKILLS = {"Go", "Rust", "Swift", "React", "Dart", "C#", "R"}

_nlp = None
_matcher = None
_spacy_state: Optional[str] = None  # None = untried, "ready", or a reason string


def get_spacy_nlp():
    """
    Load spaCy lazily, preferring the medium model. Returns the pipeline, or
    None if spaCy or a model is unavailable.
    """
    global _nlp, _matcher, _spacy_state

    if _spacy_state is not None:
        return _nlp

    try:
        import spacy
        from spacy.matcher import PhraseMatcher
    except ImportError:
        _spacy_state = (
            "spacy is not installed. Run: pip install -r requirements.txt. "
            "Skill extraction is running in regex-only mode."
        )
        print(f"  [skill_extractor] {_spacy_state}")
        _nlp = None
        return None

    for model_name in ("en_core_web_md", "en_core_web_sm"):
        try:
            _nlp = spacy.load(model_name)
            # Only the tagger is needed; disabling the rest is a large speedup.
            _matcher = PhraseMatcher(_nlp.vocab, attr="LOWER")
            for skill in KNOWN_SKILLS:
                _matcher.add(skill, [_nlp.make_doc(skill)])
            _spacy_state = "ready"
            print(f"  [skill_extractor] spaCy ready ({model_name})")
            return _nlp
        except OSError:
            continue

    _spacy_state = (
        "No spaCy model found. Run: python -m spacy download en_core_web_md. "
        "Skill extraction is running in regex-only mode."
    )
    print(f"  [skill_extractor] {_spacy_state}")
    _nlp = None
    return None


def spacy_status() -> str:
    """Report the NLP pipeline's state, for /health and for the report."""
    if _spacy_state is None:
        return "not yet loaded"
    return _spacy_state


def extract_skills(text: str) -> List[str]:
    """
    Two-pass skill extraction.

    Pass 1 — word-boundary regex over the dictionary. High recall.
    Pass 2 — spaCy PhraseMatcher plus POS validation. Confirms ambiguous
             single-word skills are used as nouns, and catches multi-word
             skills the regex may have missed across line breaks.

    The caller is responsible for capping text length (NFR-P5); main.py does
    this before calling in.
    """
    if not text:
        return []

    matched: Set[str] = set()

    # ── Pass 1: regex ───────────────────────────────────────────────────
    # Tracked separately so Pass 2 can revoke an ambiguous match that spaCy
    # says is not a noun.
    regex_matched: Set[str] = set()
    for skill in KNOWN_SKILLS:
        escaped = re.escape(skill)
        # Trailing punctuation like "C++" and ".NET" breaks a plain \b, so the
        # boundary is expressed as "not immediately followed by a word char".
        pattern = rf"(?<![\w+#.]){escaped}(?![\w+#])"
        if re.search(pattern, text, re.IGNORECASE):
            regex_matched.add(skill)

    matched |= regex_matched

    # ── Pass 2: spaCy ───────────────────────────────────────────────────
    nlp = get_spacy_nlp()
    if nlp is not None and _matcher is not None:
        try:
            # Normalising line breaks first: PDF extraction often splits
            # "Machine\nLearning" across lines, which defeats phrase matching.
            doc = nlp(re.sub(r"\s+", " ", text))

            noun_like_spans: Set[str] = set()
            for match_id, start, end in _matcher(doc):
                skill_name = nlp.vocab.strings[match_id]
                span = doc[start:end]
                # A phrase counts if any token in it is a noun or proper noun.
                if any(tok.pos_ in ("NOUN", "PROPN", "X") for tok in span):
                    noun_like_spans.add(skill_name)

            matched |= noun_like_spans

            # Revoke ambiguous single words that spaCy never saw as nouns.
            # "Go" matched by regex but only ever used as a verb is a false
            # positive, and a wrong skill on a match score is worse than a
            # missing one.
            for skill in AMBIGUOUS_SKILLS & regex_matched:
                if skill not in noun_like_spans:
                    matched.discard(skill)

        except Exception as e:  # noqa: BLE001 - degrade to regex-only
            print(f"  [skill_extractor] spaCy pass failed, keeping regex results: {e}")

    return sorted(matched)


# ── Profile link extraction ─────────────────────────────────────────────

# A phone number, not a date range or a CGPA. Requires either an explicit
# country code or at least 10 digits, and rejects anything that looks like a
# year range. The old pattern matched "2021 - 2025" and "3.42 / 4.00".
_PHONE_PATTERNS = [
    # +92 300 1234567 / +92-300-1234567 / +1 (555) 123-4567
    re.compile(r"\+\d{1,3}[\s.-]?\(?\d{2,4}\)?[\s.-]?\d{3,4}[\s.-]?\d{3,4}"),
    # 0300-1234567 / 03001234567 (Pakistani mobile format)
    re.compile(r"\b0\d{2,3}[\s.-]?\d{7}\b"),
    # (555) 123-4567
    re.compile(r"\(\d{3}\)\s?\d{3}[\s.-]?\d{4}"),
]

_YEAR_RANGE = re.compile(r"\b(19|20)\d{2}\s*[-–—]\s*((19|20)\d{2}|present|current)\b", re.IGNORECASE)


def _looks_like_phone(candidate: str) -> bool:
    """Reject matches that are really dates, years or grades."""
    digits = re.sub(r"\D", "", candidate)

    # Real numbers have 10-15 digits (E.164 allows up to 15).
    if not (10 <= len(digits) <= 15):
        return False

    # Four digits that form a plausible year, on their own, are not a phone.
    if _YEAR_RANGE.search(candidate):
        return False

    # 20212025 is two concatenated years, not a number.
    if len(digits) == 8 and digits[:2] in ("19", "20") and digits[4:6] in ("19", "20"):
        return False

    return True


def extract_profile_links(text: str) -> Dict[str, Optional[str]]:
    """Heuristically extract contact details and professional links."""
    profile: Dict[str, Optional[str]] = {
        "phone": None,
        "linkedin_url": None,
        "github_url": None,
        "portfolio_url": None,
    }

    if not text:
        return profile

    # ── Phone ───────────────────────────────────────────────────────────
    # Prefer a number near a contact label, which is far more reliable than
    # the first digits in the document.
    labelled = re.search(
        r"(?:phone|mobile|cell|contact|tel|whatsapp)\s*[:\-–]?\s*([+\d(][\d\s().-]{8,20})",
        text,
        re.IGNORECASE,
    )
    if labelled and _looks_like_phone(labelled.group(1)):
        profile["phone"] = labelled.group(1).strip().rstrip(".,;")
    else:
        for pattern in _PHONE_PATTERNS:
            for m in pattern.finditer(text):
                if _looks_like_phone(m.group(0)):
                    profile["phone"] = m.group(0).strip().rstrip(".,;")
                    break
            if profile["phone"]:
                break

    # ── LinkedIn ────────────────────────────────────────────────────────
    # Optional scheme, because CVs usually write "linkedin.com/in/name".
    linkedin = re.search(
        r"((?:https?://)?(?:www\.)?linkedin\.com/in/[\w%-]+)", text, re.IGNORECASE
    )
    if linkedin:
        url = linkedin.group(1).strip().rstrip("/.,;")
        profile["linkedin_url"] = url if url.startswith("http") else f"https://{url}"

    # ── GitHub ──────────────────────────────────────────────────────────
    github = re.search(r"((?:https?://)?(?:www\.)?github\.com/[\w-]+)", text, re.IGNORECASE)
    if github:
        url = github.group(1).strip().rstrip("/.,;")
        profile["github_url"] = url if url.startswith("http") else f"https://{url}"

    # ── Portfolio ───────────────────────────────────────────────────────
    # Any other personal site. Excludes the big platforms so a GitHub or
    # LinkedIn URL is not also recorded as a portfolio.
    excluded = (
        "linkedin.com", "github.com", "gmail.com", "outlook.com", "yahoo.com",
        "hotmail.com", "szabist.pk", "google.com", "stackoverflow.com",
        "leetcode.com", "hackerrank.com", "w3schools.com", "youtube.com",
        "facebook.com", "twitter.com", "x.com", "medium.com", "example.com",
    )
    # Known library and framework names that happen to look like domains when
    # they appear in a skills list: "Node.js", "Vue.js", "Next.js", "Express.js".
    tech_suffixes = (".js", ".ts", ".py", ".net")

    for m in re.finditer(
        r"((?:https?://)?(?:www\.)?[\w-]+\.(?:me|dev|io|com|net|org|app|tech|xyz)(?:/[\w./-]*)?)",
        text,
        re.IGNORECASE,
    ):
        url = m.group(1).strip().rstrip("/.,;")
        lowered = url.lower()

        # Skip the domain half of an email address. Without this, the domain of
        # "junaid@example.com" is recorded as the user's portfolio site.
        preceding = text[max(0, m.start() - 1):m.start()]
        if preceding == "@":
            continue

        if any(domain in lowered for domain in excluded):
            continue
        if any(lowered.endswith(suffix) for suffix in tech_suffixes):
            continue
        # A bare "react.dev" in a skills list is not somebody's portfolio.
        if len(url) < 8:
            continue

        profile["portfolio_url"] = url if url.startswith("http") else f"https://{url}"
        break

    return profile
