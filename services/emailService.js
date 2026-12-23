// Centralized Production SMTP Delivery Service for NEXUS HUB (Nodemailer)
const crypto = require('crypto');

const STATUS = {
  QUEUED: 'Queued',
  SENDING: 'Sending',
  ACCEPTED: 'Accepted by provider',
  FAILED: 'Failed'
};

let persistenceHooks = {
  getDeliveryByKey: async () => null,
  getDeliveryById: async () => null,
  upsertDeliveryRecord: async (rec) => rec,
  listDeliveryRecords: async () => [],
  getAdminEmailMeta: async () => ({ lastTestResult: null, lastDeliveryAttempt: null }),
  saveAdminEmailMeta: async () => {}
};

function attachPersistence(hooks = {}) {
  persistenceHooks = { ...persistenceHooks, ...hooks };
}

function getSmtpConfig() {
  const host = String(process.env.SMTP_HOST || '').trim();
  const port = Number(process.env.SMTP_PORT || 587);
  const rawSecure = String(process.env.SMTP_SECURE || '').trim().toLowerCase();
  const isImplicitTls = rawSecure === 'true' ? true : (rawSecure === 'false' ? false : port === 465);
  const user = String(process.env.SMTP_USER || '').trim();
  const password = String(process.env.SMTP_PASSWORD || process.env.SMTP_PASS || '').trim();
  const fromEmail = String(process.env.SMTP_FROM_EMAIL || user || '').trim().toLowerCase();
  const fromName = String(process.env.SMTP_FROM_NAME || 'NEXUS HUB').trim();
  const adminAlertEmail = String(process.env.SMTP_ADMIN_EMAIL || process.env.ADMIN_ALERT_EMAIL || fromEmail || '').trim().toLowerCase();

  const missing = [];
  if (!host) missing.push('SMTP_HOST');
  if (!user && !process.env.ALLOW_UNAUTHENTICATED_LOCALHOST_SMTP) missing.push('SMTP_USER');
  if (!password && !process.env.ALLOW_UNAUTHENTICATED_LOCALHOST_SMTP) missing.push('SMTP_PASSWORD');
  if (!fromEmail) missing.push('SMTP_FROM_EMAIL');

  const isLoopback = host === '127.0.0.1' || host === 'localhost';
  const configured = Boolean(host && fromEmail && (isLoopback && process.env.ALLOW_UNAUTHENTICATED_LOCALHOST_SMTP === 'true' ? true : (user && password)));

  return {
    configured,
    missing,
    host,
    port,
    secure: port === 465 ? true : isImplicitTls,
    requireTLS: port === 587 && !isImplicitTls,
    user,
    password,
    fromEmail,
    fromName,
    adminAlertEmail,
    isLoopback
  };
}

function isValidEmail(email) {
  const clean = String(email || '').trim().toLowerCase();
  return /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(clean);
}

function sanitizeErrorForLog(err) {
  if (!err) return 'Unknown SMTP error';
  const raw = String(err.message || err || 'SMTP failure');
  return raw
    .replace(/AUTH\s+(PLAIN|LOGIN)\s+[^\s]+/gi, 'AUTH [REDACTED]')
    .replace(/(password|pass|secret|token)=[^\s&]+/gi, '$1=[REDACTED]')
    .slice(0, 300);
}

function createTransportFromConfig(cfg) {
  let nodemailer;
  try {
    nodemailer = require('nodemailer');
  } catch (e) {
    throw new Error('Nodemailer dependency is not installed. Run "npm install nodemailer".');
  }

  const transportOpts = {
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    requireTLS: cfg.port === 587 ? true : cfg.requireTLS,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 12000,
    tls: {
      rejectUnauthorized: (cfg.isLoopback && process.env.ALLOW_LOCALHOST_SMTP_TEST === 'true') ? false : true,
      minVersion: 'TLSv1.2'
    }
  };

  if (cfg.user || cfg.password) {
    transportOpts.auth = { user: cfg.user, pass: cfg.password };
  }

  return nodemailer.createTransport(transportOpts);
}

