"""
Meridian AI / NLP microservice.

WHAT CHANGED AND WHY

1. /process-resume no longer accepts a caller-supplied file_path. It takes
   resume_id + user_id and looks the path up in the database, scoped to the
   owning user. The old signature was an unauthenticated arbitrary file read:
   anyone who could reach this port could hand it any path on the server and
   have the contents written into a resumes row.

2. Every request requires the X-Internal-Key shared secret, and the service
   binds to 127.0.0.1 by default. SRS 3.4 and 5.3 both require that this
   service is reachable only from the backend; it previously bound 0.0.0.0
   with allow_origins=["*"] and no authentication at all.

3. `except HTTPException: raise` now precedes the general handler. Without it,
   the deliberate 422 for a scanned image PDF was caught by
   `except Exception` — HTTPException subclasses Exception — and re-raised as
   a 500, so the user never saw the real message.

4. The failure handler rolls back before writing, and uses its own fresh
   connection. The old one reused a connection that might be in a failed
   transaction, so the status update silently failed too.

5. The file path is confined to the uploads directory, so a bad path already
   in the database cannot be used to read elsewhere on disk.
"""

import base64
import json
import traceback
from pathlib import Path

from fastapi import FastAPI, HTTPException, Header, Depends
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field
from dotenv import load_dotenv

from db import get_db_connection
from env_utils import env_int, env_str
from extractor import extract_text_from_pdf
from llm_gateway import LLMError, check_key, generate_content
from matcher import match_resume_to_jobs
from pdf_render import text_to_pdf_bytes
from prompts import (
    build_cover_letter_prompt,
    build_junni_prompt,
    build_lead_extraction_prompt,
    build_email_classification_prompt,
    build_email_draft_prompt,
    build_proposal_prompt,
    build_tailored_resume_prompt,
    tailored_resume_to_text,
    find_contacts,
    validate_email_classification,
    validate_email_draft,
    validate_lead_extraction,
    validate_tailored_resume,
)
from skill_extractor import extract_skills, extract_profile_links

load_dotenv()

INTERNAL_API_KEY = env_str("INTERNAL_API_KEY")
MAX_RESUME_CHARS = env_int("MAX_RESUME_CHARS", 50000)

# Resumes live in Backend/uploads relative to the repository root. The AI
# service only ever reads from inside this folder.
UPLOADS_DIR = (Path(__file__).resolve().parent.parent / "Backend" / "uploads").resolve()

app = FastAPI(title="Meridian AI & NLP Microservice", version="1.1.0")

# SRS 3.4: this service talks to the Node backend server-to-server, so in
# normal operation no browser origin needs access. The old wildcard let any
# website on the internet call it from a user's browser.
_allowed = [o.strip() for o in env_str("ALLOWED_ORIGINS").split(",") if o.strip()]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_allowed,
    allow_credentials=bool(_allowed),
    allow_methods=["POST", "GET"],
    allow_headers=["Content-Type", "X-Internal-Key"],
)


async def require_internal_key(x_internal_key: str = Header(default="")) -> None:
    """
    Shared-secret gate. The backend sends INTERNAL_API_KEY as X-Internal-Key.

    If the key is unset we refuse everything rather than defaulting to open:
    a misconfiguration should fail loudly, not silently disable the only
    authentication this service has.
    """
    if not INTERNAL_API_KEY:
        raise HTTPException(
            status_code=503,
            detail=(
                "INTERNAL_API_KEY is not configured on the AI service. "
                "Set it in freelance-assistant-ai/.env to match Backend/.env."
            ),
        )
    if x_internal_key != INTERNAL_API_KEY:
        raise HTTPException(status_code=401, detail="Invalid or missing internal API key.")


class ProcessResumeRequest(BaseModel):
    resume_id: int = Field(..., gt=0)
    user_id: int = Field(..., gt=0)


def _safe_resume_path(raw_path: str) -> Path:
    """
    Confine reads to the uploads directory.

    Even though the path now comes from our own database rather than the
    caller, a bad row must not become a file-read primitive.
    """
    candidate = Path(raw_path).resolve()
    try:
        candidate.relative_to(UPLOADS_DIR)
    except ValueError:
        raise HTTPException(
            status_code=400,
            detail="Stored resume path is outside the uploads directory; refusing to read it.",
        )
    if not candidate.is_file():
        raise HTTPException(status_code=410, detail="The stored resume file is missing from disk.")
    return candidate


def _mark_failed(resume_id: int, note: str | None = None) -> None:
    """Record a processing failure on its own connection (REQ-4.9)."""
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cur:
            if note:
                cur.execute(
                    "UPDATE resumes SET status = 'failed', raw_text = %s WHERE resume_id = %s;",
                    (note, resume_id),
                )
            else:
                cur.execute(
                    "UPDATE resumes SET status = 'failed' WHERE resume_id = %s;",
                    (resume_id,),
                )
        conn.commit()
    except Exception as db_err:  # noqa: BLE001 - last-resort logging
        print(f"Failed to set resume {resume_id} status to failed: {db_err}")
    finally:
        if conn:
            conn.close()


@app.get("/health")
def health_check():
    """Unauthenticated so the backend can check liveness cheaply."""
    return {
        "status": "healthy",
        "service": "Meridian AI Microservice",
        "port": env_int("PORT", 8000),
        "internal_key_configured": bool(INTERNAL_API_KEY),
        "uploads_dir_exists": UPLOADS_DIR.is_dir(),
        # Whether the LLM is configured, without revealing the key or the
        # account's quota — this endpoint is unauthenticated.
        "llm_mode": "live" if env_str("OPENROUTER_API_KEY") else "mock",
        "llm_key_configured": bool(env_str("OPENROUTER_API_KEY")),
    }


