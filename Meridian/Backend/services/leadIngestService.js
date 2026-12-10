const axios = require('axios');
const db = require('../config/db');
const whatsappLeadRepository = require('../repositories/whatsappLeadRepository');
const jobRepository = require('../repositories/jobRepository');

/**
 * The WhatsApp message pipeline (REQ-12.4 to REQ-12.6).
 *
 * WHY THIS IS A SEPARATE FILE FROM THE WHATSAPP CLIENT
 *
 * Everything that can be wrong in this feature is in here: the de-duplication,
 * the decision about what counts as a job post, the contact extraction, the
 * promotion into `jobs`. None of it needs WhatsApp to run.
 *
 * whatsapp-web.js drives a real Chrome and needs a phone to scan a QR code, so
 * anything coupled to it can only be tested by hand, once, by whoever has the
 * phone. Keeping the pipeline behind a plain `ingestMessage(text, channel)`
 * call means the whole of it is testable by passing strings in — which is what
 * scripts/test_whatsapp_flows.js does, with no browser and no phone.
 *
 * The session service's only job is to call this function.
 */

const AI_SERVICE_URL = process.env.AI_SERVICE_URL || 'http://127.0.0.1:8000';
const AI_TIMEOUT_MS = Number(process.env.LEAD_TIMEOUT_MS || 120000);

// Messages shorter than this are not job posts. A WhatsApp group is mostly
// "thanks", "any update?", "+1" and single emoji, and sending those to a model
// would spend the daily allowance on nothing. The cheapest filter is the one
// that runs before the network call.
const MIN_MESSAGE_CHARS = Number(process.env.LEAD_MIN_CHARS || 40);

// A keyword gate, also pre-network. SRS 4.12.2 step 3 describes exactly this:
// a message is forwarded to the AI when it comes "from a monitored chat, a
// channel, or with job keywords".
const JOB_KEYWORDS = [
  'hiring', 'required', 'requirement', 'vacancy', 'vacancies', 'opening', 'openings',
  'looking for', 'need a', 'needed', 'we need', 'job', 'jobs', 'position', 'role',
  'developer', 'designer', 'engineer', 'intern', 'internship', 'freelance',
  'remote', 'onsite', 'on-site', 'full time', 'full-time', 'part time', 'part-time',
  'contract', 'salary', 'send cv', 'send resume', 'share cv', 'dm me', 'apply',
  'experience', 'candidate', 'recruit', 'urgently', 'project',
];

function httpError(message, statusCode, code) {
  const err = new Error(message);
  err.statusCode = statusCode;
  if (code) err.code = code;
  return err;
}

/** Cheap pre-filter, so obvious chatter never costs a model request. */
function looksLikeJobPost(text) {
  const body = String(text || '').trim();

  if (body.length < MIN_MESSAGE_CHARS) {
    return { pass: false, reason: `too short (${body.length} characters)` };
  }

  const lower = body.toLowerCase();
  const hit = JOB_KEYWORDS.find((k) => lower.includes(k));
  if (!hit) {
    return { pass: false, reason: 'no job-related keyword' };
  }

  return { pass: true, reason: `keyword '${hit}'` };
}

