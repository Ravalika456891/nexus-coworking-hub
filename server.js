const http = require('http');
const fs = require('fs');
const path = require('path');

let PORT = process.env.PORT ? parseInt(process.env.PORT) : 5173;
const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.avif', '.svg', '.ico']);

const db = require('./db');
const creditService = require('./creditService');
const billingService = require('./billingService');
const UnifiedSummaryService = require('./services/unifiedSummaryService');

let unifiedSummaryService = null;
async function getSummaryService() {
  if (!unifiedSummaryService) {
    const database = await db.connectDB();
    if (database) {
      unifiedSummaryService = new UnifiedSummaryService(database);
    }
  }
  return unifiedSummaryService;
}

// In-memory Idempotency Store for Top-up & Payment transactions
const IDEMPOTENCY_CACHE = new Map();

const liveReloadClients = new Set();

function broadcastFileChange(file) {
  const msg = JSON.stringify({ type: 'change', file });
  for (const client of liveReloadClients) {
    try {
      client.write(`data: ${msg}\n\n`);
    } catch (e) {
      liveReloadClients.delete(client);
    }
  }
}

function broadcastMeetingRoomUpdate(data) {
  const msg = JSON.stringify({ type: 'meeting_room_update', ...data });
  for (const client of liveReloadClients) {
    try {
      client.write(`data: ${msg}\n\n`);
    } catch (e) {
      liveReloadClients.delete(client);
    }
  }
}

const notificationClients = new Set();

function broadcastNotificationEvent(eventName, payload) {
  const envelope = { type: eventName, notification: eventName === 'notification_created' ? payload : null, payload };
  const serialized = JSON.stringify(envelope);
  for (const client of notificationClients) {
    try {
      if (eventName === 'notification_created') {
        if (!db.canCallerAccessNotification(payload, {
          userId: client.userId,
          userRole: client.userRole,
          startupId: client.startupId,
          email: client.email
        })) {
          continue;
        }
      } else if (payload && payload.startupId && !['super_admin', 'admin', 'incubator_admin', 'finance_admin', 'operator'].includes(String(client.userRole || '').toLowerCase())) {
        if (client.startupId !== payload.startupId) continue;
      }
      client.res.write(`data: ${serialized}\n\n`);
    } catch (e) {
      if (client.heartbeatTimer) clearInterval(client.heartbeatTimer);
      notificationClients.delete(client);
    }
  }
}

if (typeof db.onNotificationEvent === 'function') {
  db.onNotificationEvent(broadcastNotificationEvent);
}

let watchDebounce = null;
if (
  require.main === module &&
  !process.env.VERCEL &&
  !process.env.CI &&
  process.env.NODE_ENV !== 'test' &&
  process.env.NEXUS_TEST_MODE !== 'memory'
) {
  try {
    fs.watch(__dirname, { recursive: true }, (eventType, filename) => {
      if (!filename) return;
      const fn = filename.replace(/\\/g, '/');
      if (
        fn.includes('node_modules') ||
        fn.includes('.git') ||
        fn.includes('.vercel') ||
        fn.includes('.system_generated') ||
        fn.includes('.env') ||
        fn.includes('assets/rooms/uploads') ||
        fn.endsWith('.log') ||
        fn.endsWith('.tmp')
      ) {
        return;
      }
      clearTimeout(watchDebounce);
      watchDebounce = setTimeout(() => {
        console.log(`⚡ [AutoReload] Detected file change: ${filename} -> Broadcasting browser update`);
        broadcastFileChange(filename);
      }, 150);
    });
  } catch (err) {
    console.warn('File watcher not supported on this platform:', err.message);
  }
}