@app.post("/process-resume", dependencies=[Depends(require_internal_key)])
def process_resume(request: ProcessResumeRequest):
    """
    Extract text and skills from a stored resume and update the database.

    The file path is resolved from the database using BOTH resume_id and
    user_id, so a resume can only ever be processed on behalf of its owner
    (SRS 5.3, BR-1).
    """
    conn = None
    try:
        # ── Step 1: resolve the file, scoped to its owner ───────────────
        conn = get_db_connection()
        with conn.cursor() as cur:
            cur.execute(
                "SELECT file_path, original_name FROM resumes "
                "WHERE resume_id = %s AND user_id = %s;",
                (request.resume_id, request.user_id),
            )
            row = cur.fetchone()

        if not row:
            # 404 rather than 403: do not confirm that another user's resume
            # exists.
            raise HTTPException(status_code=404, detail="Resume not found for this user.")

        file_path = _safe_resume_path(row["file_path"])
        original_name = row.get("original_name") or file_path.name

        # SRS 2.5: "Only PDF files are read for text. DOC and DOCX can be
        # uploaded but are not parsed."
        if file_path.suffix.lower() != ".pdf":
            _mark_failed(
                request.resume_id,
                "[Not a PDF - DOC/DOCX files are stored but not parsed for text]",
            )
            raise HTTPException(
                status_code=415,
                detail=(
                    f"'{original_name}' is not a PDF. DOC and DOCX files are stored but not "
                    "parsed for skills. Please upload a PDF resume."
                ),
            )

        # ── Step 2: extract text ────────────────────────────────────────
        raw_text = extract_text_from_pdf(str(file_path))

        if not raw_text.strip():
            _mark_failed(
                request.resume_id,
                "[Scanned image PDF - No text layer found]",
            )
            raise HTTPException(
                status_code=422,
                detail=(
                    "No selectable text found in the uploaded PDF. It appears to be a scanned "
                    "image or flattened screenshot. Please upload a PDF with selectable text."
                ),
            )

        # ── Step 3: skills and profile links ────────────────────────────
        # NFR-P5 caps the text fed to extraction. Applied here, before either
        # pass, so the regex pass is bounded too — previously only the spaCy
        # pass respected the limit, while the regex pass scanned the whole
        # document with 90+ patterns.
        capped_text = raw_text[:MAX_RESUME_CHARS]
        skills = extract_skills(capped_text)
        profile_links = extract_profile_links(capped_text)

        # ── Step 4: persist ─────────────────────────────────────────────
        with conn.cursor() as cur:
            cur.execute(
                """
                UPDATE resumes
                   SET raw_text         = %s,
                       extracted_skills = %s,
                       status           = 'processed'
                 WHERE resume_id = %s AND user_id = %s
                RETURNING user_id;
                """,
                (raw_text, json.dumps(skills), request.resume_id, request.user_id),
            )
            result = cur.fetchone()

            # Only fill profile fields that are currently empty, so the service
            # never overwrites something the user typed themselves.
            if result and result.get("user_id"):
                cur.execute(
                    """
                    UPDATE users
                       SET phone         = COALESCE(phone, %s),
                           linkedin_url  = COALESCE(linkedin_url, %s),
                           github_url    = COALESCE(github_url, %s),
                           portfolio_url = COALESCE(portfolio_url, %s)
                     WHERE user_id = %s;
                    """,
                    (
                        profile_links.get("phone"),
                        profile_links.get("linkedin_url"),
                        profile_links.get("github_url"),
                        profile_links.get("portfolio_url"),
                        request.user_id,
                    ),
                )

        conn.commit()

        return {
            "success": True,
            "message": "Resume processed successfully",
            "resume_id": request.resume_id,
            "skills_count": len(skills),
            "extracted_skills": skills,
            "extracted_profile": profile_links,
            "text_length": len(raw_text),
            "text_truncated": len(raw_text) > MAX_RESUME_CHARS,
        }

    # CRITICAL: this must come before `except Exception`. HTTPException is a
    # subclass of Exception, so without this clause every deliberate 404/415/422
    # above was swallowed and re-raised as a 500 with the wrong message.
    except HTTPException:
        if conn:
            conn.rollback()
        raise

    except FileNotFoundError as e:
        if conn:
            conn.rollback()
        _mark_failed(request.resume_id)
        raise HTTPException(status_code=410, detail=str(e)) from e

    except Exception as e:
        # Roll back before touching the connection again: after an error the
        # transaction is aborted and any further statement on it fails too.
        if conn:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
        traceback.print_exc()
        _mark_failed(request.resume_id)
        raise HTTPException(status_code=500, detail=f"Resume processing failed: {e}") from e

    finally:
        if conn:
            conn.close()


# ════════════════════════════════════════════════════════════════════════
#  Module 5 — Hybrid matching (SRS 4.6, REQ-6.1 to REQ-6.8)
# ════════════════════════════════════════════════════════════════════════


class MatchRequest(BaseModel):
    user_id: int = Field(..., gt=0)
    resume_id: int = Field(..., gt=0)
    # Omit to score every stored job; pass ids to score only those.
    job_ids: list[int] | None = None
    # Skip jobs that already have a score for this resume.
    only_unmatched: bool = True
    limit: int = Field(default=200, gt=0, le=1000)


def _load_resume(cur, resume_id: int, user_id: int) -> dict:
    """Fetch a resume, scoped to its owner (SRS 5.3, BR-1)."""
    cur.execute(
        "SELECT resume_id, original_name, COALESCE(raw_text,'') AS raw_text, "
        "       extracted_skills, manual_skills, status "
        "  FROM resumes WHERE resume_id = %s AND user_id = %s;",
        (resume_id, user_id),
    )
    row = cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Resume not found for this user.")
    return row


def _parse_skill_json(raw) -> list:
    if not raw:
        return []
    if isinstance(raw, list):
        return raw
    try:
        parsed = json.loads(raw)
        return parsed if isinstance(parsed, list) else []
    except (ValueError, TypeError):
        return []


