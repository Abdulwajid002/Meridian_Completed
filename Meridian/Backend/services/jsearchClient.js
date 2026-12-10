const axios = require('axios');

/**
 * RapidAPI JSearch client (SRS 4.5 / REQ-5.1).
 *
 * The normalisation logic here is ported from the Job Portal MCP server's
 * rapidapi.py, which already handled the awkward parts of JSearch's response:
 * stable short IDs from very long job_id strings, salary text assembled from
 * four separate fields, employment-type mapping, and the fact that some
 * versions of the API nest the job list inside {"data": {"jobs": [...]}}.
 *
 * MOCK MODE
 *
 * Set JSEARCH_MODE=mock to serve fixtures instead of calling the real API.
 * This exists because:
 *   - the free RapidAPI tier is a few hundred calls a month, and development
 *     burns through that fast,
 *   - the whole sync -> de-duplicate -> match pipeline can then be tested in
 *     CI and demonstrated in a viva with no network and no key,
 *   - a dead or rate-limited API should never be what breaks a demo.
 *
 * It is a fixture source, not a fake success: mock mode is reported in every
 * response so nobody mistakes sample data for live results.
 */

const MODE = (process.env.JSEARCH_MODE || 'auto').toLowerCase();
const API_KEY = process.env.RAPIDAPI_KEY || '';
const API_HOST = process.env.RAPIDAPI_HOST || 'jsearch.p.rapidapi.com';
const SEARCH_PATH = process.env.RAPIDAPI_SEARCH_PATH || '/search';
const COUNTRY = process.env.RAPIDAPI_COUNTRY || '';
const TIMEOUT_MS = Number(process.env.RAPIDAPI_TIMEOUT_MS || 20000);

const TYPE_MAP = {
  FULLTIME: 'Full-time',
  PARTTIME: 'Part-time',
  CONTRACTOR: 'Contract',
  INTERN: 'Internship',
};

/** REQ-5.7: distinguishable failure reasons, so the UI can explain itself. */
class JSearchError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = 'JSearchError';
    this.kind = kind; // no_key | rate_limit | auth | network | bad_response | http
    this.statusCode = kind === 'no_key' ? 400 : 502;
  }
}

// REMOVED: makeExternalId() and the external_id field it fed.
//
// It was carried over when normalize() was ported from the MCP server's
// rapidapi.py, which stored its own external id. Meridian's jobs table has no
// such column — SRS 6.1 defines Jobs as job_id, title, company, location,
// description, job_url, source, employment_type, salary, fetched_at — and
// de-duplication runs on the job_url unique index via
// ON CONFLICT (job_url) DO NOTHING. So the value was computed on every job and
// then discarded: nothing read it, nothing inserted it.
//
// Deleted rather than wired up, because job_url already provides the stable
// identity that de-duplication needs, and a second id with no consumer is
// just a question a code reviewer has to ask.

function buildSalary(item) {
  const low = item.job_min_salary;
  const high = item.job_max_salary;
  const currency = item.job_salary_currency || '';
  const period = (item.job_salary_period || '').toLowerCase();

  let text;
  if (low && high) {
    text = `${Math.round(low)}-${Math.round(high)} ${currency}`.trim();
  } else if (low || high) {
    text = `${Math.round(low || high)} ${currency}`.trim();
  } else {
    return null; // null, not "Not specified" — the column is nullable
  }

  return period ? `${text} per ${period}` : text;
}

/**
 * Convert one raw JSearch job into Meridian's `jobs` row shape.
 * Returns null for anything unusable, which the caller filters out.
 */