async function verifySmtpConnection() {
  const cfg = getSmtpConfig();
  if (!cfg.configured) {
    const result = {
      ok: false,
      configured: false,
      verifiedAt: new Date().toISOString(),
      error: `SMTP is not configured. Missing required variables: ${cfg.missing.join(', ')}.`
    };
    await persistenceHooks.saveAdminEmailMeta({ lastTestResult: result }).catch(() => {});
    return result;
  }

  try {
    const transporter = createTransportFromConfig(cfg);
    await transporter.verify();
    const result = {
      ok: true,
      configured: true,
      host: cfg.host,
      port: cfg.port,
      secureMode: cfg.secure ? 'Implicit TLS (465)' : 'STARTTLS Required (587)',
      fromEmail: cfg.fromEmail,
      verifiedAt: new Date().toISOString()
    };
    await persistenceHooks.saveAdminEmailMeta({ lastTestResult: result }).catch(() => {});
    return result;
  } catch (err) {
    const result = {
      ok: false,
      configured: true,
      host: cfg.host,
      port: cfg.port,
      verifiedAt: new Date().toISOString(),
      error: sanitizeErrorForLog(err)
    };
    await persistenceHooks.saveAdminEmailMeta({ lastTestResult: result }).catch(() => {});
    return result;
  }
}