@app.post("/match", dependencies=[Depends(require_internal_key)])
def match_jobs(request: MatchRequest):
    """
    Score the given resume against stored jobs and persist the results.

    REQ-6.6 upserts on (user_id, resume_id, job_id) — three columns — so
    re-running is safe and switching active resume never overwrites another
    resume's scores.
    """
    conn = None
    try:
        conn = get_db_connection()

        with conn.cursor() as cur:
            resume = _load_resume(cur, request.resume_id, request.user_id)

            if resume["status"] != "processed":
                raise HTTPException(
                    status_code=409,
                    detail=(
                        f"Resume '{resume['original_name']}' has not been parsed yet "
                        f"(status: {resume['status']}). Matching needs its extracted text."
                    ),
                )

            resume_skills = _parse_skill_json(resume["extracted_skills"]) + _parse_skill_json(
                resume["manual_skills"]
            )

            # ── Pick the jobs to score ──────────────────────────────────
            if request.job_ids:
                cur.execute(
                    "SELECT job_id, title, COALESCE(company,'') AS company, "
                    "       COALESCE(description,'') AS description "
                    "  FROM jobs WHERE job_id = ANY(%s);",
                    (request.job_ids,),
                )
            elif request.only_unmatched:
                cur.execute(
                    "SELECT j.job_id, j.title, COALESCE(j.company,'') AS company, "
                    "       COALESCE(j.description,'') AS description "
                    "  FROM jobs j "
                    "  LEFT JOIN job_matches m ON m.job_id = j.job_id "
                    "       AND m.user_id = %s AND m.resume_id = %s "
                    " WHERE m.match_id IS NULL "
                    " ORDER BY j.fetched_at DESC LIMIT %s;",
                    (request.user_id, request.resume_id, request.limit),
                )
            else:
                cur.execute(
                    "SELECT job_id, title, COALESCE(company,'') AS company, "
                    "       COALESCE(description,'') AS description "
                    "  FROM jobs ORDER BY fetched_at DESC LIMIT %s;",
                    (request.limit,),
                )

            jobs = [dict(r) for r in cur.fetchall()]

        if not jobs:
            return {
                "success": True,
                "message": "No jobs to score. Sync jobs first.",
                "matched": 0,
                "results": [],
            }

        results = match_resume_to_jobs(
            resume_text=resume["raw_text"],
            resume_skills=resume_skills,
            jobs=jobs,
        )

        # ── Persist (REQ-6.6) ───────────────────────────────────────────
        with conn.cursor() as cur:
            for r in results:
                cur.execute(
                    """
                    INSERT INTO job_matches
                        (user_id, resume_id, job_id, match_score, skill_overlap,
                         tfidf_score, matched_skills, missing_skills, matched_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, NOW())
                    ON CONFLICT (user_id, resume_id, job_id) DO UPDATE SET
                        match_score    = EXCLUDED.match_score,
                        skill_overlap  = EXCLUDED.skill_overlap,
                        tfidf_score    = EXCLUDED.tfidf_score,
                        matched_skills = EXCLUDED.matched_skills,
                        missing_skills = EXCLUDED.missing_skills,
                        matched_at     = NOW();
                    """,
                    (
                        request.user_id,
                        request.resume_id,
                        r["job_id"],
                        r["match_score"],
                        r["skill_overlap"],
                        r["tfidf_score"],
                        json.dumps(r["matched_skills"]),
                        json.dumps(r["missing_skills"]),
                    ),
                )

            # REQ-6.8: notify when bulk matching finishes with strong results.
            strong = [r for r in results if r["match_score"] >= 80]
            if strong:
                cur.execute(
                    """
                    INSERT INTO notifications (user_id, type, title, message, link)
                    VALUES (%s, 'match', %s, %s, '/jobs');
                    """,
                    (
                        request.user_id,
                        f"{len(strong)} strong job match{'es' if len(strong) != 1 else ''} found",
                        f"Scoring finished for '{resume['original_name']}'. "
                        f"{len(strong)} job{'s' if len(strong) != 1 else ''} scored 80% or above.",
                    ),
                )

        conn.commit()

        scores = [r["match_score"] for r in results]
        return {
            "success": True,
            "message": f"Scored {len(results)} job(s).",
            "matched": len(results),
            "resume_id": request.resume_id,
            "formula": "0.70 * skill_overlap + 0.30 * tfidf_cosine",
            "average_score": round(sum(scores) / len(scores), 2) if scores else 0,
            "top_matches": len([s for s in scores if s >= 60]),
            "results": results[:50],
        }

    # Must precede `except Exception`: HTTPException subclasses it, so without
    # this a deliberate 404 or 409 would be re-raised as a 500.
    except HTTPException:
        if conn:
            conn.rollback()
        raise

    except Exception as e:
        if conn:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Matching failed: {e}") from e

    finally:
        if conn:
            conn.close()


# ════════════════════════════════════════════════════════════════════════
#  Module 6 — Application Studio (SRS 4.7 and 4.8, REQ-7.x and REQ-8.x)
# ════════════════════════════════════════════════════════════════════════
#
# SRS 4.7.2 step 2: "The AI Service builds a prompt from the resume, job, and
# match data and calls the LLM through OpenRouter. If a model fails, it tries
# the next fallback model." So prompt construction and the LLM call both live
# here, in the AI service, not in the Node backend. Node orchestrates and owns
# persistence; this service owns the model.
#
# REQ-7.4 — "shall not save generated content until the user clicks Save" —
# means these endpoints deliberately return text WITHOUT writing to the
# proposals table. Saving is a separate, explicit call from the backend.


CONTENT_TYPES = ("cover_letter", "proposal")

# REQ-7.6: four distinct error classes, four distinct HTTP statuses, so the
# frontend can show a specific message without string-matching.
#
# ERR_AUTH maps to 502 and NOT to 401 on purpose. SRS 4.7.2's exception flow is
# explicit: "An invalid key is reported as a server error and does not log the
# user out." The frontend's axios interceptor clears the session on 401, so
# returning 401 for a bad OpenRouter key would throw the user to the login
# screen over a server-side misconfiguration they cannot fix.
_LLM_ERROR_STATUS = {
    "auth": 502,
    "credit": 402,
    "rate_limit": 429,
    "unavailable": 503,
    "bad_request": 500,
    "empty": 502,
}


class GenerateContentRequest(BaseModel):
    user_id: int = Field(..., gt=0)
    resume_id: int = Field(..., gt=0)
    job_id: int = Field(..., gt=0)
    content_type: str = Field(default="cover_letter")
    tone: str = Field(default="professional", max_length=40)


class TailorResumeRequest(BaseModel):
    user_id: int = Field(..., gt=0)
    resume_id: int = Field(..., gt=0)
    job_id: int = Field(..., gt=0)


def _load_contact(cur, user_id: int) -> dict:
    """
    The user's own profile details, for the resume's contact block (REQ-8.2).

    These never go into the prompt — prompts.py withholds them deliberately so
    the model cannot invent a name or an email. They are read here and written
    into the document by code, so an ATS gets the real values and there is no
    fabrication risk. A user who has not filled in their profile simply gets a
    shorter header; the UI warns when a field an ATS needs is missing.
    """
    cur.execute(
        "SELECT full_name, email, phone, location, linkedin_url, github_url, portfolio_url "
        "  FROM users WHERE user_id = %s;",
        (user_id,),
    )
    row = cur.fetchone()
    return dict(row) if row else {}


def _load_job(cur, job_id: int) -> dict:
    """Jobs are global (not user-scoped), unlike resumes and matches."""
    cur.execute(
        "SELECT job_id, title, COALESCE(company,'') AS company, "
        "       COALESCE(location,'') AS location, COALESCE(description,'') AS description, "
        "       COALESCE(employment_type,'') AS employment_type, COALESCE(salary,'') AS salary "
        "  FROM jobs WHERE job_id = %s;",
        (job_id,),
    )
    row = cur.fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Job not found.")
    return row


def _load_match(cur, user_id: int, resume_id: int, job_id: int) -> dict:
    """
    REQ-7.2 and BR-3: content can only be generated for a job that has been
    matched with this resume.

    This is not red tape. The match record is what supplies matched_skills and
    missing_skills to the prompt; without it the model would be writing from
    the resume and job text alone, which is exactly the situation where it
    starts guessing at fit. The gate protects output quality, not just the
    business rule.
    """
    cur.execute(
        "SELECT match_id, match_score, skill_overlap, tfidf_score, "
        "       matched_skills, missing_skills "
        "  FROM job_matches "
        " WHERE user_id = %s AND resume_id = %s AND job_id = %s;",
        (user_id, resume_id, job_id),
    )
    row = cur.fetchone()
    if not row:
        raise HTTPException(
            status_code=409,
            detail="Run job matching before generating a proposal.",
        )
    return row