function normalize(item) {
  const rawId = item.job_id;
  const title = item.job_title;
  if (!rawId || !title) return null;

  // REQ-5.2 de-duplicates on job_url, so a job with no URL is useless to us.
  const jobUrl = item.job_apply_link || item.job_google_link || null;
  if (!jobUrl) return null;

  let location = item.job_city || item.job_state || null;
  if (!location) {
    location = item.job_is_remote ? 'Remote' : item.job_country || null;
  }

  const employment = String(item.job_employment_type || '').toUpperCase();
  const highlights = item.job_highlights || {};
  const qualifications = Array.isArray(highlights.Qualifications) ? highlights.Qualifications : [];
  const responsibilities = Array.isArray(highlights.Responsibilities)
    ? highlights.Responsibilities
    : [];
  const skills = Array.isArray(item.job_required_skills) ? item.job_required_skills : [];

  // The description is what Module 5's TF-IDF reads, so the structured
  // highlights and skills are appended to it rather than discarded — they are
  // the densest signal JSearch gives us about what a job actually needs.
  const parts = [item.job_description || ''];
  if (qualifications.length) parts.push('\n\nQualifications:\n' + qualifications.join('\n'));
  if (responsibilities.length) parts.push('\n\nResponsibilities:\n' + responsibilities.join('\n'));
  if (skills.length) parts.push('\n\nSkills: ' + skills.join(', '));

  let postedAt = null;
  if (item.job_posted_at_datetime_utc) {
    const d = new Date(item.job_posted_at_datetime_utc);
    if (!Number.isNaN(d.getTime())) postedAt = d.toISOString();
  } else if (item.job_posted_at_timestamp) {
    const d = new Date(Number(item.job_posted_at_timestamp) * 1000);
    if (!Number.isNaN(d.getTime())) postedAt = d.toISOString();
  }

  return {
    title: String(title).slice(0, 300),
    company: (item.employer_name || 'Unknown company').slice(0, 200),
    location: location ? String(location).slice(0, 200) : null,
    description: parts.join('').slice(0, 20000),
    job_url: jobUrl,
    source: 'jsearch',
    company_logo: item.employer_logo || null,
    employment_type: (TYPE_MAP[employment] || (employment ? employment.toLowerCase() : null) || null),
    salary: buildSalary(item),
    is_remote: typeof item.job_is_remote === 'boolean' ? item.job_is_remote : null,
    posted_at: postedAt,
  };
}

/** Pull the job array out of the several shapes JSearch has used. */
function extractItems(payload) {
  let items = payload && typeof payload === 'object' ? payload.data : payload;

  if (items && !Array.isArray(items) && typeof items === 'object') {
    for (const key of ['jobs', 'data', 'results']) {
      if (Array.isArray(items[key])) {
        items = items[key];
        break;
      }
    }
  }

  return Array.isArray(items) ? items : null;
}

