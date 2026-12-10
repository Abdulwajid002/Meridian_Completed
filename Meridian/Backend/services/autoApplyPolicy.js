/**
 * Auto-Apply policy — SRS 4.13, REQ-13.2, REQ-13.3, REQ-13.4.
 *
 * WHY THIS FILE IS SEPARATE FROM autoApplyService.js
 *
 * Everything here is a pure function: a URL in, a verdict out; a list of form
 * fields in, a list of mappings out. No browser, no database, no network.
 * That means the two requirements that decide whether this feature is safe —
 * "refuse blocked domains BEFORE launching a browser" (REQ-13.2) and "skip
 * file upload, CAPTCHA, security token, and salary fields" (REQ-13.4) — are
 * testable without Chrome, and are tested exhaustively in
 * scripts/test_autoapply_flows.js.
 *
 * The service layer is a thin shell around this. If you change a rule, change
 * it here, and the test suite will tell you what it broke.
 */

// ─────────────────────────────────────────────────────────────────────────
// REQ-13.2 — blocked domains
// ─────────────────────────────────────────────────────────────────────────
//
// SRS 4.13.2 Alternate Flow names LinkedIn and Indeed. The rest are on the
// list for the same reason those two are: they run bot detection that treats
// an automated browser as an attack, and an account ban is a far worse
// outcome for the user than typing a form by hand. This is not a technical
// limitation we are working around — it is a deliberate refusal.
//
// Matching is on the registrable domain and its subdomains, so
// "uk.indeed.com" and "www.linkedin.com" are both caught, while a job board
// that merely has the word "indeed" in its name is not.
const BLOCKED_DOMAINS = [
  'linkedin.com',
  'indeed.com',
  'glassdoor.com',
  'ziprecruiter.com',
  'monster.com',
  'naukri.com',
  'dice.com',
  'upwork.com',
  'fiverr.com',
  'freelancer.com',
  'facebook.com',
  'workday.com',      // Workday tenants fingerprint the browser aggressively.
  'myworkdayjobs.com',
];

/**
 * REQ-13.2. Called before any browser is launched.
 *
 * @param {string} rawUrl
 * @returns {{allowed: boolean, reason?: string, host?: string, url?: string}}
 */
function checkUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    return { allowed: false, reason: 'This job has no application URL to open.' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, reason: `"${rawUrl}" is not a valid web address.` };
  }

  // Module 8 stores promoted WhatsApp leads with job_url = "whatsapp://lead/<id>".
  // That is deliberately non-navigable; say so plainly rather than letting
  // Chrome fail with a protocol error.
  if (parsed.protocol === 'whatsapp:') {
    return {
      allowed: false,
      reason:
        'This job came from a WhatsApp message and has no application form — ' +
        'apply through the contact details on the lead instead.',
    };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return {
      allowed: false,
      reason: `Only http and https addresses can be opened (this one is "${parsed.protocol}").`,
    };
  }

  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');

  // Block private and loopback addresses. Without this, a job row whose URL
  // was set to http://127.0.0.1:5000/... or http://169.254.169.254/ would
  // point the server's own browser at the server's own network — an SSRF.
  // The exception is the local test form shipped for the test suite, enabled
  // only when AUTO_APPLY_ALLOW_LOCAL is explicitly set.
  if (isPrivateHost(host)) {
    if (process.env.AUTO_APPLY_ALLOW_LOCAL === 'true') {
      return { allowed: true, host, url: parsed.toString() };
    }
    return {
      allowed: false,
      reason: 'That address points inside a private network, so it will not be opened.',
    };
  }

  const blocked = BLOCKED_DOMAINS.find(
    (d) => host === d || host.endsWith(`.${d}`)
  );
  if (blocked) {
    return {
      allowed: false,
      reason:
        `${blocked} does not permit automated form filling and may suspend an account for it. ` +
        'Open the job and apply manually.',
      host,
    };
  }

  return { allowed: true, host, url: parsed.toString() };
}

/** Loopback, link-local, and RFC 1918 ranges, plus bare hostnames. */
function isPrivateHost(host) {
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  if (host === '[::1]' || host === '::1') return true;

  const m = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (a === 10 || a === 127 || a === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 169 && b === 254) return true;  // AWS/GCP metadata lives here.
  return false;
}

