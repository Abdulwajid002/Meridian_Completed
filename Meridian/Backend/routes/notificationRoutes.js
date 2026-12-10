const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const {
  list,
  unreadCount,
  markAllRead,
  markRead,
  remove,
} = require('../controllers/notificationController');

/**
 * Notification routes (SRS 4.15).
 *
 * ROUTE ORDER: '/read-all' and '/unread-count' are declared before '/:id',
 * or Express matches them as an id and the handler rejects "read-all" as not
 * a positive integer. Module 8 hit exactly this with '/leads/retry'.
 */

router.use(protect);

router.get('/', list);                       // REQ-15.2
router.get('/unread-count', unreadCount);
router.put('/read-all', markAllRead);        // REQ-15.3
router.put('/:id/read', markRead);           // REQ-15.3
router.delete('/:id', remove);

module.exports = router;