// ── Mock fixtures ───────────────────────────────────────────────────────
// Deliberately shaped like real JSearch payloads, including the messy bits:
// a job with no salary, one with no city but job_is_remote true, one with no
// apply link (must be dropped), and one duplicate id (must de-duplicate).
const MOCK_ITEMS = [
  {
    job_id: 'mock-001-python-karachi',
    job_title: 'Python Developer',
    employer_name: 'TechNova',
    employer_logo: 'https://example.com/logo1.png',
    job_city: 'Karachi',
    job_country: 'PK',
    job_employment_type: 'FULLTIME',
    job_is_remote: false,
    job_apply_link: 'https://example.com/jobs/python-karachi',
    job_description: 'We need a Python developer with Django and PostgreSQL experience to build REST APIs.',
    job_required_skills: ['Python', 'Django', 'PostgreSQL', 'REST API'],
    job_highlights: { Qualifications: ['2+ years Python', 'Strong SQL'], Responsibilities: ['Build APIs'] },
    job_min_salary: 120000, job_max_salary: 180000,
    job_salary_currency: 'PKR', job_salary_period: 'MONTH',
    job_posted_at_datetime_utc: '2026-11-20T10:00:00.000Z',
  },
  {
    job_id: 'mock-002-react-lahore',
    job_title: 'React Frontend Engineer',
    employer_name: 'WebForge',
    job_city: 'Lahore',
    job_country: 'PK',
    job_employment_type: 'FULLTIME',
    job_is_remote: false,
    job_apply_link: 'https://example.com/jobs/react-lahore',
    job_description: 'Frontend role building dashboards with React, TypeScript and Tailwind CSS.',
    job_required_skills: ['React', 'TypeScript', 'Tailwind CSS', 'JavaScript'],
    job_highlights: { Qualifications: ['3+ years React'] },
  },
  {
    job_id: 'mock-003-fullstack-remote',
    job_title: 'Full Stack Developer (Remote)',
    employer_name: 'CloudPeak',
    job_city: null, job_state: null, job_country: 'PK',
    job_employment_type: 'CONTRACTOR',
    job_is_remote: true,
    job_apply_link: 'https://example.com/jobs/fullstack-remote',
    job_description: 'Node.js and React across the stack. Docker and AWS deployment. PostgreSQL database.',
    job_required_skills: ['Node.js', 'React', 'Docker', 'AWS', 'PostgreSQL'],
    job_min_salary: 2000, job_salary_currency: 'USD', job_salary_period: 'MONTH',
  },
  {
    job_id: 'mock-004-ml-islamabad',
    job_title: 'Machine Learning Engineer',
    employer_name: 'InsightWorks',
    job_city: 'Islamabad', job_country: 'PK',
    job_employment_type: 'FULLTIME', job_is_remote: false,
    job_apply_link: 'https://example.com/jobs/ml-islamabad',
    job_description: 'Build ML pipelines with Python, TensorFlow and scikit-learn. NLP experience valued.',
    job_required_skills: ['Python', 'TensorFlow', 'scikit-learn', 'NLP', 'Machine Learning'],
  },
  {
    job_id: 'mock-005-intern-karachi',
    job_title: 'Software Engineering Intern',
    employer_name: 'StartupHub',
    job_city: 'Karachi', job_country: 'PK',
    job_employment_type: 'INTERN', job_is_remote: false,
    job_apply_link: 'https://example.com/jobs/intern-karachi',
    job_description: 'Internship for final year students. Git, JavaScript and basic SQL required.',
    job_required_skills: ['Git', 'JavaScript', 'SQL'],
  },
  {
    job_id: 'mock-006-java-karachi',
    job_title: 'Java Backend Developer',
    employer_name: 'EnterpriseSoft',
    job_city: 'Karachi', job_country: 'PK',
    job_employment_type: 'FULLTIME', job_is_remote: false,
    job_apply_link: 'https://example.com/jobs/java-karachi',
    job_description: 'Spring Boot microservices, Java 17, Kubernetes and Kafka.',
    job_required_skills: ['Java', 'Spring Boot', 'Kubernetes', 'Kafka'],
  },
  // No apply link at all -> normalize() must drop this one.
  {
    job_id: 'mock-007-no-link',
    job_title: 'Ghost Job With No Link',
    employer_name: 'Nowhere Inc',
    job_city: 'Karachi',
    job_description: 'This should never reach the database.',
  },
  // Duplicate of mock-001 -> must de-duplicate on job_url.
  {
    job_id: 'mock-001-python-karachi',
    job_title: 'Python Developer',
    employer_name: 'TechNova',
    job_city: 'Karachi',
    job_apply_link: 'https://example.com/jobs/python-karachi',
    job_description: 'Duplicate listing of the same job.',
  },
];

function mockFetch(query) {
  // Crude keyword filter so a mock search still behaves like a search: a query
  // for "java" should not return every fixture.
  const terms = String(query || '')
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 2 && !['jobs', 'the', 'and', 'for', 'in'].includes(t));

  if (terms.length === 0) return MOCK_ITEMS;

  return MOCK_ITEMS.filter((item) => {
    const haystack = [
      item.job_title,
      item.employer_name,
      item.job_description,
      ...(item.job_required_skills || []),
    ]
      .join(' ')
      .toLowerCase();

    // Word-boundary match, so "java" does not match "javascript" — the same
    // rule the MCP server enforces, and a question an examiner may well ask.
    return terms.some((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(haystack));
  });
}

/**
 * Fetch and normalise jobs.
 * @returns {Promise<{jobs: object[], mode: 'mock'|'live', raw_count: number}>}
 */