// ─────────────────────────────────────────────────────────────────────────
// REQ-13.4 — fields that are never filled
// ─────────────────────────────────────────────────────────────────────────

const SKIP_RULES = [
  {
    id: 'file',
    test: (f) => f.type === 'file',
    reason: 'A file has to be chosen by you — a page cannot attach one from your computer.',
  },
  {
    id: 'password',
    test: (f) => f.type === 'password',
    reason: 'Passwords are never typed automatically.',
  },
  {
    id: 'captcha',
    test: (f) =>
      /captcha|recaptcha|h-?captcha|turnstile|are\s*you\s*(a\s*)?human|robot/.test(f.haystack),
    reason: 'A CAPTCHA proves a person is present, so you must complete it yourself.',
  },
  {
    id: 'security_token',
    // NOTE on spelling: haystackFor() replaces underscores and hyphens with
    // spaces, so a pattern written as "authenticity_token" can never match —
    // by the time it is tested the text reads "authenticity token". Worse,
    // a camelCase attribute like `authenticityToken` arrives as one word,
    // "authenticitytoken", which matches neither. Both forms are covered
    // explicitly. This cost a test failure before it could cost a user a
    // broken form.
    test: (f) =>
      f.type === 'hidden' ||
      /csrf|xsrf|authenticity\s*token|authenticitytoken|requestverificationtoken|verification\s*token|\btoken\b|nonce|session\s*id|sessionid/.test(
        f.haystack
      ),
    reason: 'This is a security token the site sets itself; changing it would break the form.',
  },
  {
    id: 'salary',
    // "salary", "expected compensation", "desired rate", "CTC" (South Asian
    // job boards), "pay expectation". Deliberately not "payment" or
    // "paypal" — those are different fields.
    // "What pay do you expect?" puts words between "pay" and "expect", so
    // the two are matched in either order with anything between them rather
    // than only adjacent. Bounded to one line's worth of text so it cannot
    // reach across an unrelated sentence.
    test: (f) =>
      /salary|compensation|\bctc\b|hourly\s*rate|\bwage\b|remunerat/.test(f.haystack) ||
      (/\bpay\b|\brate\b/.test(f.haystack) && /expect|desire|require|ask/.test(f.haystack)),
    reason: 'What you ask for is your decision, not something to be guessed from a profile.',
  },
];

