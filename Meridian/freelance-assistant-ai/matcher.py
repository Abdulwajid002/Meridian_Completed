"""
matcher.py - Hybrid resume-to-job matching (SRS 4.6, REQ-6.1 to REQ-6.8).

THE FORMULA (REQ-6.2, BR-8)

    Match Score = (0.70 x Skill Overlap) + (0.30 x TF-IDF Cosine Similarity)

Skill overlap is COVERAGE, not Jaccard:

    overlap = matched skills / total skills the JOB asks for

Both are defensible, and the SRS says only "skill overlap". Coverage was
chosen because it answers the question the user actually has — "how much of
what this job wants do I already have?" — and because it pairs naturally with
the missing-skills list in REQ-6.4. Jaccard divides by the union, so a
candidate with many extra unrelated skills scores LOWER on a job they fully
qualify for, which reads as a bug to anyone looking at the screen.

Both numbers are returned separately so the UI can explain a score rather than
just assert it (SRS 5.4, Explainability).

REQ-6.3 FALLBACK

REQ-6.3 says TF-IDF is used "only when a job has no recognizable skills",
which contradicts REQ-6.2's "always 70/30". It is implemented here as a
fallback: when a job description yields no recognised skills, skill overlap is
undefined (0/0, not 0), so the score becomes 100% TF-IDF rather than being
capped at 30. Scoring such a job out of 30 would rank every vague job
description below every precise one regardless of how well it actually fits.

*** This contradiction still needs resolving with the supervisor. ***
"""

from typing import Dict, List, Optional, Sequence

from skill_extractor import extract_skills

SKILL_WEIGHT = 0.70
TFIDF_WEIGHT = 0.30

_vectorizer_available: Optional[bool] = None


def _get_sklearn():
    """Import scikit-learn lazily and report clearly if it is missing."""
    global _vectorizer_available
    try:
        from sklearn.feature_extraction.text import TfidfVectorizer  # noqa: F401
        from sklearn.metrics.pairwise import cosine_similarity  # noqa: F401

        _vectorizer_available = True
        return TfidfVectorizer, cosine_similarity
    except ImportError:
        if _vectorizer_available is None:
            print(
                "  [matcher] scikit-learn is not installed, so the 30% TF-IDF half of the "
                "score cannot be computed. Run: pip install -r requirements.txt"
            )
        _vectorizer_available = False
        return None, None


def _norm(skill: str) -> str:
    return str(skill).strip().lower()


def compute_skill_overlap(resume_skills: Sequence[str], job_skills: Sequence[str]) -> Dict:
    """
    Coverage of the job's required skills by the resume's skills.

    Returns the percentage plus the matched and missing lists (REQ-6.4), with
    the job's original capitalisation preserved so the UI shows "PostgreSQL",
    not "postgresql".
    """
    job_map = {}
    for s in job_skills:
        key = _norm(s)
        if key and key not in job_map:
            job_map[key] = str(s)

    resume_set = {_norm(s) for s in resume_skills if _norm(s)}

    if not job_map:
        # 0/0 is undefined, not zero. The caller treats this as "no skill
        # signal" and falls back to pure TF-IDF (REQ-6.3).
        return {"percent": None, "matched": [], "missing": [], "job_skill_count": 0}

    matched = [job_map[k] for k in job_map if k in resume_set]
    missing = [job_map[k] for k in job_map if k not in resume_set]

    return {
        "percent": round(len(matched) / len(job_map) * 100, 2),
        "matched": sorted(matched),
        "missing": sorted(missing),
        "job_skill_count": len(job_map),
    }


def compute_tfidf_similarity(resume_text: str, job_texts: List[str]) -> List[float]:
    """
    Cosine similarity between the resume and each job description, 0-100.

    The vectorizer is fitted on the resume plus ALL job texts at once. Fitting
    per job would give each one its own vocabulary and IDF weights, making the
    scores incomparable with each other — which defeats the point, since the
    whole feature is a ranking.
    """
    TfidfVectorizer, cosine_similarity = _get_sklearn()
    if TfidfVectorizer is None:
        return [0.0] * len(job_texts)

    if not resume_text or not resume_text.strip() or not job_texts:
        return [0.0] * len(job_texts)

    corpus = [resume_text] + list(job_texts)

    try:
        vectorizer = TfidfVectorizer(
            stop_words="english",
            lowercase=True,
            # Bigrams catch "machine learning" and "data science" as units,
            # which single words would split and dilute.
            ngram_range=(1, 2),
            max_features=20000,
            min_df=1,
        )
        matrix = vectorizer.fit_transform(corpus)
    except ValueError:
        # Raised when every document is stop words or empty.
        return [0.0] * len(job_texts)

    sims = cosine_similarity(matrix[0:1], matrix[1:]).flatten()
    return [round(float(s) * 100, 2) for s in sims]


def match_resume_to_jobs(
    resume_text: str,
    resume_skills: Sequence[str],
    jobs: List[Dict],
) -> List[Dict]:
    """
    Score one resume against many jobs.

    Each job needs: job_id, title, description (company optional).
    Returns one result per job, sorted by score descending (REQ-6.7).
    """
    if not jobs:
        return []

    # The title is prepended because it is the densest description of a role,
    # and TF-IDF would otherwise weight one line of title the same as one line
    # of a thousand-word description.
    job_texts = [
        f"{j.get('title', '')} {j.get('company', '')} {j.get('description', '')}".strip()
        for j in jobs
    ]

    tfidf_scores = compute_tfidf_similarity(resume_text or "", job_texts)

    results = []
    for job, job_text, tfidf in zip(jobs, job_texts, tfidf_scores):
        # Skills are extracted from the job text with the SAME extractor used
        # on resumes. Using a different method on each side would compare
        # incomparable vocabularies.
        job_skills = extract_skills(job_text)
        overlap = compute_skill_overlap(resume_skills, job_skills)

        if overlap["percent"] is None:
            # REQ-6.3 fallback: no recognised skills in the job at all.
            final = round(tfidf, 2)
            skill_component = None
        else:
            final = round(SKILL_WEIGHT * overlap["percent"] + TFIDF_WEIGHT * tfidf, 2)
            skill_component = overlap["percent"]

        results.append(
            {
                "job_id": job.get("job_id"),
                "match_score": max(0.0, min(100.0, final)),
                "skill_overlap": skill_component,
                "tfidf_score": round(tfidf, 2),
                "matched_skills": overlap["matched"],
                "missing_skills": overlap["missing"],
                "job_skill_count": overlap["job_skill_count"],
                "used_tfidf_only": overlap["percent"] is None,
            }
        )

    results.sort(key=lambda r: r["match_score"], reverse=True)
    return results
