const resumeRepository = require('../repositories/resumeRepository');
const axios = require('axios');
const path = require('path');
const fs = require('fs');

/**
 * Resume business logic.
 *
 * WHAT CHANGED AND WHY
 *
 * 1. The AI service is called with { resume_id, user_id } only. It used to
 *    receive an absolute file_path from this process, which meant the AI
 *    service would read whatever path it was handed — an arbitrary file read
 *    for anyone who could reach port 8000. The AI service now looks the path
 *    up in the database itself, scoped to the owning user.
 *
 * 2. The call carries the X-Internal-Key shared secret and a timeout. It had
 *    neither, so the AI service accepted anonymous requests and a hung service
 *    would leave the promise pending forever.
 *
 * 3. Upload is wrapped in a transaction. deactivateAllForUser() followed by
 *    createResume() were two separate statements, so a failure between them
 *    could leave a user with no active resume at all.
 *
 * 4. A failed dispatch now marks the resume 'failed' instead of leaving it
 *    'pending' forever, which the frontend polled indefinitely.
 *
 * 5. getResumeFileForDownload() backs REQ-4.7's download requirement, with the
 *    ownership check the old public /uploads static mount never did.
 */

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';
const AI_TIMEOUT_MS = 30000;

const formatSkillsArray = (extractedSkills) => {
  if (!extractedSkills) return [];
  if (Array.isArray(extractedSkills)) return extractedSkills;
  try {
    const parsed = JSON.parse(extractedSkills);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

function httpError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

/**
 * Hand the resume to the Python service for parsing. Fire-and-forget by
 * design (NFR-P2: the upload request must return immediately), but failures
 * are now recorded rather than swallowed.
 */
function dispatchToAiService(resumeId, userId) {
  axios
    .post(
      `${AI_SERVICE_URL}/process-resume`,
      { resume_id: resumeId, user_id: userId },
      {
        timeout: AI_TIMEOUT_MS,
        headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
      }
    )
    .then((aiRes) => {
      console.log(
        `  Resume ${resumeId} processed by AI service: ${aiRes.data.skills_count} skills extracted`
      );
    })
    .catch(async (err) => {
      const detail = err.response?.data?.detail || err.message;
      console.error(`  AI service failed to process resume ${resumeId}: ${detail}`);

      if (err.response?.status === 401) {
        console.error(
          '  -> 401 from the AI service. INTERNAL_API_KEY in Backend/.env must match ' +
            'the one in freelance-assistant-ai/.env.'
        );
      } else if (err.code === 'ECONNREFUSED') {
        console.error(
          `  -> Nothing is listening on ${AI_SERVICE_URL}. Start it with: ` +
            'cd freelance-assistant-ai && python main.py'
        );
      }

      // Without this the row stays 'pending' and the frontend polls forever.
      try {
        await resumeRepository.updateStatus(resumeId, 'failed');
      } catch (dbErr) {
        console.error(`  Could not mark resume ${resumeId} failed: ${dbErr.message}`);
      }
    });
}

const resumeService = {
  /** Upload a resume and trigger background AI parsing. */
  async uploadResume(userId, file) {
    if (!file) {
      throw httpError('No file uploaded or file format not supported', 400);
    }

    const filePath = path.resolve(file.path);

    let newResume;
    try {
      // REQ-4.3 and REQ-4.8: the new resume becomes active and the previous
      // one is deactivated, atomically.
      newResume = await resumeRepository.createActiveResume({
        user_id: userId,
        file_path: filePath,
        original_name: file.originalname,
      });
    } catch (err) {
      // The DB row was never created, so do not leave the file orphaned on disk.
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        /* best effort */
      }
      throw err;
    }

    dispatchToAiService(newResume.resume_id, userId);

    // SRS 2.5 / REQ-4.1: DOC and DOCX may be uploaded but are not parsed for
    // text. Tell the user rather than letting the resume silently go 'failed'.
    const ext = path.extname(file.originalname).toLowerCase();
    const parseable = ext === '.pdf';

    return {
      ...newResume,
      parseable,
      notice: parseable
        ? null
        : 'This file was saved, but only PDF resumes can be parsed for skills. Upload a PDF to get automatic skill extraction.',
    };
  },

  /** REQ-4.7: list the user's resumes. */
  async getMyResumes(userId) {
    const resumes = await resumeRepository.findByUserId(userId);
    return resumes.map((r) => ({
      ...r,
      extracted_skills: formatSkillsArray(r.extracted_skills),
      manual_skills: formatSkillsArray(r.manual_skills),
    }));
  },

  /** REQ-4.6: poll one resume's processing status. */
  async getResumeStatus(resumeId, userId) {
    const resume = await resumeRepository.findByIdAndUserId(resumeId, userId);
    if (!resume) {
      throw httpError('Resume not found', 404);
    }
    return {
      ...resume,
      extracted_skills: formatSkillsArray(resume.extracted_skills),
      manual_skills: formatSkillsArray(resume.manual_skills),
    };
  },

  /** REQ-4.8: make one resume active, deactivating the rest. */
  async activateResume(resumeId, userId) {
    const existing = await resumeRepository.findByIdAndUserId(resumeId, userId);
    if (!existing) {
      throw httpError('Resume not found', 404);
    }
    return resumeRepository.setActiveResume(resumeId, userId);
  },

  /**
   * REQ-4.7: persist a manually added skill.
   *
   * The frontend used to hold manual skills in React state only, so they
   * vanished on refresh — and worse, once one existed it hid the extracted
   * skills entirely. They are now stored in their own column and merged with
   * the extracted set for display.
   */
  async addManualSkill(resumeId, userId, skill) {
    if (!skill || typeof skill !== 'string' || !skill.trim()) {
      throw httpError('Please enter a skill name.', 400);
    }

    const trimmed = skill.trim();
    if (trimmed.length > 60) {
      throw httpError('Skill names must be 60 characters or fewer.', 400);
    }

    const resume = await resumeRepository.findByIdAndUserId(resumeId, userId);
    if (!resume) {
      throw httpError('Resume not found', 404);
    }

    const extracted = formatSkillsArray(resume.extracted_skills);
    const manual = formatSkillsArray(resume.manual_skills);

    const alreadyPresent = [...extracted, ...manual].some(
      (s) => s.toLowerCase() === trimmed.toLowerCase()
    );
    if (alreadyPresent) {
      throw httpError(`"${trimmed}" is already listed for this resume.`, 409);
    }

    const updated = [...manual, trimmed];
    await resumeRepository.updateManualSkills(resumeId, userId, updated);

    return { manual_skills: updated, extracted_skills: extracted };
  },

  /** Remove a manually added skill. Extracted skills are not removable. */
  async removeManualSkill(resumeId, userId, skill) {
    const resume = await resumeRepository.findByIdAndUserId(resumeId, userId);
    if (!resume) {
      throw httpError('Resume not found', 404);
    }

    const manual = formatSkillsArray(resume.manual_skills);
    const updated = manual.filter((s) => s.toLowerCase() !== String(skill).trim().toLowerCase());

    if (updated.length === manual.length) {
      throw httpError('That skill was extracted from the resume and cannot be removed.', 400);
    }

    await resumeRepository.updateManualSkills(resumeId, userId, updated);
    return { manual_skills: updated };
  },

  /**
   * REQ-4.7: download the stored file.
   *
   * This replaces the old public express.static('/uploads') mount. Ownership
   * is verified against the user id from the JWT, per SRS 5.3 and BR-1.
   */
  async getResumeFileForDownload(resumeId, userId) {
    const resume = await resumeRepository.findByIdAndUserId(resumeId, userId);
    if (!resume) {
      // 404 rather than 403: do not confirm that someone else's resume exists.
      throw httpError('Resume not found', 404);
    }

    if (!resume.file_path || !fs.existsSync(resume.file_path)) {
      throw httpError('The stored file for this resume is missing from the server.', 410);
    }

    // Defence in depth: never serve anything outside the uploads folder, even
    // if a bad path somehow reached the database.
    const uploadDir = path.resolve(path.join(__dirname, '..', 'uploads'));
    const resolved = path.resolve(resume.file_path);
    if (!resolved.startsWith(uploadDir + path.sep)) {
      console.error(`  Blocked download outside uploads dir: ${resolved}`);
      throw httpError('Resume not found', 404);
    }

    return { filePath: resolved, originalName: resume.original_name };
  },

  /** Delete a resume and its file. */
  async deleteResume(resumeId, userId) {
    const existing = await resumeRepository.findByIdAndUserId(resumeId, userId);
    if (!existing) {
      throw httpError('Resume not found', 404);
    }

    await resumeRepository.deleteById(resumeId, userId);

    if (existing.file_path && fs.existsSync(existing.file_path)) {
      try {
        fs.unlinkSync(existing.file_path);
      } catch (err) {
        console.warn(`  Could not delete resume file: ${err.message}`);
      }
    }

    // Promote the next most recent resume so the user is never left with none
    // active while still having resumes.
    if (existing.is_active) {
      const latest = await resumeRepository.findLatestByUserId(userId);
      if (latest) {
        await resumeRepository.setActiveResume(latest.resume_id, userId);
      }
    }

    return true;
  },
};

module.exports = resumeService;