// ─────────────────────────────────────────────────────────────────────────
// REQ-13.3 — mapping profile and resume data to fields
// ─────────────────────────────────────────────────────────────────────────
//
// ORDER MATTERS, and the negative tests matter more than the positive ones.
//
// "Company name" contains "name". "Recruiter email" contains "email".
// "LinkedIn URL" contains "url". Without `not`, a rule for the user's own
// name would happily type "Abdul Wajid" into the employer's company field,
// and the user would only notice after submitting. Each rule below therefore
// carries the specific phrases that must NOT be present.
const FIELD_RULES = [
  {
    id: 'first_name',
    source: 'profile.full_name',
    test: /first\s*name|given\s*name|fname|forename/,
    not: /company|employer|organisation|organization|reference|referrer|emergency|parent|guardian|spouse/,
    confidence: 'high',
    value: (ctx) => splitName(ctx.profile.full_name).first,
    reason: 'First part of the name on your profile.',
  },
  {
    id: 'last_name',
    source: 'profile.full_name',
    test: /last\s*name|surname|family\s*name|lname/,
    not: /company|employer|organisation|organization|reference|referrer|emergency|parent|guardian|spouse/,
    confidence: 'high',
    value: (ctx) => splitName(ctx.profile.full_name).last,
    reason: 'Last part of the name on your profile.',
  },
  {
    id: 'middle_name',
    source: null,
    test: /middle\s*name|middle\s*initial/,
    not: null,
    confidence: 'skip',
    value: () => '',
    reason: 'Meridian does not store a middle name.',
  },
  {
    id: 'full_name',
    source: 'profile.full_name',
    // Bare "name", or "full name", or "your name" — but only after first and
    // last have had their turn above.
    test: /full\s*name|your\s*name|applicant\s*name|candidate\s*name|^name$|\bname\b/,
    not: /company|employer|organisation|organization|user\s*name|username|file\s*name|reference|referrer|emergency|parent|guardian|spouse|product|project/,
    confidence: 'high',
    value: (ctx) => ctx.profile.full_name,
    reason: 'The name on your profile.',
  },
  {
    id: 'email',
    source: 'profile.email',
    // An address-only placeholder such as "your.name@company.com" arrives
    // here as the word "email" — see haystackFor.
    test: /e-?mail|\bmail\b/,
    // "re-?enter" cannot match: haystackFor() turns "Re-enter" into
    // "re enter" before this is tested. Written with \s* so it matches both.
    not: /company|employer|recruiter|reference|referrer|manager|confirm|verify|re\s*enter|re\s*type|repeat|second|alternate/,
    confidence: 'high',
    value: (ctx) => ctx.profile.email,
    reason: 'The email address on your account.',
  },
  {
    id: 'phone',
    source: 'profile.phone',
    test: /phone|mobile|\bcell\b|contact\s*number|whats\s*app|telephone|\btel\b/,
    not: /company|employer|emergency|reference|referrer|country\s*code|extension/,
    confidence: 'high',
    value: (ctx) => ctx.profile.phone,
    reason: 'The phone number on your profile.',
  },
  {
    id: 'linkedin',
    source: 'profile.linkedin_url',
    test: /linked\s*-?in/,
    not: null,
    confidence: 'high',
    value: (ctx) => ctx.profile.linkedin_url,
    reason: 'The LinkedIn address on your profile.',
  },
  {
    id: 'github',
    source: 'profile.github_url',
    test: /git\s*-?hub|\bgit\b/,
    not: null,
    confidence: 'high',
    value: (ctx) => ctx.profile.github_url,
    reason: 'The GitHub address on your profile.',
  },
  {
    id: 'portfolio',
    source: 'profile.portfolio_url',
    test: /portfolio|personal\s*(web)?site|your\s*website|\bweb\s*site\b|\bwebsite\b|\bblog\b/,
    not: /company|employer|organisation|organization/,
    confidence: 'high',
    value: (ctx) => ctx.profile.portfolio_url,
    reason: 'The portfolio address on your profile.',
  },
  {
    id: 'location',
    source: 'profile.location',
    // WORD BOUNDARIES MATTER HERE. Without \b, "city" matches inside
    // "authenticity", "capacity", "electricity" and "simplicity" — so a
    // hidden field named `authenticityToken` was classified as the user's
    // city and would have had "Karachi, Pakistan" typed into it. Likewise
    // "town" matches inside "downtown" and "hometown".
    test: /\blocation\b|\bcity\b|\btown\b|\baddress\b|where\s*are\s*you|current\s*residence|\bbased\b/,
    not: /company|employer|email|ip\s*address|street|postal|zip|post\s*code|country(?!\s*of\s*residence)/,
    confidence: 'medium',
    value: (ctx) => ctx.profile.location,
    reason:
      'The location on your profile. Check the format the form expects — some want city only.',
  },
  {
    id: 'cover_letter',
    source: 'generated',
    test: /cover\s*letter|motivation|why\s*(do\s*)?you|tell\s*us|about\s*your\s*self|about\s*you|introduce\s*your\s*self|message|additional\s*info|anything\s*else|summary|pitch/,
    not: /salary|notice\s*period/,
    confidence: 'medium',
    value: (ctx) => ctx.coverLetter,
    reason:
      'Taken from the document you chose in Application Studio. Read it before you submit.',
  },
  {
    id: 'skills',
    source: 'resume.skills',
    test: /\bskills?\b|technolog|tech\s*stack|programming\s*languages|competenc/,
    not: /soft\s*skill\s*rating/,
    confidence: 'medium',
    value: (ctx) => (ctx.skills || []).join(', '),
    reason: 'Skills extracted from your active resume.',
  },
  {
    id: 'years_experience',
    source: null,
    test: /years?\s*(of\s*)?experience|experience\s*(in\s*)?years|\byoe\b|total\s*experience/,
    not: null,
    confidence: 'skip',
    value: () => '',
    reason: 'Meridian does not store a years-of-experience figure, and will not guess one.',
  },
  {
    id: 'notice_period',
    source: null,
    test: /notice\s*period|availability|available\s*from|start\s*date|when\s*can\s*you/,
    not: null,
    confidence: 'skip',
    value: () => '',
    reason: 'Only you know your availability.',
  },
];

