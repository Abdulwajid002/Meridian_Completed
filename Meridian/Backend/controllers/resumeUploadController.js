const path = require('path');
const resumeService = require('../services/resumeService');

// @desc    Upload a new resume
// @route   POST /api/resume/upload
// @access  Private
const uploadResume = async (req, res, next) => {
  try {
    const result = await resumeService.uploadResume(req.user.user_id, req.file);

    return res.status(201).json({
      success: true,
      message: 'Resume uploaded successfully. Processing started in background.',
      notice: result.notice, // set when a DOC/DOCX was uploaded and will not be parsed
      resume: result,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get all resumes for the authenticated user
// @route   GET /api/resume
// @access  Private
const getMyResumes = async (req, res, next) => {
  try {
    const resumes = await resumeService.getMyResumes(req.user.user_id);
    return res.status(200).json({ success: true, resumes });
  } catch (error) {
    next(error);
  }
};

// @desc    Poll status of a specific resume
// @route   GET /api/resume/status/:id
// @access  Private
const getResumeStatus = async (req, res, next) => {
  try {
    const resume = await resumeService.getResumeStatus(req.params.id, req.user.user_id);
    return res.status(200).json({ success: true, resume });
  } catch (error) {
    next(error);
  }
};

// @desc    Set a specific resume as active
// @route   PATCH /api/resume/:id/activate
// @access  Private
const activateResume = async (req, res, next) => {
  try {
    const resume = await resumeService.activateResume(req.params.id, req.user.user_id);
    return res.status(200).json({
      success: true,
      message: 'Resume activated successfully',
      resume,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Add a manual skill to a resume (REQ-4.7)
// @route   POST /api/resume/:id/skills
// @access  Private
const addManualSkill = async (req, res, next) => {
  try {
    const result = await resumeService.addManualSkill(
      req.params.id,
      req.user.user_id,
      req.body.skill
    );
    return res.status(201).json({
      success: true,
      message: 'Skill added',
      ...result,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Remove a manually added skill
// @route   DELETE /api/resume/:id/skills/:skill
// @access  Private
const removeManualSkill = async (req, res, next) => {
  try {
    const result = await resumeService.removeManualSkill(
      req.params.id,
      req.user.user_id,
      decodeURIComponent(req.params.skill)
    );
    return res.status(200).json({
      success: true,
      message: 'Skill removed',
      ...result,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Download the stored resume file (REQ-4.7)
// @route   GET /api/resume/:id/download
// @access  Private — ownership verified in the service
//
// This replaces the old public express.static('/uploads') mount, which served
// every user's CV to anyone who could guess a filename.
const downloadResume = async (req, res, next) => {
  try {
    const { filePath, originalName } = await resumeService.getResumeFileForDownload(
      req.params.id,
      req.user.user_id
    );

    const ext = path.extname(originalName).toLowerCase();
    const contentTypes = {
      '.pdf': 'application/pdf',
      '.doc': 'application/msword',
      '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    };

    res.setHeader('Content-Type', contentTypes[ext] || 'application/octet-stream');
    // Quotes and escaping matter: an unescaped quote in the filename would
    // otherwise let a crafted upload name break out of the header value.
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${originalName.replace(/["\\]/g, '')}"`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');

    return res.sendFile(filePath);
  } catch (error) {
    next(error);
  }
};

// @desc    Delete a resume
// @route   DELETE /api/resume/:id
// @access  Private
const deleteResume = async (req, res, next) => {
  try {
    await resumeService.deleteResume(req.params.id, req.user.user_id);
    return res.status(200).json({
      success: true,
      message: 'Resume deleted successfully',
    });
  } catch (error) {
    next(error);
  }
};

module.exports = {
  uploadResume,
  getMyResumes,
  getResumeStatus,
  activateResume,
  addManualSkill,
  removeManualSkill,
  downloadResume,
  deleteResume,
};