def _resume_for_generation(cur, resume_id: int, user_id: int) -> tuple[dict, list]:
    resume = _load_resume(cur, resume_id, user_id)
    if resume["status"] != "processed":
        raise HTTPException(
            status_code=409,
            detail=(
                f"Resume '{resume['original_name']}' has not been parsed yet "
                f"(status: {resume['status']}). Generation needs its extracted text."
            ),
        )
    if not (resume.get("raw_text") or "").strip():
        raise HTTPException(
            status_code=409,
            detail=(
                "The active resume has no extracted text, so there are no facts to "
                "ground the content in. Re-upload it as a PDF with selectable text."
            ),
        )
    skills = _parse_skill_json(resume["extracted_skills"]) + _parse_skill_json(
        resume["manual_skills"]
    )
    return resume, skills


def _match_for_prompt(match: dict) -> dict:
    return {
        "match_score": float(match["match_score"]) if match["match_score"] is not None else None,
        "matched_skills": _parse_skill_json(match["matched_skills"]),
        "missing_skills": _parse_skill_json(match["missing_skills"]),
    }


def _raise_llm(err: LLMError) -> None:
    raise HTTPException(
        status_code=_LLM_ERROR_STATUS.get(err.kind, 502),
        detail=err.message,
    )


@app.get("/llm/status", dependencies=[Depends(require_internal_key)])
def llm_status():
    """
    Configuration and remaining free-tier allowance.

    Surfaced in the UI because the free tier's daily cap is an account-wide
    counter: finding out mid-demo that 50 requests are gone is avoidable.
    """
    return check_key()


@app.post("/generate/content", dependencies=[Depends(require_internal_key)])
def generate_application_content(request: GenerateContentRequest):
    """REQ-7.1: generate a cover letter or freelance proposal. Saves nothing."""
    if request.content_type not in CONTENT_TYPES:
        raise HTTPException(
            status_code=400,
            detail=f"content_type must be one of: {', '.join(CONTENT_TYPES)}.",
        )

    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cur:
            resume, skills = _resume_for_generation(cur, request.resume_id, request.user_id)
            job = _load_job(cur, request.job_id)
            match = _load_match(cur, request.user_id, request.resume_id, request.job_id)

        builder = (
            build_cover_letter_prompt
            if request.content_type == "cover_letter"
            else build_proposal_prompt
        )
        system, user = builder(
            resume_text=resume["raw_text"],
            resume_skills=skills,
            job=dict(job),
            match=_match_for_prompt(match),
            tone=request.tone,
        )

        try:
            result = generate_content(system=system, user=user, max_tokens=1200, temperature=0.4)
        except LLMError as err:
            # Log the per-model attempts: this is the evidence that REQ-7.3's
            # fallback actually ran, and the first thing to look at when a
            # generation fails.
            print(f"[llm] {request.content_type} failed ({err.kind}): {err.message}")
            for a in err.attempts:
                print(f"[llm]   tried {a.get('model')} -> {a.get('status')} {a.get('error', '')}")
            _raise_llm(err)

        if len(result["attempts"]) > 1:
            print(
                f"[llm] fallback used: {result['model_used']} answered after "
                f"{len(result['attempts']) - 1} failed attempt(s)."
            )

        return {
            "success": True,
            "content_type": request.content_type,
            "text": result["text"],
            "model_used": result["model_used"],
            "is_mock": result["is_mock"],
            "attempts": result["attempts"],
            "usage": result.get("usage"),
            "job": {"job_id": job["job_id"], "title": job["title"], "company": job["company"]},
            "match_score": float(match["match_score"]) if match["match_score"] is not None else None,
            # REQ-7.4 made explicit in the payload, so the UI never has to guess.
            "saved": False,
        }

    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except Exception as e:
        if conn:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Content generation failed: {e}") from e
    finally:
        if conn:
            conn.close()