async function fetchJobs({ query, remoteOnly = false, numPages = 1 } = {}) {
  if (!query || !String(query).trim()) {
    throw new JSearchError('A search query is required.', 'bad_request');
  }

  const useMock = MODE === 'mock' || (MODE === 'auto' && !API_KEY);

  if (useMock) {
    if (MODE === 'auto') {
      console.warn(
        '  JSearch: no RAPIDAPI_KEY set, serving mock fixtures. ' +
          'Set RAPIDAPI_KEY in Backend/.env for live results, or JSEARCH_MODE=mock to silence this.'
      );
    }
    const items = mockFetch(query);

    // Mark fixtures as 'sample' in the DATABASE, not just in the API response.
    //
    // They used to be stored with source='jsearch' like live results, which
    // made them indistinguishable once saved. A user clicking Apply then
    // landed on example.com — IANA's reserved documentation domain — with no
    // way to tell why. Worse, a demo could show fixtures believing they were
    // live listings. The source column now carries the truth permanently.
    const jobs = items
      .map(normalize)
      .filter(Boolean)
      .map((j) => ({ ...j, source: 'sample' }));

    return { jobs, mode: 'mock', raw_count: items.length };
  }

  if (!API_KEY) {
    throw new JSearchError(
      'RAPIDAPI_KEY is not set in Backend/.env. Add your key, or set JSEARCH_MODE=mock to use sample jobs.',
      'no_key'
    );
  }

  const params = { query, page: '1', num_pages: String(numPages) };
  if (COUNTRY) params.country = COUNTRY;
  if (remoteOnly) params.work_from_home = 'true';

  let response;
  try {
    response = await axios.get(`https://${API_HOST}${SEARCH_PATH}`, {
      params,
      headers: { 'X-RapidAPI-Key': API_KEY, 'X-RapidAPI-Host': API_HOST },
      timeout: TIMEOUT_MS,
      validateStatus: () => true, // handle status codes ourselves, below
    });
  } catch (err) {
    throw new JSearchError(
      `Could not reach the job search service (${err.code || err.message}). Check your internet connection.`,
      'network'
    );
  }

  // REQ-5.7: each failure gets its own message, because the fix differs.
  if (response.status === 429) {
    throw new JSearchError(
      'Job search quota reached for now (HTTP 429). The free RapidAPI tier has a monthly limit — try again later, or set JSEARCH_MODE=mock.',
      'rate_limit'
    );
  }
  if (response.status === 401 || response.status === 403) {
    throw new JSearchError(
      `Job search rejected the API key (HTTP ${response.status}). Check RAPIDAPI_KEY in Backend/.env and that you are subscribed to JSearch on RapidAPI.`,
      'auth'
    );
  }
  // A 404 from RapidAPI is not "no jobs found" — the gateway could not route
  // the request at all. In practice it means one of three things, and the
  // message names all three because the host and path are configurable and a
  // typo in either produces exactly this.
  if (response.status === 404) {
    throw new JSearchError(
      `Job search endpoint not found (HTTP 404) at https://${API_HOST}${SEARCH_PATH}. ` +
        'RapidAPI returns 404 when the host or path does not resolve to an API your key can reach. Check: ' +
        `(1) RAPIDAPI_HOST is '${API_HOST}' — it should be 'jsearch.p.rapidapi.com'; ` +
        `(2) RAPIDAPI_SEARCH_PATH is '${SEARCH_PATH}' — it should be '/search'; ` +
        '(3) your RapidAPI account is still subscribed to JSearch — open the JSearch page on ' +
        'rapidapi.com and confirm the subscription is active, since a lapsed or cancelled plan ' +
        'also returns 404. Or set JSEARCH_MODE=mock to carry on with sample jobs.',
      'not_found'
    );
  }
  if (response.status !== 200) {
    throw new JSearchError(`Job search returned HTTP ${response.status}.`, 'http');
  }

  const items = extractItems(response.data);
  if (!items) {
    throw new JSearchError('Job search returned an unexpected response format.', 'bad_response');
  }

  const jobs = items.map(normalize).filter(Boolean);
  return { jobs, mode: 'live', raw_count: items.length };
}

module.exports = {
  fetchJobs,
  normalize,
  buildSalary,
  extractItems,
  JSearchError,
  MOCK_ITEMS,
  isMockMode: () => MODE === 'mock' || (MODE === 'auto' && !API_KEY),
};