function parseJsonBody(req, maxBytes = 0) {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;
    let aborted = false;
    req.on('data', chunk => {
      if (aborted) return;
      size += chunk.length;
      if (maxBytes && size > maxBytes) {
        aborted = true;
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (aborted) return;
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function resolveSafeCorsOrigin(req) {
  const origin = req && req.headers ? String(req.headers.origin || '').trim() : '';
  if (!origin) return 'https://nexus-coworking-hub.vercel.app';
  if (
    /^https:\/\/nexus-coworking-hub\.vercel\.app$/i.test(origin) ||
    /^https:\/\/nexus-coworking-[a-z0-9-]+\.vercel\.app$/i.test(origin) ||
    /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
  ) {
    return origin;
  }
  return 'https://nexus-coworking-hub.vercel.app';
}

function getSecurityHeaders(req, contentType = 'application/json; charset=utf-8') {
  return {
    'Content-Type': contentType,
    'Access-Control-Allow-Origin': resolveSafeCorsOrigin(req),
    'Vary': 'Origin',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-user-role, x-company-id, x-startup-id, x-applicant-email, x-applicant-phone, x-user-id, x-user-name, x-session-id, x-session-token, x-application-token',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()'
  };
}

function sendJson(res, statusCode, data, req = null) {
  res.writeHead(statusCode, getSecurityHeaders(req, 'application/json; charset=utf-8'));
  res.end(JSON.stringify(data));
}

const APPLICATION_RATE_LIMITS = new Map();

function getClientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (fwd && typeof fwd === 'string') return fwd.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

function checkRateLimit(bucket, ip, maxRequests = 15, windowMs = 5 * 60 * 1000) {
  const now = Date.now();
  const key = `${bucket}:${ip}`;
  const list = (APPLICATION_RATE_LIMITS.get(key) || []).filter(ts => (now - ts) < windowMs);
  if (list.length >= maxRequests) {
    APPLICATION_RATE_LIMITS.set(key, list);
    return { allowed: false, retryAfterSec: Math.ceil(windowMs / 1000) };
  }
  list.push(now);
  APPLICATION_RATE_LIMITS.set(key, list);
  return { allowed: true };
}

async function handleApi(req, res, parsedUrl) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, getSecurityHeaders(req, 'text/plain; charset=utf-8'));
    return res.end();
  }

  const pathname = parsedUrl.pathname;
  const searchParams = parsedUrl.searchParams;

  try {
    // Live Reload SSE Connection
    if (pathname === '/api/live-reload') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': resolveSafeCorsOrigin(req),
        'X-Content-Type-Options': 'nosniff'
      });
      res.write('data: {"type":"connected"}\n\n');
      liveReloadClients.add(res);
      req.on('close', () => liveReloadClients.delete(res));
      return;
    }

    // Database Health & Telemetry
    if (pathname === '/api/health') {
      await db.connectDB();
      const status = db.getStatus();
      return sendJson(res, status.connected || !db.isProductionStrictMode() ? 200 : 503, { ok: status.connected || !db.isProductionStrictMode(), mongo: status }, req);
    }

    // Enforce live MongoDB connectivity in production (never silently substitute seed JSON)
    if (pathname !== '/api/config' && typeof db.isProductionStrictMode === 'function' && db.isProductionStrictMode()) {
      const activeDb = await db.connectDB();
      if (!activeDb) {
        return sendJson(res, 503, {
          ok: false,
          code: 'DATABASE_UNAVAILABLE',
          error: 'Database service is temporarily unavailable. Please retry shortly.'
        }, req);
      }
    }

    // -----------------------------------------------------------
    // Database Tables Explorer Endpoints (Restricted to super_admin / admin)
    // -----------------------------------------------------------
    if (pathname.startsWith('/api/database/')) {
      const userRole = req.headers['x-user-role'] || searchParams.get('userRole') || 'founder';
      const isAdmin = userRole === 'super_admin' || userRole === 'admin';
      if (!isAdmin) {
        return sendJson(res, 403, { ok: false, error: 'Access denied: Database Tables Explorer requires administrator privileges.' });
      }
    }

    if (pathname === '/api/database/tables') {
      const tables = await db.getTableStats();
      const status = db.getStatus();
      return sendJson(res, 200, { ok: true, mongo: status, tables });
    }

    if (pathname === '/api/database/table') {
      const name = searchParams.get('name') || 'startups';
      const page = searchParams.get('page') || 1;
      const limit = searchParams.get('limit') || 25;
      const search = searchParams.get('search') || '';
      const sortField = searchParams.get('sortField') || '_id';
      const sortOrder = searchParams.get('sortOrder') || -1;

      const result = await db.getTableRecords(name, { page, limit, search, sortField, sortOrder });
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    if (pathname === '/api/database/table/seed' && req.method === 'POST') {
      if (process.env.NODE_ENV === 'production') {
        return sendJson(res, 403, { ok: false, error: 'Resetting demo data is disabled in production.' });
      }
      const body = await parseJsonBody(req);
      const force = Boolean(body.force);
      const seedResult = await db.seedAllCollections(force);
      return sendJson(res, seedResult.ok ? 200 : 500, seedResult);
    }

    if (pathname === '/api/database/table/insert' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const { tableName, document } = body;
      if (!tableName || !document) {
        return sendJson(res, 400, { ok: false, error: 'tableName and document are required' });
      }
      const insertResult = await db.insertTableRecord(tableName, document);
      return sendJson(res, insertResult.ok ? 201 : 500, insertResult);
    }

    if (pathname === '/api/database/table/update' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const { tableName, id, updates } = body;
      if (!tableName || !id || !updates) {
        return sendJson(res, 400, { ok: false, error: 'tableName, id, and updates are required' });
      }
      const updateResult = await db.updateTableRecord(tableName, id, updates);
      return sendJson(res, updateResult.ok ? 200 : 400, updateResult);
    }

    if (pathname === '/api/database/table/delete' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const { tableName, id } = body;
      if (!tableName || !id) {
        return sendJson(res, 400, { ok: false, error: 'tableName and id are required' });
      }
      const deleteResult = await db.deleteTableRecord(tableName, id);
      return sendJson(res, deleteResult.ok ? 200 : 400, deleteResult);
    }

    // -----------------------------------------------------------
    // Context & Role-Based Data Scoping (Backend-Enforced)
    // Roles: member, company_admin, operator (staff), super_admin
    // -----------------------------------------------------------
    const rawRole = (req.headers['x-user-role'] || searchParams.get('userRole') || 'member').toLowerCase();
    const userRole = (rawRole === 'founder' || rawRole === 'startup' || rawRole === 'startup_member') ? 'member' : rawRole;
    const isEmployeeCaller = rawRole === 'startup_member' || rawRole === 'employee';
    const companyId = req.headers['x-company-id'] || req.headers['x-startup-id'] || searchParams.get('companyId') || searchParams.get('startupId') || 'STP-XYZ';
    const isOperator = userRole === 'operator' || userRole === 'super_admin' || userRole === 'admin' || userRole === 'incubator_admin';
    const callerUserId = req.headers['x-user-id'] || searchParams.get('userId') || '';
    const callerEmail = req.headers['x-applicant-email'] || searchParams.get('email') || '';
    const callerSessionId = req.headers['x-session-id'] || '';
    const callerSessionToken = req.headers['x-session-token'] || String(req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();

    const isPublicEndpoint = (
      pathname === '/api/config' ||
      pathname === '/api/plans' ||
      pathname === '/api/leads' ||
      pathname === '/api/inquiries' ||
      pathname.startsWith('/api/auth/') ||
      pathname.startsWith('/api/applications/') ||
      pathname === '/api/applications' ||
      pathname === '/api/startups/register' ||
      pathname === '/api/meeting-rooms/availability'
    );

    if (!isPublicEndpoint && !isOperator && (callerSessionToken || callerSessionId || callerUserId)) {
      const sessCheck = await db.validateActiveSession({
        userId: callerUserId,
        sessionId: callerSessionId,
        sessionToken: callerSessionToken,
        startupId: companyId
      });
      if (!sessCheck.ok) {
        return sendJson(res, sessCheck.status || 401, { ok: false, code: sessCheck.code, error: sessCheck.error }, req);
      }
    }

    // -----------------------------------------------------------
    // Part 5.2 Unified Endpoints (No Stored Copies of Derived Values)
    // -----------------------------------------------------------
    if (pathname === '/company/summary' || pathname === '/api/company/summary') {
      const summaryMonth = searchParams.get('month') || '2026-11';
      const summaryService = await getSummaryService();
      if (summaryService) {
        const summary = await summaryService.getCompanySummary(companyId, summaryMonth);
        return sendJson(res, 200, { ok: true, ...summary });
      } else {
        const appState = await db.getAppState();
        const startup = (appState.startups || []).find(s => s.id === companyId) || { id: companyId, name: 'XYZ Technologies', teamSize: 6, includedMeetingHours: 15 };
        const allowance = creditService.getMonthlyAllowance(startup, appState.meetingRooms || [], summaryMonth, startup.topUps || []);
        const spaces = (appState && Array.isArray(appState.spaces)) ? appState.spaces : ((appState && Array.isArray(appState.workspaces)) ? appState.workspaces : []);
        const allocatedCode = (Array.isArray(startup.allocatedSeats) && startup.allocatedSeats[0]) || null;
        const unit = spaces.find(sp => sp.assignedStartupId === companyId || sp.id === allocatedCode || sp.code === allocatedCode);
        return sendJson(res, 200, {
          ok: true,
          companyId,
          allowance,
          plan: {
            id: startup.planId || 'startup-plan',
            name: startup.subscriptionPlan || startup.plan || 'Startup Plan',
            monthlyHours: Number(allowance.planMonthlyHours || startup.includedMeetingHours || 15.0)
          },
          space: {
            unitCode: (unit && (unit.code || unit.label)) || 'Cabin 103',
            seats: Number((unit && unit.capacity) || startup.teamSize || 6)
          },
          teamSize: Number(startup.teamSize || 6)
        });
      }
    }

    if (pathname === '/company/ledger' || pathname === '/api/company/ledger') {
      if (isEmployeeCaller) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Financial ledgers are restricted to startup founders and billing admins.' }, req);
      }
      const ledgerMonth = searchParams.get('month') || '2026-11';
      const summaryService = await getSummaryService();
      if (summaryService) {
        const ledger = await summaryService.getCompanyLedger(companyId, ledgerMonth);
        return sendJson(res, 200, { ok: true, ledger });
      }
      return sendJson(res, 200, { ok: true, ledger: [] });
    }

    if (pathname === '/bookings' || pathname === '/api/bookings') {
      const appState = await db.getAppState();
      let allBookings = [];
      (appState.meetingRooms || []).forEach(r => {
        (r.bookings || []).forEach(b => {
          if (isOperator || b.startupId === companyId || b.startupName === 'XYZ Technologies') {
            allBookings.push({ ...b, roomId: r.id, roomName: r.name });
          }
        });
      });
      return sendJson(res, 200, { ok: true, bookings: allBookings });
    }

    if (pathname === '/workspaces/summary' || pathname === '/api/workspaces/summary') {
      const summaryService = await getSummaryService();
      if (summaryService) {
        const wsSummary = await summaryService.getWorkspacesSummary(companyId);
        return sendJson(res, 200, { ok: true, ...wsSummary });
      }
      return sendJson(res, 200, { ok: true, totalUnits: 26, totalSeats: 55 });
    }

    if (pathname === '/analytics' || pathname === '/api/analytics') {
      const summaryService = await getSummaryService();
      const scopeRole = isOperator ? 'operator' : 'member';
      if (summaryService) {
        const analytics = await summaryService.getAnalytics(companyId, scopeRole);
        return sendJson(res, 200, { ok: true, ...analytics });
      }
      return sendJson(res, 200, { ok: true, scope: scopeRole, companyId });
    }

    // Startup Incubation Applications Lifecycle Endpoints
    if (pathname === '/api/applications/draft' && req.method === 'POST') {
      const rl = checkRateLimit('app_draft', getClientIp(req), 25, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many draft requests. Please wait a moment and try again.' });
      const body = await parseJsonBody(req);
      const authContext = {
        role: req.headers['x-user-role'] || (body.authContext && body.authContext.role) || 'applicant',
        userId: req.headers['x-user-id'] || (body.authContext && body.authContext.userId) || null,
        startupId: req.headers['x-startup-id'] || (body.authContext && body.authContext.startupId) || null,
        email: req.headers['x-applicant-email'] || (body.authContext && body.authContext.email) || null,
        phone: req.headers['x-applicant-phone'] || (body.authContext && body.authContext.phone) || null
      };
      const result = await db.saveApplicationDraft(body, authContext);
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if ((pathname === '/api/applications' || pathname === '/api/applications/submit') && req.method === 'POST') {
      const rl = checkRateLimit('app_submit', getClientIp(req), 10, 10 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Submission rate limit reached. Please wait a few minutes before submitting again.' });
      const body = await parseJsonBody(req);
      const authContext = {
        role: req.headers['x-user-role'] || (body.authContext && body.authContext.role) || 'applicant',
        userId: req.headers['x-user-id'] || (body.authContext && body.authContext.userId) || null,
        startupId: req.headers['x-startup-id'] || (body.authContext && body.authContext.startupId) || null,
        email: req.headers['x-applicant-email'] || (body.authContext && body.authContext.email) || null,
        phone: req.headers['x-applicant-phone'] || (body.authContext && body.authContext.phone) || null
      };
      const result = await db.submitStartupApplication(body, authContext);
      return sendJson(res, result.status || (result.ok ? 201 : 400), result);
    }

    if (pathname === '/api/applications/track' && req.method === 'GET') {
      const rl = checkRateLimit('app_track', getClientIp(req), 25, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many status lookup attempts. Please try again shortly.' });
      const ref = searchParams.get('ref') || '';
      const email = searchParams.get('email') || '';
      const phone = searchParams.get('phone') || '';
      const contact = searchParams.get('contact') || '';
      const code = searchParams.get('code') || '';
      const token = req.headers['x-application-token'] || searchParams.get('token') || '';
      const authContext = {
        role: req.headers['x-user-role'] || searchParams.get('userRole') || 'applicant',
        userId: req.headers['x-user-id'] || null,
        startupId: req.headers['x-startup-id'] || null,
        email: req.headers['x-applicant-email'] || null,
        phone: req.headers['x-applicant-phone'] || null
      };
      const result = await db.trackApplicantApplications({ ref, email, phone, code, contact, token, authContext });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/applications/track-code' && req.method === 'POST') {
      const rl = checkRateLimit('app_track_code', getClientIp(req), 10, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many verification code requests. Please wait before trying again.' });
      const body = await parseJsonBody(req);
      const result = await db.requestTrackingVerificationCode({
        ref: body.ref || body.applicationId,
        email: body.email
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/applications/setup-verify' && (req.method === 'GET' || req.method === 'POST')) {
      const rl = checkRateLimit('app_setup_verify', getClientIp(req), 20, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many verification attempts. Please wait shortly.' });
      const body = req.method === 'POST' ? await parseJsonBody(req) : {};
      const applicationId = body.applicationId || body.ref || searchParams.get('ref') || searchParams.get('id') || '';
      const token = body.token || searchParams.get('token') || req.headers['x-application-token'] || '';
      const result = await db.verifySetupInvitation({ applicationId, token });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/applications/complete-setup' && req.method === 'POST') {
      const rl = checkRateLimit('app_complete_setup', getClientIp(req), 12, 10 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many account setup attempts. Please wait a few minutes.' });
      const body = await parseJsonBody(req);
      const result = await db.completeFounderAccountSetup({
        applicationId: body.applicationId || body.ref,
        token: body.token || req.headers['x-application-token'] || '',
        email: body.email,
        phone: body.phone,
        password: body.password,
        confirmPassword: body.confirmPassword
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/auth/founder-login' && req.method === 'POST') {
      const rl = checkRateLimit('founder_login', getClientIp(req), 20, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many login attempts. Please wait shortly.' });
      const body = await parseJsonBody(req);
      const ua = String(req.headers['user-agent'] || 'Web Browser').slice(0, 80);
      const result = await db.authenticateFounder({
        identifier: body.identifier || body.phone || body.email,
        password: body.password,
        deviceLabel: body.deviceLabel || ua,
        ipMask: getClientIp(req)
      });
      return sendJson(res, result.status || (result.ok ? 200 : 401), result);
    }

    if (pathname === '/api/auth/admin-login' && req.method === 'POST') {
      const rl = checkRateLimit('admin_login', getClientIp(req), 12, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many administrator login attempts. Please wait shortly.' });
      const body = await parseJsonBody(req);
      const result = await db.authenticateAdmin({
        identifier: body.identifier || body.email || body.phone || body.username,
        password: body.password
      });
      return sendJson(res, result.status || (result.ok ? 200 : 401), result, req);
    }

    if (pathname === '/api/auth/recovery-request' && req.method === 'POST') {
      const rl = checkRateLimit('auth_recovery_req', getClientIp(req), 8, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many recovery attempts. Please wait 5 minutes.' });
      const body = await parseJsonBody(req);
      const result = await db.requestPasswordRecovery({ identifier: body.identifier || body.email || body.phone });
      return sendJson(res, result.status || 200, result);
    }

    if (pathname === '/api/auth/recovery-reset' && req.method === 'POST') {
      const rl = checkRateLimit('auth_recovery_reset', getClientIp(req), 8, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many reset attempts. Please wait 5 minutes.' });
      const body = await parseJsonBody(req);
      const result = await db.resetPasswordWithRecoveryCode({
        identifier: body.identifier || body.email || body.phone,
        code: body.code,
        newPassword: body.newPassword,
        confirmPassword: body.confirmPassword
      });
      return sendJson(res, result.status || 200, result);
    }

    if (pathname === '/api/applications/respond' && req.method === 'POST') {
      const rl = checkRateLimit('app_respond', getClientIp(req), 10, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many update attempts. Please try again shortly.' });
      const body = await parseJsonBody(req);
      const authContext = {
        role: req.headers['x-user-role'] || 'applicant',
        userId: req.headers['x-user-id'] || null,
        startupId: req.headers['x-startup-id'] || null,
        email: req.headers['x-applicant-email'] || null,
        phone: req.headers['x-applicant-phone'] || null
      };
      const result = await db.respondToApplicationInfoRequest({
        applicationId: body.applicationId || body.id,
        email: body.email || req.headers['x-applicant-email'] || '',
        phone: body.phone || req.headers['x-applicant-phone'] || '',
        code: body.code || '',
        contact: body.contact || '',
        token: body.token || req.headers['x-application-token'] || '',
        responseNotes: body.responseNotes,
        updates: body.updates,
        authContext
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/applications' && req.method === 'GET') {
      const adminRole = req.headers['x-user-role'] || searchParams.get('userRole') || '';
      const statusFilter = searchParams.get('status') || 'all';
      const searchFilter = searchParams.get('search') || '';
      const result = await db.listApplicationsAdmin({ userRole: adminRole, status: statusFilter, search: searchFilter });
      return sendJson(res, result.status || (result.ok ? 200 : 403), result);
    }

    if (pathname === '/api/applications/review' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const adminRole = req.headers['x-user-role'] || '';
      const reviewerName = req.headers['x-user-name'] || body.reviewerName || 'Incubation Admin';
      const result = await db.reviewApplicationAdmin({
        applicationId: body.applicationId || body.id,
        action: body.action,
        notes: body.notes,
        reviewerName,
        userRole: adminRole,
        approvedWorkspaceIds: body.approvedWorkspaceIds,
        approvedPlan: body.approvedPlan,
        approvedMeetingHours: body.approvedMeetingHours
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    // Membership Plans, Subscriptions, Workspace Assignment, Onboarding Checklist & Notifications
    if (pathname === '/api/plans' && req.method === 'GET') {
      const result = await db.listMembershipPlans();
      return sendJson(res, result.status || 200, result);
    }

    if (pathname === '/api/subscriptions' && req.method === 'GET') {
      const roleHeader = req.headers['x-user-role'] || searchParams.get('userRole') || rawRole;
      const targetStartup = searchParams.get('startupId') || companyId;
      const result = await db.getSubscriptionsForCaller({ userRole: roleHeader, startupId: targetStartup });
      return sendJson(res, result.status || (result.ok ? 200 : 403), result);
    }

    if (pathname === '/api/admin/subscriptions/assign' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const roleHeader = req.headers['x-user-role'] || '';
      const reviewerName = req.headers['x-user-name'] || body.reviewerName || 'Incubation Admin';
      const result = await db.assignSubscriptionPlanAdmin({
        applicationId: body.applicationId,
        startupId: body.startupId,
        planId: body.planId,
        startDate: body.startDate,
        endDate: body.endDate,
        paymentAuthorized: body.paymentAuthorized,
        paymentReference: body.paymentReference,
        notes: body.notes,
        reviewerName,
        userRole: roleHeader
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/subscriptions/activate' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const roleHeader = req.headers['x-user-role'] || rawRole;
      const actorName = req.headers['x-user-name'] || body.actorName || 'Founder';
      const scopedStartup = isOperator ? (body.startupId || companyId) : companyId;
      const result = await db.activateSubscription({
        subscriptionId: body.subscriptionId,
        startupId: scopedStartup,
        planId: body.planId,
        paymentConfirmed: body.paymentConfirmed,
        paymentReference: body.paymentReference,
        userRole: roleHeader,
        actorName
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/workspaces/available' && req.method === 'GET') {
      const typeFilter = searchParams.get('type') || '';
      const result = await db.listAvailableWorkspaces({ type: typeFilter });
      return sendJson(res, result.status || 200, result);
    }

    if (pathname === '/api/admin/workspaces/assign' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const roleHeader = req.headers['x-user-role'] || '';
      const reviewerName = req.headers['x-user-name'] || body.reviewerName || 'Incubation Admin';
      const result = await db.assignWorkspaceToStartupAdmin({
        startupId: body.startupId,
        workspaceId: body.workspaceId,
        reviewerName,
        userRole: roleHeader
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/admin/workspaces/request-review' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const roleHeader = req.headers['x-user-role'] || '';
      if (!db.isAuthorizedApplicationReviewer(roleHeader)) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Only administrators can review workspace requests.' });
      }
      const decision = String(body.decision || 'approved').trim().toLowerCase();
      const targetStartupId = String(body.startupId || '').trim();
      if (!targetStartupId) {
        return sendJson(res, 400, { ok: false, error: 'startupId is required.' });
      }
      const isApproved = decision === 'approved' || decision === 'approve';
      const notif = await db.createNotification({
        type: isApproved ? 'workspace_approved' : 'workspace_rejected',
        category: 'Workspace',
        title: isApproved ? 'Workspace Request Approved' : 'Workspace Request Declined',
        message: body.note || (isApproved
          ? `Your workspace request (${body.preferredType || 'Space'}) has been approved.`
          : `Your workspace request (${body.preferredType || 'Space'}) could not be approved at this time.`),
        startupId: targetStartupId,
        targetRole: 'all',
        resourceId: body.requestId || targetStartupId,
        targetTab: 'workspace',
        dedupeKey: `ws_req_review:${targetStartupId}:${body.requestId || 'latest'}:${decision}`,
        dedupeWindowMs: 12 * 60 * 60 * 1000
      });
      return sendJson(res, 200, { ok: true, decision: isApproved ? 'Approved' : 'Rejected', notification: notif });
    }

    if (pathname === '/api/onboarding/checklist' && req.method === 'GET') {
      const requestedStartup = searchParams.get('startupId') || companyId;
      const scopedStartup = isOperator ? requestedStartup : companyId;
      const result = await db.getOnboardingChecklist({ startupId: scopedStartup });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/onboarding/workspace-request' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const scopedStartup = isOperator ? (body.startupId || companyId) : companyId;
      const result = await db.submitWorkspaceRequest({
        startupId: scopedStartup,
        preferredType: body.preferredType,
        seatsNeeded: body.seatsNeeded,
        notes: body.notes,
        actorName: req.headers['x-user-name'] || body.actorName || 'Founder'
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/onboarding/update-profile' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const scopedStartup = isOperator ? (body.startupId || companyId) : companyId;
      const result = await db.updateStartupProfileFounder({
        startupId: scopedStartup,
        description: body.description,
        website: body.website,
        sector: body.sector
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/notifications/stream' && req.method === 'GET') {
      const roleHeader = req.headers['x-user-role'] || searchParams.get('userRole') || searchParams.get('role') || rawRole;
      const streamStartupId = req.headers['x-company-id'] || req.headers['x-startup-id'] || searchParams.get('startupId') || companyId;
      const streamUserId = req.headers['x-user-id'] || searchParams.get('userId') || callerUserId;
      const streamEmail = req.headers['x-applicant-email'] || searchParams.get('email') || callerEmail;

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'Connection': 'keep-alive',
        'Access-Control-Allow-Origin': '*'
      });
      res.write(`data: ${JSON.stringify({ type: 'connected', startupId: streamStartupId, timestamp: new Date().toISOString() })}\n\n`);

      const heartbeatTimer = setInterval(() => {
        try {
          res.write(`: heartbeat ${Date.now()}\n\n`);
        } catch (err) {
          clearInterval(heartbeatTimer);
        }
      }, 25000);
      if (heartbeatTimer.unref) heartbeatTimer.unref();

      const clientEntry = {
        res,
        userRole: roleHeader,
        startupId: streamStartupId,
        userId: streamUserId,
        email: streamEmail,
        heartbeatTimer
      };
      notificationClients.add(clientEntry);
      req.on('close', () => {
        clearInterval(heartbeatTimer);
        notificationClients.delete(clientEntry);
      });
      return;
    }

    if (pathname === '/api/notifications' && req.method === 'GET') {
      const roleHeader = req.headers['x-user-role'] || searchParams.get('userRole') || rawRole;
      const emailHeader = req.headers['x-applicant-email'] || searchParams.get('email') || callerEmail;
      const filter = searchParams.get('filter') || 'all';
      const page = searchParams.get('page') || 1;
      const limit = searchParams.get('limit') || 40;

      if (typeof db.generateUpcomingMeetingReminders === 'function') {
        await db.generateUpcomingMeetingReminders({ startupId: companyId, userId: callerUserId, email: emailHeader }).catch(() => {});
      }
      if (typeof db.checkLowCreditAndRenewalNotifications === 'function') {
        await db.checkLowCreditAndRenewalNotifications({ startupId: companyId, userRole: roleHeader, userId: callerUserId, email: emailHeader }).catch(() => {});
      }

      const result = await db.listNotifications({
        userId: callerUserId,
        userRole: roleHeader,
        startupId: companyId,
        email: emailHeader,
        filter,
        page,
        limit
      });
      return sendJson(res, result.status || 200, result);
    }

    if (pathname === '/api/notifications/read' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const roleHeader = req.headers['x-user-role'] || rawRole;
      const result = await db.markNotificationsRead({
        notificationIds: body.notificationIds,
        markAll: Boolean(body.markAll),
        userId: callerUserId,
        userRole: roleHeader,
        startupId: companyId,
        email: callerEmail
      });
      return sendJson(res, result.status || 200, result);
    }

    if (pathname === '/api/notifications/dismiss' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const roleHeader = req.headers['x-user-role'] || rawRole;
      const result = await db.dismissNotifications({
        notificationIds: body.notificationIds,
        dismissAll: Boolean(body.dismissAll),
        userId: callerUserId,
        userRole: roleHeader,
        startupId: companyId,
        email: callerEmail
      });
      return sendJson(res, result.status || 200, result);
    }

    if (pathname === '/api/visitors' && req.method === 'GET') {
      const result = await db.listVisitorsDb({ userRole: rawRole, startupId: companyId });
      return sendJson(res, result.status || 200, result, req);
    }

    if (pathname === '/api/visitors' && req.method === 'POST') {
      const rl = checkRateLimit('visitor_create', getClientIp(req), 30, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Rate limit exceeded. Please retry shortly.' }, req);
      const body = await parseJsonBody(req);
      if (body.startupId && !isOperator && body.startupId !== companyId) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Cannot invite visitors for another startup.' }, req);
      }
      const result = await db.createVisitorDb({ ...body, startupId: isOperator ? (body.startupId || companyId) : companyId });
      return sendJson(res, result.status || 201, result, req);
    }

    if (pathname === '/api/visitors/status' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await db.updateVisitorStatusDb({
        visitorId: body.visitorId || body.id,
        status: body.status,
        userRole: rawRole,
        startupId: companyId,
        actorName: req.headers['x-user-name'] || body.actorName || ''
      });
      return sendJson(res, result.status || 200, result, req);
    }

    if (pathname === '/api/visitors/event' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const action = String(body.action || 'invited').trim().toLowerCase();
      const roleLower = String(req.headers['x-user-role'] || rawRole || '').toLowerCase();
      if ((action === 'checked_in' || action === 'checked_out') && !isOperator && roleLower !== 'reception') {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Only reception or authorized administrators can perform security check-in/out actions.' }, req);
      }
      const visitorId = String(body.visitorId || body.passNumber || `VIS-${Date.now()}`).trim();
      const targetStartupId = isOperator ? (body.startupId || companyId) : companyId;
      if (body.startupId && !isOperator && body.startupId !== companyId) {
        return sendJson(res, 403, { ok: false, error: 'Access denied: Cannot emit visitor notifications for another startup.' });
      }

      const visitorName = String(body.visitorName || 'Visitor').trim();
      const passNumber = String(body.passNumber || visitorId).trim();
      const hostName = String(body.hostName || req.headers['x-user-name'] || 'Host').trim();

      const map = {
        invited: { type: 'visitor_invited', title: `Visitor Pass Issued: ${visitorName}`, message: `${passNumber} issued for ${visitorName} (Host: ${hostName}).` },
        approved: { type: 'visitor_approved', title: `Visitor Approved: ${visitorName}`, message: `${visitorName}'s visit (${passNumber}) has been approved.` },
        rejected: { type: 'visitor_rejected', title: `Visitor Invitation Declined`, message: `Visitor invitation ${passNumber} for ${visitorName} was rejected.` },
        checked_in: { type: 'visitor_checked_in', title: `Visitor Checked In: ${visitorName}`, message: `${visitorName} (${passNumber}) has checked in at Reception. Host: ${hostName}.` },
        checked_out: { type: 'visitor_checked_out', title: `Visitor Checked Out: ${visitorName}`, message: `${visitorName} (${passNumber}) has checked out.` },
        cancelled: { type: 'visitor_cancelled', title: `Visitor Pass Cancelled`, message: `Visitor invitation ${passNumber} for ${visitorName} was cancelled.` }
      };
      const spec = map[action] || map.invited;

      const notif = await db.createNotification({
        type: spec.type,
        category: 'Visitors',
        title: spec.title,
        message: spec.message,
        startupId: targetStartupId,
        recipientEmail: body.hostEmail || callerEmail || null,
        targetRole: 'all',
        resourceId: passNumber,
        targetTab: 'contact',
        dedupeKey: `visitor:${visitorId}:${action}`,
        dedupeWindowMs: 10 * 60 * 1000
      });
      return sendJson(res, 200, { ok: true, notification: notif });
    }

    if (pathname === '/api/members' && req.method === 'GET') {
      const requestedStartup = searchParams.get('startupId') || companyId;
      if (!isOperator && requestedStartup !== companyId) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Cannot view another startup directory.' }, req);
      }
      const result = await db.listStartupMembersDb({ startupId: requestedStartup, userRole: rawRole });
      return sendJson(res, result.status || 200, result, req);
    }

    if (pathname === '/api/members/invite' && req.method === 'POST') {
      const rl = checkRateLimit('member_invite', getClientIp(req), 25, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Rate limit exceeded. Try again shortly.' }, req);
      const body = await parseJsonBody(req);
      if (body.startupId && !isOperator && body.startupId !== companyId) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Cannot invite members to another startup.' }, req);
      }
      const result = await db.inviteStartupMemberDb({
        startupId: isOperator ? (body.startupId || companyId) : companyId,
        userRole: rawRole,
        name: body.name,
        email: body.email,
        phone: body.phone,
        role: body.role,
        desk: body.desk
      });
      return sendJson(res, result.status || 201, result, req);
    }

    if (pathname === '/api/members/accept' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await db.acceptStartupMemberInviteDb({
        startupId: isOperator ? (body.startupId || companyId) : companyId,
        memberId: body.memberId,
        email: body.email || callerEmail,
        token: body.token || ''
      });
      return sendJson(res, result.status || 200, result, req);
    }

    if (pathname === '/api/members/role' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      if (body.startupId && !isOperator && body.startupId !== companyId) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Cannot update members of another startup.' }, req);
      }
      const result = await db.updateStartupMemberRoleDb({
        startupId: isOperator ? (body.startupId || companyId) : companyId,
        userRole: rawRole,
        memberId: body.memberId,
        newRole: body.newRole || body.role,
        desk: body.desk
      });
      return sendJson(res, result.status || 200, result, req);
    }

    if (pathname === '/api/members/remove' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      if (body.startupId && !isOperator && body.startupId !== companyId) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Cannot remove members of another startup.' }, req);
      }
      const result = await db.removeStartupMemberDb({
        startupId: isOperator ? (body.startupId || companyId) : companyId,
        userRole: rawRole,
        memberId: body.memberId,
        deactivateOnly: body.deactivateOnly !== false
      });
      return sendJson(res, result.status || 200, result, req);
    }

    if (pathname === '/api/members/event' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const roleLower = String(req.headers['x-user-role'] || rawRole || '').toLowerCase();
      if (!isOperator && (roleLower === 'startup_member' || roleLower === 'employee' || roleLower === 'member')) {
        return sendJson(res, 403, { ok: false, error: 'Access denied: Only founders or administrators can emit team management events.' });
      }
      const action = String(body.action || 'invited').trim().toLowerCase();
      const targetStartupId = isOperator ? (body.startupId || companyId) : companyId;
      const memberId = String(body.memberId || `MEM-${Date.now()}`).trim();
      const memberName = String(body.memberName || 'Team Member').trim();
      const newRole = String(body.newRole || 'Team Member').trim();

      const map = {
        invited: { type: 'member_invited', title: `Team Member Invited: ${memberName}`, message: `Invitation sent to ${memberName} (${newRole}) for your startup workspace.` },
        activated: { type: 'member_activated', title: `Membership Activated: ${memberName}`, message: `${memberName} joined the startup directory as ${newRole}.` },
        role_changed: { type: 'member_role_changed', title: `Access Role Updated: ${memberName}`, message: `${memberName}'s access role changed to ${newRole}.` },
        removed: { type: 'member_removed', title: `Member Removed: ${memberName}`, message: `${memberName} was removed from your startup team directory.` }
      };
      const spec = map[action] || map.invited;

      const notif = await db.createNotification({
        type: spec.type,
        category: 'Workspace',
        title: spec.title,
        message: spec.message,
        startupId: targetStartupId,
        recipientEmail: body.memberEmail || null,
        targetRole: 'all',
        resourceId: memberId,
        targetTab: 'members',
        dedupeKey: `member:${memberId}:${action}:${newRole}`,
        dedupeWindowMs: 5 * 60 * 1000
      });
      return sendJson(res, 200, { ok: true, notification: notif });
    }

    if (pathname === '/api/payments/event' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const roleLower = String(req.headers['x-user-role'] || rawRole || '').toLowerCase();
      if (!isOperator && (roleLower === 'startup_member' || roleLower === 'employee' || roleLower === 'member')) {
        return sendJson(res, 403, { ok: false, error: 'Access denied: Employees cannot trigger billing notifications.' });
      }
      const status = String(body.status || 'succeeded').trim().toLowerCase();
      const targetStartupId = isOperator ? (body.startupId || companyId) : companyId;
      const invoiceId = String(body.invoiceId || `INV-${Date.now()}`).trim();
      const amount = Number(body.amount || 0);
      const isFailure = status === 'failed' || status === 'declined';

      const notif = await db.createNotification({
        type: isFailure ? 'payment_failed' : 'payment_succeeded',
        category: 'Billing',
        title: isFailure ? `Payment Failed (${invoiceId})` : `Payment Received (${invoiceId})`,
        message: isFailure
          ? `Payment attempt of ₹${amount.toLocaleString('en-IN')} for #${invoiceId} failed. ${body.reason || 'Please retry or update payment method.'}`
          : `Payment of ₹${amount.toLocaleString('en-IN')} succeeded for invoice #${invoiceId}.`,
        startupId: targetStartupId,
        targetRole: 'founder',
        resourceId: invoiceId,
        targetTab: 'billingCredits',
        dedupeKey: `pmt:${status}:${invoiceId}:${amount}`,
        dedupeWindowMs: 5 * 60 * 1000
      });
      return sendJson(res, 200, { ok: true, notification: notif });
    }

    // Public Self-Service Startup Application & Registration
    if (pathname === '/api/startups/register' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      if (!body || !body.name || !String(body.name).trim()) {
        return sendJson(res, 400, { ok: false, error: 'Startup name is required to register.' });
      }
      const startupDoc = {
        ...body,
        id: body.id || `STP-${Date.now().toString(36).toUpperCase()}`,
        name: String(body.name).trim(),
        status: 'Applied',
        createdAt: body.createdAt || new Date().toISOString()
      };
      const ins = await db.insertTableRecord('startups', startupDoc);
      const savedDoc = (ins && ins.doc) ? ins.doc : startupDoc;
      let savedInState = false;
      try {
        const appState = await db.getAppState();
        if (appState) {
          if (!Array.isArray(appState.startups)) appState.startups = [];
          const exists = appState.startups.some(s => s.id === savedDoc.id);
          if (!exists) {
            appState.startups.unshift(savedDoc);
            await db.saveAppState(appState);
          }
          savedInState = true;
        }
      } catch (syncErr) {
        console.warn('⚠️ [Register] AppState sync warning:', syncErr.message);
      }
      if (!ins.ok && !savedInState) {
        return sendJson(res, 500, { ok: false, error: ins.error || 'Could not save startup application.' });
      }
      return sendJson(res, 201, { ok: true, startup: savedDoc, persistedToDb: Boolean(ins.ok) });
    }

    // Dedicated Direct Entity Endpoints
    // -----------------------------------------------------------
    if (pathname === '/api/startups') {
      if (req.method === 'GET') {
        const resData = await db.getTableRecords('startups', { limit: 100 });
        let records = resData.records || [];
        // Strict Scoping: Members and company admins see ONLY their own startup profile
        if (!isOperator) {
          records = records.filter(s => s.id === companyId);
        }
        return sendJson(res, 200, { ok: true, startups: records });
      }
      if (req.method === 'POST') {
        // Operator-only: Register Startup
        if (!isOperator) {
          return sendJson(res, 403, { ok: false, error: 'Access denied: Registering startups requires operator or administrator privileges.' });
        }
        const body = await parseJsonBody(req);
        const ins = await db.insertTableRecord('startups', body);
        return sendJson(res, ins.ok ? 201 : 400, ins);
      }
      if (req.method === 'PUT' || req.method === 'PATCH') {
        const body = await parseJsonBody(req);
        const targetId = body.id || body._id;
        // Non-operators can only edit their own startup profile (company_admin)
        if (!isOperator && targetId !== companyId) {
          return sendJson(res, 403, { ok: false, error: 'Access denied: You can only update your own company profile.' });
        }
        const updates = body.updates || body;
        const upd = await db.updateTableRecord('startups', targetId, updates);
        return sendJson(res, upd.ok ? 200 : 400, upd);
      }
    }

    if (pathname === '/api/workspaces' && req.method === 'GET') {
      const resData = await db.getTableRecords('workspaces', { limit: 100 });
      let records = resData.records || [];
      // Anonymize other startups' private allocation data for members
      if (!isOperator) {
        records = records.map(w => {
          if (w.allocatedStartupId && w.allocatedStartupId !== companyId) {
            return {
              ...w,
              allocatedStartupId: 'OCCUPIED',
              assignedTo: 'Occupied by another venture',
              currentOccupant: null
            };
          }
          return w;
        });
      }
      return sendJson(res, 200, { ok: true, workspaces: records });
    }

    if (pathname === '/api/invoices' && req.method === 'GET') {
      if (isEmployeeCaller) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Invoices are restricted to startup founders and billing admins.' }, req);
      }
      const resData = await db.getTableRecords('invoices', { limit: 100 });
      let records = resData.records || [];
      // Strict Scoping: Members see only their own company's invoices
      if (!isOperator) {
        records = records.filter(i => i.startupId === companyId);
      }
      return sendJson(res, 200, { ok: true, invoices: records });
    }

    if (pathname === '/api/invoices/generate-batch' && req.method === 'POST') {
      const role = req.headers['x-user-role'] || searchParams.get('role') || 'incubator_admin';
      if (role === 'startup') {
        return sendJson(res, 403, { ok: false, error: 'Access denied: Admin only' });
      }
      const body = await parseJsonBody(req);
      const billingPeriod = body.billingPeriod || 'November 2026';
      const previewOnly = Boolean(body.previewOnly);
      const result = await db.generateInvoicesBatchAtomic({ billingPeriod, previewOnly });
      return sendJson(res, result.ok ? 200 : 400, result);
    }

    // -----------------------------------------------------------
    // Single Source of Truth Credit & Allowance Endpoints
    // -----------------------------------------------------------
    if (pathname === '/api/credits/allowance' && req.method === 'GET') {
      const startupId = searchParams.get('startupId') || req.headers['x-startup-id'] || 'STP-XYZ';
      const month = searchParams.get('month') || undefined;
      const appState = await db.getAppState();
      const startups = (appState && appState.startups) ? appState.startups : [];
      const rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
      const startup = startups.find(s => s.id === startupId) || { id: startupId, name: 'Startup', includedMeetingHours: 15, subscriptionPlan: 'Startup Plan' };

      const allowance = creditService.getMonthlyAllowance(startup, rooms, month, startup.topUps || []);
      return sendJson(res, 200, { ok: true, allowance });
    }

    if (pathname === '/api/credits/ledger' && req.method === 'GET') {
      const startupId = searchParams.get('startupId') || req.headers['x-startup-id'] || 'STP-XYZ';
      const month = searchParams.get('month') || undefined;
      const appState = await db.getAppState();
      const startups = (appState && appState.startups) ? appState.startups : [];
      const rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
      const startup = startups.find(s => s.id === startupId) || { id: startupId, name: 'Startup', includedMeetingHours: 15, subscriptionPlan: 'Startup Plan' };

      const allowance = creditService.getMonthlyAllowance(startup, rooms, month, startup.topUps || []);
      return sendJson(res, 200, { ok: true, ledger: allowance.ledger, balance: allowance.remainingCredits });
    }

    if (pathname === '/api/credits/topup' && req.method === 'POST') {
      if (isEmployeeCaller) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Only founders or administrators can purchase credit top-ups.' }, req);
      }
      const rl = checkRateLimit('credit_topup', getClientIp(req), 20, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Rate limit exceeded. Please try again shortly.' }, req);
      const body = await parseJsonBody(req);
      const { startupId, credits, hours, amount, packTitle, paymentMethod, idempotencyKey, dueDays } = body;
      const explicitCompanyHdr = req.headers['x-company-id'] || req.headers['x-startup-id'];
      if (explicitCompanyHdr && startupId && !isOperator && startupId !== explicitCompanyHdr) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Cannot top up credits for another startup.' }, req);
      }

      if (!startupId || !credits || !amount) {
        return sendJson(res, 400, { ok: false, error: 'startupId, credits, and amount are required' });
      }

      // 1. Idempotency Check (Memory + MongoDB persistent across serverless containers)
      if (idempotencyKey) {
        const memCached = IDEMPOTENCY_CACHE.get(idempotencyKey);
        if (memCached) return sendJson(res, 200, { ok: true, idempotentReplay: true, ...memCached });
        const dbCached = await db.getIdempotentResult(`topup:${idempotencyKey}`);
        if (dbCached) {
          IDEMPOTENCY_CACHE.set(idempotencyKey, dbCached);
          return sendJson(res, 200, { ok: true, idempotentReplay: true, ...dbCached });
        }
      }

      const appState = await db.getAppState();
      if (!appState) {
        return sendJson(res, 500, { ok: false, error: 'Database state unavailable' });
      }

      const startups = appState.startups || [];
      const startup = startups.find(s => s.id === startupId);
      if (!startup) {
        return sendJson(res, 404, { ok: false, error: 'Startup not found' });
      }

      const now = new Date();
      const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
      const validityDays = Number(body.validityDays) || creditService.DEFAULT_TOPUP_VALIDITY_DAYS;
      const expDateObj = new Date(now.getTime() + validityDays * 24 * 60 * 60 * 1000);
      const expiresAt = expDateObj.toISOString().split('T')[0];

      // Configurable due date (default: 7 days)
      const dueDaysCount = parseInt(dueDays, 10) || 7;
      const dueDateObj = new Date(now.getTime() + dueDaysCount * 24 * 60 * 60 * 1000);
      const dueDateIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(dueDateObj);

      // 2. Generate consecutive GST Invoice as Pending
      if (!Array.isArray(appState.invoices)) appState.invoices = [];
      const nextInvNum = billingService.generateNextInvoiceNumber(appState.invoices, todayIST);
      const gstCalc = billingService.calculateGST(amount, startup.gstin || '29AAACX9920M1Z4');
      const packNameClean = packTitle || 'Growth Pack';

      const invoice = {
        id: nextInvNum,
        startupId: startup.id,
        startupName: startup.name,
        issueDate: todayIST,
        dueDate: dueDateIST,
        billingPeriod: `Credit top-up, ${packNameClean}`,
        lineItems: [
          {
            desc: `Credit top-up, ${packNameClean} (${hours || credits / 10} hrs / ${credits} credits)`,
            qty: 1,
            rate: amount,
            amount: amount,
            sac: '997212'
          }
        ],
        subtotal: amount,
        taxType: gstCalc.taxType,
        cgstAmount: gstCalc.cgstAmount,
        sgstAmount: gstCalc.sgstAmount,
        igstAmount: gstCalc.igstAmount,
        taxGst: gstCalc.totalGst,
        total: gstCalc.totalAmount,
        amountInWords: billingService.numberToWordsIndian(gstCalc.totalAmount),
        status: 'Pending', // Pending until payment is confirmed
        paymentMethod: paymentMethod || 'UPI',
        idempotencyKey: idempotencyKey || null,
        paidAt: null,
        receiptUrl: `/receipts/${nextInvNum}`
      };

      appState.invoices.unshift(invoice);

      // 3. Top-up entry is recorded as Pending (Credits granted ONLY on payment success)
      if (!Array.isArray(startup.topUps)) startup.topUps = [];
      const topUpEntry = {
        id: `TOPUP-${Date.now()}`,
        purchasedAt: now.toISOString(),
        date: todayIST,
        time: new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false }).format(now),
        credits: Number(credits),
        remainingCredits: Number(credits),
        packTitle: packNameClean,
        invoiceId: invoice.id,
        expiresAt,
        amount,
        paymentMethod: paymentMethod || 'UPI',
        status: 'Pending' // Requires payment confirmation to activate
      };
      startup.topUps.push(topUpEntry);

      // 4. Save state
      await db.saveAppState(appState);

      const allowance = creditService.getMonthlyAllowance(startup, appState.meetingRooms || [], todayIST.substring(0, 7), startup.topUps);

      const responsePayload = {
        message: `Generated top-up invoice #${invoice.id} for ${startup.name}. Complete payment to activate ${credits} credits.`,
        topUp: topUpEntry,
        invoice,
        allowance
      };

      if (idempotencyKey) {
        IDEMPOTENCY_CACHE.set(idempotencyKey, responsePayload);
        await db.saveIdempotentResult(`topup:${idempotencyKey}`, responsePayload).catch(() => {});
      }

      broadcastMeetingRoomUpdate({ action: 'topup_created', startupId, invoiceId: invoice.id });
      await db.createNotification({
        type: 'invoice_issued',
        category: 'Billing',
        title: `Top-Up Invoice ${invoice.id} Issued`,
        message: `${packNameClean} (${credits} credits • ₹${Number(invoice.total || amount).toLocaleString('en-IN')}) generated. Complete payment to activate.`,
        startupId: startup.id,
        recipientEmail: (startup.founders && startup.founders.email) || null,
        targetRole: 'founder',
        resourceId: invoice.id,
        targetTab: 'billingCredits',
        dedupeKey: `inv_issued:${invoice.id}`,
        dedupeWindowMs: 24 * 60 * 60 * 1000
      }).catch(() => {});

      const topupRecipient = (startup.founders && startup.founders.email) || null;
      if (topupRecipient && db.emailService && db.emailService.isValidEmail(topupRecipient)) {
        responsePayload.emailDelivery = await db.dispatchTransactionalEmail({
          to: topupRecipient,
          templateKey: 'invoice_issued',
          template: db.EmailTemplates.invoiceNotification({
            variant: 'invoice_issued',
            invoiceId: invoice.id,
            startupName: startup.name,
            amount: invoice.total || amount,
            status: invoice.status || 'Pending Payment',
            dueDate: invoice.dueDate,
            billingUrl: `${db.getPublicBaseUrl()}/app.html`
          }),
          idempotencyKey: `topup_inv_email:${invoice.id}`,
          startupId: startup.id,
          resourceId: invoice.id
        });
      }
      return sendJson(res, 201, { ok: true, ...responsePayload });
    }

    // Payment Confirmation Webhook/Endpoint: Grants credits upon payment success
    if (pathname === '/api/credits/topup-confirm-payment' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const { invoiceId, startupId, idempotencyKey, paymentReference } = body;

      if (!invoiceId) {
        return sendJson(res, 400, { ok: false, error: 'invoiceId is required' });
      }

      if (idempotencyKey) {
        const memCached = IDEMPOTENCY_CACHE.get(idempotencyKey);
        if (memCached) return sendJson(res, 200, { ok: true, idempotentReplay: true, ...memCached });
        const dbCached = await db.getIdempotentResult(`confirm:${idempotencyKey}`);
        if (dbCached) {
          IDEMPOTENCY_CACHE.set(idempotencyKey, dbCached);
          return sendJson(res, 200, { ok: true, idempotentReplay: true, ...dbCached });
        }
      }

      if (body.paymentStatus === 'failed' || body.paymentFailed === true) {
        await db.createNotification({
          type: 'payment_failed',
          category: 'Billing',
          title: `Payment Failed (${invoiceId})`,
          message: `Payment confirmation failed for invoice #${invoiceId}. Credits were not activated.`,
          startupId: startupId || companyId,
          targetRole: 'founder',
          resourceId: invoiceId,
          targetTab: 'billingCredits',
          dedupeKey: `pmt_fail:${invoiceId}`,
          dedupeWindowMs: 5 * 60 * 1000
        }).catch(() => {});
        return sendJson(res, 402, { ok: false, code: 'PAYMENT_FAILED', error: 'Payment confirmation failed. Credits were not activated.' });
      }

      const appState = await db.getAppState();
      const invoices = appState.invoices || [];
      const invoice = invoices.find(i => i.id === invoiceId);
      if (!invoice) {
        return sendJson(res, 404, { ok: false, error: 'Invoice not found' });
      }

      const startups = appState.startups || [];
      const targetStartupId = startupId || invoice.startupId;
      const startup = startups.find(s => s.id === targetStartupId);
      if (!startup) {
        return sendJson(res, 404, { ok: false, error: 'Startup not found' });
      }

      // Guard against duplicate financial settlement when already Paid
      if (invoice.status === 'Paid') {
        const todayISTReplay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
        const allowanceReplay = creditService.getMonthlyAllowance(startup, appState.meetingRooms || [], todayISTReplay.substring(0, 7), startup.topUps);
        return sendJson(res, 200, {
          ok: true,
          idempotentReplay: true,
          message: `Invoice #${invoice.id} is already settled.`,
          invoice,
          allowance: allowanceReplay
        });
      }

      // Mark Invoice as Paid
      const now = new Date();
      invoice.status = 'Paid';
      invoice.paidAt = now.toISOString();
      invoice.paymentReference = paymentReference || `PAY-${Date.now().toString(36).toUpperCase()}`;

      // Activate Top-Up Credits
      let activatedCredits = 0;
      if (Array.isArray(startup.topUps)) {
        const topUp = startup.topUps.find(t => t.invoiceId === invoiceId);
        if (topUp) {
          topUp.status = 'Paid';
          topUp.activatedAt = now.toISOString();
          activatedCredits = topUp.credits;
        }
      }

      await db.saveAppState(appState);

      const todayIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
      const allowance = creditService.getMonthlyAllowance(startup, appState.meetingRooms || [], todayIST.substring(0, 7), startup.topUps);

      const resultPayload = {
        message: `Payment successful! Activated ${activatedCredits} credits for ${startup.name}.`,
        invoice,
        allowance
      };

      if (idempotencyKey) {
        IDEMPOTENCY_CACHE.set(idempotencyKey, resultPayload);
        await db.saveIdempotentResult(`confirm:${idempotencyKey}`, resultPayload).catch(() => {});
      }

      broadcastMeetingRoomUpdate({ action: 'topup_paid', startupId: startup.id, invoiceId, credits: activatedCredits });
      await db.createNotification({
        type: 'payment_succeeded',
        category: 'Billing',
        title: `Payment Succeeded (${invoiceId})`,
        message: `Activated ${activatedCredits} meeting credits for ${startup.name}. Receipt Ref: ${invoice.paymentReference}.`,
        startupId: startup.id,
        recipientEmail: (startup.founders && startup.founders.email) || null,
        targetRole: 'founder',
        resourceId: invoiceId,
        targetTab: 'billingCredits',
        dedupeKey: `pmt_ok:${invoiceId}`,
        dedupeWindowMs: 24 * 60 * 60 * 1000
      }).catch(() => {});

      const receiptRecipient = (startup.founders && startup.founders.email) || null;
      if (receiptRecipient && db.emailService && db.emailService.isValidEmail(receiptRecipient)) {
        resultPayload.emailDelivery = await db.dispatchTransactionalEmail({
          to: receiptRecipient,
          templateKey: 'payment_receipt',
          template: db.EmailTemplates.invoiceNotification({
            variant: 'payment_receipt',
            invoiceId: invoice.id,
            startupName: startup.name,
            amount: invoice.total || invoice.amount || 0,
            status: 'Paid',
            dueDate: invoice.dueDate,
            paymentReference: invoice.paymentReference,
            billingUrl: `${db.getPublicBaseUrl()}/app.html`
          }),
          idempotencyKey: `pmt_receipt_email:${invoice.id}:${invoice.paymentReference}`,
          startupId: startup.id,
          resourceId: invoice.id
        });
      }
      return sendJson(res, 200, { ok: true, ...resultPayload });
    }

    if (pathname === '/api/invoices/void' && req.method === 'POST') {
      const userRole = req.headers['x-user-role'] || 'super_admin';
      const body = await parseJsonBody(req);
      const { invoiceId, reason } = body;

      const appState = await db.getAppState();
      const invoices = (appState && appState.invoices) ? appState.invoices : [];
      const invoice = invoices.find(i => i.id === invoiceId);

      if (!invoice) {
        return sendJson(res, 404, { ok: false, error: 'Invoice not found' });
      }

      const voidResult = billingService.voidInvoice(invoice, reason, userRole, 'Staff Admin');
      if (!voidResult.success) {
        return sendJson(res, 403, { ok: false, error: voidResult.message });
      }

      await db.saveAppState(appState);
      return sendJson(res, 200, { ok: true, message: `Invoice #${invoiceId} voided successfully.`, invoice });
    }

    if (pathname === '/api/billing/profile' && req.method === 'POST') {
      const userRole = req.headers['x-user-role'] || 'founder';
      const body = await parseJsonBody(req);
      const { startupId, legalName, gstin, billingAddress, state, invoiceEmails } = body;

      const isAuthorized = userRole === 'admin' || userRole === 'super_admin' || userRole === 'founder' || userRole === 'company_admin';
      if (!isAuthorized) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Only company admin or staff can update billing profile.' });
      }

      if (gstin && !billingService.validateGSTIN(gstin)) {
        return sendJson(res, 400, { ok: false, error: 'Invalid GSTIN format. Expected 15-character alphanumeric format (e.g. 29AAACX9920M1Z4).' });
      }

      const appState = await db.getAppState();
      const startups = (appState && appState.startups) ? appState.startups : [];
      const startup = startups.find(s => s.id === startupId);

      if (!startup) {
        return sendJson(res, 404, { ok: false, error: 'Startup not found' });
      }

      startup.legalName = legalName || startup.legalName;
      if (gstin) startup.gstin = gstin.trim().toUpperCase();
      if (billingAddress) startup.billingAddress = billingAddress;
      if (state) startup.state = state;
      if (invoiceEmails) startup.invoiceEmails = invoiceEmails;

      await db.saveAppState(appState);
      return sendJson(res, 200, { ok: true, message: 'Billing profile updated successfully.', startup });
    }

    if (pathname === '/api/billing/audit-logs' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, auditLogs: billingService.AUDIT_LOGS });
    }

    if ((pathname === '/api/dashboard/summary' || pathname === '/api/startup/dashboard-summary') && req.method === 'GET') {
      const role = req.headers['x-user-role'] || searchParams.get('role') || (pathname.includes('/startup') ? 'startup' : 'incubator_admin');
      const explicitCompanyHdr = req.headers['x-company-id'] || req.headers['x-startup-id'];
      const requestedStartup = searchParams.get('startupId') || explicitCompanyHdr || 'STP-XYZ';
      const startupId = (explicitCompanyHdr && !isOperator) ? explicitCompanyHdr : requestedStartup;
      const month = searchParams.get('month');

      if (role === 'startup' || role === 'startup_member' || pathname.includes('/startup')) {
        const summary = await db.getStartupDashboardSummary(startupId, month, role);
        return sendJson(res, 200, summary, req);
      }

      const summary = await db.getDashboardSummary(month);
      return sendJson(res, 200, summary, req);
    }

    if (pathname === '/api/config' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        nodeEnv: process.env.NODE_ENV || 'development',
        isProduction: Boolean(process.env.VERCEL === '1' || process.env.NODE_ENV === 'production')
      });
    }

    if (pathname === '/api/payments' && req.method === 'GET') {
      if (isEmployeeCaller) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Payment records are restricted to startup founders and billing admins.' }, req);
      }
      const resData = await db.getTableRecords('payments', { limit: 100 });
      let records = resData.records || [];
      if (!isOperator) {
        records = records.filter(p => p.startupId === companyId);
      }
      return sendJson(res, 200, { ok: true, payments: records });
    }

    if (pathname === '/api/milestones' && req.method === 'GET') {
      const resData = await db.getTableRecords('milestones', { limit: 100 });
      let records = resData.records || [];
      if (!isOperator) {
        records = records.filter(m => m.startupId === companyId);
      }
      return sendJson(res, 200, { ok: true, milestones: records });
    }

    // -----------------------------------------------------------
    // Meeting Rooms & Conflict-Proof Scheduler Endpoints
    // -----------------------------------------------------------
    if (pathname === '/api/meeting-rooms/availability' && req.method === 'GET') {
      const date = searchParams.get('date');
      const availability = await db.getMeetingRoomsAvailability(date);
      return sendJson(res, 200, availability);
    }

    if (pathname === '/api/meeting-rooms/book' && req.method === 'POST') {
      const rl = checkRateLimit('room_book', getClientIp(req), 40, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many booking requests. Please wait shortly.' }, req);
      const body = await parseJsonBody(req);
      const explicitCompanyHdr = req.headers['x-company-id'] || req.headers['x-startup-id'];
      if (explicitCompanyHdr && body.startupId && !isOperator && body.startupId !== explicitCompanyHdr) {
        return sendJson(res, 403, { ok: false, error: 'Forbidden: Cannot create meeting room bookings for another startup.' }, req);
      }
      const result = await db.reserveMeetingRoomSlotsAtomic(body);
      if (result.ok) {
        broadcastMeetingRoomUpdate({ action: 'booked', roomId: body.roomId, date: body.date, booking: result.booking });
        return sendJson(res, result.status || 201, result);
      } else {
        return sendJson(res, result.status || 409, {
          ok: false,
          code: result.code || 'SLOT_TAKEN',
          message: result.message,
          alternatives: result.alternatives || [],
          conflictWith: result.conflictWith || null
        });
      }
    }

    if (pathname === '/api/meeting-rooms/cancel' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const { roomId, bookingId } = body;
      if (!roomId || !bookingId) {
        return sendJson(res, 400, { ok: false, error: 'roomId and bookingId are required' });
      }

      const requestingStartupId = body.requestingStartupId || req.headers['x-startup-id'] || null;
      const userRole = body.userRole || req.headers['x-user-role'] || 'founder';
      const currentClock = body.currentClock || null;

      const result = await db.cancelBooking({
        roomId,
        bookingId,
        requestingStartupId,
        userRole,
        currentClock
      });

      if (result.ok) {
        broadcastMeetingRoomUpdate({
          action: 'cancelled',
          roomId,
          bookingId,
          cancellation: result.cancellation,
          quote: result.quote
        });
        return sendJson(res, 200, result);
      } else {
        return sendJson(res, result.status || 400, result);
      }
    }

    if ((pathname === '/api/meeting-rooms/update-time' || pathname === '/api/meeting-rooms/reschedule') && (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH')) {
      const body = await parseJsonBody(req);
      const { roomId, bookingId, date, startTime, endTime } = body;
      if (!roomId || !bookingId || !date || !startTime || !endTime) {
        return sendJson(res, 400, { ok: false, error: 'roomId, bookingId, date, startTime, and endTime are required' });
      }
      const requestingStartupId = body.requestingStartupId || req.headers['x-startup-id'] || null;
      const userRole = body.userRole || req.headers['x-user-role'] || null;
      const result = await db.updateMeetingRoomBookingTimeWindowAtomic({
        ...body,
        requestingStartupId,
        userRole
      });
      if (result.ok) {
        broadcastMeetingRoomUpdate({ action: 'updated', roomId: result.roomId || roomId, previousRoomId: roomId, bookingId, booking: result.booking });
        return sendJson(res, 200, result);
      } else {
        return sendJson(res, result.status || 400, result);
      }
    }

    if (pathname === '/api/meeting-rooms/book-recurring' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await db.reserveRecurringMeetingRoomAtomic(body);
      if (result.ok) {
        broadcastMeetingRoomUpdate({ action: 'booked_recurring', roomId: body.roomId, seriesId: result.seriesId, bookings: result.bookings });
        return sendJson(res, result.status || 201, result);
      }
      return sendJson(res, result.status || 409, result);
    }

    if (pathname === '/api/meeting-rooms/cancel-series' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const requestingStartupId = body.requestingStartupId || req.headers['x-startup-id'] || null;
      const userRole = body.userRole || req.headers['x-user-role'] || null;
      const result = await db.cancelRecurringSeriesAtomic({ ...body, requestingStartupId, userRole });
      if (result.ok) {
        broadcastMeetingRoomUpdate({ action: 'cancelled_series', seriesId: body.seriesId, cancelledCount: result.cancelledCount });
        return sendJson(res, 200, result);
      }
      return sendJson(res, result.status || 400, result);
    }

    if (pathname === '/api/meeting-rooms/analytics' && req.method === 'GET') {
      const range = parsedUrl.searchParams.get('range') || 'all';
      const startDate = parsedUrl.searchParams.get('startDate') || null;
      const endDate = parsedUrl.searchParams.get('endDate') || null;
      const startupId = parsedUrl.searchParams.get('startupId') || null;
      const analytics = await db.getMeetingRoomsAnalytics({ range, startDate, endDate, startupId });
      return sendJson(res, 200, analytics);
    }

    // Admin: Meeting room image upload (JSON body with base64 data; the client
    // resizes/compresses to WebP before upload). Validated + stored by db.js.
    if (pathname === '/api/meeting-rooms/images/upload' && req.method === 'POST') {
      let body;
      try {
        body = await parseJsonBody(req, 4 * 1024 * 1024); // fits Vercel's 4.5 MB request limit
      } catch (err) {
        return sendJson(res, err.statusCode || 400, { ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Image upload is too large. Maximum request size is 4 MB.' });
      }
      const userRole = req.headers['x-user-role'] || body.userRole;
      const result = await db.uploadMeetingRoomImageAtomic({ ...body, userRole });
      return sendJson(res, result.status || (result.ok ? 201 : 400), result);
    }

    // Public: Serve an uploaded meeting room image stored in MongoDB
    if (pathname === '/api/meeting-rooms/images/file' && req.method === 'GET') {
      const file = await db.getMeetingRoomImageFile(searchParams.get('id'), searchParams.get('size') === 'thumb' ? 'thumb' : 'full');
      if (!file) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        return res.end('Image not found');
      }
      res.writeHead(200, {
        'Content-Type': file.mime,
        'Content-Length': file.buffer.length,
        'Cache-Control': 'public, max-age=31536000, immutable', // ids are unique per upload
        'X-Content-Type-Options': 'nosniff'
      });
      return res.end(file.buffer);
    }

    if (pathname === '/api/meeting-rooms/admin' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const userRole = body.userRole || req.headers['x-user-role'] || 'super_admin';
      const result = await db.manageMeetingRoomAdminAtomic({ ...body, userRole });
      if (result.ok) {
        broadcastMeetingRoomUpdate({ action: 'admin_updated', adminAction: body.action, room: result.room, policies: result.policies });
        return sendJson(res, result.status || 200, result);
      }
      return sendJson(res, result.status || 403, result);
    }

    // Admin: Maintenance Blocks CRUD
    if (pathname === '/api/meeting-rooms/maintenance') {
      const userRole = req.headers['x-user-role'] || 'super_admin';
      if (req.method === 'GET') {
        const roomId = searchParams.get('roomId') || null;
        const result = await db.manageMeetingRoomMaintenanceAtomic({ action: 'list', userRole, roomId });
        return sendJson(res, result.status || 200, result);
      }
      if (req.method === 'POST') {
        const body = await parseJsonBody(req);
        const result = await db.manageMeetingRoomMaintenanceAtomic({ ...body, userRole });
        if (result.ok) {
          broadcastMeetingRoomUpdate({ action: 'maintenance_updated', block: result.block });
        }
        return sendJson(res, result.status || (result.ok ? 200 : 403), result);
      }
    }

    // Role-Scoped Reservations Ledger Endpoint (Server-side pagination, search, status tabs)
    if (pathname === '/api/meeting-rooms/reservations' && req.method === 'GET') {
      const targetStartupId = !isOperator ? companyId : (searchParams.get('startupId') || searchParams.get('requestingStartupId') || undefined);
      const result = await db.getMeetingRoomReservations({
        userRole: isOperator ? 'super_admin' : 'founder',
        requestingStartupId: companyId,
        startupId: targetStartupId,
        roomId: searchParams.get('roomId') || undefined,
        status: searchParams.get('status') || undefined,
        paymentStatus: searchParams.get('paymentStatus') || undefined,
        dateFrom: searchParams.get('dateFrom') || undefined,
        dateTo: searchParams.get('dateTo') || undefined,
        search: searchParams.get('search') || undefined,
        sortBy: searchParams.get('sortBy') || 'default',
        sortDir: searchParams.get('sortDir') || 'asc',
        page: searchParams.get('page') || 1,
        limit: searchParams.get('limit') || 25
      });
      return sendJson(res, result.status || (result.ok ? 200 : 403), result);
    }

    // Export Reservations as CSV (Operator or strictly scoped to own company)
    if (pathname === '/api/meeting-rooms/export-csv' && req.method === 'GET') {
      const requestedId = searchParams.get('startupId');
      if (!isOperator && requestedId && requestedId !== companyId) {
        return sendJson(res, 403, { ok: false, error: 'Access denied: You cannot export data of other companies.' });
      }

      const result = await db.getMeetingRoomReservations({
        userRole: isOperator ? 'super_admin' : 'founder',
        requestingStartupId: companyId,
        startupId: !isOperator ? companyId : (requestedId || undefined),
        roomId: searchParams.get('roomId') || undefined,
        status: searchParams.get('status') || undefined,
        paymentStatus: searchParams.get('paymentStatus') || undefined,
        dateFrom: searchParams.get('dateFrom') || undefined,
        dateTo: searchParams.get('dateTo') || undefined,
        search: searchParams.get('search') || undefined,
        sortBy: searchParams.get('sortBy') || 'default',
        sortDir: searchParams.get('sortDir') || 'asc',
        page: 1,
        limit: 5000
      });
      if (!result.ok) return sendJson(res, 403, result);
      const rows = result.reservations || [];
      const headers = ['Booking Ref', 'Startup', 'Room', 'Floor', 'Date', 'Start Time', 'End Time', 'Duration (hrs)', 'Attendees', 'Purpose', 'Booked By', 'Credits Deducted (hrs)', 'Fees (INR)', 'Status', 'Created At'];
      const csv = [headers.join(','), ...rows.map(r => [
        `"${r.id}"`, `"${(r.startupName || '').replace(/"/g, '""')}"`, `"${(r.roomName || '').replace(/"/g, '""')}"`,
        `"${r.floor || ''}"`, r.date, r.startTime, r.endTime, r.duration || '', r.attendees || '',
        `"${(r.purpose || r.title || '').replace(/"/g, '""')}"`, `"${(r.bookedBy || '').replace(/"/g, '""')}"`,
        r.creditHoursUsed || 0, r.cost || 0, `"${r.status || ''}"`, `"${r.createdAt || ''}"`
      ].join(','))].join('\n');
      res.writeHead(200, {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="meeting-reservations-${new Date().toISOString().split('T')[0]}.csv"`,
        'Access-Control-Allow-Origin': '*'
      });
      return res.end(csv);
    }

    if (pathname === '/api/meeting-rooms/calendar-sync') {
      if (req.method === 'GET') {
        const startupId = parsedUrl.searchParams.get('startupId') || 'STP-XYZ';
        const statusRes = await db.syncExternalCalendarEvent({ action: 'status', startupId });
        return sendJson(res, 200, statusRes);
      }
      if (req.method === 'POST') {
        const body = await parseJsonBody(req);
        const syncRes = await db.syncExternalCalendarEvent(body);
        return sendJson(res, syncRes.status || (syncRes.ok ? 200 : 400), syncRes);
      }
    }

    // -----------------------------------------------------------
    // Existing State, Leads & Inquiries
    // -----------------------------------------------------------
    if (pathname === '/api/state') {
      if (req.method === 'GET') {
        const state = await db.getAppState();
        return sendJson(res, 200, { ok: true, state: state || null });
      }
      if (req.method === 'POST') {
        const body = await parseJsonBody(req);
        const success = await db.saveAppState(body.state);
        return sendJson(res, success ? 200 : 503, { ok: success });
      }
    }

    if (pathname === '/api/leads') {
      if (req.method === 'GET') {
        if (!isOperator) {
          return sendJson(res, 403, { ok: false, error: 'Access denied: Viewing leads requires operator privileges.' });
        }
        const leads = await db.getLeads();
        return sendJson(res, 200, { ok: true, leads });
      }
      if (req.method === 'POST') {
        const body = await parseJsonBody(req);
        const success = await db.saveLead(body);
        return sendJson(res, success ? 201 : 503, { ok: success });
      }
    }

    if (pathname === '/api/leads/update' && req.method === 'POST') {
      if (!isOperator) {
        return sendJson(res, 403, { ok: false, error: 'Access denied: Modifying leads requires operator privileges.' });
      }
      const body = await parseJsonBody(req);
      const success = await db.updateLead(body.id, body.updates);
      return sendJson(res, success ? 200 : 400, { ok: success });
    }

    if (pathname === '/api/leads/delete' && req.method === 'POST') {
      if (!isOperator) {
        return sendJson(res, 403, { ok: false, error: 'Access denied: Deleting leads requires operator privileges.' });
      }
      const body = await parseJsonBody(req);
      const success = await db.deleteLead(body.id);
      return sendJson(res, success ? 200 : 400, { ok: success });
    }

    if (pathname === '/api/inquiries') {
      if (req.method === 'GET') {
        const inquiries = await db.getInquiries();
        let records = Array.isArray(inquiries) ? inquiries : [];
        if (!isOperator) {
          records = records.filter(iq => iq.startupId === companyId || iq.companyId === companyId);
        }
        return sendJson(res, 200, { ok: true, inquiries: records });
      }
      if (req.method === 'POST') {
        const body = await parseJsonBody(req);
        const success = await db.saveInquiry({ ...body, startupId: companyId });
        return sendJson(res, success ? 201 : 503, { ok: success });
      }
    }

    if (pathname === '/api/inquiries/update' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const success = await db.updateInquiry(body.id, body.updates);
      return sendJson(res, success ? 200 : 400, { ok: success });
    }

    // -----------------------------------------------------------
    // User Settings: Profile, Security, Notifications, Startup Profile
    // -----------------------------------------------------------
    if (pathname === '/api/settings/profile') {
      if (req.method === 'GET') {
        const result = await db.getUserSettingsProfile({
          userId: callerUserId,
          email: callerEmail,
          startupId: companyId,
          userRole: rawRole,
          sessionId: callerSessionId
        });
        return sendJson(res, result.status || 200, result);
      }
      if (req.method === 'PUT' || req.method === 'POST') {
        const body = await parseJsonBody(req, 1.5 * 1024 * 1024);
        const result = await db.updateUserSettingsProfile({
          userId: callerUserId,
          email: callerEmail,
          startupId: companyId,
          userRole: rawRole,
          sessionId: callerSessionId,
          fullName: body.fullName,
          phone: body.phone,
          contactEmail: body.contactEmail,
          bio: body.bio,
          avatarDataUrl: body.avatarDataUrl
        });
        return sendJson(res, result.status || (result.ok ? 200 : 400), result);
      }
    }

    if ((pathname === '/api/settings/password' || pathname === '/api/auth/change-password') && req.method === 'POST') {
      const rl = checkRateLimit('pwd_change', getClientIp(req), 12, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many password change attempts. Please wait shortly.' });
      const body = await parseJsonBody(req);
      const result = await db.changeUserPassword({
        userId: callerUserId,
        email: callerEmail,
        startupId: companyId,
        userRole: rawRole,
        sessionId: callerSessionId,
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
        confirmPassword: body.confirmPassword
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/settings/sessions/revoke' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await db.revokeUserSessions({
        userId: callerUserId,
        email: callerEmail,
        startupId: companyId,
        userRole: rawRole,
        sessionId: callerSessionId,
        targetSessionId: body.sessionId || null,
        allOther: Boolean(body.allOther)
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/settings/recovery' && req.method === 'POST') {
      const body = await parseJsonBody(req);
      const result = await db.updateAccountRecovery({
        userId: callerUserId,
        email: callerEmail,
        startupId: companyId,
        userRole: rawRole,
        recoveryContact: body.recoveryContact
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/settings/notifications' && (req.method === 'PUT' || req.method === 'POST')) {
      const body = await parseJsonBody(req);
      const result = await db.updateNotificationPreferences({
        userId: callerUserId,
        email: callerEmail,
        startupId: companyId,
        userRole: rawRole,
        preferences: body.preferences || body
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    if (pathname === '/api/settings/startup' && (req.method === 'PUT' || req.method === 'POST')) {
      const body = await parseJsonBody(req);
      const result = await db.updateStartupProfileByAuthorizedRole({
        startupId: body.startupId || companyId,
        callerStartupId: companyId,
        userRole: rawRole,
        userId: callerUserId,
        email: callerEmail,
        updates: body.updates || body
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    // -----------------------------------------------------------
    // Help & Support Tickets Endpoints (MongoDB-backed + Isolated)
    // -----------------------------------------------------------
    if (pathname === '/api/support/tickets') {
      if (req.method === 'GET') {
        const requestedStartup = searchParams.get('startupId') || null;
        const result = await db.listSupportTickets({
          userRole: rawRole,
          startupId: companyId,
          requestedStartupId: requestedStartup
        });
        return sendJson(res, result.status || (result.ok ? 200 : 403), result);
      }
      if (req.method === 'POST') {
        const body = await parseJsonBody(req, 2 * 1024 * 1024);
        const result = await db.createSupportTicket({
          userRole: rawRole,
          startupId: companyId,
          submittedBy: req.headers['x-user-name'] || body.submittedBy || 'Member',
          submittedEmail: callerEmail || body.submittedEmail || '',
          category: body.category,
          subject: body.subject,
          description: body.description,
          screenshot: body.screenshot || null
        });
        return sendJson(res, result.status || (result.ok ? 201 : 400), result);
      }
    }

    if (pathname === '/api/support/tickets/status' && (req.method === 'POST' || req.method === 'PATCH' || req.method === 'PUT')) {
      const body = await parseJsonBody(req);
      const result = await db.updateSupportTicketStatus({
        ticketId: body.ticketId || body.id,
        status: body.status,
        note: body.note,
        userRole: rawRole,
        startupId: companyId,
        actorName: req.headers['x-user-name'] || body.actorName || ''
      });
      return sendJson(res, result.status || (result.ok ? 200 : 400), result);
    }

    // -----------------------------------------------------------
    // Admin SMTP Configuration & Safe Test Dispatch Endpoints
    // Strictly requires server-verified administrator authorization
    // -----------------------------------------------------------
    async function requireVerifiedAdminForEmailEndpoint() {
      return db.verifyAdminRequestAuth({
        sessionToken: callerSessionToken,
        adminSecretHeader: req.headers['x-admin-auth-secret'] || ''
      });
    }

    if (pathname === '/api/admin/email-config' && req.method === 'GET') {
      const adminAuth = await requireVerifiedAdminForEmailEndpoint();
      if (!adminAuth.ok) {
        return sendJson(res, adminAuth.status || 401, { ok: false, error: adminAuth.error }, req);
      }
      const summary = await db.emailService.getAdminEmailConfigSummary();
      return sendJson(res, 200, summary, req);
    }

    if (pathname === '/api/admin/email-verify' && req.method === 'POST') {
      const adminAuth = await requireVerifiedAdminForEmailEndpoint();
      if (!adminAuth.ok) {
        return sendJson(res, adminAuth.status || 401, { ok: false, error: adminAuth.error }, req);
      }
      const rl = checkRateLimit('admin_email_verify', getClientIp(req), 12, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Rate limit exceeded. Please wait before re-testing SMTP.' }, req);
      const verification = await db.emailService.verifySmtpConnection();
      const summary = await db.emailService.getAdminEmailConfigSummary();
      return sendJson(res, verification.ok ? 200 : 502, { ...verification, summary }, req);
    }

    if (pathname === '/api/admin/email-test' && req.method === 'POST') {
      const adminAuth = await requireVerifiedAdminForEmailEndpoint();
      if (!adminAuth.ok) {
        return sendJson(res, adminAuth.status || 401, { ok: false, error: adminAuth.error }, req);
      }
      const rl = checkRateLimit('admin_email_test', getClientIp(req), 10, 5 * 60 * 1000);
      if (!rl.allowed) return sendJson(res, 429, { ok: false, error: 'Too many test emails sent. Please wait 5 minutes.' }, req);
      const body = await parseJsonBody(req);
      const cfg = db.emailService.getSmtpConfig();
      const configuredTestTo = process.env.SMTP_TEST_TO ? String(process.env.SMTP_TEST_TO).trim().toLowerCase() : '';
      const requestedTo = String(body.to || body.email || '').trim().toLowerCase();
      if (!configuredTestTo || !db.emailService.isValidEmail(configuredTestTo)) {
        return sendJson(res, 400, { ok: false, error: 'SMTP_TEST_TO environment variable must be configured with a valid test recipient email.' }, req);
      }
      if (requestedTo && requestedTo !== configuredTestTo) {
        return sendJson(res, 403, { ok: false, error: 'Test email destination is restricted strictly to the configured SMTP_TEST_TO address.' }, req);
      }
      const targetEmail = configuredTestTo;
      const actorName = String(adminAuth.actorName || req.headers['x-user-name'] || body.actorName || 'NEXUS Administrator').slice(0, 100);
      const testTemplate = db.EmailTemplates.smtpTestEmail({
        actorName,
        verifiedSender: cfg.fromEmail || '(unconfigured)',
        testedAt: new Date().toISOString()
      });
      const delivery = await db.dispatchTransactionalEmail({
        to: targetEmail,
        templateKey: 'smtp_test',
        template: testTemplate,
        forceRetry: true,
        resourceId: 'smtp_admin_test',
        meta: { actorName, requestedByRole: adminAuth.role, authMethod: adminAuth.authMethod }
      });
      const summary = await db.emailService.getAdminEmailConfigSummary();
      return sendJson(res, delivery.confirmed ? 200 : (cfg.configured ? 502 : 400), {
        ok: Boolean(delivery.confirmed),
        delivery,
        summary,
        message: delivery.confirmed
          ? `Test email accepted by SMTP provider for ${targetEmail}.`
          : (delivery.error || 'SMTP test dispatch failed.')
      }, req);
    }

    if (pathname === '/api/admin/email-retry' && req.method === 'POST') {
      const adminAuth = await requireVerifiedAdminForEmailEndpoint();
      if (!adminAuth.ok) {
        return sendJson(res, adminAuth.status || 401, { ok: false, error: adminAuth.error }, req);
      }
      const body = await parseJsonBody(req);
      if (!body.id) {
        return sendJson(res, 400, { ok: false, error: 'Email log id is required.' }, req);
      }
      const retryResult = await db.emailService.retryEmailDelivery(body.id);
      const summary = await db.emailService.getAdminEmailConfigSummary();
      return sendJson(res, retryResult.ok ? 200 : (retryResult.status || 400), { ...retryResult, summary }, req);
    }

    return sendJson(res, 404, { ok: false, error: 'Endpoint not found', path: pathname }, req);
  } catch (err) {
    console.error('API Error:', err);
    const statusCode = (err && err.statusCode) || 500;
    const safeMsg = statusCode === 413 ? 'Request payload too large.' : (process.env.NODE_ENV === 'production' || process.env.VERCEL ? 'Unable to process request safely.' : err.message);
    return sendJson(res, statusCode, { ok: false, error: safeMsg }, req);
  }
}

async function handler(req, res) {
  console.log(`[REQ] ${req.method} ${req.url}`);
  const matchedHeader = req.headers['x-matched-path'] || req.headers['x-invoke-path'];
  const parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (parsedUrl.searchParams.has('__route')) {
    parsedUrl.pathname = '/api/' + parsedUrl.searchParams.get('__route');
  } else if (matchedHeader) {
    try {
      const orig = new URL(matchedHeader, `http://${req.headers.host || 'localhost'}`);
      parsedUrl.pathname = orig.pathname;
    } catch (e) {
      parsedUrl.pathname = matchedHeader;
    }
  }

  let reqUrl = parsedUrl.pathname;

  if (
    reqUrl.startsWith('/api/') || reqUrl === '/api' ||
    reqUrl.startsWith('/company/') ||
    reqUrl === '/bookings' || reqUrl.startsWith('/bookings/') ||
    reqUrl.startsWith('/workspaces/') ||
    reqUrl === '/analytics' || reqUrl.startsWith('/analytics/')
  ) {
    return handleApi(req, res, parsedUrl);
  }

  const STATIC_HTML_FILES = {
    '/': [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')],
    '/index': [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')],
    '/index.html': [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')],
    '/landing': [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')],
    '/public': [path.join(__dirname, 'index.html'), path.join(__dirname, 'public', 'index.html')],
    '/admin': [path.join(__dirname, 'admin.html'), path.join(__dirname, 'public', 'admin.html')],
    '/admin.html': [path.join(__dirname, 'admin.html'), path.join(__dirname, 'public', 'admin.html')],
    '/user': [path.join(__dirname, 'user.html'), path.join(__dirname, 'public', 'user.html')],
    '/user.html': [path.join(__dirname, 'user.html'), path.join(__dirname, 'public', 'user.html')],
    '/login': [path.join(__dirname, 'login.html'), path.join(__dirname, 'public', 'login.html')],
    '/login.html': [path.join(__dirname, 'login.html'), path.join(__dirname, 'public', 'login.html')],
    '/startup/apply': [path.join(__dirname, 'startup-apply.html'), path.join(__dirname, 'public', 'startup-apply.html')],
    '/startup/status': [path.join(__dirname, 'startup-apply.html'), path.join(__dirname, 'public', 'startup-apply.html')],
    '/startup-apply.html': [path.join(__dirname, 'startup-apply.html'), path.join(__dirname, 'public', 'startup-apply.html')],
    '/startup/setup': [path.join(__dirname, 'startup-setup.html'), path.join(__dirname, 'public', 'startup-setup.html')],
    '/startup-setup.html': [path.join(__dirname, 'startup-setup.html'), path.join(__dirname, 'public', 'startup-setup.html')],
    '/app': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/app.html': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/dashboard': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/my-bookings': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/workspaces': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/visitors': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/members': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/billing': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/billing-credits': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/settings': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/help': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/support': [path.join(__dirname, 'app.html'), path.join(__dirname, 'public', 'app.html')],
    '/meeting-rooms': [path.join(__dirname, 'meeting-rooms.html'), path.join(__dirname, 'public', 'meeting-rooms.html')],
    '/meeting-rooms.html': [path.join(__dirname, 'meeting-rooms.html'), path.join(__dirname, 'public', 'meeting-rooms.html')]
  };

  const normalizedRoute = reqUrl.length > 1 && reqUrl.endsWith('/') ? reqUrl.slice(0, -1) : reqUrl;
  let filePath = null;
  if (STATIC_HTML_FILES[normalizedRoute]) {
    filePath = STATIC_HTML_FILES[normalizedRoute].find(p => fs.existsSync(p)) || STATIC_HTML_FILES[normalizedRoute][0];
  } else if (normalizedRoute.startsWith('/admin/')) {
    filePath = STATIC_HTML_FILES['/admin'].find(p => fs.existsSync(p)) || STATIC_HTML_FILES['/admin'][0];
  } else if (normalizedRoute.startsWith('/user/')) {
    filePath = STATIC_HTML_FILES['/user'].find(p => fs.existsSync(p)) || STATIC_HTML_FILES['/user'][0];
  } else if (normalizedRoute.startsWith('/login/')) {
    filePath = STATIC_HTML_FILES['/login'].find(p => fs.existsSync(p)) || STATIC_HTML_FILES['/login'][0];
  } else if (normalizedRoute.startsWith('/startup/apply/')) {
    filePath = STATIC_HTML_FILES['/startup/apply'].find(p => fs.existsSync(p)) || STATIC_HTML_FILES['/startup/apply'][0];
  } else if (normalizedRoute.startsWith('/startup/setup/')) {
    filePath = STATIC_HTML_FILES['/startup/setup'].find(p => fs.existsSync(p)) || STATIC_HTML_FILES['/startup/setup'][0];
  } else {
    const cleanRel = normalizedRoute.replace(/^\/+/, '');
    const candidates = [
      path.join(__dirname, cleanRel),
      path.join(__dirname, 'public', cleanRel),
      path.join(__dirname, cleanRel + '.html'),
      path.join(__dirname, 'public', cleanRel + '.html')
    ];
    filePath = candidates.find(p => fs.existsSync(p) && fs.statSync(p).isFile()) || path.join(__dirname, reqUrl);
  }
  const ext = path.extname(filePath).toLowerCase();

  const contentType = MIME_TYPES[ext] || 'application/octet-stream';

  fs.readFile(filePath, (err, content) => {
    if (err) {
      if (err.code === 'ENOENT') {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<h1>404 Not Found</h1>', 'utf-8');
      } else {
        res.writeHead(500);
        res.end(`Server Error: ${err.code}`);
      }
    } else {
      // Images are cacheable (room photos rarely change); code/HTML stays no-cache for live reload.
      const cacheHeaders = IMAGE_EXTENSIONS.has(ext)
        ? { 'Cache-Control': 'public, max-age=86400' }
        : {
          'Cache-Control': 'no-cache, no-store, must-revalidate, max-age=0',
          'Pragma': 'no-cache',
          'Expires': '0'
        };
      res.writeHead(200, {
        'Content-Type': contentType,
        ...cacheHeaders
      });
      res.end(content);
    }
  });
}

let currentServer = null;

if (require.main === module && !process.env.VERCEL) {
  function startServer(portToTry) {
    const s = http.createServer(handler);
    s.on('error', (err) => {
      if (err.code === 'EADDRINUSE') {
        startServer(portToTry + 1);
      } else {
        console.error('Server error:', err);
      }
    });
    s.listen(portToTry, '0.0.0.0', () => {
      currentServer = s;
      console.log(`\n⚡ NEXUS Hub Operating System Server Started!`);
      console.log(`👉 Access URL: http://localhost:${portToTry}/ or http://127.0.0.1:${portToTry}/\n`);
    });
  }
  startServer(PORT);
}

module.exports = handler;