const leadIngestService = {
  looksLikeJobPost,
  JOB_KEYWORDS,
  MIN_MESSAGE_CHARS,

  /**
   * Process one incoming message.
   *
   * Returns a verdict describing what happened, which is what both the test
   * suite and the UI's activity log read:
   *   duplicate | filtered | not_a_job | lead | pending
   *
   * Never throws for ordinary outcomes. This runs inside a WhatsApp event
   * handler, where an unhandled rejection takes the whole session down and the
   * user has to scan the QR code again — so a bad message has to be a return
   * value, not an exception.
   */
  async ingestMessage({ text, sourceChannel, sourceChannelName = null, receivedAt = null }) {
    const body = String(text || '');

    if (!sourceChannel) {
      return { outcome: 'filtered', reason: 'no source channel', stored: false };
    }

    // REQ-12.4. The unique index on message_hash is what actually enforces
    // this, so two messages arriving at the same moment cannot both pass.
    let row;
    try {
      row = await whatsappLeadRepository.insertRaw({
        sourceChannel,
        sourceChannelName,
        rawText: body,
        receivedAt,
      });
    } catch (err) {
      console.error(`  [whatsapp] could not record message: ${err.message}`);
      return { outcome: 'filtered', reason: `database error: ${err.message}`, stored: false };
    }

    if (!row) {
      return { outcome: 'duplicate', reason: 'already seen', stored: false };
    }

    // The pre-filter runs AFTER recording, not before. Recording first means a
    // reposted piece of chatter is recognised as a duplicate next time instead
    // of being re-filtered from scratch, and it keeps an auditable record of
    // what the session actually saw.
    const gate = looksLikeJobPost(body);
    if (!gate.pass) {
      await whatsappLeadRepository.markNotAJob(row.id, gate.reason);
      return { outcome: 'filtered', reason: gate.reason, stored: true, id: row.id };
    }

    let extraction;
    try {
      const { data } = await axios.post(
        `${AI_SERVICE_URL}/leads/extract`,
        { message: body, channel_name: sourceChannelName },
        {
          timeout: AI_TIMEOUT_MS,
          headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
        }
      );
      extraction = data;
    } catch (err) {
      // Left unextracted on purpose, so retryPending() can pick it up when the
      // model is available again. Marking it processed would silently discard a
      // real lead because of a temporary outage.
      const detail = err.response?.data?.detail || err.message;
      console.error(`  [whatsapp] extraction failed for message ${row.id}: ${detail}`);
      return { outcome: 'pending', reason: detail, stored: true, id: row.id };
    }

    const lead = extraction.lead || {};

    // SRS 4.12.2 alternate flow.
    if (!lead.is_job_post) {
      await whatsappLeadRepository.markNotAJob(row.id, lead.reason || 'not a job post');
      return {
        outcome: 'not_a_job',
        reason: lead.reason || 'not a job post',
        stored: true,
        id: row.id,
        model_used: extraction.model_used || null,
      };
    }

    // Promote into `jobs`, so everything built in Modules 5 and 6 works on
    // this lead unchanged (SRS 4.12.2 post-condition).
    const jobId = await this.promoteToJob(row.id, lead, sourceChannelName);

    const saved = await whatsappLeadRepository.saveExtraction(row.id, {
      title: lead.title,
      company: lead.company,
      location: lead.location,
      contactEmail: lead.contact_email,
      contactPhone: lead.contact_phone,
      budget: lead.budget,
      skills: lead.skills,
      jobId,
    });

    return {
      outcome: 'lead',
      reason: lead.reason || '',
      stored: true,
      id: row.id,
      job_id: jobId,
      lead: saved,
      llm_failed: Boolean(extraction.llm_failed),
      model_used: extraction.model_used || null,
      is_mock: Boolean(extraction.is_mock),
      // True when the model gave no contact and the regex backup supplied it,
      // which is the measure of how much REQ-12.5's backup is doing.
      contact_from_pattern: Boolean(
        (lead.contacts_found_by_pattern?.emails?.length ||
          lead.contacts_found_by_pattern?.phones?.length) &&
          (lead.contact_email || lead.contact_phone)
      ),
    };
  },

  /**
   * Create a `jobs` row for a confirmed lead.
   *
   * The synthetic job_url is the interesting part. `jobs.job_url` is NOT NULL
   * and uniquely indexed — it is how Module 4 de-duplicates — but a WhatsApp
   * post has no URL at all. Inventing a plausible-looking external link would
   * be worse than useless: the user would click Apply and land on a 404, which
   * is exactly the sample-jobs mistake from Module 4 repeating itself.
   *
   * So the URL is deliberately a non-navigable internal reference built from
   * the lead's own id. It satisfies the constraint, it de-duplicates
   * correctly, and the UI shows the contact details instead of an Apply
   * button for anything with source='whatsapp'.
   */
  async promoteToJob(leadId, lead, channelName) {
    try {
      const title = (lead.title || 'WhatsApp job lead').slice(0, 300);
      const description = [
        lead.budget ? `Budget: ${lead.budget}` : null,
        lead.location ? `Location: ${lead.location}` : null,
        lead.contact_email ? `Contact email: ${lead.contact_email}` : null,
        lead.contact_phone ? `Contact phone: ${lead.contact_phone}` : null,
        (lead.skills || []).length > 0 ? `Skills: ${lead.skills.join(', ')}` : null,
        channelName ? `Source: WhatsApp — ${channelName}` : 'Source: WhatsApp',
      ]
        .filter(Boolean)
        .join('\n');

      const { rows } = await db.query(
        `INSERT INTO jobs (title, company, location, description, job_url,
                           employment_type, salary, source, is_remote, fetched_at)
         VALUES ($1,$2,$3,$4,$5,NULL,$6,'whatsapp',$7,NOW())
         ON CONFLICT (job_url) DO UPDATE SET title = EXCLUDED.title
         RETURNING job_id`,
        [
          title,
          lead.company || channelName || 'WhatsApp lead',
          lead.location || null,
          description,
          `whatsapp://lead/${leadId}`,
          lead.budget || null,
          /remote/i.test(`${lead.location || ''} ${lead.title || ''}`),
        ]
      );
      return rows[0]?.job_id || null;
    } catch (err) {
      // A lead without a job row is still a lead the user can read and act on;
      // it just cannot be scored. Better than losing the lead entirely.
      console.error(`  [whatsapp] could not promote lead ${leadId} to a job: ${err.message}`);
      return null;
    }
  },

  /** REQ-12.6: list extracted leads ranked by match quality. */
  async list(userId, { limit = 25, page = 1, minScore = null, search = null } = {}) {
    const safePage = Math.max(1, Number(page) || 1);
    const safeSize = Math.min(100, Math.max(1, Number(limit) || 25));
    const term = typeof search === 'string' && search.trim() ? search.trim().slice(0, 100) : null;

    const { items, total } = await whatsappLeadRepository.findExtracted(userId, {
      limit: safeSize,
      page: safePage,
      minScore,
      search: term,
    });

    return {
      items,
      stats: await whatsappLeadRepository.stats(),
      pagination: {
        page: safePage,
        page_size: safeSize,
        total,
        total_pages: Math.max(1, Math.ceil(total / safeSize)),
      },
    };
  },

  async getOne(id) {
    const leadId = Number(id);
    if (!Number.isInteger(leadId) || leadId <= 0) {
      throw httpError('lead id must be a positive integer.', 400);
    }
    const lead = await whatsappLeadRepository.findOne(leadId);
    if (!lead) throw httpError('Lead not found.', 404);
    return { ...lead, skills: lead.skills ? JSON.parse(lead.skills) : [] };
  },

  /**
   * Retry messages left unextracted by an AI outage.
   *
   * Worth having because the free allowance runs out daily: a sync at the
   * wrong moment leaves real leads recorded but unprocessed, and without this
   * they would sit there for ever.
   */
  async retryPending({ limit = 10 } = {}) {
    const pending = await whatsappLeadRepository.findPending(limit);
    const results = { attempted: pending.length, leads: 0, not_a_job: 0, still_pending: 0 };

    for (const row of pending) {
      // Re-running ingestMessage would hit the duplicate guard, so the
      // extraction half is repeated directly against the stored text.
      const gate = looksLikeJobPost(row.raw_text);
      if (!gate.pass) {
        await whatsappLeadRepository.markNotAJob(row.id, gate.reason);
        results.not_a_job += 1;
        continue;
      }

      try {
        const { data } = await axios.post(
          `${AI_SERVICE_URL}/leads/extract`,
          { message: row.raw_text, channel_name: row.source_channel_name },
          {
            timeout: AI_TIMEOUT_MS,
            headers: { 'X-Internal-Key': process.env.INTERNAL_API_KEY || '' },
          }
        );

        const lead = data.lead || {};
        if (!lead.is_job_post) {
          await whatsappLeadRepository.markNotAJob(row.id, lead.reason || 'not a job post');
          results.not_a_job += 1;
          continue;
        }

        const jobId = await this.promoteToJob(row.id, lead, row.source_channel_name);
        await whatsappLeadRepository.saveExtraction(row.id, {
          title: lead.title,
          company: lead.company,
          location: lead.location,
          contactEmail: lead.contact_email,
          contactPhone: lead.contact_phone,
          budget: lead.budget,
          skills: lead.skills,
          jobId,
        });
        results.leads += 1;
      } catch {
        results.still_pending += 1;
      }
    }

    return results;
  },

  /** Exposed for jobRepository reuse in tests. */
  _jobRepository: jobRepository,
};

module.exports = leadIngestService;
