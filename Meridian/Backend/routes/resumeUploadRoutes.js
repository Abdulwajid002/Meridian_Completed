const express = require('express');
const router = express.Router();
const upload = require('../middleware/resumeUploadMiddleware');
const { verifyMagicBytes, handleUploadErrors } = require('../middleware/resumeUploadMiddleware');
const { protect } = require('../middleware/authMiddleware');
const {
  uploadResume,
  getMyResumes,
  getResumeStatus,
  activateResume,
  addManualSkill,
  removeManualSkill,
  downloadResume,
  deleteResume,
} = require('../controllers/resumeUploadController');

// Every resume route requires a valid JWT (SRS 5.3, BR-1).
router.use(protect);

// Upload: multer saves the file, handleUploadErrors turns multer's own errors
// into clean 400s, then verifyMagicBytes confirms the bytes match the claimed
// file type before the controller records anything.
router.post('/upload', upload.single('resume'), handleUploadErrors, verifyMagicBytes, uploadResume);

router.get('/', getMyResumes);
router.get('/my', getMyResumes); // kept: the frontend still calls this path

router.get('/status/:id', getResumeStatus);

// REQ-4.7 download. Replaces the removed public /uploads static mount.
router.get('/:id/download', downloadResume);

router.patch('/:id/activate', activateResume);

// REQ-4.7 "add a skill to" — previously the frontend held these in React state
// only, so they were lost on refresh.
router.post('/:id/skills', addManualSkill);
router.delete('/:id/skills/:skill', removeManualSkill);

router.delete('/:id', deleteResume);

module.exports = router;