async function sendEmail({
  to,
  subject,
  html,
  text,
  templateKey = 'transactional',
  idempotencyKey = '',
  startupId = null,
  resourceId = null,
  forceRetry = false,
  meta = null
}) {
  const recipient = String(to || '').trim().toLowerCase();
  if (!isValidEmail(recipient)) {
    return {
      ok: false,
      status: STATUS.FAILED,
      confirmed: false,
      error: `Invalid recipient email address: "${recipient || '(empty)'}"`
    };
  }

  const cleanKey = idempotencyKey ? String(idempotencyKey).trim().slice(0, 180) : '';
  if (cleanKey && !forceRetry) {
    const existing = await persistenceHooks.getDeliveryByKey(cleanKey).catch(() => null);
    if (existing && existing.status === STATUS.ACCEPTED) {
      return {
        ok: true,
        idempotentReplay: true,
        id: existing.id,
        status: STATUS.ACCEPTED,
        confirmed: true,
        messageId: existing.messageId || null,
        providerResponse: existing.providerResponse || null
      };
    }
  }

  const now = new Date().toISOString();
  const logId = `EML-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
  const cfg = getSmtpConfig();

  const record = {
    id: logId,
    idempotencyKey: cleanKey || null,
    recipient,
    sender: cfg.fromEmail || null,
    templateKey: String(templateKey || 'transactional').slice(0, 80),
    subject: String(subject || '').slice(0, 220),
    startupId: startupId || null,
    resourceId: resourceId || null,
    status: STATUS.QUEUED,
    confirmed: false,
    messageId: null,
    providerResponse: null,
    error: null,
    attempts: 1,
    meta: meta || null,
    createdAt: now,
    updatedAt: now,
    html: forceRetry || !cfg.configured ? html : undefined,
    text: forceRetry || !cfg.configured ? text : undefined
  };

  await persistenceHooks.upsertDeliveryRecord(record).catch(() => {});

  if (!cfg.configured) {
    record.status = STATUS.FAILED;
    record.error = `SMTP not configured (${cfg.missing.join(', ')}). Email preserved in delivery log for retry.`;
    record.updatedAt = new Date().toISOString();
    // Retain payload cleanly in DB for safe admin retry once configured
    record.retryPayload = { subject, html, text };
    await persistenceHooks.upsertDeliveryRecord(record).catch(() => {});
    await persistenceHooks.saveAdminEmailMeta({
      lastDeliveryAttempt: {
        id: record.id,
        recipient: record.recipient,
        templateKey: record.templateKey,
        status: record.status,
        error: record.error,
        timestamp: record.updatedAt
      }
    }).catch(() => {});
    return {
      ok: false,
      id: record.id,
      status: STATUS.FAILED,
      confirmed: false,
      error: record.error
    };
  }

  record.status = STATUS.SENDING;
  record.updatedAt = new Date().toISOString();
  await persistenceHooks.upsertDeliveryRecord(record).catch(() => {});

  try {
    const transporter = createTransportFromConfig(cfg);
    const info = await transporter.sendMail({
      from: `"${cfg.fromName}" <${cfg.fromEmail}>`,
      to: recipient,
      subject,
      text: text || '',
      html: html || undefined
    });

    const acceptedList = Array.isArray(info && info.accepted) ? info.accepted.map(a => String(a).toLowerCase()) : [];
    const wasAccepted = acceptedList.length === 0 || acceptedList.includes(recipient);

    record.status = wasAccepted ? STATUS.ACCEPTED : STATUS.FAILED;
    record.confirmed = wasAccepted;
    record.messageId = (info && info.messageId) || null;
    record.providerResponse = (info && info.response) ? String(info.response).slice(0, 200) : 'Accepted';
    record.error = wasAccepted ? null : `Recipient rejected by SMTP provider: ${JSON.stringify(info && info.rejected)}`;
    record.updatedAt = new Date().toISOString();
    delete record.retryPayload;

    await persistenceHooks.upsertDeliveryRecord(record).catch(() => {});
    await persistenceHooks.saveAdminEmailMeta({
      lastDeliveryAttempt: {
        id: record.id,
        recipient: record.recipient,
        templateKey: record.templateKey,
        status: record.status,
        messageId: record.messageId,
        providerResponse: record.providerResponse,
        timestamp: record.updatedAt
      }
    }).catch(() => {});

    return {
      ok: wasAccepted,
      id: record.id,
      status: record.status,
      confirmed: wasAccepted,
      messageId: record.messageId,
      providerResponse: record.providerResponse,
      error: record.error
    };
  } catch (err) {
    record.status = STATUS.FAILED;
    record.confirmed = false;
    record.error = sanitizeErrorForLog(err);
    record.updatedAt = new Date().toISOString();
    record.retryPayload = { subject, html, text };

    await persistenceHooks.upsertDeliveryRecord(record).catch(() => {});
    await persistenceHooks.saveAdminEmailMeta({
      lastDeliveryAttempt: {
        id: record.id,
        recipient: record.recipient,
        templateKey: record.templateKey,
        status: record.status,
        error: record.error,
        timestamp: record.updatedAt
      }
    }).catch(() => {});

    return {
      ok: false,
      id: record.id,
      status: STATUS.FAILED,
      confirmed: false,
      error: record.error
    };
  }
}

async function retryEmailDelivery(logId) {
  const existing = await persistenceHooks.getDeliveryById(logId);
  if (!existing) {
    return { ok: false, status: 404, error: 'Email delivery record not found.' };
  }
  if (existing.status === STATUS.ACCEPTED) {
    return { ok: true, idempotentReplay: true, status: STATUS.ACCEPTED, message: 'Email was already accepted by the provider.' };
  }
  const payload = existing.retryPayload || {};
  if (!payload.subject && !existing.subject) {
    return { ok: false, status: 400, error: 'Retry payload is unavailable for this record.' };
  }
  const res = await sendEmail({
    to: existing.recipient,
    subject: payload.subject || existing.subject,
    html: payload.html || existing.html || `<p>${existing.subject}</p>`,
    text: payload.text || existing.text || existing.subject,
    templateKey: existing.templateKey,
    idempotencyKey: existing.idempotencyKey || '',
    startupId: existing.startupId,
    resourceId: existing.resourceId,
    forceRetry: true
  });
  return res;
}

async function getAdminEmailConfigSummary() {
  const cfg = getSmtpConfig();
  const meta = await persistenceHooks.getAdminEmailMeta().catch(() => ({}));
  const recentLogs = await persistenceHooks.listDeliveryRecords({ limit: 15 }).catch(() => []);
  return {
    ok: true,
    configured: cfg.configured,
    missingVars: cfg.missing,
    host: cfg.host ? cfg.host : null,
    port: cfg.port,
    secureMode: cfg.configured ? (cfg.secure ? 'Implicit TLS (465)' : 'STARTTLS Required (587)') : null,
    verifiedSenderEmail: cfg.fromEmail || null,
    fromName: cfg.fromName,
    adminAlertEmail: cfg.adminAlertEmail || null,
    smtpTestTo: process.env.SMTP_TEST_TO ? String(process.env.SMTP_TEST_TO).trim().toLowerCase() : null,
    automatedEmailsEnabled: (process.env.VERCEL_ENV === 'production' || (process.env.NODE_ENV === 'production' && process.env.VERCEL_ENV !== 'preview'))
      ? process.env.ENABLE_AUTOMATED_PRODUCTION_EMAILS === 'true'
      : ((process.env.VERCEL === '1' || process.env.VERCEL_ENV) ? process.env.ENABLE_AUTOMATED_EMAILS === 'true' : true),
    hasUser: Boolean(cfg.user),
    hasPassword: Boolean(cfg.password),
    lastTestResult: (meta && meta.lastTestResult) || null,
    lastDeliveryAttempt: (meta && meta.lastDeliveryAttempt) || null,
    recentDeliveries: (recentLogs || []).map(l => ({
      id: l.id,
      recipient: l.recipient,
      templateKey: l.templateKey,
      subject: l.subject,
      status: l.status,
      confirmed: Boolean(l.confirmed),
      messageId: l.messageId || null,
      providerResponse: l.providerResponse || null,
      error: l.error || null,
      createdAt: l.createdAt,
      updatedAt: l.updatedAt
    }))
  };
}

module.exports = {
  STATUS,
  attachPersistence,
  getSmtpConfig,
  isValidEmail,
  verifySmtpConnection,
  sendEmail,
  retryEmailDelivery,
  getAdminEmailConfigSummary
};
