const notificationService = require('../services/notificationService');

/**
 * Notifications (SRS 4.15).
 *
 * Every handler passes req.user.user_id down, and no handler accepts a user
 * id from the request body. REQ-15.4 is enforced in the repository's WHERE
 * clause rather than here, so a future controller cannot bypass it by
 * forgetting a check.
 */

// @desc    Recent notifications with the unread count (REQ-15.2)
// @route   GET /api/notifications
// @access  Private
const list = async (req, res, next) => {
  try {
    const result = await notificationService.list(req.user.user_id, {
      limit: req.query.limit,
      page: req.query.page,
      unreadOnly: req.query.unread === 'true',
    });
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Just the badge number, for polling
// @route   GET /api/notifications/unread-count
// @access  Private
const unreadCount = async (req, res, next) => {
  try {
    const unread = await notificationService.unreadCount(req.user.user_id);
    return res.status(200).json({ success: true, unread });
  } catch (error) {
    next(error);
  }
};

// @desc    Mark every unread notification as read (REQ-15.3)
// @route   PUT /api/notifications/read-all
// @access  Private
const markAllRead = async (req, res, next) => {
  try {
    const result = await notificationService.markAllRead(req.user.user_id);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Mark one notification as read (REQ-15.3)
// @route   PUT /api/notifications/:id/read
// @access  Private
const markRead = async (req, res, next) => {
  try {
    const result = await notificationService.markRead(req.user.user_id, req.params.id);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete one notification
// @route   DELETE /api/notifications/:id
// @access  Private
const remove = async (req, res, next) => {
  try {
    const result = await notificationService.remove(req.user.user_id, req.params.id);
    return res.status(200).json({ success: true, ...result });
  } catch (error) {
    next(error);
  }
};

module.exports = { list, unreadCount, markAllRead, markRead, remove };