@app.post("/generate/tailored-resume", dependencies=[Depends(require_internal_key)])
def generate_tailored_resume(request: TailorResumeRequest):
    """
    REQ-8.1 to REQ-8.4: rewrite the active resume for one matched job.

    REQ-8.6 — "shall not change the original resume" — is satisfied by never
    issuing an UPDATE against the resumes table anywhere in this function.
    """
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cur:
            resume, skills = _resume_for_generation(cur, request.resume_id, request.user_id)
            job = _load_job(cur, request.job_id)
            match = _load_match(cur, request.user_id, request.resume_id, request.job_id)
            contact = _load_contact(cur, request.user_id)

        system, user = build_tailored_resume_prompt(
            resume_text=resume["raw_text"],
            resume_skills=skills,
            job=dict(job),
            match=_match_for_prompt(match),
        )

        try:
            # Lower temperature than the letters: this is an editing task where
            # drifting from the source is the failure mode, not dullness.
            #
            # The token budget is far larger than the letters' 1,200, for two
            # reasons that compound. A whole resume as JSON — summary, skills,
            # every role with bullets, education — is simply long. And several
            # free models are reasoning models whose internal thinking is
            # charged against the same budget, so a ceiling that merely fits
            # the answer leaves nothing to think with and returns empty
            # content. 2,000 was too tight and failed exactly that way.
            result = generate_content(
                system=system,
                user=user,
                max_tokens=env_int("LLM_RESUME_MAX_TOKENS", 8000),
                temperature=0.2,
            )
        except LLMError as err:
            print(f"[llm] tailored resume failed ({err.kind}): {err.message}")
            for a in err.attempts:
                print(f"[llm]   tried {a.get('model')} -> {a.get('status')} {a.get('error', '')}")
            _raise_llm(err)

        # SRS 4.8.2 "Alternate Flow (Invalid AI output)": structure is checked,
        # and a malformed reply becomes a retryable 422 rather than a stored mess.
        if result["is_mock"]:
            # Mock mode returns prose, not JSON. Hand back a clearly-labelled
            # structure so the UI can be developed without a key.
            structured = {
                "summary": "[MOCK] Set OPENROUTER_API_KEY to generate a real tailored resume.",
                "skills": skills[:12],
                "experience": [
                    {
                        "role": "[MOCK ROLE]",
                        "company": "[MOCK COMPANY]",
                        "period": "",
                        "bullets": ["[MOCK] No model was called; this is placeholder structure."],
                    }
                ],
                "education": [],
                "keywords_added": _parse_skill_json(match["missing_skills"])[:5],
            }
        else:
            try:
                structured = validate_tailored_resume(result["text"])
            except ValueError as e:
                print(f"[llm] tailored resume structure rejected: {e}")
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"The AI returned an unexpected format, so nothing was saved. "
                        f"Please try again. ({e})"
                    ),
                ) from e

        # SRS 4.8.2 step 3 asks for a notification once the result is shown.
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO notifications (user_id, type, title, message, link)
                VALUES (%s, 'application', %s, %s, '/studio');
                """,
                (
                    request.user_id,
                    "Tailored resume ready",
                    f"A tailored resume for '{job['title']}' at "
                    f"{job['company'] or 'this company'} is ready to review.",
                ),
            )
        conn.commit()

        return {
            "success": True,
            "content_type": "tailored_resume",
            "structured": structured,
            "text": tailored_resume_to_text(structured, contact),
            # Which ATS-required fields the user's profile is missing, so the
            # UI can say "add your phone number" rather than silently shipping
            # a resume a parser cannot file.
            "missing_contact_fields": [
                f for f in ("full_name", "email", "phone", "location") if not (contact.get(f) or "").strip()
            ],
            # REQ-8.3, and the SRS 5.2 review surface: the user sees exactly
            # which job vocabulary the model introduced.
            "keywords_added": structured.get("keywords_added", []),
            "model_used": result["model_used"],
            "is_mock": result["is_mock"],
            "attempts": result["attempts"],
            "usage": result.get("usage"),
            "job": {"job_id": job["job_id"], "title": job["title"], "company": job["company"]},
            "saved": False,
        }

    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except Exception as e:
        if conn:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Resume tailoring failed: {e}") from e
    finally:
        if conn:
            conn.close()


# ════════════════════════════════════════════════════════════════════════
#  Module 7 — Communication Hub (SRS 4.10, 4.11)
# ════════════════════════════════════════════════════════════════════════
#
# Gmail itself is handled entirely in the Node backend: OAuth, token
# encryption, and every Gmail API call. This service only does the two things
# that need a model — classifying synced emails (REQ-10.7) and drafting new
# ones (REQ-11.1) — so there is still exactly one place that talks to
# OpenRouter, which is what REQ-7.3 asks for.


class EmailToClassify(BaseModel):
    sender: str = Field(default="", max_length=400)
    subject: str = Field(default="", max_length=1000)
    body: str = Field(default="", max_length=20000)


class ClassifyEmailsRequest(BaseModel):
    user_id: int = Field(..., gt=0)
    # REQ-10.6 caps a sync at 15. The ceiling here is a little higher so a
    # configured GMAIL_SYNC_LIMIT can be raised without this rejecting it.
    emails: list[EmailToClassify] = Field(..., min_length=1, max_length=50)


class DraftEmailRequest(BaseModel):
    user_id: int = Field(..., gt=0)
    preset: str = Field(default="follow_up", max_length=40)
    resume_id: int | None = None
    job_id: int | None = None
    recipient_name: str | None = Field(default=None, max_length=200)
    company: str | None = Field(default=None, max_length=200)
    notes: str | None = Field(default=None, max_length=2000)
    # For a reply: the email being replied to, passed through by the backend
    # so this service never needs Gmail access of its own.
    original_sender: str | None = Field(default=None, max_length=400)
    original_subject: str | None = Field(default=None, max_length=1000)
    original_body: str | None = Field(default=None, max_length=20000)


@app.post("/emails/classify", dependencies=[Depends(require_internal_key)])
def classify_emails(request: ClassifyEmailsRequest):
    """
    REQ-10.7: sort a batch of emails into the five categories.

    One model call for the whole batch — see build_email_classification_prompt
    for why that matters against a 50-request daily allowance.

    This endpoint does not raise on a model failure. REQ-10.7 says a failed
    classification becomes 'other', and a sync that filed 12 of 15 emails
    correctly is worth keeping: the emails are already fetched, and throwing
    them away would mean fetching them again to try the same model. So a total
    model failure returns every email as 'other' with `llm_failed` set, and the
    UI offers a re-classify.
    """
    emails = [e.model_dump() for e in request.emails]
    system, user = build_email_classification_prompt(emails)

    try:
        result = generate_content(
            system=system,
            user=user,
            # Roughly 60 tokens per result plus reasoning headroom.
            max_tokens=env_int("LLM_CLASSIFY_MAX_TOKENS", 4000),
            # Classification is a labelling task; creativity is a defect here.
            temperature=0.0,
        )
    except LLMError as err:
        print(f"[llm] email classification failed ({err.kind}): {err.message}")
        for a in err.attempts:
            print(f"[llm]   tried {a.get('model')} -> {a.get('status')} {a.get('error', '')}")
        return {
            "success": True,
            "results": [
                {"category": "other", "company": "", "summary": ""} for _ in emails
            ],
            "failed_indexes": list(range(len(emails))),
            "llm_failed": True,
            "llm_error": err.message,
            "model_used": None,
            "is_mock": False,
        }

    if result["is_mock"]:
        # Mock mode: label everything 'other' and say so, rather than
        # inventing categories that look real.
        return {
            "success": True,
            "results": [
                {"category": "other", "company": "", "summary": "[MOCK] No model was called."}
                for _ in emails
            ],
            "failed_indexes": [],
            "llm_failed": False,
            "model_used": "mock",
            "is_mock": True,
        }

    results, failed = validate_email_classification(result["text"], len(emails))

    if failed:
        print(
            f"[llm] classification: {len(emails) - len(failed)}/{len(emails)} classified, "
            f"{len(failed)} fell back to 'other' (indexes {failed})"
        )

    return {
        "success": True,
        "results": results,
        "failed_indexes": failed,
        "llm_failed": False,
        "model_used": result["model_used"],
        "is_mock": False,
        "attempts": result["attempts"],
        "usage": result.get("usage"),
    }


@app.post("/emails/draft", dependencies=[Depends(require_internal_key)])
def draft_email(request: DraftEmailRequest):
    """REQ-11.1 and REQ-11.2: draft a subject line and body."""
    conn = None
    try:
        resume_text = None
        skills: list = []
        job = None

        # The resume and job are optional: a cold-outreach email can be written
        # without a specific listing, and a reply needs only the original.
        if request.resume_id or request.job_id:
            conn = get_db_connection()
            with conn.cursor() as cur:
                if request.resume_id:
                    resume, skills = _resume_for_generation(cur, request.resume_id, request.user_id)
                    resume_text = resume["raw_text"]
                if request.job_id:
                    job = dict(_load_job(cur, request.job_id))

        original = None
        if request.original_body or request.original_subject:
            original = {
                "sender": request.original_sender,
                "subject": request.original_subject,
                "body": request.original_body,
            }

        system, user = build_email_draft_prompt(
            preset=request.preset,
            resume_text=resume_text,
            resume_skills=skills,
            job=job,
            recipient_name=request.recipient_name,
            company=request.company,
            original_email=original,
            notes=request.notes,
        )

        try:
            result = generate_content(
                system=system,
                user=user,
                max_tokens=env_int("LLM_EMAIL_MAX_TOKENS", 3000),
                temperature=0.4,
            )
        except LLMError as err:
            print(f"[llm] email draft failed ({err.kind}): {err.message}")
            for a in err.attempts:
                print(f"[llm]   tried {a.get('model')} -> {a.get('status')} {a.get('error', '')}")
            _raise_llm(err)

        if result["is_mock"]:
            structured = {
                "subject": "[MOCK] Set OPENROUTER_API_KEY for a real draft",
                "body": (
                    "[MOCK OUTPUT — no API key configured, nothing was sent to OpenRouter]\n\n"
                    "This is placeholder text so the composer can be tested end to end.\n\n"
                    "Best,\n[YOUR NAME]"
                ),
            }
        else:
            try:
                structured = validate_email_draft(result["text"])
            except ValueError as e:
                print(f"[llm] email draft structure rejected: {e}")
                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"The AI returned an unexpected format, so no draft was created. "
                        f"Please try again. ({e})"
                    ),
                ) from e

        return {
            "success": True,
            "preset": request.preset,
            "subject": structured["subject"],
            "body": structured["body"],
            "model_used": result["model_used"],
            "is_mock": result["is_mock"],
            "attempts": result["attempts"],
            "usage": result.get("usage"),
            # Nothing is sent or saved by this call (the REQ-7.4 principle,
            # applied to email: the user reviews before anything leaves).
            "sent": False,
        }

    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except Exception as e:
        if conn:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Email drafting failed: {e}") from e
    finally:
        if conn:
            conn.close()


class ApplicationKitRequest(BaseModel):
    user_id: int = Field(..., gt=0)
    resume_id: int = Field(..., gt=0)
    job_id: int = Field(..., gt=0)
    tone: str = Field(default="professional", max_length=40)


@app.post("/generate/application-kit", dependencies=[Depends(require_internal_key)])
def generate_application_kit(request: ApplicationKitRequest):
    """
    REQ-11.4: a cover letter and a tailored resume, both as PDFs, in one call.

    SRS 4.11.2 (Send Application Kit) step 1 says the system "generates a cover
    letter and a tailored resume at the same time", so this is one endpoint
    rather than the backend making two generate calls and two render calls. It
    returns the text for the preview the user confirms, and the PDF bytes for
    the attachments.

    COSTS TWO MODEL REQUESTS. Worth stating plainly because the free tier
    allows 50 a day across the whole account: one application kit is 4% of a
    day's allowance.

    Nothing is sent from here. The backend sends, after the user confirms the
    preview — SRS 4.11.2's alternate flow requires that cancelling at the
    preview sends nothing.
    """
    conn = None
    try:
        conn = get_db_connection()
        with conn.cursor() as cur:
            resume, skills = _resume_for_generation(cur, request.resume_id, request.user_id)
            job = _load_job(cur, request.job_id)
            match = _load_match(cur, request.user_id, request.resume_id, request.job_id)
            contact = _load_contact(cur, request.user_id)

        match_for_prompt = _match_for_prompt(match)

        # 1. Cover letter.
        system, user = build_cover_letter_prompt(
            resume_text=resume["raw_text"],
            resume_skills=skills,
            job=dict(job),
            match=match_for_prompt,
            tone=request.tone,
        )
        try:
            letter = generate_content(
                system=system, user=user, max_tokens=1200, temperature=0.4
            )
        except LLMError as err:
            print(f"[llm] application kit (letter) failed ({err.kind}): {err.message}")
            _raise_llm(err)

        # 2. Tailored resume.
        system, user = build_tailored_resume_prompt(
            resume_text=resume["raw_text"],
            resume_skills=skills,
            job=dict(job),
            match=match_for_prompt,
        )
        try:
            tailored = generate_content(
                system=system,
                user=user,
                max_tokens=env_int("LLM_RESUME_MAX_TOKENS", 8000),
                temperature=0.2,
            )
        except LLMError as err:
            print(f"[llm] application kit (resume) failed ({err.kind}): {err.message}")
            _raise_llm(err)

        if tailored["is_mock"]:
            structured = {
                "summary": "[MOCK] Set OPENROUTER_API_KEY to generate a real tailored resume.",
                "skills": skills[:12],
                "experience": [],
                "education": [],
                "keywords_added": [],
            }
        else:
            try:
                structured = validate_tailored_resume(tailored["text"])
            except ValueError as e:
                print(f"[llm] application kit resume structure rejected: {e}")
                raise HTTPException(
                    status_code=422,
                    detail=(
                        "The AI returned an unexpected format for the tailored resume, so no kit "
                        f"was built and nothing was sent. Please try again. ({e})"
                    ),
                ) from e

        resume_text_out = tailored_resume_to_text(structured, contact)
        letter_text_out = letter["text"]

        # 3. Render both. A filename an ATS and a human can both read; a
        #    recruiter with 200 attachments should not have to open
        #    "document (1).pdf" to find out whose it is.
        who = (contact.get("full_name") or "candidate").strip() or "candidate"
        safe_who = "".join(c if (c.isalnum() or c in " -_") else "" for c in who).strip().replace(" ", "_")
        safe_role = "".join(
            c if (c.isalnum() or c in " -_") else "" for c in (job["title"] or "role")
        ).strip().replace(" ", "_")[:50]

        return {
            "success": True,
            "cover_letter_text": letter_text_out,
            "tailored_resume_text": resume_text_out,
            "structured": structured,
            "keywords_added": structured.get("keywords_added", []),
            "missing_contact_fields": [
                f
                for f in ("full_name", "email", "phone", "location")
                if not (contact.get(f) or "").strip()
            ],
            "attachments": [
                {
                    "filename": f"{safe_who}_Cover_Letter_{safe_role}.pdf",
                    "mime_type": "application/pdf",
                    "content_base64": base64.b64encode(
                        text_to_pdf_bytes(letter_text_out)
                    ).decode("ascii"),
                },
                {
                    "filename": f"{safe_who}_Resume_{safe_role}.pdf",
                    "mime_type": "application/pdf",
                    "content_base64": base64.b64encode(
                        text_to_pdf_bytes(resume_text_out)
                    ).decode("ascii"),
                },
            ],
            "job": {"job_id": job["job_id"], "title": job["title"], "company": job["company"]},
            "model_used": tailored["model_used"],
            "is_mock": tailored["is_mock"],
            # SRS 4.11.2: the user confirms the preview before anything is sent.
            "sent": False,
        }

    except HTTPException:
        if conn:
            conn.rollback()
        raise
    except Exception as e:
        if conn:
            try:
                conn.rollback()
            except Exception:  # noqa: BLE001
                pass
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Application kit generation failed: {e}") from e
    finally:
        if conn:
            conn.close()


# ════════════════════════════════════════════════════════════════════════
#  Module 8 — WhatsApp job lead ingestion (SRS 4.12)
# ════════════════════════════════════════════════════════════════════════
#
# The WhatsApp session itself lives entirely in the Node backend. This service
# only decides whether a message is a job post and pulls the details out of it
# (REQ-12.5), keeping the single-LLM-gateway rule from REQ-7.3 intact.


class ExtractLeadRequest(BaseModel):
    message: str = Field(..., min_length=1, max_length=20000)
    channel_name: str | None = Field(default=None, max_length=200)


@app.post("/leads/extract", dependencies=[Depends(require_internal_key)])
def extract_lead(request: ExtractLeadRequest):
    """
    REQ-12.5: turn one WhatsApp message into a structured job lead.

    Returns is_job_post=false for chatter, which is SRS 4.12.2's alternate
    flow — the caller then stores the raw message for de-duplication but does
    not create a lead.

    The pattern backup runs even when the model is unavailable. That is the
    difference between a dead sync and a usable one: a message containing
    "send CV to 0300-1234567" still yields a contactable lead with no model at
    all, just without a title or a skill list. REQ-12.5 asks for the backup,
    and this is where it earns its place.
    """
    system, user = build_lead_extraction_prompt(request.message, request.channel_name)

    try:
        result = generate_content(
            system=system,
            user=user,
            max_tokens=env_int("LLM_LEAD_MAX_TOKENS", 1500),
            # An extraction task: copying details, not composing.
            temperature=0.0,
        )
    except LLMError as err:
        print(f"[llm] lead extraction failed ({err.kind}): {err.message}")

        # Degrade to patterns alone rather than losing the message.
        found = find_contacts(request.message)
        has_contact = bool(found["emails"] or found["phones"])
        return {
            "success": True,
            "extracted": False,
            "llm_failed": True,
            "llm_error": err.message,
            "lead": {
                # Without the model we cannot judge whether this is a job post.
                # A message carrying a contact detail is worth keeping for the
                # user to look at; anything else is left unextracted for a
                # later retry rather than guessed at.
                "is_job_post": has_contact,
                "title": "",
                "company": "",
                "location": "",
                "contact_email": found["emails"][0] if found["emails"] else "",
                "contact_phone": found["phones"][0] if found["phones"] else "",
                "budget": "",
                "skills": [],
                "reason": "AI unavailable; contact details found by pattern only."
                if has_contact
                else "AI unavailable and no contact details found.",
                "contacts_found_by_pattern": found,
            },
            "model_used": None,
            "is_mock": False,
        }

    if result["is_mock"]:
        found = find_contacts(request.message)
        return {
            "success": True,
            "extracted": False,
            "llm_failed": False,
            "lead": {
                "is_job_post": bool(found["emails"] or found["phones"]),
                "title": "[MOCK] Set OPENROUTER_API_KEY to extract real leads",
                "company": "",
                "location": "",
                "contact_email": found["emails"][0] if found["emails"] else "",
                "contact_phone": found["phones"][0] if found["phones"] else "",
                "budget": "",
                "skills": [],
                "reason": "[MOCK] No model was called.",
                "contacts_found_by_pattern": found,
            },
            "model_used": "mock",
            "is_mock": True,
        }

    try:
        lead = validate_lead_extraction(result["text"], request.message)
    except ValueError as e:
        print(f"[llm] lead extraction structure rejected: {e}")
        # Left unextracted so a later retry can try again, rather than being
        # stored as a processed-but-empty lead.
        raise HTTPException(
            status_code=422,
            detail=f"The AI returned an unexpected format for this message. ({e})",
        ) from e

    pattern = lead.get("contacts_found_by_pattern", {})
    if lead["is_job_post"] and (pattern.get("emails") or pattern.get("phones")):
        if not (lead["contact_email"] or lead["contact_phone"]):
            print("[llm] lead: the model found no contact, patterns did — using patterns")

    return {
        "success": True,
        "extracted": True,
        "llm_failed": False,
        "lead": lead,
        "model_used": result["model_used"],
        "is_mock": False,
        "attempts": result["attempts"],
        "usage": result.get("usage"),
    }


if __name__ == "__main__":
    import uvicorn

    host = env_str("HOST", "127.0.0.1")
    port = env_int("PORT", 8000)

    if host == "0.0.0.0":  # noqa: S104 - warning, not a bind
        print(
            "\n  WARNING: HOST=0.0.0.0 exposes this service on every network "
            "interface.\n  SRS 3.4 requires it to be reachable only from the "
            "backend. Use 127.0.0.1.\n"
        )

    if not INTERNAL_API_KEY:
        print(
            "\n  WARNING: INTERNAL_API_KEY is not set. Every /process-resume "
            "request will be\n  rejected with 503. Set it in "
            "freelance-assistant-ai/.env, matching Backend/.env.\n"
        )

    print(f"  Uploads directory: {UPLOADS_DIR}")
    print(f"  Resume text cap:   {MAX_RESUME_CHARS} characters (NFR-P5)")

    # Module 6: say which models the fallback chain will try, and in what
    # order. A silent mock mode is how you end up demoing placeholder text to
    # a supervisor, so it is announced loudly.
    _llm = check_key()
    if _llm.get("configured"):
        print(f"  LLM mode:          {_llm['mode']} (OpenRouter key configured)")
        for i, m in enumerate(_llm.get("models", []), start=1):
            print(f"    {i}. {m}")
        quota = _llm.get("free_model_daily_requests")
        if isinstance(quota, dict):
            print(
                f"  Free-tier today:   {quota.get('used')}/{quota.get('limit')} used, "
                f"{quota.get('remaining')} remaining"
            )
        if _llm.get("error"):
            print(f"  LLM key check:     {_llm['error']}")
    else:
        print("\n  LLM mode:          MOCK — generated content will be PLACEHOLDER TEXT.")
        print("  Set OPENROUTER_API_KEY in freelance-assistant-ai/.env for real output.\n")

    # Auto-reload is a development convenience and a production hazard.
    #
    # With reload on, uvicorn runs a file watcher in a second process and
    # restarts the server whenever a file changes — which, on a deployed
    # box, means a `git pull` can restart the service in the middle of a
    # request. It also costs an extra process worth of memory on an
    # instance that does not have one to spare, and it fights with whatever
    # supervisor (pm2, systemd) is already responsible for restarts.
    #
    # Off whenever ENV=production, matching NODE_ENV on the Node side so
    # there is one convention rather than two.
    env_name = env_str("ENV", "development").lower()
    reload = env_name != "production"
    if not reload:
        print("  Mode:              production (auto-reload off)")

    uvicorn.run("main:app", host=host, port=port, reload=reload)


# ═════════════════════════════════════════════════════════════════════════════
# MODULE 9 — Junni assistant (SRS 4.14, REQ-14.1 … REQ-14.5)
# ═════════════════════════════════════════════════════════════════════════════


class JunniTurn(BaseModel):
    role: str = Field(..., max_length=20)
    content: str = Field(..., max_length=4000)


class JunniChatRequest(BaseModel):
    user_id: int = Field(..., gt=0)
    question: str = Field(..., min_length=1, max_length=1500)
    # REQ-14.4 — the backend sends up to 10 turns. More are accepted and then
    # clipped by the prompt builder, so a frontend bug cannot grow the request
    # without limit.
    history: list[JunniTurn] = Field(default_factory=list, max_length=40)


def _junni_context(cur, user_id: int) -> dict:
    """
    REQ-14.2: profile, a resume excerpt, top matches, recent applications.

    Every query is filtered by user_id. Junni answering with another user's
    matches would be the same class of failure as SRS 5.3 forbids elsewhere,
    and it would be invisible — the answer would look perfectly reasonable.
    """
    context: dict = {"profile": {}, "resume": {}, "matches": [], "applications": [], "stats": {}}

    cur.execute(
        """SELECT full_name, email, phone, location, linkedin_url, github_url, portfolio_url
             FROM users WHERE user_id = %s""",
        (user_id,),
    )
    row = cur.fetchone()
    if row:
        # db.get_db_connection() uses RealDictCursor, so rows are dicts keyed
        # by column name — never tuples. Indexing one by position raises
        # KeyError: 0, which reads nothing like the type error it is.
        context["profile"] = {
            "full_name": row["full_name"],
            "email": row["email"],
            "phone": row["phone"],
            "location": row["location"],
            "linkedin_url": row["linkedin_url"],
            "github_url": row["github_url"],
            "portfolio_url": row["portfolio_url"],
        }

    cur.execute(
        """SELECT resume_id, original_name, status, raw_text, extracted_skills, manual_skills
             FROM resumes
            WHERE user_id = %s AND is_active = TRUE
            LIMIT 1""",
        (user_id,),
    )
    resume_row = cur.fetchone()
    resume_id = None
    if resume_row:
        resume_id = resume_row["resume_id"]
        skills = _parse_skill_json(resume_row["extracted_skills"]) + _parse_skill_json(
            resume_row["manual_skills"]
        )
        context["resume"] = {
            "original_name": resume_row["original_name"],
            "status": resume_row["status"],
            # An excerpt, not the document. REQ-14.2 says excerpt, and the
            # whole resume would crowd out the matches in the prompt.
            "excerpt": (resume_row["raw_text"] or "")[:3000],
            "skills": skills,
        }

    if resume_id is not None:
        cur.execute(
            # migration 004 names the column `company`, not `company_name`.
            """SELECT j.title, j.company, j.location, m.match_score, m.missing_skills
                 FROM job_matches m
                 JOIN jobs j ON j.job_id = m.job_id
                WHERE m.user_id = %s AND m.resume_id = %s
                ORDER BY m.match_score DESC
                LIMIT 5""",
            (user_id, resume_id),
        )
        for r in cur.fetchall():
            context["matches"].append(
                {
                    "title": r["title"],
                    "company_name": r["company"],
                    "location": r["location"],
                    "match_score": float(r["match_score"])
                    if r["match_score"] is not None
                    else None,
                    "missing_skills": _parse_skill_json(r["missing_skills"]),
                }
            )

        cur.execute(
            """SELECT COUNT(*) AS total_matches,
                      COALESCE(ROUND(AVG(match_score)), 0) AS average_score
                 FROM job_matches WHERE user_id = %s AND resume_id = %s""",
            (user_id, resume_id),
        )
        total_row = cur.fetchone()
        if total_row:
            context["stats"] = {
                "total_matches": int(total_row["total_matches"]),
                "average_score": int(total_row["average_score"]),
            }

    cur.execute(
        """SELECT p.proposal_type, p.status, p.created_at, j.title
             FROM proposals p
             LEFT JOIN jobs j ON j.job_id = p.job_id
            WHERE p.user_id = %s
            ORDER BY p.created_at DESC
            LIMIT 5""",
        (user_id,),
    )
    for r in cur.fetchall():
        context["applications"].append(
            {
                "proposal_type": r["proposal_type"],
                "status": r["status"],
                "created_at": r["created_at"].strftime("%Y-%m-%d")
                if r["created_at"]
                else None,
                "job_title": r["title"],
            }
        )

    return context


@app.post("/chat", dependencies=[Depends(require_internal_key)])
def junni_chat(request: JunniChatRequest):
    """
    REQ-14.1 … REQ-14.5.

    Note what this endpoint does NOT do: it does not fall back to a canned
    answer when the model is unavailable. SRS 4.14.2's exception flow says
    "The system shows an error message in the chat" — an assistant that
    invents a reply when its model is down is exactly the failure REQ-14.3
    exists to prevent.
    """
    try:
        conn = get_db_connection()
    except Exception as exc:
        raise HTTPException(status_code=503, detail=f"Database unavailable: {exc}") from exc

    try:
        with conn.cursor() as cur:
            context = _junni_context(cur, request.user_id)
    except Exception as exc:
        traceback.print_exc()
        raise HTTPException(status_code=500, detail=f"Could not load your data: {exc}") from exc
    finally:
        conn.close()

    system, user = build_junni_prompt(
        question=request.question,
        context=context,
        history=[t.model_dump() for t in request.history],
    )

    try:
        result = generate_content(
            system=system,
            user=user,
            max_tokens=env_int("LLM_CHAT_MAX_TOKENS", 1200),
            # Low but not zero: a conversational answer reads badly at 0.0,
            # and the grounding comes from the rules, not from the sampler.
            temperature=0.3,
        )
    except LLMError as err:
        _raise_llm(err)

    reply = (result.get("text") or "").strip()
    if not reply:
        raise HTTPException(
            status_code=502,
            detail="The assistant returned an empty answer. Try asking again.",
        )

    # What the context actually held, so the UI can be honest about which
    # sections were empty rather than leaving the user to guess why Junni
    # said it did not know.
    return {
        "success": True,
        "reply": reply,
        "model_used": result.get("model"),
        "is_mock": result.get("is_mock", False),
        "context_used": {
            "profile": bool(context["profile"].get("full_name")),
            "resume": bool(context["resume"]),
            "matches": len(context["matches"]),
            "applications": len(context["applications"]),
        },
    }