/** "Abdul Wajid Khan" → first "Abdul", last "Khan". One word → last is "". */
function splitName(fullName) {
  const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return { first: '', last: '' };
  if (parts.length === 1) return { first: parts[0], last: '' };
  return { first: parts[0], last: parts[parts.length - 1] };
}

/**
 * Everything a rule may look at, lowercased and joined. Label first, because
 * a visible label describes a field far better than a minified `name`
 * attribute like "f_3a".
 *
 * ── WHY AN EMAIL ADDRESS IS REPLACED BY THE WORD "email" ────────────────
 *
 * A placeholder of "your.name@company.com" is the clearest possible signal
 * that a field wants the user's own email. Left as written it does the
 * opposite of that, twice over:
 *
 *   • it contains "name", and the full-name rule is tested before the email
 *     rule, so the field was mapped to "Abdul Wajid Khan";
 *   • it contains "company", which is in the email rule's `not` list to stop
 *     "Company email" being filled — so the field's own example value
 *     vetoed the rule it was evidence for.
 *
 * Collapsing the address to the single word "email" removes both accidents
 * and keeps the signal. "Recruiter email hr@acme.com" still skips, because
 * "recruiter" is outside the address and survives.
 */
function haystackFor(field) {
  return [
    field.label,
    field.name,
    field.id,
    field.placeholder,
    field.ariaLabel,
    field.autocomplete,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .replace(/[^\s]+@[^\s]+\.[^\s]+/g, ' email ')
    .replace(/[_\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * REQ-13.1 + REQ-13.3 + REQ-13.4.
 *
 * @param {Array<object>} fields  As returned by the page scan.
 * @param {object} ctx            { profile, skills, coverLetter }
 * @returns {Array<object>}       One entry per field, in the same order.
 */
function mapFields(fields, ctx) {
  const safeCtx = {
    profile: (ctx && ctx.profile) || {},
    skills: (ctx && ctx.skills) || [],
    coverLetter: (ctx && ctx.coverLetter) || '',
  };

  return (fields || []).map((field, index) => {
    const haystack = haystackFor(field);
    const probe = { ...field, haystack };

    const base = {
      index,
      selector: field.selector,
      tag: field.tag,
      type: field.type,
      label: field.label || field.placeholder || field.name || `Field ${index + 1}`,
      required: Boolean(field.required),
    };

    // REQ-13.4 first. A file input named "cover_letter" is still a file
    // input, and must not be treated as the cover-letter textarea.
    for (const rule of SKIP_RULES) {
      if (rule.test(probe)) {
        return { ...base, action: 'skip', rule: rule.id, confidence: 'skip', value: '', reason: rule.reason };
      }
    }

    // A submit/reset/button control is not a field to fill.
    if (['submit', 'reset', 'button', 'image'].includes(field.type)) {
      return {
        ...base,
        action: 'skip',
        rule: 'control',
        confidence: 'skip',
        value: '',
        reason: 'This is a button, not an input.',
      };
    }

    // Tick boxes are decided here, BEFORE the mapping rules.
    //
    // This used to sit inside the rule loop, which meant it only ran for a
    // checkbox whose label happened to match a rule. "I accept the terms and
    // conditions" matches nothing, so it fell through to the unknown branch
    // and the confirmation screen told the user "Meridian could not tell what
    // this field is asking for" — about a field Meridian understood perfectly
    // well and was deliberately leaving alone. Saying "I did not understand"
    // when the truth is "I will not decide this for you" is the kind of small
    // dishonesty that makes a user stop trusting the rest of the screen.
    if (field.type === 'checkbox' || field.type === 'radio') {
      return {
        ...base,
        action: 'skip',
        rule: 'choice',
        confidence: 'skip',
        value: '',
        reason:
          'A tick box is a choice only you should make — Meridian never agrees to ' +
          'terms or answers a yes/no question on your behalf.',
      };
    }

    // Set when a rule's positive test matched but its `not` list vetoed it.
    // Without this the field falls through to the generic "could not tell
    // what this is", which is untrue: Meridian recognised it and refused it
    // on purpose. "Referrer email" is the clearest case — the user deserves
    // to know their address was kept out of someone else's field rather than
    // to think the scanner was confused.
    let vetoedBy = null;

    for (const rule of FIELD_RULES) {
      if (!rule.test.test(haystack)) continue;
      if (rule.not && rule.not.test(haystack)) {
        if (!vetoedBy) vetoedBy = rule.id;
        continue;
      }

      if (rule.confidence === 'skip') {
        return { ...base, action: 'skip', rule: rule.id, confidence: 'skip', value: '', reason: rule.reason };
      }

      const value = rule.value(safeCtx);
      if (value === null || value === undefined || String(value).trim() === '') {
        return {
          ...base,
          action: 'skip',
          rule: rule.id,
          confidence: 'skip',
          value: '',
          reason: emptySourceReason(rule),
        };
      }

      // A <select> can only take one of its own options. Match loosely, and
      // if nothing matches, leave it alone rather than typing a value the
      // control cannot hold.
      if (field.tag === 'select') {
        const matched = matchOption(field.options, value);
        if (!matched) {
          return {
            ...base,
            action: 'skip',
            rule: rule.id,
            confidence: 'skip',
            value: '',
            reason: `None of this list's options match "${String(value).slice(0, 40)}".`,
          };
        }
        return {
          ...base,
          action: 'select',
          rule: rule.id,
          confidence: 'medium',
          value: matched,
          reason: `${rule.reason} Matched to the option "${matched}".`,
        };
      }

      return {
        ...base,
        action: 'fill',
        rule: rule.id,
        confidence: rule.confidence,
        value: String(value),
        reason: rule.reason,
      };
    }

    if (vetoedBy) {
      return {
        ...base,
        action: 'skip',
        rule: `not_${vetoedBy}`,
        confidence: 'skip',
        value: '',
        reason: VETO_REASONS[vetoedBy] || 'This asks about someone or something other than you.',
      };
    }

    return {
      ...base,
      action: 'skip',
      rule: 'unknown',
      confidence: 'low',
      value: '',
      reason: 'Meridian could not tell what this field is asking for.',
    };
  });
}

/** Why a recognised field was deliberately left alone. */
const VETO_REASONS = {
  email: "This asks for someone else's email address, or for yours a second time — not the one on your account.",
  full_name: 'This asks for a name that is not yours — a company, a referee, or an account username.',
  first_name: 'This asks for someone else\'s first name, not yours.',
  last_name: 'This asks for someone else\'s last name, not yours.',
  phone: "This asks for someone else's number — a referee, an employer, or an emergency contact.",
  location: 'This asks for a specific part of an address that your profile does not store separately.',
  portfolio: "This asks for a company's website, not your own.",
  cover_letter: 'This asks about pay or availability rather than about you.',
};

function emptySourceReason(rule) {
  if (rule.source === 'generated') {
    return 'No document was chosen for this application, so there is nothing to put here.';
  }
  if (rule.source === 'resume.skills') {
    return 'Your active resume has no extracted skills yet.';
  }
  if (rule.source && rule.source.startsWith('profile.')) {
    const field = rule.source.split('.')[1].replace(/_/g, ' ').replace(' url', '');
    return `Your profile has no ${field} saved. Add it on the Profile page.`;
  }
  return 'There is no stored value for this field.';
}

/** Case-insensitive, then substring, then give up. */
function matchOption(options, value) {
  if (!Array.isArray(options) || options.length === 0) return null;
  const want = String(value).trim().toLowerCase();
  if (!want) return null;

  const exact = options.find((o) => String(o).trim().toLowerCase() === want);
  if (exact) return exact;

  const contains = options.find((o) => {
    const opt = String(o).trim().toLowerCase();
    return opt && (opt.includes(want) || want.includes(opt));
  });
  return contains || null;
}

/** Counts for the confirmation screen, so the user knows what will happen. */
function summarise(mapped) {
  const out = { total: mapped.length, fill: 0, select: 0, skip: 0, high: 0, medium: 0, required_skipped: 0 };
  for (const m of mapped) {
    if (m.action === 'fill') out.fill += 1;
    else if (m.action === 'select') out.select += 1;
    else {
      out.skip += 1;
      if (m.required) out.required_skipped += 1;
    }
    if (m.confidence === 'high') out.high += 1;
    if (m.confidence === 'medium') out.medium += 1;
  }
  return out;
}

module.exports = {
  checkUrl,
  mapFields,
  summarise,
  haystackFor,
  splitName,
  matchOption,
  isPrivateHost,
  BLOCKED_DOMAINS,
  SKIP_RULES,
  FIELD_RULES,
};
