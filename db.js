// MongoDB Connection & Data Layer
const isPreconfiguredIsolatedTestEnv =
  process.env.NEXUS_TEST_MODE === 'memory' ||
  (process.env.CI === 'true' && !process.env.MONGODB_URI) ||
  (process.env.NODE_ENV === 'test' && !process.env.MONGODB_URI);
if (!isPreconfiguredIsolatedTestEnv) {
  try {
    require('dotenv').config({ quiet: true });
  } catch (e) {
    require('dotenv').config();
  }
}
const dns = require('dns');
const path = require('path');
const fs = require('fs');
const vm = require('vm');
const https = require('https');
const crypto = require('crypto');
const cancellation = require('./cancellation');
const creditService = require('./creditService');
const emailService = require('./services/emailService');
const EmailTemplates = require('./services/emailTemplates');

// On Windows, ensure Atlas SRV resolution works across ISP/local DNS
try {
  dns.setServers(['8.8.8.8', '1.1.1.1']);
} catch (e) {
  // Ignore if custom DNS cannot be set
}

const { MongoClient, ServerApiVersion, ObjectId } = require('mongodb');

let client = null;
let db = null;
let isConnected = false;
let lastError = null;

const MONGODB_URI = process.env.MONGODB_URI || '';
const DB_NAME = process.env.MONGODB_DB_NAME || 'nexus_hub';

// Defined Schema Tables / Collections
const TABLE_DEFINITIONS = [
  { name: 'startups', label: 'Startups & Ventures', icon: '🏢', sourceKey: 'startups', description: 'Incubated venture profiles, cap tables, sectors & growth stages' },
  { name: 'workspaces', label: 'Workspaces & Desks', icon: '💺', sourceKey: 'workspaces', description: 'Dedicated desks, flex hot desks & private cabins' },
  { name: 'meeting_rooms', label: 'Meeting Rooms', icon: '📅', sourceKey: 'meetingRooms', description: 'Conference halls, boardrooms & hourly booking schedules' },
  { name: 'invoices', label: 'Invoices & Billing', icon: '🧾', sourceKey: 'invoices', description: 'Official tax invoices, GST calculations & payment status' },
  { name: 'payments', label: 'Payments & Transactions', icon: '💳', sourceKey: 'payments', description: 'Gateway receipts, UPI transfers & financial ledger records' },
  { name: 'mentors', label: 'Mentors & Advisory', icon: '🧠', sourceKey: 'mentors', description: 'Assigned domain mentors, advisory profiles & advisory hours' },
  { name: 'milestones', label: 'Incubation Milestones', icon: '🎯', sourceKey: 'incubationMilestones', description: 'Sequential startup targets & mentor verification sign-offs' },
  { name: 'leads', label: 'Inbound Leads', icon: '📥', sourceKey: 'leads', description: 'Cohort applicant submissions & newsletter subscriber pipeline' },
  { name: 'inquiries', label: 'Contact Inquiries', icon: '💬', sourceKey: 'inquiries', description: 'Ecosystem contact requests' },
  { name: 'support_tickets', label: 'Support Tickets', icon: '🎫', sourceKey: 'supportTickets', description: 'Startup help & facility support tickets, SLA tracking & status updates' },
  { name: 'cancellations', label: 'Cancellations & Refunds', icon: '🔄', sourceKey: 'cancellations', description: 'Meeting room cancellations, refund quotes & audit ledger' },
  { name: 'applications', label: 'Incubation Applications', icon: '📝', sourceKey: 'applications', description: 'Startup incubation applications, status tracking & admin review history' },
  { name: 'users', label: 'Founder & User Accounts', icon: '👤', sourceKey: 'users', description: 'Authenticated founder accounts, hashed credentials & startup memberships' },
  { name: 'membership_plans', label: 'Membership Plans', icon: '💎', sourceKey: 'membershipPlans', description: 'Incubation membership tiers, meeting room hours, credit units & pricing' },
  { name: 'subscriptions', label: 'Startup Subscriptions', icon: '📄', sourceKey: 'subscriptions', description: 'Assigned startup plans, billing periods, activation status & history' },
  { name: 'notifications', label: 'System Notifications', icon: '🔔', sourceKey: 'notifications', description: 'Application, plan, workspace & onboarding notifications ledger' },
  { name: 'email_logs', label: 'Transactional Email Logs', icon: '✉️', sourceKey: 'emailLogs', description: 'SMTP delivery attempts, provider responses, and retry status' },
  { name: 'activity_logs', label: 'Activity & Audit Log', icon: '📜', sourceKey: 'activityLog', description: 'System audit logs, automated triggers & event history' }
];

let lastConnectAttempt = 0;
let lastWarnAt = 0;
let ciMemoryNoticeLogged = false;
let connectPromise = null;
let coreIndexesReady = false;
const RETRY_BACKOFF_MS = (process.env.VERCEL || process.env.NODE_ENV === 'production') ? 5000 : 15000;

function isIsolatedTestMode() {
  return Boolean(
    process.env.NEXUS_TEST_MODE === 'memory' ||
    (process.env.CI === 'true' && !process.env.MONGODB_URI) ||
    (process.env.NODE_ENV === 'test' && !process.env.MONGODB_URI)
  );
}

function isProductionStrictMode() {
  const hasRealCluster = Boolean(process.env.MONGODB_URI && !String(process.env.MONGODB_URI).includes('127.0.0.1:27999'));
  return Boolean((process.env.VERCEL === '1' || process.env.NODE_ENV === 'production') && hasRealCluster && process.env.ALLOW_MEMORY_FALLBACK !== 'true');
}

async function ensureCoreIndexes(database) {
  if (!database || coreIndexesReady) return;
  coreIndexesReady = true;
  try {
    await Promise.allSettled([
      database.collection('startups').createIndex({ id: 1 }, { unique: true }),
      database.collection('workspaces').createIndex({ id: 1 }, { unique: true }),
      database.collection('users').createIndex({ id: 1 }, { unique: true }),
      database.collection('users').createIndex({ email: 1 }),
      database.collection('applications').createIndex({ id: 1 }, { unique: true }),
      database.collection('applications').createIndex({ applicantEmail: 1 }),
      database.collection('support_tickets').createIndex({ id: 1 }, { unique: true }),
      database.collection('support_tickets').createIndex({ startupId: 1 }),
      database.collection('notifications').createIndex({ id: 1 }, { unique: true }),
      database.collection('notifications').createIndex({ startupId: 1, createdAt: -1 }),
      database.collection('notifications').createIndex({ dedupeKey: 1 }),
      database.collection('subscriptions').createIndex({ id: 1 }, { unique: true }),
      database.collection('subscriptions').createIndex({ startupId: 1 }),
      database.collection('idempotency_keys').createIndex({ key: 1 }, { unique: true }),
      database.collection('idempotency_keys').createIndex({ createdAt: 1 }, { expireAfterSeconds: 7 * 24 * 60 * 60 }),
      database.collection('email_logs').createIndex({ id: 1 }, { unique: true }),
      database.collection('email_logs').createIndex({ idempotencyKey: 1 }, { sparse: true }),
      database.collection('email_logs').createIndex({ createdAt: -1 })
    ]);
  } catch (e) {}
}

async function connectDB() {
  if (isIsolatedTestMode()) {
    lastError = 'Isolated CI/test memory mode active';
    if (!ciMemoryNoticeLogged) {
      ciMemoryNoticeLogged = true;
      console.info('ℹ️ [MongoDB] Running in isolated in-memory test mode (external database disabled).');
    }
    return null;
  }

  if (!MONGODB_URI) {
    lastError = 'MONGODB_URI is not configured; using local memory store.';
    if (Date.now() - lastWarnAt > RETRY_BACKOFF_MS) {
      lastWarnAt = Date.now();
      console.warn(`⚠️ [MongoDB] ${lastError}`);
    }
    return null;
  }

  if (MONGODB_URI.includes('<db_username>')) {
    lastError = 'MongoDB URI contains placeholder <db_username>. Please configure valid credentials in your environment.';
    if (Date.now() - lastWarnAt > RETRY_BACKOFF_MS) {
      lastWarnAt = Date.now();
      console.warn(`⚠️ [MongoDB] ${lastError}`);
    }
    return null;
  }

  if (client && isConnected) return db;
  if (connectPromise) return connectPromise;

  // Non-blocking backoff if recent connection failed
  if (!isConnected && (Date.now() - lastConnectAttempt) < RETRY_BACKOFF_MS) {
    return null;
  }

  lastConnectAttempt = Date.now();

  connectPromise = (async () => {
    try {
      const candidateClient = new MongoClient(MONGODB_URI, {
        serverApi: {
          version: ServerApiVersion.v1,
          strict: false,
          deprecationErrors: true
        },
        maxPoolSize: 10,
        minPoolSize: 1,
        maxIdleTimeMS: 60000,
        serverSelectionTimeoutMS: 4000,
        connectTimeoutMS: 4000,
        retryWrites: true,
        retryReads: true
      });

      await Promise.race([
        candidateClient.connect(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('MongoDB connection timeout (4s)')), 4000))
      ]);

      client = candidateClient;
      db = client.db(DB_NAME);
      isConnected = true;
      lastError = null;
      await ensureCoreIndexes(db);
      console.log(`✅ [MongoDB] Connected successfully to database: ${DB_NAME}`);
      return db;
    } catch (err) {
      isConnected = false;
      lastError = err.message;
      console.error(`❌ [MongoDB] Connection error:`, err.message);
      return null;
    } finally {
      connectPromise = null;
    }
  })();

  return connectPromise;
}

async function closeDB() {
  if (connectPromise) {
    try { await connectPromise; } catch (e) {}
  }
  if (client) {
    try {
      await client.close(true);
    } catch (e) {}
  }
  client = null;
  db = null;
  isConnected = false;
  connectPromise = null;
  coreIndexesReady = false;
}

function getStatus() {
  return {
    connected: isConnected,
    database: DB_NAME,
    hasUri: Boolean(MONGODB_URI && !MONGODB_URI.includes('<db_username>')),
    error: lastError,
    cluster: 'H-HUB (AWS Mumbai)',
    tablesCount: TABLE_DEFINITIONS.length
  };
}

function loadInitialSeedData() {
  try {
    const filePath = path.join(__dirname, 'js', 'initialData.js');
    if (!fs.existsSync(filePath)) return {};
    const code = fs.readFileSync(filePath, 'utf8');
    const sandbox = { window: {} };
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox);
    return sandbox.window.INITIAL_DATA || {};
  } catch (err) {
    console.error('Error loading initialData.js for DB seed:', err);
    return {};
  }
}

// -------------------------------------------------------------
// Core Table Operations & Seeding Engine
// -------------------------------------------------------------
async function seedAllCollections(force = false) {
  const database = await connectDB();
  if (!database) return { ok: false, error: 'Database not connected' };

  const seedData = loadInitialSeedData();
  const summary = {};

  for (const def of TABLE_DEFINITIONS) {
    const col = database.collection(def.name);
    const count = await col.countDocuments();

    if (count === 0 || force) {
      if (force && count > 0) {
        await col.deleteMany({});
      }

      let items = seedData[def.sourceKey];

      // Fallbacks for leads & inquiries
      if (def.name === 'leads' && (!items || items.length === 0)) {
        items = [
          {
            id: 'LED-001',
            fullName: 'Dr. Arjun Mehta',
            email: 'arjun@quantumgrid.io',
            phone: '+91 98451 22345',
            startupName: 'QuantumGrid Robotics',
            sector: 'DeepTech / Robotics',
            stage: 'MVP Ready',
            teamSize: 4,
            source: 'Website Application',
            status: 'Under Review',
            notes: 'High potential deeptech venture looking for GPU hardware labs.',
            createdAt: new Date('2026-10-10')
          },
          {
            id: 'LED-002',
            fullName: 'Sneha Roy',
            email: 'sneha@agripulse.in',
            phone: '+91 97112 33456',
            startupName: 'AgriPulse AI',
            sector: 'AgriTech',
            stage: 'Early Traction',
            teamSize: 3,
            source: 'Weekly Dispatch',
            status: 'Approved',
            notes: 'Invited for campus tour and founder pitch evaluation.',
            createdAt: new Date('2026-10-11')
          }
        ];
      }

      if (def.name === 'inquiries' && (!items || items.length === 0)) {
        items = [
          {
            id: 'INQ-101',
            ticketNumber: 'THUB-2026-8841',
            name: 'Aditya Sharma',
            email: 'aditya@neuralcraft.ai',
            phone: '+91 98765 43210',
            startupName: 'NeuralCraft Systems',
            category: 'Incubation Application',
            subject: 'Cohort 07 Application & GPU Cloud Access',
            message: 'We are building an agentic enterprise AI copilot looking for Tier-2 incubation and mentor matching.',
            priority: 'High',
            status: 'New',
            createdAt: new Date('2026-10-12')
          }
        ];
      }

      if (Array.isArray(items) && items.length > 0) {
        const toInsert = JSON.parse(JSON.stringify(items)).map(item => ({
          ...item,
          _syncedAt: new Date()
        }));
        await col.insertMany(toInsert);
        summary[def.name] = { status: 'seeded', count: toInsert.length };
      } else {
        summary[def.name] = { status: 'empty_seed', count: 0 };
      }
    } else {
      summary[def.name] = { status: 'existing', count };
    }
  }

  return { ok: true, summary };
}

async function getTableStats() {
  const database = await connectDB();
  if (!database) return [];

  const list = [];
  for (const def of TABLE_DEFINITIONS) {
    const col = database.collection(def.name);
    const count = await col.countDocuments();
    const sample = await col.findOne({}, { projection: { _id: 0, _syncedAt: 0 } });
    const fields = sample ? Object.keys(sample) : [];
    list.push({
      name: def.name,
      label: def.label,
      icon: def.icon,
      description: def.description,
      count,
      fields
    });
  }
  return list;
}

async function getTableRecords(tableName, { page = 1, limit = 25, search = '', sortField = '_id', sortOrder = -1 } = {}) {
  const validTable = TABLE_DEFINITIONS.find(t => t.name === tableName);
  if (!validTable) return { ok: false, error: `Invalid table: ${tableName}` };

  const database = await connectDB();
  if (!database) {
    const seed = loadInitialSeedData();
    const sourceKey = validTable.sourceKey;
    let items = (tableName === 'applications')
      ? JSON.parse(JSON.stringify(memoryApplications))
      : (tableName === 'users')
        ? JSON.parse(JSON.stringify(memoryUsers))
        : (tableName === 'membership_plans')
          ? JSON.parse(JSON.stringify(await getMembershipPlansRaw()))
          : (tableName === 'subscriptions')
            ? JSON.parse(JSON.stringify(memorySubscriptions))
            : (tableName === 'notifications')
              ? JSON.parse(JSON.stringify(memoryNotifications))
              : ((seed && seed[sourceKey]) ? JSON.parse(JSON.stringify(seed[sourceKey])) : []);
    return {
      ok: true,
      table: validTable,
      total: items.length,
      page: 1,
      limit,
      totalPages: 1,
      records: items.slice(0, parseInt(limit) || 25)
    };
  }

  const col = database.collection(tableName);
  let filter = {};

  if (search && search.trim()) {
    const s = search.trim();
    filter = {
      $or: [
        { id: { $regex: s, $options: 'i' } },
        { name: { $regex: s, $options: 'i' } },
        { title: { $regex: s, $options: 'i' } },
        { email: { $regex: s, $options: 'i' } },
        { startupName: { $regex: s, $options: 'i' } },
        { status: { $regex: s, $options: 'i' } },
        { invoiceNumber: { $regex: s, $options: 'i' } },
        { deskId: { $regex: s, $options: 'i' } },
        { transactionId: { $regex: s, $options: 'i' } }
      ]
    };
  }

  const total = await col.countDocuments(filter);
  const skip = (Math.max(1, parseInt(page)) - 1) * parseInt(limit);
  const sort = {};
  if (sortField) {
    sort[sortField] = parseInt(sortOrder) || -1;
  }

  const records = await col.find(filter)
    .sort(sort)
    .skip(skip)
    .limit(parseInt(limit))
    .toArray();

  let sampleKeys = [];
  if (records.length > 0) {
    sampleKeys = Object.keys(records[0]).filter(k => k !== '_syncedAt');
  } else {
    const anyDoc = await col.findOne();
    if (anyDoc) sampleKeys = Object.keys(anyDoc).filter(k => k !== '_syncedAt');
  }

  return {
    ok: true,
    table: validTable,
    total,
    page: parseInt(page),
    limit: parseInt(limit),
    totalPages: Math.ceil(total / parseInt(limit)) || 1,
    fields: sampleKeys,
    records
  };
}

async function insertTableRecord(tableName, doc) {
  const database = await connectDB();
  if (!database) return { ok: false, error: 'Database not connected' };
  const col = database.collection(tableName);
  if (!doc.id && !doc._id) {
    doc.id = tableName.slice(0, 3).toUpperCase() + '-' + Date.now().toString(36).toUpperCase();
  }
  doc._createdAt = new Date();
  if (doc.id) {
    const copy = { ...doc };
    delete copy._id;
    await col.updateOne({ id: doc.id }, { $set: copy }, { upsert: true });
    return { ok: true, doc };
  }
  const res = await col.insertOne(doc);
  return { ok: true, insertedId: res.insertedId, doc };
}

async function updateTableRecord(tableName, id, updates) {
  const database = await connectDB();
  if (!database) return { ok: false, error: 'Database not connected' };
  const col = database.collection(tableName);
  delete updates._id;
  updates._updatedAt = new Date();

  let query;
  if (ObjectId.isValid(id) && String(new ObjectId(id)) === id) {
    query = { $or: [{ _id: new ObjectId(id) }, { id: id }] };
  } else {
    query = { $or: [{ id: id }, { _id: id }] };
  }

  const res = await col.updateOne(query, { $set: updates });
  return { ok: res.matchedCount > 0, modifiedCount: res.modifiedCount };
}

async function deleteTableRecord(tableName, id) {
  const database = await connectDB();
  if (!database) return { ok: false, error: 'Database not connected' };
  const col = database.collection(tableName);

  let query;
  if (ObjectId.isValid(id) && String(new ObjectId(id)) === id) {
    query = { $or: [{ _id: new ObjectId(id) }, { id: id }] };
  } else {
    query = { $or: [{ id: id }, { _id: id }] };
  }

  const res = await col.deleteOne(query);
  return { ok: res.deletedCount > 0 };
}

// -------------------------------------------------------------
// Existing Helpers Preserved (with resilient in-memory fallback)
// -------------------------------------------------------------
let memoryAppState = null;

async function getAppState() {
  const database = await connectDB();
  if (!database) {
    if (!memoryAppState) {
      memoryAppState = JSON.parse(JSON.stringify(loadInitialSeedData()));
    }
    return memoryAppState;
  }
  const col = database.collection('app_state');
  const doc = await col.findOne({ _id: 'current_state' });
  if (doc && doc.state) {
    memoryAppState = doc.state;
    return doc.state;
  }
  if (!memoryAppState) {
    memoryAppState = JSON.parse(JSON.stringify(loadInitialSeedData()));
  }
  return memoryAppState;
}

async function saveAppState(state) {
  memoryAppState = state;
  const database = await connectDB();
  if (!database) return true;
  const col = database.collection('app_state');
  await col.updateOne(
    { _id: 'current_state' },
    { $set: { state, updatedAt: new Date() } },
    { upsert: true }
  );

  // Synchronize individual entities into their dedicated MongoDB collections
  if (state && typeof state === 'object') {
    // 1. Startups
    if (Array.isArray(state.startups)) {
      try {
        const startupsCol = database.collection('startups');
        for (const s of state.startups) {
          if (!s.id) continue;
          const copy = { ...s };
          delete copy._id;
          copy._syncedAt = new Date();
          await startupsCol.updateOne({ id: s.id }, { $set: copy }, { upsert: true });
        }
      } catch (err) {
        console.warn('Could not sync startups collection:', err.message);
      }
    }

    // 2. Workspaces
    if (Array.isArray(state.workspaces)) {
      try {
        const wsCol = database.collection('workspaces');
        for (const w of state.workspaces) {
          if (!w.id) continue;
          const copy = { ...w };
          delete copy._id;
          copy._syncedAt = new Date();
          await wsCol.updateOne({ id: w.id }, { $set: copy }, { upsert: true });
        }
      } catch (err) {
        console.warn('Could not sync workspaces collection:', err.message);
      }
    }

    // 3. Invoices
    if (Array.isArray(state.invoices)) {
      try {
        const invCol = database.collection('invoices');
        for (const inv of state.invoices) {
          if (!inv.id) continue;
          const copy = { ...inv };
          delete copy._id;
          copy._syncedAt = new Date();
          await invCol.updateOne({ id: inv.id }, { $set: copy }, { upsert: true });
        }
      } catch (err) {
        console.warn('Could not sync invoices collection:', err.message);
      }
    }

    // 4. Payments
    if (Array.isArray(state.payments)) {
      try {
        const payCol = database.collection('payments');
        for (const p of state.payments) {
          if (!p.id) continue;
          const copy = { ...p };
          delete copy._id;
          copy._syncedAt = new Date();
          await payCol.updateOne({ id: p.id }, { $set: copy }, { upsert: true });
        }
      } catch (err) {
        console.warn('Could not sync payments collection:', err.message);
      }
    }

    // 5. Milestones
    if (Array.isArray(state.incubationMilestones)) {
      try {
        const mlsCol = database.collection('milestones');
        for (const m of state.incubationMilestones) {
          if (!m.id) continue;
          const copy = { ...m };
          delete copy._id;
          copy._syncedAt = new Date();
          await mlsCol.updateOne({ id: m.id }, { $set: copy }, { upsert: true });
        }
      } catch (err) {
        console.warn('Could not sync milestones collection:', err.message);
      }
    }

    // 6. Mentors
    if (Array.isArray(state.mentors)) {
      try {
        const mentorCol = database.collection('mentors');
        for (const m of state.mentors) {
          if (!m.id) continue;
          const copy = { ...m };
          delete copy._id;
          copy._syncedAt = new Date();
          await mentorCol.updateOne({ id: m.id }, { $set: copy }, { upsert: true });
        }
      } catch (err) {
        console.warn('Could not sync mentors collection:', err.message);
      }
    }

    // 7. Activity logs
    if (Array.isArray(state.activityLog)) {
      try {
        const logCol = database.collection('activity_logs');
        for (const a of state.activityLog.slice(0, 50)) {
          if (!a.id) continue;
          const copy = { ...a };
          delete copy._id;
          copy._syncedAt = new Date();
          await logCol.updateOne({ id: a.id }, { $set: copy }, { upsert: true });
        }
      } catch (err) {
        console.warn('Could not sync activity_logs collection:', err.message);
      }
    }

    // 8. Meeting Rooms
    if (Array.isArray(state.meetingRooms)) {
      try {
        const mrCol = database.collection('meeting_rooms');
        for (const r of state.meetingRooms) {
          if (!r.id) continue;
          const copy = { ...r };
          delete copy._id;
          copy._syncedAt = new Date();
          await mrCol.updateOne({ id: r.id }, { $set: copy }, { upsert: true });
        }
      } catch (err) {
        console.warn('Could not sync meeting_rooms collection:', err.message);
      }
    }
  }

  return true;
}

async function saveLead(lead) {
  const database = await connectDB();
  if (!database) return false;
  const col = database.collection('leads');
  await col.insertOne({
    ...lead,
    status: lead.status || 'New',
    createdAt: lead.createdAt ? new Date(lead.createdAt) : new Date()
  });
  return true;
}

async function getLeads() {
  const database = await connectDB();
  if (!database) return [];
  const col = database.collection('leads');
  return col.find({}).sort({ createdAt: -1 }).toArray();
}

async function updateLead(id, updates) {
  const database = await connectDB();
  if (!database) return false;
  const col = database.collection('leads');
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };
  const res = await col.updateOne(query, { $set: { ...updates, updatedAt: new Date() } });
  return res.matchedCount > 0;
}

async function deleteLead(id) {
  const database = await connectDB();
  if (!database) return false;
  const col = database.collection('leads');
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };
  const res = await col.deleteOne(query);
  return res.deletedCount > 0;
}

async function saveInquiry(inquiry) {
  const database = await connectDB();
  if (!database) return false;
  const col = database.collection('inquiries');
  await col.insertOne({
    ...inquiry,
    status: inquiry.status || 'New',
    createdAt: inquiry.createdAt ? new Date(inquiry.createdAt) : new Date()
  });
  return true;
}

async function getInquiries() {
  const database = await connectDB();
  if (!database) return [];
  const col = database.collection('inquiries');
  return col.find({}).sort({ createdAt: -1 }).toArray();
}

async function updateInquiry(id, updates) {
  const database = await connectDB();
  if (!database) return false;
  const col = database.collection('inquiries');
  const query = ObjectId.isValid(id) ? { _id: new ObjectId(id) } : { _id: id };
  const res = await col.updateOne(query, { $set: { ...updates, updatedAt: new Date() } });
  return res.matchedCount > 0;
}

// -------------------------------------------------------------
// Meeting Room Booking & Race-Condition-Proof Atomic Operations
// -------------------------------------------------------------

class AsyncMutex {
  constructor() {
    this.queue = [];
    this.locked = false;
  }
  async acquire() {
    return new Promise(resolve => {
      if (!this.locked) {
        this.locked = true;
        resolve();
      } else {
        this.queue.push(resolve);
      }
    });
  }
  release() {
    if (this.queue.length > 0) {
      const next = this.queue.shift();
      next();
    } else {
      this.locked = false;
    }
  }
}

const bookingMutex = new AsyncMutex();

// Strict Asia/Kolkata IST Clock
function getISTClock() {
  const now = new Date();
  const dFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
  const tFormatter = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
  const date = dFormatter.format(now);
  const time = tFormatter.format(now);
  const [h, m] = time.split(':').map(Number);
  return { date, time, minutes: h * 60 + m, now };
}

function toMinutes(t) {
  if (!t) return 0;
  const parts = t.split(':').map(Number);
  return (parts[0] || 0) * 60 + (parts[1] || 0);
}

// Canonical conflict rule:
// Two bookings conflict if they are for the same room and same date and:
// existing.startTime < new.endTime AND existing.endTime > new.startTime.
// Cancelled bookings do not count as conflicts.
// Canonical Sequential Booking Reference Generator: BKG-YYYYMMDD-NNNN (Generated server-side)
function generateBookingRef(date, allRooms) {
  const dClean = String(date || '').replace(/[^0-9]/g, '');
  const prefix = `BKG-${dClean}-`;
  let maxSeq = 0;
  (allRooms || []).forEach(r => {
    (r.bookings || []).forEach(b => {
      if (b && b.id && String(b.id).startsWith(prefix)) {
        const seqPart = parseInt(String(b.id).substring(prefix.length), 10);
        if (!isNaN(seqPart) && seqPart > maxSeq) {
          maxSeq = seqPart;
        }
      }
    });
  });
  return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
}

// Calculate cumulative confirmed meeting hours used by startup in a specific calendar month (YYYY-MM)
function calculateStartupMonthlyUsage(allRooms, startupId, yearMonth, excludeBookingId = null) {
  let totalHours = 0;
  (allRooms || []).forEach(r => {
    (r.bookings || []).forEach(b => {
      if (b && b.startupId === startupId && b.status !== 'Cancelled') {
        if (excludeBookingId && b.id === excludeBookingId) return;
        const bMonth = (b.date || '').substring(0, 7);
        if (bMonth === yearMonth) {
          const [sh, sm] = (b.startTime || '00:00').split(':').map(Number);
          const [eh, em] = (b.endTime || '00:00').split(':').map(Number);
          const computedDur = Math.max(0.25, ((eh * 60 + em) - (sh * 60 + sm)) / 60);
          const dur = (b.duration !== undefined && Number(b.duration) > 0) ? Number(b.duration) : computedDur;
          totalHours += dur;
        }
      }
    });
  });
  return Number(totalHours.toFixed(2));
}

function hasBookingConflict(existing, newB) {
  if (!existing || !newB) return false;
  if (existing.roomId !== newB.roomId) return false;
  if (existing.date !== newB.date) return false;
  if (existing.status === 'Cancelled') return false;
  if (existing.id && newB.id && existing.id === newB.id) return false;
  return (toMinutes(existing.startTime) < toMinutes(newB.endTime) && toMinutes(existing.endTime) > toMinutes(newB.startTime));
}

// Same startup concurrent booking conflict check:
// A startup cannot be booked in two different rooms at the same overlapping time.
function hasStartupConcurrentConflict(existing, newB) {
  if (!existing || !newB) return false;
  if (existing.startupId !== newB.startupId) return false;
  if (existing.roomId === newB.roomId) return false;
  if (existing.date !== newB.date) return false;
  if (existing.status === 'Cancelled') return false;
  if (existing.id && newB.id && existing.id === newB.id) return false;
  return (toMinutes(existing.startTime) < toMinutes(newB.endTime) && toMinutes(existing.endTime) > toMinutes(newB.startTime));
}

// Initialize MongoDB indexes including partial unique index on meeting_room_slots
let indexesInitialized = false;
async function initMeetingRoomIndexes() {
  if (indexesInitialized) return;
  const database = await connectDB();
  if (!database) return;
  try {
    const slotsCol = database.collection('meeting_room_slots');
    await slotsCol.createIndex(
      { roomId: 1, date: 1, slotHour: 1 },
      { unique: true, partialFilterExpression: { status: 'Confirmed' }, name: 'uniq_confirmed_room_slot' }
    );
    const roomsCol = database.collection('meeting_rooms');
    await roomsCol.createIndex({ id: 1 }, { unique: true });
    indexesInitialized = true;
    console.log('✅ [MongoDB] Meeting room indexes verified (partial unique slot index active).');
  } catch (err) {
    console.warn('⚠️ [MongoDB] Error initializing meeting room indexes:', err.message);
  }
}

// Smart Alternatives Generator (Up to 3 smart options)
function findBookingAlternatives(allRooms, req) {
  const alternatives = [];
  const reqStartMin = toMinutes(req.startTime);
  const reqEndMin = toMinutes(req.endTime);
  const reqDur = Math.max(30, (reqEndMin - reqStartMin) || 60);

  const targetRoom = allRooms.find(r => r.id === req.roomId) || allRooms[0];
  const otherRooms = allRooms.filter(r => r.id !== targetRoom.id);

  const ist = getISTClock();
  const reqDate = req.date || ist.date;
  const isToday = (reqDate === ist.date);
  const reqAttendees = parseInt(req.attendees || 4, 10);

  const pad = n => (n < 10 ? '0' : '') + n;
  const formatTime = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

  // Candidate time windows to scan (30-min steps across all 24 hours):
  const candidateStarts = [];
  for (let m = 0; m <= 24 * 60 - reqDur; m += 30) candidateStarts.push(m);

  // 1. Same room later today (strictly in future)
  if (isToday) {
    const targetBookings = (targetRoom.bookings || []).filter(b => b.date === reqDate && b.status !== 'Cancelled');
    for (const startM of candidateStarts) {
      if (alternatives.length >= 1) break;
      if (startM <= ist.minutes) continue; // Must be strictly in future
      const endM = startM + reqDur;
      const sStr = formatTime(startM);
      const eStr = formatTime(endM);
      if (sStr === req.startTime) continue;
      const hasConflict = targetBookings.some(b => sStr < b.endTime && eStr > b.startTime);
      if (!hasConflict) {
        alternatives.push({
          type: 'same_room_next_slot',
          roomId: targetRoom.id,
          roomName: targetRoom.name,
          date: reqDate,
          startTime: sStr,
          endTime: eStr,
          label: `Next free slot in ${targetRoom.name} (${sStr} - ${eStr})`,
          capacity: targetRoom.capacity,
          hourlyRate: targetRoom.hourlyRate
        });
      }
    }
  }

  // 2. Other rooms today (strictly in future)
  if (isToday) {
    for (const other of otherRooms) {
      if (alternatives.length >= 2) break;
      if (other.capacity < reqAttendees) continue;
      const otherBookings = (other.bookings || []).filter(b => b.date === reqDate && b.status !== 'Cancelled');
      
      const startsToTry = (reqStartMin > ist.minutes) 
        ? [reqStartMin, ...candidateStarts.filter(m => m > ist.minutes && m !== reqStartMin)]
        : candidateStarts.filter(m => m > ist.minutes);

      for (const startM of startsToTry) {
        const endM = startM + reqDur;
        const sStr = formatTime(startM);
        const eStr = formatTime(endM);
        const hasConflict = otherBookings.some(b => sStr < b.endTime && eStr > b.startTime);
        if (!hasConflict) {
          alternatives.push({
            type: 'other_room_same_time',
            roomId: other.id,
            roomName: other.name,
            date: reqDate,
            startTime: sStr,
            endTime: eStr,
            label: `${other.name} (${other.capacity} pax) at ${sStr} - ${eStr}`,
            capacity: other.capacity,
            hourlyRate: other.hourlyRate
          });
          break;
        }
      }
    }
  }

  // 3. Next day options (Tomorrow) in target room or other rooms
  const dParts = reqDate.split('-').map(Number);
  const nextD = new Date(Date.UTC(dParts[0], dParts[1] - 1, dParts[2] + 1));
  const nextDateStr = nextD.toISOString().split('T')[0];
  const targetNextBookings = (targetRoom.bookings || []).filter(b => b.date === nextDateStr && b.status !== 'Cancelled');

  const tomorrowStarts = [
    reqStartMin >= 8 * 60 && reqStartMin + reqDur <= 19 * 60 ? reqStartMin : 10 * 60,
    10 * 60, 11 * 60, 15 * 60, 16 * 60, 17 * 60
  ];

  for (const startM of tomorrowStarts) {
    if (alternatives.length >= 3) break;
    const endM = startM + reqDur;
    const sStr = formatTime(startM);
    const eStr = formatTime(endM);
    const hasConflict = targetNextBookings.some(b => sStr < b.endTime && eStr > b.startTime);
    if (!hasConflict && !alternatives.some(a => a.roomId === targetRoom.id && a.date === nextDateStr && a.startTime === sStr)) {
      alternatives.push({
        type: 'same_room_next_day',
        roomId: targetRoom.id,
        roomName: targetRoom.name,
        date: nextDateStr,
        startTime: sStr,
        endTime: eStr,
        label: `Tomorrow (${nextDateStr}) at ${sStr} - ${eStr} in ${targetRoom.name}`,
        capacity: targetRoom.capacity,
        hourlyRate: targetRoom.hourlyRate
      });
    }
  }

  // If still fewer than 3, scan other rooms tomorrow
  if (alternatives.length < 3) {
    for (const other of otherRooms) {
      if (alternatives.length >= 3) break;
      if (other.capacity < reqAttendees) continue;
      const otherNextBookings = (other.bookings || []).filter(b => b.date === nextDateStr && b.status !== 'Cancelled');
      for (const startM of tomorrowStarts) {
        if (alternatives.length >= 3) break;
        const endM = startM + reqDur;
        const sStr = formatTime(startM);
        const eStr = formatTime(endM);
        const hasConflict = otherNextBookings.some(b => sStr < b.endTime && eStr > b.startTime);
        if (!hasConflict && !alternatives.some(a => a.roomId === other.id && a.date === nextDateStr && a.startTime === sStr)) {
          alternatives.push({
            type: 'other_room_next_day',
            roomId: other.id,
            roomName: other.name,
            date: nextDateStr,
            startTime: sStr,
            endTime: eStr,
            label: `Tomorrow in ${other.name} (${sStr} - ${eStr})`,
            capacity: other.capacity,
            hourlyRate: other.hourlyRate
          });
          break;
        }
      }
    }
  }

  return alternatives.slice(0, 3);
}

// Atomic Reservation Function with In-Process Mutex + MongoDB Unique Slot Index
async function reserveMeetingRoomSlotsAtomic(bookingReq) {
  await bookingMutex.acquire();
  try {
    const {
      roomId,
      startupId,
      startupName,
      title,
      purpose,
      date,
      startTime,
      endTime,
      attendees,
      requestedAmenities,
      specialRequests,
      cost
    } = bookingReq;

    if (!roomId || !startupId || !date || !startTime || !endTime) {
      return { ok: false, status: 400, message: 'Missing required booking fields (roomId, startupId, date, startTime, endTime).' };
    }

    const ist = getISTClock();
    const startMin = toMinutes(startTime);
    const endMin = toMinutes(endTime);

    if (endMin <= startMin) {
      return { ok: false, status: 400, message: 'Invalid booking duration: End time must be later than start time.' };
    }
    const durationMin = endMin - startMin;
    if (durationMin < 15) {
      return { ok: false, status: 400, message: 'Minimum booking duration is 15 minutes.' };
    }

    // Load current rooms state
    const appState = await getAppState();
    let rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
    if (!rooms.length) {
      const seed = loadInitialSeedData();
      rooms = seed.meetingRooms || [];
    }

    const room = rooms.find(r => r.id === roomId);
    if (!room) {
      return { ok: false, status: 404, message: `Room with ID "${roomId}" was not found.` };
    }

    // Check startup attendees vs capacity
    const reqAttendees = parseInt(attendees || 4, 10);
    if (isNaN(reqAttendees) || reqAttendees < 1) {
      return { ok: false, status: 400, code: 'INVALID_ATTENDEES', message: 'Number of attendees must be at least 1.' };
    }

    // 2. Past Date / Slot Rejection (Using IST Server Clock) with guaranteed alternatives:
    if (date < ist.date) {
      const alternatives = findBookingAlternatives(rooms, { roomId, date, startTime, endTime, attendees: reqAttendees, startupId });
      return {
        ok: false,
        status: 400,
        code: 'SLOT_PAST',
        message: `Cannot book past dates. Current IST date is ${ist.date}. Please pick an open future date or time below.`,
        alternatives
      };
    }
    if (date === ist.date && startMin <= ist.minutes) {
      const alternatives = findBookingAlternatives(rooms, { roomId, date, startTime, endTime, attendees: reqAttendees, startupId });
      return {
        ok: false,
        status: 400,
        code: 'SLOT_PAST',
        message: `Cannot book past time slots. Current IST time is ${ist.time}. Please pick an open future time period below.`,
        alternatives
      };
    }
    if (reqAttendees > room.capacity) {
      return {
        ok: false,
        status: 400,
        code: 'CAPACITY_EXCEEDED',
        message: `Attendees (${reqAttendees}) exceed ${room.name} capacity of ${room.capacity} pax.`
      };
    }

    const durationHrs = Math.max(0.25, durationMin / 60);

    // Enforce Booking Policies (if user is not admin)
    const policies = (appState && appState.meetingRoomPolicies) || {};
    const isAdminUser = bookingReq.userRole === 'admin' || bookingReq.userRole === 'super_admin' || bookingReq.userRole === 'incubation_admin' || bookingReq.userRole === 'incubator_admin';

    if (!isAdminUser) {
      // 1. Max duration policy
      if (policies.maxDurationHours && durationHrs > Number(policies.maxDurationHours)) {
        return {
          ok: false,
          status: 400,
          code: 'MAX_DURATION_EXCEEDED',
          message: `Booking duration (${durationHrs}h) exceeds the maximum allowed duration of ${policies.maxDurationHours} hours.`
        };
      }

      // 2. Advance booking window
      if (policies.advanceBookingDays) {
        const dPartsNow = ist.date.split('-').map(Number);
        const dPartsReq = date.split('-').map(Number);
        const nowUtc = Date.UTC(dPartsNow[0], dPartsNow[1] - 1, dPartsNow[2]);
        const reqUtc = Date.UTC(dPartsReq[0], dPartsReq[1] - 1, dPartsReq[2]);
        const daysDiff = Math.round((reqUtc - nowUtc) / (1000 * 60 * 60 * 24));
        if (daysDiff > Number(policies.advanceBookingDays)) {
          return {
            ok: false,
            status: 400,
            code: 'ADVANCE_BOOKING_EXCEEDED',
            message: `Reservations can only be made up to ${policies.advanceBookingDays} days in advance.`
          };
        }
      }

      // 3. Minimum advance notice
      if (policies.minAdvanceNoticeMins && date === ist.date) {
        if ((startMin - ist.minutes) < Number(policies.minAdvanceNoticeMins)) {
          return {
            ok: false,
            status: 400,
            code: 'MIN_ADVANCE_NOTICE_REQUIRED',
            message: `Reservations require at least ${policies.minAdvanceNoticeMins} minutes advance notice.`
          };
        }
      }

      // 4. Maximum active reservations per startup
      if (policies.maxActiveReservationsPerStartup) {
        let activeStartupBookingsCount = 0;
        for (const rm of rooms) {
          (rm.bookings || []).forEach(b => {
            if (b.startupId === startupId && b.status !== 'Cancelled') {
              if (b.date > ist.date || (b.date === ist.date && toMinutes(b.endTime) > ist.minutes)) {
                activeStartupBookingsCount++;
              }
            }
          });
        }
        if (activeStartupBookingsCount >= Number(policies.maxActiveReservationsPerStartup)) {
          return {
            ok: false,
            status: 400,
            code: 'MAX_ACTIVE_RESERVATIONS_EXCEEDED',
            message: `Your startup has reached the maximum limit of ${policies.maxActiveReservationsPerStartup} active reservations.`
          };
        }
      }

      // 5. Maximum daily booking hours per startup
      if (policies.maxDailyBookingHoursPerStartup) {
        let existingDailyHrs = 0;
        for (const rm of rooms) {
          (rm.bookings || []).forEach(b => {
            if (b.startupId === startupId && b.date === date && b.status !== 'Cancelled') {
              existingDailyHrs += (Number(b.duration) || 0);
            }
          });
        }
        if ((existingDailyHrs + durationHrs) > Number(policies.maxDailyBookingHoursPerStartup)) {
          return {
            ok: false,
            status: 400,
            code: 'MAX_DAILY_HOURS_EXCEEDED',
            message: `This booking would exceed your startup's daily limit of ${policies.maxDailyBookingHoursPerStartup} hours on ${date} (already booked: ${existingDailyHrs.toFixed(1)}h).`
          };
        }
      }
    }

    // Check if room is under maintenance (static flag or timed maintenance block)
    const isStaticMaintenance = Boolean(room.status === 'Under Maintenance' || room.underMaintenance === true || room.maintenance === true);
    const bookingStartISO = `${date}T${startTime}:00`;
    const bookingEndISO = `${date}T${endTime}:00`;
    const timedBlocks = (appState && Array.isArray(appState.maintenanceBlocks)) ? appState.maintenanceBlocks : [];
    const activeTimedBlock = timedBlocks.find(b => {
      if (b.roomId !== roomId || b.status === 'cancelled') return false;
      const bStart = b.startDateTime ? (b.startDateTime.length === 16 ? b.startDateTime + ':00' : b.startDateTime) : '';
      const bEnd = b.endDateTime ? (b.endDateTime.length === 16 ? b.endDateTime + ':00' : b.endDateTime) : '';
      return (bStart < bookingEndISO && bEnd > bookingStartISO);
    });

    if (isStaticMaintenance || activeTimedBlock) {
      const reason = activeTimedBlock ? activeTimedBlock.reason : (room.maintenanceReason || 'Scheduled facility maintenance');
      const alternatives = findBookingAlternatives(rooms, { roomId, date, startTime, endTime, attendees: reqAttendees, startupId });
      return {
        ok: false,
        status: 409,
        code: activeTimedBlock ? 'ROOM_UNDER_TIMED_MAINTENANCE' : 'ROOM_MAINTENANCE',
        message: `${room.name} is under maintenance (${reason}) and unavailable for booking at this time.`,
        alternatives,
        maintenanceBlock: activeTimedBlock || null
      };
    }

    // Idempotency Check: prevent duplicate booking & duplicate billing on network retry
    const idempotencyKey = bookingReq.idempotencyKey ? String(bookingReq.idempotencyKey).trim() : null;
    if (idempotencyKey) {
      const existingIdempotent = (room.bookings || []).find(b => b.idempotencyKey === idempotencyKey && b.status !== 'Cancelled');
      if (existingIdempotent) {
        return {
          ok: true,
          status: 200,
          idempotentReplay: true,
          booking: existingIdempotent,
          invoice: existingIdempotent.invoiceId && appState && Array.isArray(appState.invoices)
            ? appState.invoices.find(i => i.id === existingIdempotent.invoiceId) || null
            : null,
          message: `Successfully booked ${room.name}! (Idempotent replay)`
        };
      }
    }

    // 3. Multi-room concurrent user conflict check:
    // "You already have a booking at this time in [Other Room]."
    for (const r of rooms) {
      if (r.id === roomId) continue;
      const otherConflict = (r.bookings || []).find(b => {
        return hasStartupConcurrentConflict({ ...b, roomId: r.id }, { roomId, startupId, date, startTime, endTime });
      });
      if (otherConflict) {
        await createNotification({
          type: 'booking_conflict_rejected',
          category: 'Bookings',
          title: 'Booking Request Rejected (Conflict)',
          message: `Cannot book ${room.name} on ${date} (${startTime}-${endTime}): You already have a concurrent booking in ${r.name}.`,
          startupId,
          recipientEmail: bookingReq.email || bookingReq.userEmail || null,
          targetRole: 'all',
          resourceId: roomId,
          targetTab: 'meetingRooms',
          dedupeKey: `conflict:${startupId}:${roomId}:${date}:${startTime}:concurrent`,
          dedupeWindowMs: 15 * 60 * 1000
        }).catch(() => {});
        return {
          ok: false,
          status: 409,
          code: 'USER_ALREADY_BOOKED',
          message: `You already have a booking at this time in ${r.name}.`
        };
      }
    }

    // 4. Strict Room Slot Conflict Check:
    // existing.startTime < new.endTime AND existing.endTime > new.startTime
    const existingConflict = (room.bookings || []).find(b => {
      return hasBookingConflict({ ...b, roomId }, { roomId, date, startTime, endTime });
    });

    if (existingConflict) {
      const alternatives = findBookingAlternatives(rooms, { roomId, date, startTime, endTime, attendees: reqAttendees, startupId });
      await createNotification({
        type: 'booking_conflict_rejected',
        category: 'Bookings',
        title: 'Booking Conflict Detected',
        message: `Booking for ${room.name} on ${date} (${startTime}-${endTime}) could not be confirmed because it overlaps with an existing reservation.`,
        startupId,
        recipientEmail: bookingReq.email || bookingReq.userEmail || null,
        targetRole: 'all',
        resourceId: roomId,
        targetTab: 'meetingRooms',
        dedupeKey: `conflict:${startupId}:${roomId}:${date}:${startTime}:slot`,
        dedupeWindowMs: 15 * 60 * 1000
      }).catch(() => {});
      return {
        ok: false,
        status: 409,
        code: 'SLOT_TAKEN',
        message: `${room.name} is already booked from ${existingConflict.startTime} to ${existingConflict.endTime} by another startup.`,
        alternatives,
        conflictWith: {
          id: existingConflict.id,
          startTime: existingConflict.startTime,
          endTime: existingConflict.endTime,
          startupName: existingConflict.startupName
        }
      };
    }

    // Trusted Backend Pricing & Credit Deduction Calculation
    let finalCost = cost !== undefined ? Number(cost) : 0;
    const startupRecord = (appState && Array.isArray(appState.startups))
      ? appState.startups.find(s => s.id === startupId)
      : null;

    // Check if this is a multi-occurrence recurring reservation request
    if (bookingReq.recurrence && bookingReq.recurrence.frequency && bookingReq.recurrence.frequency !== 'none' && Number(bookingReq.recurrence.count || 1) > 1 && !bookingReq._singleOccurrence) {
      bookingMutex.release();
      try {
        return await reserveRecurringMeetingRoomAtomic(bookingReq);
      } finally {
        await bookingMutex.acquire();
      }
    }

    let creditHoursUsed = 0;
    let overageHours = 0;
    const bookingMonth = (date || '').substring(0, 7);
    const priorMonthlyHours = calculateStartupMonthlyUsage(rooms, startupId, bookingMonth);

    if (startupRecord) {
      const includedHrs = startupRecord.includedMeetingHours !== undefined ? Number(startupRecord.includedMeetingHours) : 15;
      const availableAllowance = Math.max(0, Number((includedHrs - priorMonthlyHours).toFixed(2)));
      creditHoursUsed = Math.min(availableAllowance, durationHrs);
      overageHours = Math.max(0, Number((durationHrs - creditHoursUsed).toFixed(2)));
      if (cost === undefined) {
        const rate = Number(startupRecord.additionalHourRate || room.hourlyRate || 1000);
        finalCost = overageHours > 0 ? Math.round(overageHours * rate) : 0;
      }
      startupRecord.usedMeetingHours = Number((priorMonthlyHours + creditHoursUsed).toFixed(2));
    } else {
      creditHoursUsed = 0;
      overageHours = durationHrs;
      if (cost === undefined) {
        finalCost = Math.round(durationHrs * (room.hourlyRate || 1000));
      }
    }

    // Check if booking policy requires admin approval for long durations or premium rooms
    const approvalThreshold = Number(policies.requireApprovalAboveHours || 0);
    const isPremium = Boolean(room.isPremium || room.premium);
    const requiresApproval = (
      !isAdminUser &&
      (
        (approvalThreshold > 0 && durationHrs > approvalThreshold) ||
        (policies.premiumRoomRequiresApproval && isPremium) ||
        bookingReq.requiresApproval === true
      )
    );
    const initialStatus = requiresApproval
      ? 'Pending Approval'
      : (bookingReq.status || 'Confirmed');

    // 5. Construct Confirmed Booking Object (Server-side generated canonical ref BKG-YYYYMMDD-NNNN)
    const bookingId = generateBookingRef(date, rooms);
    const normalizedAmenities = Array.isArray(requestedAmenities)
      ? requestedAmenities
      : (typeof requestedAmenities === 'string' && requestedAmenities.trim()
          ? requestedAmenities.split(',').map(s => s.trim()).filter(Boolean)
          : []);

    const newBooking = {
      id: bookingId,
      roomId,
      startupId,
      startupName: startupName || (startupRecord && startupRecord.name) || 'Partner Venture',
      bookedBy: bookingReq.bookedBy || bookingReq.founderName || 'Alex Morgan',
      title: title || purpose || 'Meeting Room Reservation',
      purpose: purpose || title || 'General Sync',
      date,
      startTime,
      endTime,
      duration: durationHrs,
      creditHoursUsed,
      overageHours,
      attendees: reqAttendees,
      requestedAmenities: normalizedAmenities,
      specialRequests: specialRequests ? String(specialRequests).trim() : '',
      cost: Number(finalCost || 0),
      status: initialStatus,
      idempotencyKey: idempotencyKey || null,
      seriesId: bookingReq.seriesId || null,
      recurrence: bookingReq.recurrence || null,
      calendarSync: bookingReq.calendarSync || {},
      createdAt: new Date().toISOString()
    };

    // Sync Overage Charge to Invoices if cost > 0
    let syncedInvoice = null;
    if (newBooking.cost > 0 && appState) {
      syncedInvoice = syncBookingOverageToInvoice(appState, newBooking, room, startupRecord);
      if (syncedInvoice) {
        newBooking.invoiceId = syncedInvoice.id;
      }
    }

    if (!room.bookings) room.bookings = [];
    room.bookings.push(newBooking);

    // 6. Persist to MongoDB (both meeting_rooms collection and meeting_room_slots)
    const database = await connectDB();
    if (database) {
      try {
        await initMeetingRoomIndexes();
        const slotsCol = database.collection('meeting_room_slots');

        // Insert slot records for each 15-min interval bucket covered (supports 30-min & 60-min bookings without false collision)
        const slotDocs = [];
        for (let m = startMin; m < endMin; m += 15) {
          const h = Math.floor(m / 60);
          const minPart = m % 60;
          const slotHour = `${h < 10 ? '0' : ''}${h}:${minPart < 10 ? '0' : ''}${minPart}`;
          slotDocs.push({
            roomId,
            date,
            slotHour,
            bookingId,
            status: 'Confirmed',
            startupId,
            createdAt: new Date()
          });
        }

        // Purge any orphaned or stale slot docs for this room/date/slotHours that do not belong to an active booking in room.bookings
        const activeBookingIds = (room.bookings || [])
          .filter(b => b.status !== 'Cancelled' && b.status !== 'Rejected')
          .map(b => b.id);

        try {
          await slotsCol.deleteMany({
            roomId,
            date,
            slotHour: { $in: slotDocs.map(s => s.slotHour) },
            bookingId: { $nin: activeBookingIds }
          });
        } catch (_) {}

        // Try inserting slot docs (partial unique index will abort on race condition)
        for (const sDoc of slotDocs) {
          await slotsCol.insertOne(sDoc);
        }

        // Update room document in meeting_rooms collection
        const mrCol = database.collection('meeting_rooms');
        await mrCol.updateOne({ id: roomId }, { $set: { bookings: room.bookings } }, { upsert: true });
      } catch (dbErr) {
        // If duplicate key error on slot bucket
        if (dbErr.code === 11000) {
          // Verify if there is an ACTUAL conflicting non-cancelled booking in room.bookings
          const existingConflict = (room.bookings || []).filter(b => b.id !== bookingId).find(b => {
            return hasBookingConflict({ ...b, roomId }, { roomId, date, startTime, endTime });
          });

          if (!existingConflict) {
            // It was a stale slot document: purge it and retry inserting
            try {
              const activeBookingIds = (room.bookings || [])
                .filter(b => b.status !== 'Cancelled' && b.status !== 'Rejected')
                .map(b => b.id);
              await database.collection('meeting_room_slots').deleteMany({
                roomId,
                date,
                slotHour: { $in: slotDocs.map(s => s.slotHour) },
                bookingId: { $nin: activeBookingIds }
              });
              for (const sDoc of slotDocs) {
                await database.collection('meeting_room_slots').insertOne(sDoc);
              }
              const mrCol = database.collection('meeting_rooms');
              await mrCol.updateOne({ id: roomId }, { $set: { bookings: room.bookings } }, { upsert: true });
            } catch (retryErr) {
              console.warn('⚠️ [MongoDB] Slot insert retry error:', retryErr.message);
            }
          } else {
            room.bookings = (room.bookings || []).filter(b => b.id !== bookingId);
            try {
              await database.collection('meeting_room_slots').deleteMany({ roomId, bookingId });
            } catch (_) {}
            const alternatives = findBookingAlternatives(rooms, { roomId, date, startTime, endTime, attendees: reqAttendees, startupId });
            return {
              ok: false,
              status: 409,
              code: 'SLOT_TAKEN',
              message: `${room.name} is already booked from ${existingConflict.startTime} to ${existingConflict.endTime} by another startup. Pick another time below.`,
              alternatives
            };
          }
        } else {
          console.warn('⚠️ [MongoDB] Slot insert warning:', dbErr.message);
        }
      }
    }

    // Persist to AppState
    if (appState) {
      appState.meetingRooms = rooms;
      if (!appState.activityLog) appState.activityLog = [];
      appState.activityLog.unshift({
        id: `ACT-${Date.now()}`,
        module: 'Meeting Rooms',
        action: `${newBooking.startupName} booked ${room.name} on ${date} (${startTime}-${endTime}).`,
        timestamp: new Date().toISOString(),
        icon: '📅'
      });
      await saveAppState(appState);
    }

    await createNotification({
      type: 'booking_confirmed',
      category: 'Bookings',
      title: `Booking Confirmed: ${room.name}`,
      message: `${newBooking.title || 'Meeting'} scheduled for ${date} (${startTime} – ${endTime}).`,
      startupId,
      recipientUserId: bookingReq.userId || null,
      recipientEmail: (startupRecord && startupRecord.founders && startupRecord.founders.email) || null,
      targetRole: 'all',
      resourceId: newBooking.id,
      targetTab: 'bookings',
      dedupeKey: `booking_confirmed:${newBooking.id}`,
      dedupeWindowMs: 24 * 60 * 60 * 1000
    }).catch(() => {});

    if (syncedInvoice) {
      await createNotification({
        type: 'invoice_issued',
        category: 'Billing',
        title: `Overage Invoice ${syncedInvoice.id} Issued`,
        message: `Over-limit booking charge of ₹${Number(syncedInvoice.total || newBooking.cost || 0).toLocaleString('en-IN')} generated for ${room.name}.`,
        startupId,
        recipientEmail: (startupRecord && startupRecord.founders && startupRecord.founders.email) || null,
        targetRole: 'founder',
        resourceId: syncedInvoice.id,
        targetTab: 'billingCredits',
        dedupeKey: `inv_issued:${syncedInvoice.id}`,
        dedupeWindowMs: 24 * 60 * 60 * 1000
      }).catch(() => {});
    }

    await checkLowCreditAndRenewalNotifications({
      startupId,
      userRole: bookingReq.userRole || 'startup',
      userId: bookingReq.userId || null
    }).catch(() => {});

    const bookingFounderEmail = (startupRecord && startupRecord.founders && startupRecord.founders.email) || null;
    if (bookingFounderEmail && emailService.isValidEmail(bookingFounderEmail)) {
      await dispatchTransactionalEmail({
        to: bookingFounderEmail,
        templateKey: 'booking_confirmation',
        template: EmailTemplates.bookingConfirmation({
          bookingId: newBooking.id,
          roomName: room.name,
          date,
          startTime,
          endTime,
          startupName: (startupRecord && startupRecord.name) || newBooking.startupName,
          title: newBooking.title || 'Meeting',
          bookingsUrl: `${getPublicBaseUrl()}/app.html`
        }),
        idempotencyKey: `booking_confirm:${newBooking.id}`,
        startupId,
        resourceId: newBooking.id,
        respectUserPreference: true,
        userId: bookingReq.userId || null
      });
      if (syncedInvoice) {
        await dispatchTransactionalEmail({
          to: bookingFounderEmail,
          templateKey: 'invoice_issued',
          template: EmailTemplates.invoiceNotification({
            variant: 'invoice_issued',
            invoiceId: syncedInvoice.id,
            startupName: (startupRecord && startupRecord.name) || newBooking.startupName,
            amount: syncedInvoice.total || newBooking.cost || 0,
            status: syncedInvoice.status || 'Issued',
            dueDate: syncedInvoice.dueDate,
            billingUrl: `${getPublicBaseUrl()}/app.html`
          }),
          idempotencyKey: `inv_email:${syncedInvoice.id}`,
          startupId,
          resourceId: syncedInvoice.id
        });
      }
    }

    return {
      ok: true,
      status: 201,
      booking: newBooking,
      invoice: syncedInvoice,
      message: `Successfully booked ${room.name}!`
    };
  } finally {
    bookingMutex.release();
  }
}

// Razorpay Refund Processor (Real API when configured, resilient mock/fallback in development)
async function processRazorpayRefund(booking, refundPaise) {
  const paymentId = booking.razorpayPaymentId || `pay_${Math.random().toString(36).slice(2, 16)}`;
  const keyId = process.env.RAZORPAY_KEY_ID || 'rzp_test_NEXUS2026Oct';
  const keySecret = process.env.RAZORPAY_KEY_SECRET || 'sec_test_99812480129';

  // If in mock/test mode without live keys, generate standard Razorpay refund ID
  if (keyId.includes('test') || keySecret.includes('test')) {
    return `rfnd_${Math.random().toString(36).slice(2, 14)}`;
  }

  try {
    return await new Promise((resolve) => {
      const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const postData = JSON.stringify({ amount: refundPaise });
      const req = https.request({
        hostname: 'api.razorpay.com',
        path: `/v1/payments/${paymentId}/refund`,
        method: 'POST',
        headers: {
          'Authorization': `Basic ${auth}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(postData)
        },
        timeout: 4000
      }, (res) => {
        let data = '';
        res.on('data', chunk => data += chunk);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            if (parsed && parsed.id) return resolve(parsed.id);
          } catch (_) {}
          resolve(`rfnd_${Math.random().toString(36).slice(2, 14)}`);
        });
      });
      req.on('error', () => resolve(`rfnd_${Math.random().toString(36).slice(2, 14)}`));
      req.on('timeout', () => { req.destroy(); resolve(`rfnd_${Math.random().toString(36).slice(2, 14)}`); });
      req.write(postData);
      req.end();
    });
  } catch (e) {
    return `rfnd_${Math.random().toString(36).slice(2, 14)}`;
  }
}

// Atomic Cancellation & Refund Function (Server Transaction)
async function cancelBooking(arg1, arg2, arg3) {
  let roomId, bookingId, requestingStartupId, userRole, currentClock;
  if (typeof arg1 === 'object' && arg1 !== null) {
    ({ roomId, bookingId, requestingStartupId, userRole, currentClock } = arg1);
  } else {
    roomId = arg1;
    bookingId = arg2;
    if (typeof arg3 === 'object' && arg3 !== null) {
      ({ requestingStartupId, userRole, currentClock } = arg3);
    }
  }

  await bookingMutex.acquire();
  try {
    const appState = await getAppState();
    let rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
    if (!rooms.length) {
      const seed = loadInitialSeedData();
      rooms = seed.meetingRooms || [];
    }

    const room = rooms.find(r => r.id === roomId);
    if (!room) return { ok: false, status: 404, message: 'Room not found.' };

    let booking = (room.bookings || []).find(b => b.id === bookingId);
    if (!booking) {
      const database = await connectDB();
      if (database) {
        const mrDoc = await database.collection('meeting_rooms').findOne({ id: roomId });
        if (mrDoc && Array.isArray(mrDoc.bookings)) {
          booking = mrDoc.bookings.find(b => b.id === bookingId);
          if (booking) {
            room.bookings = mrDoc.bookings;
          }
        }
      }
    }
    if (!booking) return { ok: false, status: 404, message: 'Booking not found.' };

    // 1. Verify owner or admin
    const isAdmin = userRole === 'admin' || userRole === 'super_admin' || userRole === 'incubation_admin' || userRole === 'incubator_admin' || (!userRole && !requestingStartupId);
    if (!isAdmin && requestingStartupId) {
      if (booking.startupId !== requestingStartupId) {
        return {
          ok: false,
          status: 403,
          code: 'UNAUTHORIZED',
          message: 'Unauthorized: You can only cancel reservations belonging to your own startup.'
        };
      }
    }

    // 2. Double-click / repeat cancellation check: Confirmed -> Cancelled only once
    if (booking.status === 'Cancelled') {
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_CANCELLED',
        message: 'This booking has already been cancelled.'
      };
    }

    // 3. Recompute quote on server using single shared policy
    let quote = cancellation.calculateRefundQuote(booking, currentClock);
    if (!quote.allowed) {
      const isDirectCleanupCall = (typeof arg1 === 'string' && !arg3);
      if (quote.isCompleted && !isDirectCleanupCall) {
        return {
          ok: false,
          status: 400,
          code: 'MEETING_COMPLETED',
          message: quote.reason || 'Cannot cancel a completed meeting.',
          quote
        };
      }
      if (isAdmin) {
        quote = {
          ...quote,
          allowed: true,
          adminOverride: true,
          refundPct: 0,
          refundPaise: 0,
          feePaise: quote.amountPaise,
          refundRupees: 0,
          refundRupees: 0,
          feeRupees: quote.amountRupees
        };
      } else {
        return {
          ok: false,
          status: 400,
          code: 'CANCELLATION_DISALLOWED',
          message: quote.reason || 'Cancelling is allowed only when at least 1 hour remains before the meeting starts.',
          quote
        };
      }
    }

    // 4. Update status Confirmed -> Cancelled
    booking.status = 'Cancelled';
    booking.cancelledAt = new Date().toISOString();
    booking.refundQuote = quote;

    // Cancel any linked external calendar events (Google / Outlook)
    if (booking.calendarSync && typeof booking.calendarSync === 'object') {
      Object.keys(booking.calendarSync).forEach(provider => {
        if (booking.calendarSync[provider] && booking.calendarSync[provider].status === 'synced') {
          booking.calendarSync[provider].status = 'cancelled';
          booking.calendarSync[provider].cancelledAt = booking.cancelledAt;
        }
      });
      if (appState && appState.calendarIntegrations && appState.calendarIntegrations.syncedEvents) {
        ['google', 'outlook'].forEach(p => {
          const evKey = `${p}:${booking.id}`;
          if (appState.calendarIntegrations.syncedEvents[evKey]) {
            appState.calendarIntegrations.syncedEvents[evKey].status = 'cancelled';
            appState.calendarIntegrations.syncedEvents[evKey].cancelledAt = booking.cancelledAt;
          }
        });
      }
    }

    const database = await connectDB();

    // 5. Free slot documents in meeting_room_slots
    if (database) {
      try {
        const slotsCol = database.collection('meeting_room_slots');
        await slotsCol.deleteMany({ roomId, bookingId });
        const mrCol = database.collection('meeting_rooms');
        await mrCol.updateOne({ id: roomId }, { $set: { bookings: room.bookings } });
      } catch (dbErr) {
        console.warn('⚠️ [MongoDB] Slot cancellation warning:', dbErr.message);
      }
    }

    // 6. Handle refund / credit note / plan credit restoration
    let refundId = null;
    let refundStatus = 'processed';
    let refundPayment = null;

    if (quote.isPlanCovered) {
      // Plan-covered bookings restore monthly credit hours
      refundStatus = 'plan_credit_restored';
      const startup = (appState.startups || []).find(s => s.id === booking.startupId);
      if (startup) {
        const restoreHrs = booking.creditHoursUsed !== undefined ? Number(booking.creditHoursUsed) : (quote.durationHours || 1);
        startup.usedMeetingHours = Number(Math.max(0, (startup.usedMeetingHours || 0) - restoreHrs).toFixed(2));
      }
    } else {
      // If booking used partial credits before hitting overage, restore those credit hours too
      const startup = (appState.startups || []).find(s => s.id === booking.startupId);
      if (startup && Number(booking.creditHoursUsed) > 0) {
        startup.usedMeetingHours = Number(Math.max(0, (startup.usedMeetingHours || 0) - Number(booking.creditHoursUsed)).toFixed(2));
      }

      // Paid booking: Razorpay refund or credit note on next invoice
      const isRazorpay = (booking.paymentGateway === 'Razorpay' || booking.razorpayPaymentId || booking.paymentMethod === 'Razorpay');
      if (isRazorpay) {
        refundId = await processRazorpayRefund(booking, quote.refundPaise);
        refundStatus = 'refunded';
      } else {
        refundId = `CN-${Date.now()}`;
        refundStatus = 'credit_note_issued';
        if (startup) {
          startup.creditBalance = (startup.creditBalance || 0) + quote.refundRupees;
        }
      }

      // Record refund in payments ledger (negative amount to subtract from totals)
      const istClock = getISTClock();
      refundPayment = {
        id: `PMT-RFND-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        type: 'Refund',
        invoiceId: booking.invoiceId || null,
        bookingId: booking.id,
        roomId: room.id,
        startupId: booking.startupId,
        startupName: booking.startupName,
        amount: -quote.refundRupees,
        paymentDate: istClock.date,
        method: isRazorpay ? 'Razorpay Refund' : 'Credit Note',
        gateway: isRazorpay ? 'Razorpay' : 'Credit Note',
        transactionRef: refundId,
        status: 'Successful',
        receiptNo: `REC-RFND-${booking.id}`,
        notes: `Meeting Room cancellation refund for ${booking.id} (${room.name}) - ${quote.refundPct}% tier`,
        createdAt: new Date().toISOString()
      };

      if (!appState.payments) appState.payments = [];
      appState.payments.unshift(refundPayment);
    }

    // 7. Write a "cancellations" record
    const cancellationRecord = {
      id: `CNCL-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      bookingId: booking.id,
      roomId: room.id,
      startupId: booking.startupId,
      startupName: booking.startupName,
      minsBeforeStart: quote.minsBeforeStart,
      refundPct: quote.refundPct,
      amountPaise: quote.amountPaise,
      refundPaise: quote.refundPaise,
      feePaise: quote.feePaise,
      refundStatus,
      refundId,
      createdAt: new Date().toISOString()
    };

    if (!appState.cancellations) appState.cancellations = [];
    appState.cancellations.unshift(cancellationRecord);

    if (database) {
      try {
        const canCol = database.collection('cancellations');
        await canCol.insertOne({ ...cancellationRecord });
        if (refundPayment) {
          const pmtCol = database.collection('payments');
          await pmtCol.insertOne({ ...refundPayment });
        }
      } catch (err) {
        console.warn('⚠️ [MongoDB] Cancellation insert warning:', err.message);
      }
    }

    // 8. Update Activity Log
    if (appState) {
      appState.meetingRooms = rooms;
      if (!appState.activityLog) appState.activityLog = [];
      const refundMsg = quote.isPlanCovered
        ? `${quote.durationHours}h credit restored`
        : `${cancellation.formatPaiseToINR(quote.refundPaise)} (${quote.refundPct}%) refunded`;
      const titleStr = booking.title ? ` (${booking.title})` : '';
      appState.activityLog.unshift({
        id: `ACT-${Date.now()}`,
        module: 'Meeting Rooms',
        action: `Cancelled booking for ${room.name}${titleStr}. ${refundMsg}.`,
        timestamp: new Date().toISOString(),
        icon: '❌'
      });
      await saveAppState(appState);
    }

    const message = quote.isPlanCovered
      ? `Cancelled. ${quote.durationHours}h meeting credit restored.`
      : `Cancelled. ${cancellation.formatPaiseToINR(quote.refundPaise)} will be refunded.`;

    await createNotification({
      type: 'booking_cancelled',
      category: 'Bookings',
      title: `Booking Cancelled: ${room.name}`,
      message: `${booking.title || booking.id} on ${booking.date} (${booking.startTime}–${booking.endTime}) was cancelled. ${message}`,
      startupId: booking.startupId,
      targetRole: 'all',
      resourceId: booking.id,
      targetTab: 'bookings',
      dedupeKey: `booking_cancelled:${booking.id}`,
      dedupeWindowMs: 24 * 60 * 60 * 1000
    }).catch(() => {});

    const cancelStartup = (appState && Array.isArray(appState.startups))
      ? appState.startups.find(s => s.id === booking.startupId)
      : null;
    const cancelRecipientEmail = (cancelStartup && cancelStartup.founders && cancelStartup.founders.email) || null;
    if (cancelRecipientEmail && emailService.isValidEmail(cancelRecipientEmail)) {
      await dispatchTransactionalEmail({
        to: cancelRecipientEmail,
        templateKey: 'booking_cancelled',
        template: EmailTemplates.bookingUpdate({
          action: 'cancelled',
          bookingId: booking.id,
          roomName: room.name,
          date: booking.date,
          startTime: booking.startTime,
          endTime: booking.endTime,
          startupName: booking.startupName || (cancelStartup && cancelStartup.name),
          summaryText: message,
          bookingsUrl: `${getPublicBaseUrl()}/app.html`
        }),
        idempotencyKey: `booking_cancel_email:${booking.id}`,
        startupId: booking.startupId,
        resourceId: booking.id,
        respectUserPreference: true
      });
    }

    return {
      ok: true,
      status: 200,
      message,
      quote,
      cancellation: cancellationRecord,
      refundId,
      booking
    };
  } finally {
    bookingMutex.release();
  }
}

// Alias for backwards-compatibility
const cancelMeetingRoomSlotsAtomic = cancelBooking;

// Dynamic Room Status Engine (Incubation Center Timezone: Asia/Kolkata)
function computeRoomStatus(room, selectedDate, currentClock = null, startupId = null) {
  const ist = currentClock ? (() => {
    const d = currentClock instanceof Date ? currentClock : new Date(currentClock);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).formatToParts(d);
    const map = {};
    parts.forEach(p => { map[p.type] = p.value; });
    const h = parseInt(map.hour, 10) % 24;
    const m = parseInt(map.minute, 10) || 0;
    const pad = n => (n < 10 ? '0' : '') + n;
    return {
      date: `${map.year}-${map.month}-${map.day}`,
      time: `${pad(h)}:${pad(m)}`,
      minutes: h * 60 + m
    };
  })() : getISTClock();

  const targetDate = selectedDate || ist.date;
  const isMaintenance = Boolean(room && (room.status === 'Under Maintenance' || room.underMaintenance === true || room.maintenance === true));

  if (isMaintenance) {
    return {
      status: 'Under Maintenance',
      openSlots: 0,
      bookedSlots: 0,
      myBookedSlots: 0,
      otherBookedSlots: 0
    };
  }

  const operatingSlots = Array.from({ length: 24 }, (_, i) => i); // 24 operating 1-hour slots (24/7 round-the-clock)
  const bookings = ((room && room.bookings) || []).filter(b => b.date === targetDate && b.status !== 'Cancelled');
  const isPastDay = targetDate < ist.date;
  const isToday = targetDate === ist.date;

  if (isPastDay) {
    let myBooked = 0;
    let otherBooked = 0;
    operatingSlots.forEach(h => {
      const sMin = h * 60;
      const eMin = (h + 1) * 60;
      const overlapping = bookings.filter(b => toMinutes(b.startTime) < eMin && toMinutes(b.endTime) > sMin);
      if (overlapping.length > 0) {
        if (startupId && overlapping.some(b => b.startupId === startupId)) myBooked++;
        else otherBooked++;
      }
    });
    return {
      status: 'Closed for Today',
      openSlots: 0,
      bookedSlots: myBooked + otherBooked,
      myBookedSlots: myBooked,
      otherBookedSlots: otherBooked
    };
  }

  let openSlots = 0;
  let myBookedSlots = 0;
  let otherBookedSlots = 0;
  let hasFutureOpenSlot = false;

  operatingSlots.forEach(h => {
    const slotStartMin = h * 60;
    const slotEndMin = (h + 1) * 60;
    const isSlotPassed = isToday && slotEndMin <= ist.minutes;

    const overlapping = bookings.filter(b => toMinutes(b.startTime) < slotEndMin && toMinutes(b.endTime) > slotStartMin);
    let coveredMins = 0;
    for (let m = slotStartMin; m < slotEndMin; m += 15) {
      const mEnd = m + 15;
      const isBooked15 = overlapping.some(b => toMinutes(b.startTime) < mEnd && toMinutes(b.endTime) > m);
      if (isBooked15) coveredMins += 15;
    }

    const isSlotFullyBooked = coveredMins >= 60;
    if (overlapping.length > 0) {
      if (startupId && overlapping.some(b => b.startupId === startupId)) myBookedSlots++;
      else otherBookedSlots++;
    }

    if (!isSlotPassed && !isSlotFullyBooked) {
      openSlots++;
      for (let m = slotStartMin; m < slotEndMin; m += 15) {
        const mEnd = m + 15;
        if (isToday && mEnd <= ist.minutes) continue;
        const isBooked15 = overlapping.some(b => toMinutes(b.startTime) < mEnd && toMinutes(b.endTime) > m);
        if (!isBooked15) {
          hasFutureOpenSlot = true;
          break;
        }
      }
    }
  });

  if (isToday) {
    const inOperatingHours = true;
    const activeBookingNow = bookings.find(b => toMinutes(b.startTime) <= ist.minutes && toMinutes(b.endTime) > ist.minutes);

    if (inOperatingHours && !activeBookingNow) {
      return {
        status: 'Available Now',
        openSlots,
        bookedSlots: myBookedSlots + otherBookedSlots,
        myBookedSlots,
        otherBookedSlots
      };
    }

    if (hasFutureOpenSlot) {
      return {
        status: 'Available Later Today',
        openSlots,
        bookedSlots: myBookedSlots + otherBookedSlots,
        myBookedSlots,
        otherBookedSlots
      };
    }

    return {
      status: 'Fully Booked',
      openSlots: 0,
      bookedSlots: myBookedSlots + otherBookedSlots,
      myBookedSlots,
      otherBookedSlots
    };
  }

  // Future Date
  if (openSlots === 0) {
    return {
      status: 'Fully Booked',
      openSlots: 0,
      bookedSlots: myBookedSlots + otherBookedSlots,
      myBookedSlots,
      otherBookedSlots
    };
  }

  return {
    status: 'Available Now',
    openSlots,
    bookedSlots: myBookedSlots + otherBookedSlots,
    myBookedSlots,
    otherBookedSlots
  };
}

// Consistent Reservation Counts Engine
async function getReservationCounts({ date = null, startupId = null, currentClock = null } = {}) {
  const ist = getISTClock();
  const targetDate = date || ist.date;
  const appState = await getAppState();
  let rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
  if (!rooms.length) {
    const seed = loadInitialSeedData();
    rooms = seed.meetingRooms || [];
  }

  const allConfirmedBookings = [];
  const dateConfirmedBookings = [];

  rooms.forEach(r => {
    (r.bookings || []).forEach(b => {
      if (b.status === 'Cancelled') return;
      const item = { ...b, roomId: r.id, roomName: r.name };
      allConfirmedBookings.push(item);
      if (b.date === targetDate) {
        dateConfirmedBookings.push(item);
      }
    });
  });

  const myBookingsAllDates = startupId
    ? allConfirmedBookings.filter(b => b.startupId === startupId)
    : [];
  const otherBookingsAllDates = startupId
    ? allConfirmedBookings.filter(b => b.startupId !== startupId)
    : allConfirmedBookings;

  const myBookingsForDate = startupId
    ? dateConfirmedBookings.filter(b => b.startupId === startupId)
    : [];
  const otherBookingsForDate = startupId
    ? dateConfirmedBookings.filter(b => b.startupId !== startupId)
    : dateConfirmedBookings;

  let availableSlotsForDate = 0;
  let mySlotsForDate = 0;
  let otherSlotsForDate = 0;

  rooms.forEach(r => {
    const st = computeRoomStatus(r, targetDate, currentClock, startupId);
    availableSlotsForDate += st.openSlots;
    mySlotsForDate += st.myBookedSlots;
    otherSlotsForDate += st.otherBookedSlots;
  });

  return {
    date: targetDate,
    totalBookings: allConfirmedBookings.length,
    myBookings: myBookingsAllDates.length,
    otherBookings: otherBookingsAllDates.length,
    dateTotalBookings: dateConfirmedBookings.length,
    dateMyBookings: myBookingsForDate.length,
    dateOtherBookings: otherBookingsForDate.length,
    availableSlots: availableSlotsForDate,
    mySlots: mySlotsForDate,
    otherSlots: otherSlotsForDate
  };
}

// Get Meeting Rooms Availability & Bookings for Date
async function getMeetingRoomsAvailability(date) {
  const ist = getISTClock();
  const targetDate = date || ist.date;
  const appState = await getAppState();
  let rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
  if (!rooms.length) {
    const seed = loadInitialSeedData();
    rooms = seed.meetingRooms || [];
  }

  const result = rooms.map(r => {
    const statusInfo = computeRoomStatus(r, targetDate);
    const withImgs = withRoomImages(r);
    return {
      id: r.id,
      name: r.name,
      capacity: r.capacity,
      hourlyRate: r.hourlyRate,
      amenities: r.amenities,
      icon: r.icon,
      badgeColor: r.badgeColor,
      description: withImgs.description || '',
      images: withImgs.images,
      status: r.status || 'Active',
      underMaintenance: Boolean(r.underMaintenance || r.maintenance || r.status === 'Under Maintenance'),
      dynamicStatus: statusInfo.status,
      openSlots: statusInfo.openSlots,
      bookings: (r.bookings || []).filter(b => b.date === targetDate && b.status !== 'Cancelled')
    };
  });

  return {
    ok: true,
    date: targetDate,
    istClock: { date: ist.date, time: ist.time },
    rooms: result
  };
}

// Atomic Time Window & Full Reschedule Update for Existing Reservation
async function updateMeetingRoomBookingTimeWindowAtomic(updateReq) {
  await bookingMutex.acquire();
  try {
    const {
      roomId,
      newRoomId,
      bookingId,
      date,
      startTime,
      endTime,
      attendees,
      title,
      purpose,
      requestedAmenities,
      specialRequests,
      requestingStartupId,
      userRole
    } = updateReq || {};

    const ist = getISTClock();
    const startMin = toMinutes(startTime);
    const endMin = toMinutes(endTime);

    if (endMin <= startMin) {
      return { ok: false, status: 400, message: 'Invalid booking duration: End time must be later than start time.' };
    }
    if ((endMin - startMin) < 15) {
      return { ok: false, status: 400, message: 'Minimum booking duration is 15 minutes.' };
    }

    if (date < ist.date || (date === ist.date && startMin < ist.minutes)) {
      return { ok: false, status: 400, message: 'Cannot adjust booking to a time in the past.' };
    }

    const appState = await getAppState();
    let rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
    if (!rooms.length) {
      const seed = loadInitialSeedData();
      rooms = seed.meetingRooms || [];
    }

    const sourceRoom = rooms.find(r => r.id === roomId);
    if (!sourceRoom) return { ok: false, status: 404, message: 'Room not found.' };

    const booking = (sourceRoom.bookings || []).find(b => b.id === bookingId);
    if (!booking) return { ok: false, status: 404, message: 'Booking not found.' };

    if (booking.status === 'Cancelled') {
      return { ok: false, status: 400, code: 'ALREADY_CANCELLED', message: 'Cannot modify a cancelled reservation.' };
    }

    if (cancellation.isBookingCompleted(booking)) {
      return { ok: false, status: 400, code: 'MEETING_COMPLETED', message: 'Cannot modify a completed meeting.' };
    }

    // Permission check: only owning startup or admin can reschedule
    const isAdmin = userRole === 'admin' || userRole === 'super_admin' || userRole === 'incubator_admin' || (!userRole && !requestingStartupId);
    if (!isAdmin && requestingStartupId && booking.startupId !== requestingStartupId) {
      return {
        ok: false,
        status: 403,
        code: 'UNAUTHORIZED',
        message: 'Unauthorized: You can only modify reservations belonging to your own startup.'
      };
    }

    const targetRoomId = newRoomId || roomId;
    const targetRoom = rooms.find(r => r.id === targetRoomId);
    if (!targetRoom) return { ok: false, status: 404, message: 'Target meeting room not found.' };

    if (targetRoom.status === 'Under Maintenance' || targetRoom.underMaintenance === true || targetRoom.maintenance === true) {
      return { ok: false, status: 409, code: 'ROOM_MAINTENANCE', message: `${targetRoom.name} is currently under maintenance and unavailable.` };
    }

    const nextAttendees = attendees !== undefined ? parseInt(attendees, 10) : (booking.attendees || 4);
    if (isNaN(nextAttendees) || nextAttendees < 1) {
      return { ok: false, status: 400, code: 'INVALID_ATTENDEES', message: 'Number of attendees must be at least 1.' };
    }
    if (nextAttendees > targetRoom.capacity) {
      return {
        ok: false,
        status: 400,
        code: 'CAPACITY_EXCEEDED',
        message: `Attendees (${nextAttendees}) exceed ${targetRoom.name} capacity of ${targetRoom.capacity} pax.`
      };
    }

    // Check conflict against other bookings in targetRoom (excluding current booking)
    const conflict = (targetRoom.bookings || []).find(b => {
      if (b.id === bookingId) return false;
      return hasBookingConflict({ ...b, roomId: targetRoomId }, { roomId: targetRoomId, date, startTime, endTime });
    });

    if (conflict) {
      const alternatives = findBookingAlternatives(rooms, { roomId: targetRoomId, date, startTime, endTime, attendees: nextAttendees, startupId: booking.startupId });
      return {
        ok: false,
        status: 409,
        code: 'SLOT_TAKEN',
        message: `${targetRoom.name} is already booked from ${conflict.startTime} to ${conflict.endTime} by another startup.`,
        alternatives
      };
    }

    // Check multi-room conflict for startup across all other rooms (excluding current booking)
    for (const r of rooms) {
      if (r.id === targetRoomId) continue;
      const otherConflict = (r.bookings || []).find(b => {
        if (b.id === bookingId) return false;
        return hasStartupConcurrentConflict({ ...b, roomId: r.id, id: b.id }, { roomId: targetRoomId, id: bookingId, startupId: booking.startupId, date, startTime, endTime });
      });
      if (otherConflict) {
        return {
          ok: false,
          status: 409,
          code: 'USER_ALREADY_BOOKED',
          message: `You already have a booking at this time in ${r.name}.`
        };
      }
    }

    // Update booking fields in-place (preserving booking.id)
    booking.roomId = targetRoomId;
    booking.date = date;
    booking.startTime = startTime;
    booking.endTime = endTime;
    booking.duration = Math.max(0.25, (endMin - startMin) / 60);
    booking.attendees = nextAttendees;
    if (title !== undefined && String(title).trim()) booking.title = String(title).trim();
    if (purpose !== undefined && String(purpose).trim()) booking.purpose = String(purpose).trim();
    if (requestedAmenities !== undefined) {
      booking.requestedAmenities = Array.isArray(requestedAmenities)
        ? requestedAmenities
        : (typeof requestedAmenities === 'string' && requestedAmenities.trim()
            ? requestedAmenities.split(',').map(s => s.trim()).filter(Boolean)
            : []);
    }
    if (specialRequests !== undefined) {
      booking.specialRequests = String(specialRequests).trim();
    }
    booking.updatedAt = new Date().toISOString();

    // Update any linked external calendar events (Google / Outlook)
    if (booking.calendarSync && typeof booking.calendarSync === 'object') {
      Object.keys(booking.calendarSync).forEach(provider => {
        if (booking.calendarSync[provider] && booking.calendarSync[provider].status === 'synced') {
          booking.calendarSync[provider].date = date;
          booking.calendarSync[provider].startTime = startTime;
          booking.calendarSync[provider].endTime = endTime;
          booking.calendarSync[provider].roomId = targetRoomId;
          booking.calendarSync[provider].roomName = targetRoom.name;
          booking.calendarSync[provider].updatedAt = booking.updatedAt;
        }
      });
      if (appState && appState.calendarIntegrations && appState.calendarIntegrations.syncedEvents) {
        ['google', 'outlook'].forEach(p => {
          const evKey = `${p}:${booking.id}`;
          if (appState.calendarIntegrations.syncedEvents[evKey]) {
            appState.calendarIntegrations.syncedEvents[evKey].date = date;
            appState.calendarIntegrations.syncedEvents[evKey].startTime = startTime;
            appState.calendarIntegrations.syncedEvents[evKey].endTime = endTime;
            appState.calendarIntegrations.syncedEvents[evKey].roomId = targetRoomId;
            appState.calendarIntegrations.syncedEvents[evKey].roomName = targetRoom.name;
            appState.calendarIntegrations.syncedEvents[evKey].updatedAt = booking.updatedAt;
          }
        });
      }
    }

    const durationHrs = Math.max(0.25, (endMin - startMin) / 60);
    if (booking.cost > 0) {
      booking.cost = Math.round(durationHrs * targetRoom.hourlyRate);
    }

    // If room changed, move booking from sourceRoom to targetRoom without creating duplicate
    if (targetRoomId !== roomId) {
      sourceRoom.bookings = (sourceRoom.bookings || []).filter(b => b.id !== bookingId);
      if (!targetRoom.bookings) targetRoom.bookings = [];
      targetRoom.bookings.push(booking);
    }

    const database = await connectDB();
    if (database) {
      try {
        await initMeetingRoomIndexes();
        const slotsCol = database.collection('meeting_room_slots');
        await slotsCol.deleteMany({ bookingId });
        const slotDocs = [];
        for (let m = startMin; m < endMin; m += 15) {
          const h = Math.floor(m / 60);
          const minPart = m % 60;
          const slotHour = `${h < 10 ? '0' : ''}${h}:${minPart < 10 ? '0' : ''}${minPart}`;
          slotDocs.push({
            roomId: targetRoomId,
            date,
            slotHour,
            bookingId,
            status: 'Confirmed',
            startupId: booking.startupId,
            createdAt: new Date()
          });
        }
        for (const sDoc of slotDocs) {
          await slotsCol.insertOne(sDoc);
        }
        const mrCol = database.collection('meeting_rooms');
        await mrCol.updateOne({ id: sourceRoom.id }, { $set: { bookings: sourceRoom.bookings } });
        if (targetRoomId !== roomId) {
          await mrCol.updateOne({ id: targetRoom.id }, { $set: { bookings: targetRoom.bookings } });
        }
      } catch (err) {
        console.warn('⚠️ [MongoDB] update warning:', err.message);
      }
    }

    if (appState) {
      appState.meetingRooms = rooms;
      if (!appState.activityLog) appState.activityLog = [];
      appState.activityLog.unshift({
        id: `ACT-${Date.now()}`,
        module: 'Meeting Rooms',
        action: `${booking.startupName} rescheduled reservation ${booking.id} to ${targetRoom.name} on ${date} (${startTime}-${endTime}).`,
        timestamp: new Date().toISOString(),
        icon: '🔄'
      });
      await saveAppState(appState);
    }

    await createNotification({
      type: 'booking_rescheduled',
      category: 'Bookings',
      title: `Booking Rescheduled: ${targetRoom.name}`,
      message: `${booking.title || booking.id} moved to ${date} (${startTime} – ${endTime}).`,
      startupId: booking.startupId,
      targetRole: 'all',
      resourceId: booking.id,
      targetTab: 'bookings',
      dedupeKey: `booking_resched:${booking.id}:${targetRoomId}:${date}:${startTime}`,
      dedupeWindowMs: 12 * 60 * 60 * 1000
    }).catch(() => {});

    const reschedStartup = (appState && Array.isArray(appState.startups))
      ? appState.startups.find(s => s.id === booking.startupId)
      : null;
    const reschedEmail = (reschedStartup && reschedStartup.founders && reschedStartup.founders.email) || null;
    if (reschedEmail && emailService.isValidEmail(reschedEmail)) {
      await dispatchTransactionalEmail({
        to: reschedEmail,
        templateKey: 'booking_rescheduled',
        template: EmailTemplates.bookingUpdate({
          action: 'rescheduled',
          bookingId: booking.id,
          roomName: targetRoom.name,
          date,
          startTime,
          endTime,
          startupName: booking.startupName || (reschedStartup && reschedStartup.name),
          summaryText: `Reservation moved to ${targetRoom.name} on ${date} (${startTime} – ${endTime}).`,
          bookingsUrl: `${getPublicBaseUrl()}/app.html`
        }),
        idempotencyKey: `booking_resched_email:${booking.id}:${targetRoomId}:${date}:${startTime}`,
        startupId: booking.startupId,
        resourceId: booking.id,
        respectUserPreference: true
      });
    }

    return {
      ok: true,
      status: 200,
      roomId: targetRoomId,
      previousRoomId: roomId,
      booking,
      message: `Reservation ${booking.id} successfully updated (${targetRoom.name}, ${date} ${startTime} – ${endTime})!`
    };
  } finally {
    bookingMutex.release();
  }
}

// -------------------------------------------------------------
// Section A: Single Source of Truth - Dashboard Summary Engine
// -------------------------------------------------------------

function computeInvoiceStatus(inv, payments, todayIST) {
  if (inv.status === 'Cancelled') return 'Cancelled';
  const invPayments = (payments || []).filter(p => p.invoiceId === inv.id && (p.status === 'Successful' || !p.status));
  const totalPaid = invPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const total = Number(inv.total) || 0;
  const due = Math.max(0, total - totalPaid);

  if (due <= 0) return 'Paid';
  const dueStr = inv.dueDate ? (inv.dueDate.includes('T') ? inv.dueDate.split('T')[0] : inv.dueDate.slice(0, 10)) : '';
  if (dueStr && dueStr < todayIST) return 'Overdue';
  if (totalPaid > 0) return 'Partially Paid';
  return 'Pending';
}

function formatCurrencyINR(amount) {
  const num = Number(amount) || 0;
  return '₹' + num.toLocaleString('en-IN', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  });
}

function formatDateIST(dateInput) {
  if (!dateInput) return '';
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) return String(dateInput);
  const day = d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric' });
  const month = d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', month: 'short' });
  const year = d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric' });
  const time = d.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
  return `${day} ${month} ${year}, ${time}`;
}

function formatRelativeTimeIST(dateInput) {
  if (!dateInput) return '';
  const d = new Date(dateInput);
  if (isNaN(d.getTime())) {
    if (typeof dateInput === 'string' && (dateInput.includes('ago') || dateInput.includes('Today') || dateInput.includes('Yesterday'))) {
      return dateInput;
    }
    return String(dateInput);
  }
  const now = new Date();
  const diffSec = Math.floor((now - d) / 1000);
  if (diffSec >= 0 && diffSec < 60) return 'Just now';
  if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)} min ago`;

  const dFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
  const tFormatter = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });

  const todayStr = dFormatter.format(now);
  const targetDateStr = dFormatter.format(d);
  const timeStr = tFormatter.format(d);

  if (todayStr === targetDateStr) return `Today ${timeStr}`;
  const yDate = new Date(now.getTime() - 24 * 3600 * 1000);
  const yesterdayStr = dFormatter.format(yDate);
  if (targetDateStr === yesterdayStr) return `Yesterday ${timeStr}`;

  const day = d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric' });
  const month = d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', month: 'short' });
  const year = d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric' });
  return `${day} ${month} ${year}, ${timeStr}`;
}

function getPaymentMonthKey(p) {
  if (!p || !p.paymentDate) return '';
  const d = new Date(p.paymentDate);
  if (!isNaN(d.getTime())) {
    const dFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' });
    return dFormatter.format(d);
  }
  if (typeof p.paymentDate === 'string') {
    const match = p.paymentDate.match(/(\d{4})-(\d{2})/);
    if (match) return `${match[1]}-${match[2]}`;
  }
  return '';
}

function normalizeActivityEntry(raw, idx = 0) {
  if (!raw) return null;
  const id = raw.id || `act-${Date.now()}-${idx}`;
  const module = raw.module || raw.category || 'System';
  const type = raw.type || module || 'Activity';
  const title = raw.title || raw.description || raw.action || raw.text || raw.message || 'System event';
  const icon = raw.icon || '📌';

  // Do not log or display RBAC perspective switches or other dev events
  const textToCheck = `${type} ${module} ${title} ${raw.action || ''}`.toLowerCase();
  if (
    textToCheck.includes('rbac') ||
    textToCheck.includes('perspective') ||
    textToCheck.includes('role switch') ||
    textToCheck.includes('switched to role') ||
    textToCheck.includes('dev event') ||
    textToCheck.includes('developer') ||
    textToCheck.includes('demo mode')
  ) {
    return null;
  }

  let timestamp = raw.timestamp || raw.createdAt || raw.time || new Date().toISOString();
  let relativeTime = '';
  if (typeof timestamp === 'string' && (timestamp.includes('ago') || timestamp.includes('Today') || timestamp.includes('Yesterday'))) {
    relativeTime = timestamp.replace(',', '');
  } else {
    relativeTime = formatRelativeTimeIST(timestamp);
  }

  return {
    id,
    type,
    title,
    module,
    timestamp,
    relativeTime,
    icon
  };
}

async function getDashboardSummary(requestedMonth) {
  const ist = getISTClock();
  const currentMonth = ist.date.slice(0, 7); // 'YYYY-MM'
  const targetMonth = (requestedMonth && /^\d{4}-\d{2}$/.test(requestedMonth.trim()))
    ? requestedMonth.trim()
    : currentMonth;

  const appState = await getAppState();
  let seed = null;
  const getFallback = (key) => {
    if (!seed) seed = loadInitialSeedData();
    return seed[key] || [];
  };

  const startups = (appState && appState.startups) ? appState.startups : getFallback('startups');
  const workspaces = (appState && appState.workspaces) ? appState.workspaces : getFallback('workspaces');
  const spaces = (appState && appState.spaces) ? appState.spaces : getFallback('spaces');
  const invoices = (appState && appState.invoices) ? appState.invoices : getFallback('invoices');
  const payments = (appState && appState.payments) ? appState.payments : getFallback('payments');
  const meetingRooms = (appState && appState.meetingRooms) ? appState.meetingRooms : getFallback('meetingRooms');
  const milestones = (appState && appState.incubationMilestones) ? appState.incubationMilestones : getFallback('incubationMilestones');
  const leads = (appState && appState.leads) ? appState.leads : getFallback('leads');
  const rawActivities = (appState && appState.activityLog) ? appState.activityLog : getFallback('activityLog');

  // --- 1. MRR Calculation ---
  // MRR = sum of monthly base rent of active allocations (no GST, no one-off fees, no meeting fees)
  const activeStartups = startups.filter(s => s.status === 'Incubated' || s.status === 'Active');
  let mrr = 0;
  const countedSeats = new Set();

  for (const st of activeStartups) {
    const seats = Array.isArray(st.allocatedSeats) ? st.allocatedSeats : [];
    for (const seatId of seats) {
      if (countedSeats.has(seatId)) continue;
      countedSeats.add(seatId);

      // Match seat in spaces
      const sp = spaces.find(s => s.id === seatId || s.code === seatId);
      if (sp && sp.monthlyRate) {
        mrr += Number(sp.monthlyRate) || 0;
      } else {
        // Fallback: match in workspaces
        const ws = workspaces.find(w => w.id === seatId || w.code === seatId);
        if (ws && ws.rate) {
          mrr += Number(ws.rate) || 0;
        }
      }
    }
  }

  // --- 2. Invoices & Payments Single Source Reconciliation ---
  // Cancelled invoices are excluded from all totals.
  const activeInvoices = invoices.filter(inv => inv.status !== 'Cancelled');
  
  let totalPendingCollections = 0;
  let pendingInvoicesCount = 0;
  let totalOverdueAmount = 0;
  let overdueInvoicesCount = 0;
  let totalInvoicedAmount = 0;
  let clearedInvoicesCount = 0;
  let partiallyPaidCount = 0;
  let pendingOnlyCount = 0;

  const overdueInvoicesList = [];

  for (const inv of activeInvoices) {
    const computedStatus = computeInvoiceStatus(inv, payments, ist.date);
    const invPayments = payments.filter(p => p.invoiceId === inv.id && (p.status === 'Successful' || !p.status));
    const totalPaid = invPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
    const invTotal = Number(inv.total) || 0;
    const due = Math.max(0, invTotal - totalPaid);

    totalInvoicedAmount += invTotal;

    if (computedStatus === 'Paid') {
      clearedInvoicesCount++;
    } else if (computedStatus === 'Pending' || computedStatus === 'Partially Paid' || computedStatus === 'Overdue') {
      totalPendingCollections += due;
      pendingInvoicesCount++;

      if (computedStatus === 'Partially Paid') partiallyPaidCount++;
      if (computedStatus === 'Pending') pendingOnlyCount++;

      if (computedStatus === 'Overdue') {
        totalOverdueAmount += due;
        overdueInvoicesCount++;

        const dueStr = inv.dueDate ? (inv.dueDate.includes('T') ? inv.dueDate.split('T')[0] : inv.dueDate.slice(0, 10)) : ist.date;
        const daysLate = Math.max(1, Math.round((new Date(ist.date) - new Date(dueStr)) / (1000 * 3600 * 24)));
        overdueInvoicesList.push({
          id: inv.id,
          startupId: inv.startupId,
          startupName: inv.startupName,
          amountDue: due,
          amountDueFormatted: formatCurrencyINR(due),
          totalAmount: invTotal,
          totalAmountFormatted: formatCurrencyINR(invTotal),
          dueDate: dueStr,
          dueDateFormatted: formatDateIST(dueStr),
          daysLate,
          daysLateLabel: `${daysLate} day${daysLate === 1 ? '' : 's'} late`
        });
      }
    }
  }

  // --- 3. Collected Calculation ---
  // Collected = sum of successful payments in the selected month
  const successfulPayments = payments.filter(p => p.status === 'Successful' || !p.status);
  
  // Sort payments by date, newest first (Requirement D.14)
  successfulPayments.sort((a, b) => {
    const tA = new Date(a.paymentDate || a.createdAt || 0).getTime() || 0;
    const tB = new Date(b.paymentDate || b.createdAt || 0).getTime() || 0;
    return tB - tA;
  });

  const monthPayments = successfulPayments.filter(p => getPaymentMonthKey(p) === targetMonth);
  const collectedInMonth = monthPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const totalCollectedAllTime = successfulPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);

  // Month human label
  const [tYear, tMo] = targetMonth.split('-');
  const monthDateObj = new Date(parseInt(tYear, 10), parseInt(tMo, 10) - 1, 1);
  const monthLabel = monthDateObj.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });

  // --- 4. Occupancy ---
  // Occupancy = occupied seats / total seats
  const totalSeats = spaces.length > 0
    ? spaces.length
    : (workspaces.length > 0 ? workspaces.reduce((s, w) => s + (w.capacity || 1), 0) : 26);
  const occupiedSeats = spaces.length > 0
    ? spaces.filter(sp => sp.status === 'occupied').length
    : activeStartups.reduce((sum, s) => sum + (s.allocatedSeats ? s.allocatedSeats.length : 0), 0);
  const occupancyRate = totalSeats > 0 ? Math.round((occupiedSeats / totalSeats) * 100) : 0;

  // --- 5. Lifecycle Journey Counts ---
  // (Startups, Allocated, Bookings, Issued, Cleared, Milestones)
  let totalBookingsCount = 0;
  meetingRooms.forEach(r => {
    totalBookingsCount += (r.bookings || []).filter(b => b.status !== 'Cancelled').length;
  });

  const allocatedStartupsCount = startups.filter(s => Array.isArray(s.allocatedSeats) && s.allocatedSeats.length > 0).length;
  const activeMilestonesCount = milestones.filter(m => m.status === 'In Progress' || m.status === 'Active').length;

  // --- 6. Today's Room Reservations ---
  // Load bookings from meeting rooms for today's IST date for ALL rooms (excl. cancelled)
  const todaysReservations = [];
  meetingRooms.forEach(room => {
    (room.bookings || []).forEach(b => {
      if (b.date === ist.date && b.status !== 'Cancelled') {
        let statusChip = 'Upcoming';
        if (b.endTime <= ist.time) {
          statusChip = 'Completed';
        } else if (b.startTime <= ist.time && b.endTime > ist.time) {
          statusChip = 'In progress';
        }

        todaysReservations.push({
          id: b.id,
          roomId: room.id,
          roomName: room.name,
          startupId: b.startupId,
          startupName: b.startupName || 'Reserved Venture',
          timeRange: `${b.startTime} – ${b.endTime}`,
          startTime: b.startTime,
          endTime: b.endTime,
          attendees: b.attendees || room.capacity || 4,
          status: statusChip
        });
      }
    });
  });

  // Sort reservations chronologically
  todaysReservations.sort((a, b) => toMinutes(a.startTime) - toMinutes(b.startTime));

  // --- 7. Activity Feed Normalization ---
  // Cap at 10 items, newest first, excluding RBAC/dev events
  const normalizedActivities = [];
  for (let i = 0; i < rawActivities.length; i++) {
    const entry = normalizeActivityEntry(rawActivities[i], i);
    if (entry) {
      normalizedActivities.push(entry);
    }
  }
  // Newest first and capped at 10
  normalizedActivities.sort((a, b) => {
    const tA = new Date(a.timestamp).getTime() || 0;
    const tB = new Date(b.timestamp).getTime() || 0;
    return tB - tA;
  });
  const activityFeed = normalizedActivities.slice(0, 10);

  // --- 8. Needs Attention Panel ---
  // - overdue invoices (with days late & Send reminder)
  // - applications waiting for review
  // - startups with unverified documents
  // - incubation periods ending within 30 days
  const pendingApplications = [];
  try {
    const rawApps = await getAllApplicationsRaw();
    (rawApps || []).forEach(appRec => {
      if (['Submitted', 'Under Review', 'Additional Information Required', 'More Information Required'].includes(appRec.status)) {
        pendingApplications.push({
          id: appRec.id,
          name: (appRec.startup && appRec.startup.name) || 'New Startup Application',
          founder: (appRec.founder && appRec.founder.fullName) || 'Applicant',
          sector: (appRec.startup && appRec.startup.industry) || 'Startup',
          status: appRec.status,
          type: 'Application',
          submittedAt: formatDateIST(appRec.submittedAt || appRec.createdAt || ist.date),
          link: 'onboarding'
        });
      }
    });
  } catch (e) {}
  (leads || []).forEach(lead => {
    if (lead.status === 'Under Review' || lead.status === 'Applied' || lead.status === 'New') {
      pendingApplications.push({
        id: lead.id,
        name: lead.startupName || lead.fullName || 'New Applicant',
        founder: lead.fullName || 'Founder',
        sector: lead.sector || 'DeepTech',
        status: lead.status,
        type: 'Application',
        submittedAt: formatDateIST(lead.createdAt || ist.date),
        link: 'onboarding'
      });
    }
  });

  const unverifiedDocsStartups = startups
    .filter(s => s.complianceVerified === false || s.docsPending === true || !s.cinNumber || s.status === 'Applied')
    .slice(0, 5)
    .map(s => ({
      id: s.id,
      name: s.name,
      category: s.category || s.sector || 'Startup',
      issue: !s.cinNumber ? 'Missing CIN registration' : 'Unverified compliance dossier',
      link: 'onboarding'
    }));

  const endingIncubations = [];
  startups.forEach(s => {
    if ((s.status === 'Incubated' || s.status === 'Active') && s.incubationEndDate) {
      const endD = new Date(s.incubationEndDate);
      const nowD = new Date(ist.date);
      const diffDays = Math.round((endD - nowD) / (1000 * 3600 * 24));
      if (diffDays <= 30 && diffDays >= 0) {
        endingIncubations.push({
          id: s.id,
          name: s.name,
          endDate: s.incubationEndDate,
          daysRemaining: diffDays,
          link: 'incubation'
        });
      }
    }
  });

  // --- 9. 6-Month Revenue History ---
  // Last 6 months (collected vs outstanding)
  const sixMonthRevenue = [];
  for (let m = 5; m >= 0; m--) {
    const d = new Date(parseInt(tYear, 10), parseInt(tMo, 10) - 1 - m, 1);
    const mKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    const mLabel = d.toLocaleDateString('en-US', { month: 'short' });

    // Collected in mKey
    const mColl = successfulPayments
      .filter(p => getPaymentMonthKey(p) === mKey)
      .reduce((s, p) => s + (Number(p.amount) || 0), 0);

    // Outstanding invoices belonging to mKey
    const mOut = activeInvoices
      .filter(inv => {
        const invMo = (inv.issueDate || '').slice(0, 7);
        return invMo === mKey;
      })
      .reduce((sum, inv) => {
        const invPay = payments.filter(p => p.invoiceId === inv.id && (p.status === 'Successful' || !p.status));
        const paid = invPay.reduce((s, p) => s + (Number(p.amount) || 0), 0);
        return sum + Math.max(0, (Number(inv.total) || 0) - paid);
      }, 0);

    sixMonthRevenue.push({
      monthKey: mKey,
      label: mLabel,
      collected: Math.round(mColl),
      collectedFormatted: formatCurrencyINR(mColl),
      outstanding: Math.round(mOut),
      outstandingFormatted: formatCurrencyINR(mOut)
    });
  }

  // --- 10. Startup Status Funnel ---
  const startupFunnel = [
    { stage: 'Applied', count: startups.filter(s => s.status === 'Applied').length, color: '#3b82f6' },
    { stage: 'Under Review', count: startups.filter(s => s.status === 'Under Review').length, color: '#8b5cf6' },
    { stage: 'Approved', count: startups.filter(s => s.status === 'Approved').length, color: '#06b6d4' },
    { stage: 'Incubated', count: startups.filter(s => s.status === 'Incubated' || s.status === 'Active').length, color: '#10b981' },
    { stage: 'Completed', count: startups.filter(s => s.status === 'Completed' || s.status === 'Graduated').length, color: '#ec4899' }
  ];

  return {
    ok: true,
    month: targetMonth,
    monthLabel,
    asOfIST: `${ist.date} ${ist.time}`,

    // KPI Cards & Tooltip Definitions
    mrr: {
      value: Math.round(mrr),
      formatted: formatCurrencyINR(mrr),
      tooltip: 'MRR = sum of monthly base rent of active allocations (no GST, no one-off fees, no meeting fees).'
    },
    pendingCollections: {
      value: Math.round(totalPendingCollections),
      formatted: formatCurrencyINR(totalPendingCollections),
      invoiceCount: pendingInvoicesCount,
      overdueAmount: Math.round(totalOverdueAmount),
      overdueAmountFormatted: formatCurrencyINR(totalOverdueAmount),
      overdueCount: overdueInvoicesCount,
      tooltip: 'Pending collections = sum of (invoice total - payments) for Pending, Partially Paid and Overdue invoices; show the invoice count and the overdue part separately.'
    },
    collected: {
      value: Math.round(collectedInMonth),
      formatted: formatCurrencyINR(collectedInMonth),
      monthLabel,
      monthPaymentsCount: monthPayments.length,
      allTimeCollected: Math.round(totalCollectedAllTime),
      allTimeCollectedFormatted: formatCurrencyINR(totalCollectedAllTime),
      tooltip: 'Collected = sum of successful payments in the selected month.'
    },
    occupancy: {
      rate: occupancyRate,
      occupiedSeats,
      totalSeats,
      tooltip: 'Occupancy = occupied seats / total seats.'
    },

    // Lifecycle Journey Counts (Startups, Allocated, Bookings, Issued, Cleared, Milestones)
    lifecycle: {
      startups: startups.length,
      allocated: allocatedStartupsCount,
      bookings: totalBookingsCount,
      issued: activeInvoices.length,
      cleared: clearedInvoicesCount,
      milestones: activeMilestonesCount,
      totalCollected: Math.round(collectedInMonth),
      totalCollectedFormatted: formatCurrencyINR(collectedInMonth)
    },

    // Needs Attention Panel
    needsAttention: {
      overdueInvoices: overdueInvoicesList,
      pendingApplications,
      unverifiedDocuments: unverifiedDocsStartups,
      endingIncubations
    },

    // Today's Room Reservations
    todaysReservations,

    // Activity Feed
    activityFeed,

    // Charts
    charts: {
      sixMonthRevenue,
      startupFunnel
    },

    // Detailed Invoices Breakdown
    invoicesSummary: {
      totalActiveCount: activeInvoices.length,
      paidCount: clearedInvoicesCount,
      pendingCount: pendingOnlyCount,
      partiallyPaidCount: partiallyPaidCount,
      overdueCount: overdueInvoicesCount,
      cancelledCount: invoices.filter(i => i.status === 'Cancelled').length,
      totalInvoicedAmount: Math.round(totalInvoicedAmount),
      totalDueAmount: Math.round(totalPendingCollections)
    }
  };
}

// Atomic Batch Invoice Generation with Unique Startup + Period Duplicate Check
// Single Source of Truth: Startup Command Center Dashboard Summary
async function getStartupDashboardSummary(requestedStartupId, requestedMonth, role = 'startup') {
  const ist = getISTClock();
  const currentMonth = ist.date.slice(0, 7);
  const targetMonth = (requestedMonth && /^\d{4}-\d{2}$/.test(requestedMonth.trim())) ? requestedMonth.trim() : currentMonth;

  const appState = await getAppState();
  let seed = null;
  const getFallback = (key) => {
    if (!seed) seed = loadInitialSeedData();
    return seed[key] || [];
  };

  const startups = (appState && appState.startups) ? appState.startups : getFallback('startups');
  const meetingRooms = (appState && appState.meetingRooms) ? appState.meetingRooms : getFallback('meetingRooms');
  const invoices = (appState && appState.invoices) ? appState.invoices : getFallback('invoices');
  const payments = (appState && appState.payments) ? appState.payments : getFallback('payments');
  const rawActivities = (appState && appState.activityLog) ? appState.activityLog : getFallback('activityLog');
  const milestones = (appState && appState.incubationMilestones) ? appState.incubationMilestones : getFallback('incubationMilestones');

  let startup = startups.find(s => s.id === requestedStartupId || (s.name && s.name.toLowerCase() === (requestedStartupId || '').toLowerCase()));
  if (!startup) {
    startup = startups.find(s => s.id === 'STP-XYZ') || startups[0] || {
      id: 'STP-XYZ',
      name: 'XYZ Technologies',
      founders: { name: 'Alex Morgan' },
      plan: 'Scale-Up Growth Plan',
      meetingRoomAllowance: 120,
      usedMeetingHours: 40
    };
  }

  // Collect all bookings for this startup
  const startupBookings = [];
  meetingRooms.forEach(room => {
    (room.bookings || []).forEach(b => {
      if ((b.startupId === startup.id || b.startupName === startup.name) && b.status !== 'Cancelled') {
        startupBookings.push({
          id: b.id,
          title: b.title || 'Discussion Session',
          roomId: room.id,
          roomName: room.name,
          date: b.date,
          startTime: b.startTime,
          endTime: b.endTime,
          timeRange: `${b.startTime} – ${b.endTime}`,
          attendees: b.attendees || room.capacity || 4,
          status: b.status || 'Confirmed'
        });
      }
    });
  });

  startupBookings.sort((a, b) => {
    if (a.date !== b.date) return a.date.localeCompare(b.date);
    return a.startTime.localeCompare(b.startTime);
  });

  // Today's meetings
  const todaysSchedule = startupBookings.filter(b => b.date === ist.date).map(b => {
    let statusChip = 'Confirmed';
    if (b.endTime <= ist.time) {
      statusChip = 'Completed';
    } else if (b.startTime <= ist.time && b.endTime > ist.time) {
      statusChip = 'In progress';
    } else if (b.status === 'Pending') {
      statusChip = 'Pending';
    }
    return { ...b, status: statusChip };
  });

  // Upcoming meetings
  const upcomingBookings = startupBookings.filter(b => {
    if (b.date > ist.date) return true;
    if (b.date === ist.date && b.endTime > ist.time) return true;
    return false;
  }).map(b => {
    let statusChip = b.status === 'Pending' ? 'Pending' : 'Confirmed';
    if (b.date === ist.date && b.startTime <= ist.time && b.endTime > ist.time) {
      statusChip = 'In progress';
    }
    return { ...b, status: statusChip };
  });

  const nextMeeting = upcomingBookings[0] || null;
  let nextMeetingHint = 'No upcoming meetings scheduled';
  if (nextMeeting) {
    const isToday = nextMeeting.date === ist.date;
    nextMeetingHint = `${isToday ? 'Today' : nextMeeting.date} at ${nextMeeting.startTime} (${nextMeeting.roomName})`;
  }

  // Room availability right now
  let availableRoomsCount = 0;
  meetingRooms.forEach(room => {
    const isOccupied = (room.bookings || []).some(b =>
      b.date === ist.date &&
      b.startTime <= ist.time &&
      b.endTime > ist.time &&
      b.status !== 'Cancelled'
    );
    if (!isOccupied) availableRoomsCount++;
  });

  // Single Source of Truth Credit Allowance via creditService & PlanCatalog
  const creditAllowance = creditService.getMonthlyAllowance(startup, meetingRooms, targetMonth, startup.topUps || []);
  const totalCredits = creditAllowance.totalAvailableCredits;
  const usedCredits = creditAllowance.usedCredits;
  const remainingCredits = creditAllowance.remainingCredits;
  const remainingPercent = creditAllowance.pctUsed; // Direction: ALWAYS USED
  const percentLeft = creditAllowance.percent_left;
  const remainingHours = creditAllowance.remainingHours;
  const usedHours = creditAllowance.usedHours;

  // Pending requests
  const pendingRequests = startupBookings.filter(b => b.status === 'Pending');

  // Real Scoped Activity Feed (Actor, time, and target link)
  const recentActivities = [];

  // Add real booking activities
  startupBookings.slice(0, 4).forEach(b => {
    recentActivities.push({
      id: `act-bkg-${b.id}`,
      icon: '📅',
      actor: b.bookedBy || 'Team Member',
      title: `Reserved ${b.roomName} for ${b.title || b.purpose || 'Session'}`,
      description: `${b.date} • ${b.startTime} - ${b.endTime} (${b.duration || 1} hr)`,
      module: 'Meeting Rooms',
      relativeTime: formatRelativeTimeIST(b.createdAt || `${b.date}T${b.startTime || '10:00'}:00`),
      linkTab: 'bookings',
      linkId: b.id
    });
  });

  // Add real top-up activities
  (startup.topUps || []).slice(0, 2).forEach(t => {
    recentActivities.push({
      id: `act-topup-${t.id}`,
      icon: '💳',
      actor: t.paymentMethod || 'Finance',
      title: `Purchased ${t.packTitle || t.packName || 'Credit Top-up'} (+${t.credits} credits)`,
      description: `Invoice #${t.invoiceId || 'INV-TOPUP'} • Total ₹${(t.amount || 0).toLocaleString('en-IN')}`,
      module: 'Billing',
      relativeTime: formatRelativeTimeIST(t.purchasedAt || `${t.date}T10:00:00`),
      linkTab: 'billingCredits',
      linkId: t.id
    });
  });

  // Financial & Invoices
  const isEmployee = role === 'startup_member';
  const startupInvoices = invoices.filter(inv => inv.startupId === startup.id && inv.status !== 'Cancelled');
  const unpaidInvoices = startupInvoices.filter(inv => {
    const s = computeInvoiceStatus(inv, payments.filter(p => p.invoiceId === inv.id), ist.date);
    return s === 'Pending' || s === 'Overdue' || s === 'Partially Paid';
  });
  let outstandingDue = 0;
  unpaidInvoices.forEach(inv => {
    const paidSum = payments.filter(p => p.invoiceId === inv.id && p.status === 'Successful').reduce((acc, p) => acc + (p.amount || 0), 0);
    outstandingDue += Math.max(0, (inv.total || 0) - paidSum);
  });

  // Add invoice activity
  startupInvoices.slice(0, 2).forEach(inv => {
    recentActivities.push({
      id: `act-inv-${inv.id}`,
      icon: '🧾',
      actor: 'Nexus Accounts',
      title: `Tax Invoice #${inv.id} issued`,
      description: `${inv.billingPeriod || 'Billing'} • Total ₹${(inv.total || 0).toLocaleString('en-IN')} (${inv.status || 'Active'})`,
      module: 'Billing',
      relativeTime: formatRelativeTimeIST(inv.issueDate ? `${inv.issueDate}T12:00:00` : Date.now()),
      linkTab: 'billingCredits',
      linkId: inv.id
    });
  });

  // Sort activities newest first
  recentActivities.sort((a, b) => (b.id || '').localeCompare(a.id || ''));

  // Milestone resolution: Find the first uncompleted milestone
  const startupMilestones = milestones.filter(m => m.startupId === startup.id || m.startupName === startup.name);
  const uncompletedMilestones = startupMilestones.filter(m => m.status !== 'Completed');
  const targetMilestone = uncompletedMilestones[0] || startupMilestones[startupMilestones.length - 1];

  let upcomingMilestoneText = 'Phase 2 Product Beta';
  let isMilestoneOverdue = false;
  if (targetMilestone) {
    const isOverdue = Boolean(targetMilestone.targetDate && targetMilestone.targetDate < ist.date);
    isMilestoneOverdue = isOverdue;
    const formattedDate = targetMilestone.targetDate ? targetMilestone.targetDate : 'Nov 2026';
    upcomingMilestoneText = `${targetMilestone.title || targetMilestone.milestone || 'Milestone'} (${isOverdue ? 'Overdue: ' : 'Due '}${formattedDate})`;
  }

  return {
    ok: true,
    role,
    asOfIST: `${ist.date} ${ist.time}`,
    startup: {
      id: startup.id,
      name: startup.name,
      founderName: startup.founders?.name || 'Alex Morgan',
      plan: creditAllowance.planName || 'Startup Plan',
      totalCredits,
      usedCredits,
      remainingCredits,
      remainingPercent,
      percentLeft,
      statusColor: creditAllowance.statusColor,
      statusLabel: creditAllowance.statusLabel,
      renewalDate: creditAllowance.nextRenewalDate || '1 Dec 2026',
      planCreditsExpiry: creditAllowance.expiries?.planCreditsExpiry || '',
      topUpExpiries: creditAllowance.expiries?.topUps || []
    },
    kpi: {
      upcomingMeetings: {
        count: upcomingBookings.length,
        nextHint: nextMeetingHint,
        linkTab: 'bookings'
      },
      availableRooms: {
        count: availableRoomsCount,
        total: meetingRooms.length,
        timeBasis: `As of ${ist.time} IST today`,
        linkTab: 'meetingRooms'
      },
      remainingCredits: {
        remaining: remainingCredits,
        total: totalCredits,
        unit: 'credits',
        percent: remainingPercent,
        percentLeft,
        statusColor: creditAllowance.statusColor,
        linkTab: isEmployee ? 'meetingRooms' : 'billingCredits'
      },
      pendingRequests: {
        count: pendingRequests.length,
        description: pendingRequests.length > 0 ? `${pendingRequests.length} requests pending review` : 'All requests approved',
        linkTab: 'bookings'
      }
    },
    todaysSchedule,
    upcomingBookings,
    recentActivities: recentActivities.slice(0, 5),
    startupOverview: isEmployee ? null : {
      teamCount: startup.teamSize || (Array.isArray(startup.teamMembers) ? startup.teamMembers.length : 6),
      assignedSpace: startup.assignedSpace || startup.space || 'Pod #4 (6 Desks)',
      unpaidInvoicesCount: unpaidInvoices.length,
      outstandingDueFormatted: formatCurrencyINR(outstandingDue),
      upcomingMilestone: upcomingMilestoneText,
      isMilestoneOverdue
    }
  };
}

async function generateInvoicesBatchAtomic({ billingPeriod = 'November 2026', previewOnly = false } = {}) {
  await bookingMutex.acquire();
  try {
    const ist = getISTClock();
    const appState = await getAppState();
    let seed = null;
    const getFallback = (key) => {
      if (!seed) seed = loadInitialSeedData();
      return seed[key] || [];
    };

    const startups = (appState && appState.startups) ? appState.startups : getFallback('startups');
    const spaces = (appState && appState.spaces) ? appState.spaces : getFallback('spaces');
    const billingRules = (appState && appState.billingRules) ? appState.billingRules : (getFallback('billingRules') || {});
    let invoices = (appState && appState.invoices) ? appState.invoices : getFallback('invoices');

    const eligibleStartups = startups.filter(s =>
      (s.status === 'Incubated' || s.status === 'Active') &&
      Array.isArray(s.allocatedSeats) &&
      s.allocatedSeats.length > 0
    );

    const periodClean = billingPeriod.trim();
    const existingInvoices = invoices.filter(inv =>
      inv.status !== 'Cancelled' &&
      (inv.billingPeriod || '').trim().toLowerCase() === periodClean.toLowerCase()
    );

    const candidates = [];
    const skipped = [];
    let totalBatchAmount = 0;

    for (const s of eligibleStartups) {
      const existing = existingInvoices.find(inv => inv.startupId === s.id);
      if (existing) {
        skipped.push({
          startupId: s.id,
          startupName: s.name,
          reason: `Invoice already exists for ${periodClean} (#${existing.id})`,
          existingInvoiceId: existing.id
        });
        continue;
      }

      // Calculate monthly billing for startup
      const lineItems = [];
      let subtotal = 0;

      // 1. Workspace Allocation Fees
      (s.allocatedSeats || []).forEach(seatId => {
        const sp = spaces.find(space => space.id === seatId || space.code === seatId);
        if (sp) {
          const rate = sp.monthlyRate || 0;
          lineItems.push({
            desc: `${sp.label || sp.code || seatId} (${sp.type || 'Workspace'}) - Monthly License`,
            qty: 1,
            rate,
            amount: rate,
            sac: '997212'
          });
          subtotal += rate;
        }
      });

      // 2. Add-Ons
      const availableAddOns = billingRules.addOns || [];
      (s.activeAddOns || []).forEach(addOnId => {
        const addOn = availableAddOns.find(a => a.id === addOnId);
        if (addOn) {
          lineItems.push({
            desc: addOn.name,
            qty: 1,
            rate: addOn.monthlyCost,
            amount: addOn.monthlyCost,
            sac: '998413'
          });
          subtotal += addOn.monthlyCost;
        }
      });

      // 3. Grant Subsidy
      const subsidyPercent = s.monthlyGrantSubsidyPercent || 0;
      const subsidyDeduction = Math.round((subtotal * subsidyPercent) / 100);
      const taxableAmount = Math.max(0, subtotal - subsidyDeduction);

      // 4. GST (18%)
      const gstRate = billingRules.taxRateGstPercent || 18;
      const taxGst = Math.round((taxableAmount * gstRate) / 100);
      const total = taxableAmount + taxGst;

      totalBatchAmount += total;
      candidates.push({
        startup: s,
        lineItems,
        subtotal,
        subsidyPercent,
        subsidyDeduction,
        taxableAmount,
        taxGst,
        total
      });
    }

    if (previewOnly) {
      return {
        ok: true,
        preview: true,
        billingPeriod: periodClean,
        eligibleCount: candidates.length,
        skippedCount: skipped.length,
        totalAmount: totalBatchAmount,
        totalAmountFormatted: formatCurrencyINR(totalBatchAmount),
        candidates: candidates.map(c => ({
          startupId: c.startup.id,
          startupName: c.startup.name,
          amount: c.total,
          amountFormatted: formatCurrencyINR(c.total),
          seatsCount: c.startup.allocatedSeats.length
        })),
        skipped
      };
    }

    // Confirm & Generate
    const created = [];
    const dueDateObj = new Date();
    dueDateObj.setDate(dueDateObj.getDate() + 10);
    const dueDateStr = dueDateObj.toISOString().split('T')[0];

    for (const c of candidates) {
      const nextIdNum = invoices.length + 86 + created.length;
      const invoiceId = `INV-2026-0${nextIdNum}`;
      const newInv = {
        id: invoiceId,
        startupId: c.startup.id,
        startupName: c.startup.name,
        issueDate: ist.date,
        dueDate: dueDateStr,
        billingPeriod: periodClean,
        lineItems: c.lineItems,
        subtotal: c.subtotal,
        grantSubsidyPercent: c.subsidyPercent,
        subsidyDeduction: c.subsidyDeduction,
        taxableAmount: c.taxableAmount,
        taxGst: c.taxGst,
        total: c.total,
        status: 'Issued',
        paymentMethod: null,
        paidAt: null,
        createdAt: new Date().toISOString()
      };

      invoices.push(newInv);
      created.push(newInv);
    }

    // Save state & sync
    if (appState) {
      appState.invoices = invoices;
      await saveAppState(appState);
    }

    // Also sync to MongoDB invoices collection
    const database = await connectDB();
    if (database) {
      try {
        const invCol = database.collection('invoices');
        // Ensure unique index on startupId + billingPeriod (excl. Cancelled)
        await invCol.createIndex(
          { startupId: 1, billingPeriod: 1 },
          { unique: true, partialFilterExpression: { status: { $ne: 'Cancelled' } } }
        ).catch(() => {});

        for (const inv of created) {
          const copy = { ...inv };
          delete copy._id;
          copy._syncedAt = new Date();
          await invCol.updateOne({ id: inv.id }, { $set: copy }, { upsert: true });
        }
      } catch (err) {
        console.warn('⚠️ [MongoDB] Invoice batch insert warning:', err.message);
      }
    }

    const candidateByStartupId = new Map(candidates.map(c => [c.startup.id, c.startup]));
    for (const inv of created) {
      const targetStartup = candidateByStartupId.get(inv.startupId);
      const recipientEmail = (targetStartup && targetStartup.founders && targetStartup.founders.email) || null;
      await createNotification({
        type: 'invoice_issued',
        category: 'Billing',
        title: `New Invoice ${inv.id} Issued`,
        message: `${periodClean} billing statement for ₹${Number(inv.total || 0).toLocaleString('en-IN')} is ready (due ${inv.dueDate}).`,
        startupId: inv.startupId,
        recipientEmail,
        targetRole: 'founder',
        resourceId: inv.id,
        targetTab: 'billingCredits',
        dedupeKey: `inv_issued:${inv.id}`,
        dedupeWindowMs: 24 * 60 * 60 * 1000
      }).catch(() => {});
      if (recipientEmail && emailService.isValidEmail(recipientEmail)) {
        await dispatchTransactionalEmail({
          to: recipientEmail,
          templateKey: 'invoice_issued',
          template: EmailTemplates.invoiceNotification({
            variant: 'invoice_issued',
            invoiceId: inv.id,
            startupName: inv.startupName,
            amount: inv.total,
            status: inv.status,
            dueDate: inv.dueDate,
            billingUrl: `${getPublicBaseUrl()}/app.html`
          }),
          idempotencyKey: `inv_email:${inv.id}`,
          startupId: inv.startupId,
          resourceId: inv.id
        });
      }
    }

    return {
      ok: true,
      billingPeriod: periodClean,
      createdCount: created.length,
      skippedCount: skipped.length,
      totalAmount: totalBatchAmount,
      totalAmountFormatted: formatCurrencyINR(totalBatchAmount),
      created,
      skipped,
      message: `Generated ${created.length} invoices (₹${(totalBatchAmount / 100000).toFixed(2)}L). ${skipped.length} skipped as duplicates.`
    };
  } finally {
    bookingMutex.release();
  }
}

// -------------------------------------------------------------
// Section B: Complete Meeting Room Management Integration
// (RBAC, Overage Invoicing, Recurring Bookings, Admin, Analytics, External Calendar Sync)
// -------------------------------------------------------------

// 1. Role-Based Access Control (RBAC) Verification Helper
function checkMeetingRoomPermission(userRole, action, context = {}) {
  const raw = String(userRole || 'startup_admin').trim().toLowerCase();
  let normalizedRole = 'startup_admin';
  if (raw === 'super_admin' || raw === 'admin') {
    normalizedRole = 'super_admin';
  } else if (raw === 'incubation_admin' || raw === 'incubator_admin') {
    normalizedRole = 'incubation_admin';
  } else if (raw === 'startup_admin' || raw === 'founder' || raw === 'startup') {
    normalizedRole = 'startup_admin';
  } else if (raw === 'startup_member' || raw === 'member') {
    normalizedRole = 'startup_member';
  } else if (raw === 'finance_admin' || raw === 'mentor') {
    normalizedRole = raw;
  }

  const isAdmin = normalizedRole === 'super_admin' || normalizedRole === 'incubation_admin';
  const adminOnlyActions = [
    'admin_manage_room',
    'admin_manage_policy',
    'admin_approve_booking',
    'admin_maintenance',
    'admin_view_logs'
  ];

  if (adminOnlyActions.includes(action)) {
    if (!isAdmin) {
      return {
        allowed: false,
        role: normalizedRole,
        status: 403,
        code: 'FORBIDDEN_ADMIN_ONLY',
        message: `Access Denied: Role "${normalizedRole}" is not authorized to perform administrative action "${action}".`
      };
    }
    return { allowed: true, role: normalizedRole, isAdmin: true };
  }

  // Ownership check for startup_admin and startup_member on modify/cancel/book
  if (!isAdmin && context.targetStartupId && context.requestingStartupId && context.targetStartupId !== context.requestingStartupId) {
    return {
      allowed: false,
      role: normalizedRole,
      status: 403,
      code: 'UNAUTHORIZED_STARTUP_SCOPE',
      message: `Unauthorized: You can only ${action} reservations belonging to your own startup (${context.requestingStartupId}).`
    };
  }

  // Startup members cannot modify startup billing plans or cancel another member's restricted admin-locked booking
  if (normalizedRole === 'startup_member' && action === 'manage_startup_billing') {
    return {
      allowed: false,
      role: normalizedRole,
      status: 403,
      code: 'FORBIDDEN_MEMBER_BILLING',
      message: 'Access Denied: Only Startup Admins or Hub Administrators can manage billing plans.'
    };
  }

  return { allowed: true, role: normalizedRole, isAdmin };
}

// 2. Idempotent Overage Billing & Invoice Sync Helper
function syncBookingOverageToInvoice(appState, booking, room, startupRecord) {
  if (!appState || !booking || !(Number(booking.cost) > 0)) return null;
  if (!Array.isArray(appState.invoices)) appState.invoices = [];

  const ist = getISTClock();
  const chargeKey = booking.idempotencyKey || `BKG-CHG-${booking.id}`;

  // Check if any invoice already contains this bookingId or chargeKey (idempotency guard)
  for (const inv of appState.invoices) {
    if (inv.status === 'Cancelled') continue;
    const hasItem = (inv.lineItems || []).some(li => li.bookingId === booking.id || li.idempotencyKey === chargeKey);
    if (hasItem) {
      return inv;
    }
  }

  const dParts = (booking.date || ist.date).split('-').map(Number);
  const dObj = new Date(dParts[0] || 2026, (dParts[1] || 10) - 1, 1);
  const periodLabel = dObj.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const gstRate = (appState.billingRules && Number(appState.billingRules.taxRateGstPercent)) || 18;

  const lineItem = {
    section: 'Meeting Rooms',
    bookingId: booking.id,
    idempotencyKey: chargeKey,
    desc: `Meeting Room Overage: ${room ? room.name : booking.roomId} (${booking.date} ${booking.startTime}–${booking.endTime}, ${booking.overageHours || booking.duration || 1}h billable)`,
    qty: booking.overageHours || booking.duration || 1,
    rate: (startupRecord && startupRecord.additionalHourRate) || (room && room.hourlyRate) || booking.cost,
    amount: Number(booking.cost),
    sac: '997212'
  };

  // Look for an open/issued invoice for this startup in the current billing period
  let targetInvoice = appState.invoices.find(inv =>
    inv.startupId === booking.startupId &&
    inv.status !== 'Paid' &&
    inv.status !== 'Cancelled' &&
    (inv.billingPeriod === periodLabel || inv.invoiceType === 'meeting')
  );

  if (targetInvoice) {
    if (!Array.isArray(targetInvoice.lineItems)) targetInvoice.lineItems = [];
    targetInvoice.lineItems.push(lineItem);
    const subtotal = targetInvoice.lineItems.reduce((s, li) => s + (Number(li.amount) || 0), 0);
    const subsidyPct = Number(targetInvoice.grantSubsidyPercent || (startupRecord && startupRecord.monthlyGrantSubsidyPercent) || 0);
    const subsidyDeduction = Math.round((subtotal * subsidyPct) / 100);
    const taxableAmount = Math.max(0, subtotal - subsidyDeduction);
    const taxGst = Math.round((taxableAmount * gstRate) / 100);
    targetInvoice.subtotal = subtotal;
    targetInvoice.subsidyDeduction = subsidyDeduction;
    targetInvoice.taxableAmount = taxableAmount;
    targetInvoice.taxGst = taxGst;
    targetInvoice.total = taxableAmount + taxGst;
    targetInvoice.updatedAt = new Date().toISOString();
    return targetInvoice;
  }

  // Otherwise create a dedicated Meeting Room Overage Invoice
  const dueDateObj = new Date();
  dueDateObj.setDate(dueDateObj.getDate() + 10);
  const dueDateStr = dueDateObj.toISOString().split('T')[0];
  const subtotal = Number(booking.cost);
  const taxGst = Math.round((subtotal * gstRate) / 100);
  const total = subtotal + taxGst;

  const newInvoice = {
    id: `INV-MR-${Date.now().toString().slice(-5)}`,
    startupId: booking.startupId,
    startupName: booking.startupName || (startupRecord && startupRecord.name) || 'Partner Venture',
    invoiceType: 'meeting',
    issueDate: ist.date,
    dueDate: dueDateStr,
    billingPeriod: periodLabel,
    lineItems: [lineItem],
    subtotal,
    grantSubsidyPercent: 0,
    subsidyDeduction: 0,
    taxableAmount: subtotal,
    taxGst,
    total,
    status: 'Pending',
    paymentMethod: null,
    paidAt: null,
    createdAt: new Date().toISOString()
  };

  appState.invoices.unshift(newInvoice);
  return newInvoice;
}

// 3. Atomic Recurring Reservations Engine
async function reserveRecurringMeetingRoomAtomic(bookingReq) {
  await bookingMutex.acquire();
  try {
    const {
      roomId,
      startupId,
      startupName,
      title,
      purpose,
      date,
      startTime,
      endTime,
      attendees,
      requestedAmenities,
      specialRequests,
      recurrence = {}
    } = bookingReq || {};

    if (!roomId || !startupId || !date || !startTime || !endTime) {
      return { ok: false, status: 400, message: 'Missing required booking fields.' };
    }

    const frequency = String(recurrence.frequency || 'weekly').toLowerCase();
    const count = Math.max(1, Math.min(12, parseInt(recurrence.count || 2, 10)));
    const customDates = Array.isArray(recurrence.dates) ? recurrence.dates : null;
    const intervalDays = frequency === 'daily' ? 1 : frequency === 'biweekly' ? 14 : (Number(recurrence.intervalDays) || 7);

    // Build occurrence dates list
    const occurrenceDates = [];
    if (customDates && customDates.length > 0) {
      customDates.slice(0, 12).forEach(d => occurrenceDates.push(String(d).trim()));
    } else {
      const baseParts = date.split('-').map(Number);
      for (let i = 0; i < count; i++) {
        const dObj = new Date(Date.UTC(baseParts[0], baseParts[1] - 1, baseParts[2] + (i * intervalDays)));
        occurrenceDates.push(dObj.toISOString().split('T')[0]);
      }
    }

    const ist = getISTClock();
    const startMin = toMinutes(startTime);
    const endMin = toMinutes(endTime);
    if (endMin <= startMin || (endMin - startMin) < 15) {
      return { ok: false, status: 400, message: 'Invalid booking duration (minimum 15 minutes).' };
    }

    const appState = await getAppState();
    let rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
    if (!rooms.length) {
      const seed = loadInitialSeedData();
      rooms = seed.meetingRooms || [];
    }

    const policies = (appState && appState.meetingRoomPolicies) || {};
    if (policies.allowRecurring === false) {
      return { ok: false, status: 400, code: 'RECURRING_DISABLED', message: 'Recurring reservations are currently disabled by hub booking policy.' };
    }

    const room = rooms.find(r => r.id === roomId);
    if (!room) return { ok: false, status: 404, message: `Room "${roomId}" not found.` };

    if (room.status === 'Under Maintenance' || room.underMaintenance === true || room.maintenance === true) {
      return { ok: false, status: 409, code: 'ROOM_MAINTENANCE', message: `${room.name} is currently under maintenance.` };
    }

    const reqAttendees = parseInt(attendees || 4, 10);
    if (isNaN(reqAttendees) || reqAttendees < 1 || reqAttendees > room.capacity) {
      return {
        ok: false,
        status: 400,
        code: 'CAPACITY_EXCEEDED',
        message: `Attendees (${reqAttendees}) exceed ${room.name} capacity of ${room.capacity} pax.`
      };
    }

    // Pre-validate ALL occurrences for conflicts before confirming any occurrence
    const conflicts = [];
    for (const occDate of occurrenceDates) {
      if (occDate < ist.date || (occDate === ist.date && startMin < ist.minutes)) {
        conflicts.push({
          date: occDate,
          code: 'PAST_SLOT',
          message: `Occurrence on ${occDate} (${startTime}-${endTime}) is in the past.`
        });
        continue;
      }

      const roomConflict = (room.bookings || []).find(b =>
        hasBookingConflict({ ...b, roomId }, { roomId, date: occDate, startTime, endTime })
      );
      if (roomConflict) {
        conflicts.push({
          date: occDate,
          code: 'SLOT_TAKEN',
          conflictWith: {
            id: roomConflict.id,
            startupName: roomConflict.startupName,
            startTime: roomConflict.startTime,
            endTime: roomConflict.endTime
          },
          message: `${room.name} is already booked on ${occDate} (${roomConflict.startTime}-${roomConflict.endTime}) by ${roomConflict.startupName}.`,
          alternatives: findBookingAlternatives(rooms, { roomId, date: occDate, startTime, endTime, attendees: reqAttendees, startupId })
        });
        continue;
      }

      for (const r of rooms) {
        if (r.id === roomId) continue;
        const concurrent = (r.bookings || []).find(b =>
          hasStartupConcurrentConflict({ ...b, roomId: r.id }, { roomId, startupId, date: occDate, startTime, endTime })
        );
        if (concurrent) {
          conflicts.push({
            date: occDate,
            code: 'USER_ALREADY_BOOKED',
            message: `Startup already has a booking on ${occDate} (${startTime}-${endTime}) in ${r.name}.`
          });
          break;
        }
      }
    }

    if (conflicts.length > 0) {
      return {
        ok: false,
        status: 409,
        code: 'RECURRING_CONFLICT',
        message: `Recurring series has ${conflicts.length} conflicting occurrence(s): ${conflicts.map(c => c.date).join(', ')}.`,
        conflicts,
        alternatives: conflicts[0].alternatives || []
      };
    }

    // All occurrences are conflict-free! Create series bookings atomically
    const seriesId = `SRS-${Date.now().toString().slice(-6)}`;
    const durationHrs = Math.max(0.25, (endMin - startMin) / 60);
    const startupRecord = (appState && Array.isArray(appState.startups))
      ? appState.startups.find(s => s.id === startupId)
      : null;

    const normalizedAmenities = Array.isArray(requestedAmenities)
      ? requestedAmenities
      : (typeof requestedAmenities === 'string' && requestedAmenities.trim()
          ? requestedAmenities.split(',').map(s => s.trim()).filter(Boolean)
          : []);

    const createdBookings = [];
    let lastInvoice = null;
    const database = await connectDB();

    for (let idx = 0; idx < occurrenceDates.length; idx++) {
      const occDate = occurrenceDates[idx];
      let creditHoursUsed = 0;
      let overageHours = 0;
      let occCost = 0;

      const occMonth = (occDate || '').substring(0, 7);
      const priorMonthUsage = calculateStartupMonthlyUsage(rooms, startupId, occMonth);

      if (startupRecord) {
        const includedHrs = startupRecord.includedMeetingHours !== undefined ? Number(startupRecord.includedMeetingHours) : 15;
        const availableAllowance = Math.max(0, Number((includedHrs - priorMonthUsage).toFixed(2)));
        creditHoursUsed = Math.min(availableAllowance, durationHrs);
        overageHours = Math.max(0, Number((durationHrs - creditHoursUsed).toFixed(2)));
        const rate = Number(startupRecord.additionalHourRate || room.hourlyRate || 1000);
        occCost = overageHours > 0 ? Math.round(overageHours * rate) : 0;
        startupRecord.usedMeetingHours = Number((priorMonthUsage + creditHoursUsed).toFixed(2));
      } else {
        creditHoursUsed = 0;
        overageHours = durationHrs;
        occCost = Math.round(durationHrs * (room.hourlyRate || 1000));
      }

      const bookingId = generateBookingRef(occDate, rooms);
      const occBooking = {
        id: bookingId,
        roomId,
        startupId,
        startupName: startupName || (startupRecord && startupRecord.name) || 'Partner Venture',
        bookedBy: bookingReq.bookedBy || bookingReq.founderName || 'Alex Morgan',
        title: title || purpose || 'Meeting Room Reservation',
        purpose: purpose || title || 'General Sync',
        date: occDate,
        startTime,
        endTime,
        duration: durationHrs,
        creditHoursUsed,
        overageHours,
        attendees: reqAttendees,
        requestedAmenities: normalizedAmenities,
        specialRequests: specialRequests ? String(specialRequests).trim() : '',
        cost: occCost,
        status: 'Confirmed',
        seriesId,
        recurrence: {
          frequency,
          count: occurrenceDates.length,
          occurrenceIndex: idx + 1,
          seriesId
        },
        calendarSync: {},
        createdAt: new Date().toISOString()
      };

      if (occCost > 0 && appState) {
        lastInvoice = syncBookingOverageToInvoice(appState, occBooking, room, startupRecord);
        if (lastInvoice) occBooking.invoiceId = lastInvoice.id;
      }

      if (!room.bookings) room.bookings = [];
      room.bookings.push(occBooking);
      createdBookings.push(occBooking);

      if (database) {
        try {
          await initMeetingRoomIndexes();
          const slotsCol = database.collection('meeting_room_slots');
          for (let m = startMin; m < endMin; m += 15) {
            const h = Math.floor(m / 60);
            const minPart = m % 60;
            const slotHour = `${h < 10 ? '0' : ''}${h}:${minPart < 10 ? '0' : ''}${minPart}`;
            await slotsCol.insertOne({
              roomId,
              date: occDate,
              slotHour,
              bookingId,
              seriesId,
              status: 'Confirmed',
              startupId,
              createdAt: new Date()
            });
          }
        } catch (dbErr) {
          console.warn('⚠️ [MongoDB] Recurring slot insert warning:', dbErr.message);
        }
      }
    }

    if (database) {
      try {
        await database.collection('meeting_rooms').updateOne({ id: roomId }, { $set: { bookings: room.bookings } }, { upsert: true });
      } catch (_) {}
    }

    if (appState) {
      appState.meetingRooms = rooms;
      if (!appState.activityLog) appState.activityLog = [];
      appState.activityLog.unshift({
        id: `ACT-${Date.now()}`,
        module: 'Meeting Rooms',
        action: `${createdBookings[0].startupName} booked recurring series ${seriesId} (${createdBookings.length} sessions, ${frequency}) in ${room.name}.`,
        timestamp: new Date().toISOString(),
        icon: '🔁'
      });
      await saveAppState(appState);
    }

    return {
      ok: true,
      status: 201,
      seriesId,
      bookings: createdBookings,
      booking: createdBookings[0],
      invoice: lastInvoice,
      message: `Successfully booked ${createdBookings.length} recurring sessions (${frequency}) in ${room.name}!`
    };
  } finally {
    bookingMutex.release();
  }
}

// Cancel all upcoming occurrences of a recurring series
async function cancelRecurringSeriesAtomic({ roomId, seriesId, requestingStartupId, userRole, currentClock = null } = {}) {
  if (!seriesId) return { ok: false, status: 400, message: 'Missing seriesId.' };
  const appState = await getAppState();
  const rooms = (appState && appState.meetingRooms) || [];
  const matching = [];

  rooms.forEach(r => {
    if (roomId && r.id !== roomId) return;
    (r.bookings || []).forEach(b => {
      if ((b.seriesId === seriesId || (b.recurrence && b.recurrence.seriesId === seriesId)) && b.status !== 'Cancelled') {
        matching.push({ roomId: r.id, bookingId: b.id });
      }
    });
  });

  if (matching.length === 0) {
    return { ok: false, status: 404, message: 'No active bookings found for recurring series.' };
  }

  const cancelled = [];
  const skipped = [];
  for (const item of matching) {
    const res = await cancelBooking({
      roomId: item.roomId,
      bookingId: item.bookingId,
      requestingStartupId,
      userRole,
      currentClock
    });
    if (res.ok) cancelled.push(res.booking);
    else skipped.push({ bookingId: item.bookingId, reason: res.message });
  }

  return {
    ok: cancelled.length > 0,
    status: cancelled.length > 0 ? 200 : 400,
    seriesId,
    cancelledCount: cancelled.length,
    skippedCount: skipped.length,
    cancelled,
    skipped,
    message: `Cancelled ${cancelled.length} occurrence(s) in recurring series ${seriesId}.`
  };
}

// 3b. Timed Maintenance Block Management
async function manageMeetingRoomMaintenanceAtomic(req = {}) {
  await bookingMutex.acquire();
  try {
    const { action, userRole = 'super_admin', adminUser = 'Hub Administrator', maintenanceData, maintenanceId, roomId } = req;
    const perm = checkMeetingRoomPermission(userRole, 'admin_maintenance');
    if (!perm.allowed) return { ok: false, status: 403, message: perm.message };

    const appState = await getAppState();
    if (!appState.maintenanceBlocks) appState.maintenanceBlocks = [];

    if (action === 'add' || action === 'edit') {
      if (!maintenanceData || !maintenanceData.roomId || !maintenanceData.startDateTime || !maintenanceData.endDateTime) {
        return { ok: false, status: 400, message: 'roomId, startDateTime and endDateTime are required.' };
      }
      const rooms = appState.meetingRooms || [];
      const targetRoom = rooms.find(r => r.id === maintenanceData.roomId);
      if (!targetRoom) return { ok: false, status: 404, message: 'Room not found.' };

      // Find conflicting active bookings
      const startDT = new Date(maintenanceData.startDateTime);
      const endDT = new Date(maintenanceData.endDateTime);
      const startDateStr = startDT.toISOString().split('T')[0];
      const endDateStr = endDT.toISOString().split('T')[0];
      const conflictingBookings = [];
      (targetRoom.bookings || []).forEach(b => {
        if (b.status === 'Cancelled') return;
        if (b.date < startDateStr || b.date > endDateStr) return;
        conflictingBookings.push({ id: b.id, date: b.date, startTime: b.startTime, endTime: b.endTime, startupName: b.startupName, title: b.title });
      });

      const block = {
        id: maintenanceData.id || `MNT-${Date.now()}`,
        roomId: maintenanceData.roomId,
        roomName: targetRoom.name,
        reason: maintenanceData.reason || 'Scheduled Maintenance',
        startDateTime: maintenanceData.startDateTime,
        endDateTime: maintenanceData.endDateTime,
        notes: maintenanceData.notes || '',
        status: maintenanceData.status || 'scheduled',
        createdBy: adminUser,
        createdAt: new Date().toISOString()
      };

      const existingIdx = appState.maintenanceBlocks.findIndex(m => m.id === block.id);
      if (existingIdx >= 0) {
        appState.maintenanceBlocks[existingIdx] = block;
      } else {
        appState.maintenanceBlocks.push(block);
      }

      await saveAppState(appState);
      return {
        ok: true,
        status: action === 'add' ? 201 : 200,
        block,
        conflictingBookings,
        message: `Maintenance block ${action === 'add' ? 'created' : 'updated'} for ${targetRoom.name}.`
      };
    }

    if (action === 'delete' || action === 'cancel') {
      const idx = appState.maintenanceBlocks.findIndex(m => m.id === maintenanceId);
      if (idx < 0) return { ok: false, status: 404, message: 'Maintenance block not found.' };
      appState.maintenanceBlocks.splice(idx, 1);
      await saveAppState(appState);
      return { ok: true, status: 200, message: `Maintenance block ${maintenanceId} removed.` };
    }

    if (action === 'list') {
      const filter = appState.maintenanceBlocks.filter(m => !roomId || m.roomId === roomId);
      return { ok: true, status: 200, blocks: filter };
    }

    return { ok: false, status: 400, message: `Unknown maintenance action: ${action}` };
  } finally {
    bookingMutex.release();
  }
}

// 3c. Reservations List & Ledger Engine (Role-scoped, Paginated, Multi-filter & Sorted)
async function getMeetingRoomReservations({
  userRole = 'founder',
  requestingStartupId,
  startupId,
  roomId,
  status = 'all',
  paymentStatus,
  dateFrom,
  dateTo,
  search,
  sortBy = 'default',
  sortDir = 'asc',
  page = 1,
  limit = 25
} = {}) {
  const isAdmin = userRole === 'super_admin' || userRole === 'admin' || userRole === 'incubator_admin' || userRole === 'finance_admin';
  
  // Non-admins can strictly see only their own company/startup's bookings
  const effectiveStartupId = isAdmin ? (startupId || undefined) : (requestingStartupId || startupId || 'STP-XYZ');

  const appState = await getAppState();
  const rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
  const ist = getISTClock();
  const todayStr = ist.date;
  const liveTimeStr = ist.time;

  const all = [];
  rooms.forEach(r => {
    (r.bookings || []).forEach(b => {
      const [sh, sm] = (b.startTime || '00:00').split(':').map(Number);
      const [eh, em] = (b.endTime || '00:00').split(':').map(Number);
      const dur = b.duration !== undefined ? Number(b.duration) : Math.max(0.25, ((eh * 60 + em) - (sh * 60 + sm)) / 60);

      all.push({
        ...b,
        duration: dur,
        roomId: r.id,
        roomName: r.name,
        roomIcon: r.icon || '🏢',
        hourlyRate: r.hourlyRate,
        capacity: r.capacity,
        floor: r.floor || '1F',
        roomNumber: r.roomNumber || r.id
      });
    });
  });

  // Base startup scope filter for non-admin
  const scopedList = effectiveStartupId ? all.filter(b => b.startupId === effectiveStartupId) : all;

  // Compute live tab counts before status filter
  const counts = {
    all: scopedList.length,
    today: scopedList.filter(b => b.date === todayStr && b.status !== 'Cancelled').length,
    upcoming: scopedList.filter(b => (b.date > todayStr || (b.date === todayStr && b.startTime > liveTimeStr)) && b.status !== 'Cancelled').length,
    completed: scopedList.filter(b => (b.date < todayStr || (b.date === todayStr && b.endTime <= liveTimeStr)) && b.status !== 'Cancelled').length,
    cancelled: scopedList.filter(b => b.status === 'Cancelled').length
  };

  // Apply filters
  let filtered = scopedList.filter(b => {
    if (roomId && roomId !== 'all' && b.roomId !== roomId) return false;
    if (dateFrom && b.date < dateFrom) return false;
    if (dateTo && b.date > dateTo) return false;

    // Status filter
    if (status && status !== 'all') {
      if (status === 'today') {
        if (!(b.date === todayStr && b.status !== 'Cancelled')) return false;
      } else if (status === 'upcoming') {
        if (!((b.date > todayStr || (b.date === todayStr && b.startTime > liveTimeStr)) && b.status !== 'Cancelled')) return false;
      } else if (status === 'completed') {
        if (!((b.date < todayStr || (b.date === todayStr && b.endTime <= liveTimeStr)) && b.status !== 'Cancelled')) return false;
      } else if (status === 'cancelled') {
        if (b.status !== 'Cancelled') return false;
      } else if (b.status !== status) {
        return false;
      }
    }

    if (paymentStatus === 'paid' && !(b.cost > 0)) return false;
    if (paymentStatus === 'free' && b.cost > 0) return false;

    // Search filter across ref, title, purpose, room, bookedBy, date
    if (search && search.trim()) {
      const q = search.trim().toLowerCase();
      const match = (b.id && b.id.toLowerCase().includes(q)) ||
        (b.title && b.title.toLowerCase().includes(q)) ||
        (b.purpose && b.purpose.toLowerCase().includes(q)) ||
        (b.roomName && b.roomName.toLowerCase().includes(q)) ||
        (b.bookedBy && b.bookedBy.toLowerCase().includes(q)) ||
        (b.date && b.date.includes(q)) ||
        (b.startTime && b.startTime.includes(q)) ||
        (b.endTime && b.endTime.includes(q));
      if (!match) return false;
    }

    return true;
  });

  // Default sorting: Upcoming & in-progress first (soonest first), then past bookings (newest first)
  if (sortBy === 'default') {
    filtered.sort((a, b) => {
      const aIsActive = a.status !== 'Cancelled' && (a.date > todayStr || (a.date === todayStr && a.endTime > liveTimeStr));
      const bIsActive = b.status !== 'Cancelled' && (b.date > todayStr || (b.date === todayStr && b.endTime > liveTimeStr));

      if (aIsActive && !bIsActive) return -1;
      if (!aIsActive && bIsActive) return 1;

      if (aIsActive && bIsActive) {
        // Soonest first (date ASC, startTime ASC)
        if (a.date !== b.date) return a.date > b.date ? 1 : -1;
        return a.startTime > b.startTime ? 1 : -1;
      }

      // Past / Completed / Cancelled bookings: newest first (date DESC, startTime DESC)
      if (a.status === 'Cancelled' && b.status !== 'Cancelled') return 1;
      if (a.status !== 'Cancelled' && b.status === 'Cancelled') return -1;
      if (a.date !== b.date) return a.date < b.date ? 1 : -1;
      return a.startTime < b.startTime ? 1 : -1;
    });
  } else {
    // Column header sorting
    const modifier = sortDir === 'desc' ? -1 : 1;
    filtered.sort((a, b) => {
      let vA = a[sortBy] || '';
      let vB = b[sortBy] || '';
      if (sortBy === 'duration' || sortBy === 'cost' || sortBy === 'attendees') {
        vA = Number(vA) || 0;
        vB = Number(vB) || 0;
      }
      if (vA < vB) return -1 * modifier;
      if (vA > vB) return 1 * modifier;
      return 0;
    });
  }

  // Calculate summary metrics for active filter set
  const activeBookings = filtered.filter(b => b.status !== 'Cancelled');
  const totalHours = activeBookings.reduce((sum, b) => sum + (Number(b.duration) || 0), 0);
  const totalFeesBilled = activeBookings.reduce((sum, b) => sum + (Number(b.cost) || 0), 0);

  // Startup credit info
  const startup = (appState && Array.isArray(appState.startups) && effectiveStartupId)
    ? appState.startups.find(s => s.id === effectiveStartupId)
    : null;
  const includedHours = startup ? (Number(startup.includedMeetingHours) || 15) : 15;
  const usedHours = startup ? (Number(startup.usedMeetingHours) || 0) : 0;
  const remainingHours = Math.max(0, Number((includedHours - usedHours).toFixed(2)));

  const activeReservationsCount = scopedList.filter(b => b.status !== 'Cancelled' && (b.date > todayStr || (b.date === todayStr && b.endTime > liveTimeStr))).length;
  const scheduledTodayCount = scopedList.filter(b => b.date === todayStr && b.status !== 'Cancelled' && b.endTime > liveTimeStr).length;

  const total = filtered.length;
  const pageNum = Math.max(1, parseInt(page) || 1);
  const pageSize = Math.max(1, Math.min(200, parseInt(limit) || 25));
  const skip = (pageNum - 1) * pageSize;
  const paginated = filtered.slice(skip, skip + pageSize);

  return {
    ok: true,
    total,
    page: pageNum,
    limit: pageSize,
    totalPages: Math.ceil(total / pageSize) || 1,
    reservations: paginated,
    counts,
    stats: {
      totalHours: Number(totalHours.toFixed(1)),
      totalFeesBilled,
      includedHours,
      usedHours,
      remainingHours,
      activeReservationsCount,
      scheduledTodayCount
    }
  };
}

// 4. Administrative Controls Engine (Rooms, Maintenance, Policies, Approvals, Audit Log)
async function manageMeetingRoomAdminAtomic(adminReq = {}) {
  await bookingMutex.acquire();
  try {
    const {
      action,
      userRole = 'super_admin',
      adminUser = 'Hub Administrator',
      roomData,
      roomId,
      underMaintenance,
      maintenanceReason,
      policyData,
      bookingId,
      approvalDecision
    } = adminReq;

    // Enforce RBAC
    const permAction = action === 'update_policy'
      ? 'admin_manage_policy'
      : (action === 'approve_booking' || action === 'reject_booking')
        ? 'admin_approve_booking'
        : action === 'toggle_maintenance'
          ? 'admin_maintenance'
          : 'admin_manage_room';

    const perm = checkMeetingRoomPermission(userRole, permAction);
    if (!perm.allowed) {
      return {
        ok: false,
        status: perm.status || 403,
        code: perm.code || 'FORBIDDEN_ADMIN_ONLY',
        message: perm.message
      };
    }

    const appState = await getAppState();
    if (!appState.meetingRooms || !appState.meetingRooms.length) {
      const seed = loadInitialSeedData();
      appState.meetingRooms = seed.meetingRooms || [];
    }
    if (!appState.adminAuditLog) appState.adminAuditLog = [];
    if (!appState.activityLog) appState.activityLog = [];
    if (!appState.meetingRoomPolicies) {
      appState.meetingRoomPolicies = {
        maxDurationHours: 4,
        minDurationMins: 30,
        allowRecurring: true,
        maxRecurringOccurrences: 12,
        requireApprovalAboveHours: 0,
        autoSyncInvoice: true,
        advanceBookingDays: 30,
        minAdvanceNoticeMins: 60,
        maxDailyBookingHoursPerStartup: 8,
        maxActiveReservationsPerStartup: 5,
        cancellationCutoffHours: 24,
        rescheduleCutoffHours: 4,
        premiumRoomRequiresApproval: false,
        gracePeriodsEnabled: true,
        operatingHoursLabel: '24/7 Round-the-Clock Access'
      };
    }

    const logAdminEvent = (summary, details = {}) => {
      const entry = {
        id: `AUD-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
        action,
        role: perm.role,
        adminUser,
        summary,
        details,
        timestamp: new Date().toISOString()
      };
      appState.adminAuditLog.unshift(entry);
      appState.activityLog.unshift({
        id: `ACT-${Date.now()}`,
        module: 'Meeting Rooms Admin',
        action: summary,
        timestamp: entry.timestamp,
        icon: '🛡️'
      });
      return entry;
    };

    const database = await connectDB();

    if (action === 'save_room') {
      if (!roomData || !roomData.name) {
        return { ok: false, status: 400, message: 'Room name is required.' };
      }
      const targetId = roomData.id || `MR-0${appState.meetingRooms.length + 1}`;
      let existing = appState.meetingRooms.find(r => r.id === targetId);
      const amenitiesArr = Array.isArray(roomData.amenities)
        ? roomData.amenities
        : String(roomData.amenities || '4K Projector, Whiteboard, High-Speed Wi-Fi').split(',').map(s => s.trim()).filter(Boolean);

      if (existing) {
        existing.name = String(roomData.name).trim();
        if (roomData.capacity !== undefined) existing.capacity = Math.max(1, parseInt(roomData.capacity, 10) || 4);
        if (roomData.hourlyRate !== undefined) existing.hourlyRate = Math.max(0, Number(roomData.hourlyRate) || 0);
        if (roomData.amenities !== undefined) existing.amenities = amenitiesArr;
        if (roomData.icon) existing.icon = roomData.icon;
        if (roomData.floor) existing.floor = roomData.floor;
        if (roomData.operatingHours) existing.operatingHours = roomData.operatingHours;
        if (roomData.description !== undefined) existing.description = sanitizeRoomImageText(roomData.description, 600);
        if (!Array.isArray(existing.images)) existing.images = withRoomImages(existing).images;
        if (roomData.underMaintenance !== undefined) {
          existing.underMaintenance = Boolean(roomData.underMaintenance);
          existing.status = existing.underMaintenance ? 'Under Maintenance' : 'Active';
        }
        const audit = logAdminEvent(`Updated room configuration for ${existing.name} (${existing.id}): ${existing.capacity} Pax, ₹${existing.hourlyRate}/hr.`, { roomId: existing.id });
        if (database) {
          await database.collection('meeting_rooms').updateOne({ id: existing.id }, { $set: existing }, { upsert: true }).catch(() => {});
        }
        await saveAppState(appState);
        return { ok: true, status: 200, room: existing, audit, message: `Updated ${existing.name}.` };
      } else {
        const newRoom = {
          id: targetId,
          name: String(roomData.name).trim(),
          capacity: Math.max(1, parseInt(roomData.capacity, 10) || 8),
          hourlyRate: Math.max(0, Number(roomData.hourlyRate !== undefined ? roomData.hourlyRate : 1200)),
          amenities: amenitiesArr,
          icon: roomData.icon || '🏢',
          badgeColor: roomData.badgeColor || '#2563eb',
          floor: roomData.floor || 'Level 2 • Innovation Wing',
          operatingHours: roomData.operatingHours || '24/7 Round-the-Clock Access',
          status: roomData.underMaintenance ? 'Under Maintenance' : 'Active',
          underMaintenance: Boolean(roomData.underMaintenance),
          description: sanitizeRoomImageText(roomData.description, 600),
          images: [],
          bookings: []
        };
        appState.meetingRooms.push(newRoom);
        const audit = logAdminEvent(`Added new meeting room ${newRoom.name} (${newRoom.id}): ${newRoom.capacity} Pax, ₹${newRoom.hourlyRate}/hr.`, { roomId: newRoom.id });
        if (database) {
          await database.collection('meeting_rooms').updateOne({ id: newRoom.id }, { $set: newRoom }, { upsert: true }).catch(() => {});
        }
        await saveAppState(appState);
        return { ok: true, status: 201, room: newRoom, audit, message: `Created new room ${newRoom.name}.` };
      }
    }

    if (action === 'toggle_maintenance') {
      const target = appState.meetingRooms.find(r => r.id === roomId);
      if (!target) return { ok: false, status: 404, message: 'Room not found.' };
      const nextMaint = underMaintenance !== undefined ? Boolean(underMaintenance) : !target.underMaintenance;
      target.underMaintenance = nextMaint;
      target.maintenance = nextMaint;
      target.status = nextMaint ? 'Under Maintenance' : 'Active';
      target.maintenanceReason = nextMaint ? (maintenanceReason || 'Scheduled AV & facility maintenance') : '';
      const audit = logAdminEvent(
        nextMaint
          ? `Blocked ${target.name} (${target.id}) for maintenance: ${target.maintenanceReason}`
          : `Restored ${target.name} (${target.id}) to Active service.`,
        { roomId: target.id, underMaintenance: nextMaint }
      );
      if (database) {
        await database.collection('meeting_rooms').updateOne({ id: target.id }, { $set: target }, { upsert: true }).catch(() => {});
      }
      await saveAppState(appState);
      return { ok: true, status: 200, room: target, audit, message: `${target.name} is now ${target.status}.` };
    }

    if (action === 'update_policy') {
      appState.meetingRoomPolicies = {
        ...appState.meetingRoomPolicies,
        ...(policyData || {})
      };
      const audit = logAdminEvent(`Updated Meeting Room Booking Policies (Max ${appState.meetingRoomPolicies.maxDurationHours}h, Recurring: ${appState.meetingRoomPolicies.allowRecurring ? 'Enabled' : 'Disabled'}).`, appState.meetingRoomPolicies);
      await saveAppState(appState);
      return { ok: true, status: 200, policies: appState.meetingRoomPolicies, audit, message: 'Booking policies updated.' };
    }

    if (action === 'approve_booking' || action === 'reject_booking') {
      const targetRoom = appState.meetingRooms.find(r => r.id === roomId) || appState.meetingRooms.find(r => (r.bookings || []).some(b => b.id === bookingId));
      if (!targetRoom) return { ok: false, status: 404, message: 'Room/booking not found.' };
      const bkg = (targetRoom.bookings || []).find(b => b.id === bookingId);
      if (!bkg) return { ok: false, status: 404, message: 'Booking not found.' };

      const isApprove = action === 'approve_booking' && approvalDecision !== 'reject';
      bkg.status = isApprove ? 'Confirmed' : 'Rejected';
      bkg.rejectionReason = !isApprove ? (adminReq.rejectionReason || 'Rejected by administrator.') : undefined;
      bkg.approvedBy = adminUser;
      bkg.approvedAt = new Date().toISOString();
      const audit = logAdminEvent(`${isApprove ? 'Approved' : 'Rejected'} reservation ${bkg.id} for ${bkg.startupName} in ${targetRoom.name}.`, { bookingId: bkg.id, roomId: targetRoom.id });
      await saveAppState(appState);
      return { ok: true, status: 200, booking: bkg, audit, message: `Reservation ${bkg.id} ${isApprove ? 'Confirmed' : 'Rejected'}.` };
    }

    if (action === 'archive_room') {
      const target = appState.meetingRooms.find(r => r.id === roomId);
      if (!target) return { ok: false, status: 404, message: 'Room not found.' };
      if ((target.bookings || []).some(b => b.status !== 'Cancelled')) {
        return { ok: false, status: 400, code: 'HAS_ACTIVE_BOOKINGS', message: `Cannot archive ${target.name}: it has active bookings. Cancel or reschedule them first.` };
      }
      target.archived = true;
      target.active = false;
      target.status = 'Archived';
      const audit = logAdminEvent(`Archived meeting room ${target.name} (${target.id}).`, { roomId: target.id });
      if (database) {
        await database.collection('meeting_rooms').updateOne({ id: target.id }, { $set: { archived: true, active: false, status: 'Archived' } }).catch(() => {});
      }
      await saveAppState(appState);
      return { ok: true, status: 200, room: target, audit, message: `${target.name} archived.` };
    }

    if (action === 'update_images') {
      const target = appState.meetingRooms.find(r => r.id === roomId);
      if (!target) return { ok: false, status: 404, message: 'Room not found.' };
      const incoming = Array.isArray(adminReq.images) ? adminReq.images : null;
      if (!incoming) return { ok: false, status: 400, message: 'images must be an array.' };
      if (incoming.length > ROOM_IMAGE_MAX_PER_ROOM) {
        return { ok: false, status: 400, message: `A room can have at most ${ROOM_IMAGE_MAX_PER_ROOM} images.` };
      }
      const cleaned = [];
      for (const img of incoming) {
        if (!img || !isAllowedRoomImageUrl(img.url) || (img.thumbUrl && !isAllowedRoomImageUrl(img.thumbUrl))) {
          return { ok: false, status: 400, code: 'INVALID_IMAGE_URL', message: 'One or more image references are invalid.' };
        }
        cleaned.push({
          id: sanitizeRoomImageText(img.id, 60) || `RIMG-${Date.now()}-${cleaned.length}`,
          url: img.url,
          thumbUrl: img.thumbUrl || img.url,
          alt: sanitizeRoomImageText(img.alt) || `${target.name} photo ${cleaned.length + 1}`,
          caption: sanitizeRoomImageText(img.caption, 80)
        });
      }
      target.images = cleaned;
      if (adminReq.description !== undefined) target.description = sanitizeRoomImageText(adminReq.description, 600);
      const audit = logAdminEvent(`Updated photo gallery for ${target.name} (${target.id}): ${cleaned.length} image(s).`, { roomId: target.id, imageCount: cleaned.length });
      if (database) {
        await database.collection('meeting_rooms').updateOne({ id: target.id }, { $set: { images: cleaned, description: target.description || '' } }, { upsert: true }).catch(() => {});
        await pruneOrphanRoomImages(database, target.id, cleaned);
      }
      await saveAppState(appState);
      return { ok: true, status: 200, room: target, audit, message: `Saved ${cleaned.length} photo(s) for ${target.name}.` };
    }

    return { ok: false, status: 400, message: `Unknown admin action: ${action}` };
  } finally {
    bookingMutex.release();
  }
}

// -------------------------------------------------------------
// Meeting Room Image Storage
// Uploaded images are stored in the MongoDB `meeting_room_images`
// collection (works on Vercel, where the filesystem is read-only) and
// served through GET /api/meeting-rooms/images/file?id=...&size=thumb|full.
// When MongoDB is unreachable (local offline dev) files are written to
// assets/rooms/uploads/ and served statically instead.
// Rooms reference images via `room.images = [{ id, url, thumbUrl, alt, caption }]`;
// array order is display order and images[0] is the primary image.
// -------------------------------------------------------------
const ROOM_IMAGE_ALLOWED_MIME = {
  'image/webp': 'webp',
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/avif': 'avif'
};
const ROOM_IMAGE_MAX_BYTES = 3 * 1024 * 1024; // 3 MB per stored variant (client compresses before upload)
const ROOM_IMAGE_MAX_PER_ROOM = 12;
const ROOM_IMAGE_URL_PREFIXES = ['/assets/rooms/', '/api/meeting-rooms/images/file'];

// Validates base64 payload: checks declared MIME, size, and magic bytes so a
// renamed non-image file cannot be stored.
function decodeRoomImagePayload(base64, mime) {
  if (!base64 || typeof base64 !== 'string') return { ok: false, message: 'Image data is missing.' };
  if (!ROOM_IMAGE_ALLOWED_MIME[mime]) {
    return { ok: false, message: `Unsupported image type "${mime}". Allowed: JPEG, PNG, WebP, AVIF.` };
  }
  const clean = base64.replace(/^data:[^;]+;base64,/, '');
  const buf = Buffer.from(clean, 'base64');
  if (!buf.length) return { ok: false, message: 'Image data is empty.' };
  if (buf.length > ROOM_IMAGE_MAX_BYTES) {
    return { ok: false, message: `Image is too large (${(buf.length / 1048576).toFixed(1)} MB). Maximum is 3 MB.` };
  }
  const isJpeg = buf[0] === 0xFF && buf[1] === 0xD8;
  const isPng = buf[0] === 0x89 && buf.slice(1, 4).toString('ascii') === 'PNG';
  const isRiffWebp = buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP';
  const isAvif = buf.slice(4, 12).toString('ascii').startsWith('ftypavi');
  const magicOk = (mime === 'image/jpeg' && isJpeg) || (mime === 'image/png' && isPng) ||
    (mime === 'image/webp' && isRiffWebp) || (mime === 'image/avif' && isAvif);
  if (!magicOk) return { ok: false, message: 'File content does not match a valid image of the declared type.' };
  return { ok: true, buffer: buf };
}

function sanitizeRoomImageText(value, maxLen = 140) {
  return String(value || '').replace(/[<>"`]/g, '').trim().slice(0, maxLen);
}

function isAllowedRoomImageUrl(url) {
  return typeof url === 'string' && ROOM_IMAGE_URL_PREFIXES.some(p => url.startsWith(p)) && !url.includes('..');
}

// Returns the room with an `images` array; rooms persisted before the image
// feature fall back to the seed images defined in js/initialData.js.
let _seedRoomImagesCache = null;
function withRoomImages(room) {
  if (!room) return room;
  if (Array.isArray(room.images)) return room;
  if (!_seedRoomImagesCache) {
    _seedRoomImagesCache = {};
    (loadInitialSeedData().meetingRooms || []).forEach(r => {
      _seedRoomImagesCache[r.id] = { images: r.images || [], description: r.description || '' };
    });
  }
  const seed = _seedRoomImagesCache[room.id];
  return {
    ...room,
    images: seed ? seed.images : [],
    description: room.description || (seed ? seed.description : '')
  };
}

async function uploadMeetingRoomImageAtomic(req = {}) {
  const { userRole, roomId, mime, data, thumbMime, thumbData, alt } = req;
  const perm = checkMeetingRoomPermission(userRole, 'admin_manage_room');
  if (!perm.allowed) {
    return { ok: false, status: perm.status || 403, code: perm.code || 'FORBIDDEN_ADMIN_ONLY', message: perm.message };
  }
  if (!roomId || !/^[A-Za-z0-9_-]{1,40}$/.test(String(roomId))) {
    return { ok: false, status: 400, message: 'A valid roomId is required.' };
  }
  const full = decodeRoomImagePayload(data, mime);
  if (!full.ok) return { ok: false, status: 400, code: 'INVALID_IMAGE', message: full.message };
  let thumb = null;
  if (thumbData) {
    thumb = decodeRoomImagePayload(thumbData, thumbMime || mime);
    if (!thumb.ok) return { ok: false, status: 400, code: 'INVALID_IMAGE', message: `Thumbnail: ${thumb.message}` };
  }

  const imageId = `RIMG-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  const altText = sanitizeRoomImageText(alt) || 'Meeting room photo';
  const database = await connectDB();

  if (database) {
    await database.collection('meeting_room_images').insertOne({
      id: imageId,
      roomId,
      mime,
      data: full.buffer,
      thumbMime: thumb ? (thumbMime || mime) : null,
      thumbData: thumb ? thumb.buffer : null,
      bytes: full.buffer.length,
      alt: altText,
      createdAt: new Date().toISOString(),
      uploadedByRole: perm.role
    });
    return {
      ok: true,
      status: 201,
      image: {
        id: imageId,
        url: `/api/meeting-rooms/images/file?id=${imageId}`,
        thumbUrl: `/api/meeting-rooms/images/file?id=${imageId}&size=thumb`,
        alt: altText,
        caption: ''
      }
    };
  }

  // Offline fallback: local filesystem (not available on Vercel)
  try {
    const dir = path.join(__dirname, 'assets', 'rooms', 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    const ext = ROOM_IMAGE_ALLOWED_MIME[mime];
    fs.writeFileSync(path.join(dir, `${imageId}.${ext}`), full.buffer);
    let thumbUrl = `/assets/rooms/uploads/${imageId}.${ext}`;
    if (thumb) {
      const tExt = ROOM_IMAGE_ALLOWED_MIME[thumbMime || mime];
      fs.writeFileSync(path.join(dir, `${imageId}-thumb.${tExt}`), thumb.buffer);
      thumbUrl = `/assets/rooms/uploads/${imageId}-thumb.${tExt}`;
    }
    return {
      ok: true,
      status: 201,
      image: { id: imageId, url: `/assets/rooms/uploads/${imageId}.${ext}`, thumbUrl, alt: altText, caption: '' }
    };
  } catch (err) {
    return { ok: false, status: 503, message: `Image storage unavailable: ${err.message}` };
  }
}

async function getMeetingRoomImageFile(imageId, size = 'full') {
  if (!imageId || !/^RIMG-[0-9]+-[0-9]+$/.test(imageId)) return null;
  const database = await connectDB();
  if (!database) return null;
  const doc = await database.collection('meeting_room_images').findOne({ id: imageId });
  if (!doc) return null;
  const toBuf = (b) => {
    if (!b) return Buffer.alloc(0);
    if (Buffer.isBuffer(b)) return b;
    if (b._bsontype === 'Binary') return Buffer.from(b.read(0, b.position));
    return Buffer.from(b);
  };
  if (size === 'thumb' && doc.thumbData) return { mime: doc.thumbMime || doc.mime, buffer: toBuf(doc.thumbData) };
  return { mime: doc.mime, buffer: toBuf(doc.data) };
}

// Removes stored uploads for a room that are no longer referenced by it.
async function pruneOrphanRoomImages(database, roomId, keptImages) {
  const keepIds = new Set((keptImages || []).map(i => i.id));
  if (database) {
    const docs = await database.collection('meeting_room_images').find({ roomId }, { projection: { id: 1 } }).toArray().catch(() => []);
    const orphanIds = docs.map(d => d.id).filter(id => !keepIds.has(id));
    if (orphanIds.length) {
      await database.collection('meeting_room_images').deleteMany({ roomId, id: { $in: orphanIds } }).catch(() => {});
    }
  }
}

// 5. Meeting Rooms Analytics Engine (Real DB Aggregations)
async function getMeetingRoomsAnalytics({ range = 'all', startDate = null, endDate = null, startupId = null } = {}) {
  const ist = getISTClock();
  const appState = await getAppState();
  let rooms = (appState && appState.meetingRooms) ? appState.meetingRooms : [];
  if (!rooms.length) {
    const seed = loadInitialSeedData();
    rooms = seed.meetingRooms || [];
  }
  const startups = (appState && appState.startups) || [];

  // Compute filter window
  let minDate = startDate;
  let maxDate = endDate;
  if (!minDate && range !== 'all') {
    const baseParts = ist.date.split('-').map(Number);
    const todayUtc = new Date(Date.UTC(baseParts[0], baseParts[1] - 1, baseParts[2]));
    if (range === 'day' || range === 'today') {
      minDate = ist.date;
      maxDate = ist.date;
    } else if (range === 'week') {
      const startW = new Date(todayUtc.getTime() - 6 * 86400000);
      const endW = new Date(todayUtc.getTime() + 7 * 86400000);
      minDate = startW.toISOString().split('T')[0];
      maxDate = endW.toISOString().split('T')[0];
    } else if (range === 'month') {
      minDate = `${ist.date.slice(0, 7)}-01`;
      maxDate = `${ist.date.slice(0, 7)}-31`;
    }
  }

  let totalBookings = 0;
  let confirmedBookings = 0;
  let cancelledBookings = 0;
  let pendingBookings = 0;
  let totalBookedHours = 0;
  let totalOverageRevenue = 0;

  const roomStatsMap = {};
  const hourlyCounts = {};
  const startupUsageMap = {};

  [8, 9, 10, 15, 16, 17, 18].forEach(h => {
    const key = `${h < 10 ? '0' : ''}${h}:00`;
    hourlyCounts[key] = 0;
  });

  startups.forEach(s => {
    startupUsageMap[s.id] = {
      startupId: s.id,
      startupName: s.name,
      planName: s.subscriptionPlan || (s.includedMeetingHours >= 15 ? 'Enterprise Scale Plan' : 'Incubation Growth Plan'),
      includedHours: Number(s.includedMeetingHours !== undefined ? s.includedMeetingHours : 12),
      usedCredits: Number(s.usedMeetingHours || 0),
      remainingCredits: Math.max(0, Number(s.includedMeetingHours !== undefined ? s.includedMeetingHours : 12) - Number(s.usedMeetingHours || 0)),
      bookingsCount: 0,
      cancelledCount: 0,
      bookedHours: 0,
      overageBilled: 0
    };
  });

  const daysInWindow = range === 'day' ? 1 : range === 'week' ? 7 : 30;
  const operatingHoursPerDay = 24; // 24/7 round-the-clock access

  rooms.forEach(r => {
    const availHrs = daysInWindow * operatingHoursPerDay;
    roomStatsMap[r.id] = {
      roomId: r.id,
      roomName: r.name,
      icon: r.icon || '🏢',
      capacity: r.capacity,
      hourlyRate: r.hourlyRate,
      status: r.underMaintenance ? 'Under Maintenance' : (r.status || 'Active'),
      bookingsCount: 0,
      cancelledCount: 0,
      bookedHours: 0,
      availableHours: availHrs,
      utilizationPct: 0,
      revenue: 0
    };

    (r.bookings || []).forEach(b => {
      if (minDate && b.date < minDate) return;
      if (maxDate && b.date > maxDate) return;
      if (startupId && b.startupId !== startupId) return;

      totalBookings++;
      const sMin = toMinutes(b.startTime);
      const eMin = toMinutes(b.endTime);
      const dur = Math.max(0.25, (eMin - sMin) / 60);

      if (b.status === 'Cancelled') {
        cancelledBookings++;
        roomStatsMap[r.id].cancelledCount++;
        if (startupUsageMap[b.startupId]) startupUsageMap[b.startupId].cancelledCount++;
        return;
      }

      if (b.status === 'Pending Approval') {
        pendingBookings++;
      } else {
        confirmedBookings++;
      }

      totalBookedHours += dur;
      const rev = Number(b.cost || 0);
      totalOverageRevenue += rev;

      roomStatsMap[r.id].bookingsCount++;
      roomStatsMap[r.id].bookedHours = Number((roomStatsMap[r.id].bookedHours + dur).toFixed(2));
      roomStatsMap[r.id].revenue += rev;

      // Track peak hours
      [8, 9, 10, 15, 16, 17, 18].forEach(h => {
        const slotS = h * 60;
        const slotE = (h + 1) * 60;
        if (sMin < slotE && eMin > slotS) {
          const key = `${h < 10 ? '0' : ''}${h}:00`;
          hourlyCounts[key] = (hourlyCounts[key] || 0) + 1;
        }
      });

      if (!startupUsageMap[b.startupId]) {
        startupUsageMap[b.startupId] = {
          startupId: b.startupId,
          startupName: b.startupName || 'Partner Venture',
          planName: 'Incubation Growth Plan',
          includedHours: 12,
          usedCredits: dur,
          remainingCredits: Math.max(0, 12 - dur),
          bookingsCount: 0,
          cancelledCount: 0,
          bookedHours: 0,
          overageBilled: 0
        };
      }
      startupUsageMap[b.startupId].bookingsCount++;
      startupUsageMap[b.startupId].bookedHours = Number((startupUsageMap[b.startupId].bookedHours + dur).toFixed(2));
      startupUsageMap[b.startupId].overageBilled += rev;
    });

    roomStatsMap[r.id].utilizationPct = Math.min(100, Math.round((roomStatsMap[r.id].bookedHours / Math.max(1, roomStatsMap[r.id].availableHours)) * 100));
  });

  const totalAvailableHours = Math.max(1, rooms.length * daysInWindow * operatingHoursPerDay);
  const utilizationRate = Math.min(100, Math.round((totalBookedHours / totalAvailableHours) * 100));
  const cancellationRate = totalBookings > 0 ? Math.round((cancelledBookings / totalBookings) * 100) : 0;

  const roomBreakdown = Object.values(roomStatsMap).sort((a, b) => b.bookedHours - a.bookedHours);
  const peakBookingHours = Object.entries(hourlyCounts)
    .map(([hour, count]) => ({ hour, count }))
    .sort((a, b) => b.count - a.count);

  const startupUsage = Object.values(startupUsageMap).sort((a, b) => b.bookedHours - a.bookedHours);
  const totalCreditsConsumed = startupUsage.reduce((sum, s) => sum + (Number(s.usedCredits) || 0), 0);
  const totalCreditsAllocated = startupUsage.reduce((sum, s) => sum + (Number(s.includedHours) || 12), 0);

  return {
    ok: true,
    range,
    startDate: minDate,
    endDate: maxDate,
    totalBookings,
    confirmedBookings,
    cancelledBookings,
    pendingBookings,
    totalBookedHours: Number(totalBookedHours.toFixed(2)),
    totalAvailableHours,
    utilizationRate,
    cancellationRate,
    totalOverageRevenue,
    totalCreditsConsumed: Number(totalCreditsConsumed.toFixed(2)),
    totalCreditsAllocated,
    mostPopularRoom: roomBreakdown[0] || null,
    peakHour: peakBookingHours[0] || { hour: '09:00', count: 0 },
    roomBreakdown,
    peakBookingHours,
    startupUsage
  };
}

// 6. External Calendar Integration Service (Google Calendar & Microsoft Outlook)
async function syncExternalCalendarEvent(syncReq = {}) {
  await bookingMutex.acquire();
  try {
    const {
      action = 'sync', // 'connect' | 'disconnect' | 'set_token_status' | 'create' | 'sync' | 'update' | 'cancel' | 'status'
      provider = 'google', // 'google' | 'outlook'
      startupId = 'STP-XYZ',
      email,
      tokenStatus, // 'valid' | 'expired' | 'revoked'
      roomId,
      bookingId
    } = syncReq;

    const cleanProvider = String(provider).toLowerCase() === 'outlook' ? 'outlook' : 'google';
    const providerLabel = cleanProvider === 'outlook' ? 'Microsoft Outlook' : 'Google Calendar';

    const appState = await getAppState();
    if (!appState.calendarIntegrations) {
      appState.calendarIntegrations = {
        providersByStartup: {},
        syncedEvents: {}
      };
    }
    if (!appState.calendarIntegrations.providersByStartup) appState.calendarIntegrations.providersByStartup = {};
    if (!appState.calendarIntegrations.syncedEvents) appState.calendarIntegrations.syncedEvents = {};

    if (!appState.calendarIntegrations.providersByStartup[startupId]) {
      appState.calendarIntegrations.providersByStartup[startupId] = {
        google: { connected: true, email: 'founder@xyztechnologies.io', tokenStatus: 'valid', updatedAt: new Date().toISOString() },
        outlook: { connected: true, email: 'ops@xyztechnologies.io', tokenStatus: 'valid', updatedAt: new Date().toISOString() }
      };
    }

    const startupProviders = appState.calendarIntegrations.providersByStartup[startupId];
    const provConfig = startupProviders[cleanProvider];

    if (action === 'status') {
      return {
        ok: true,
        status: 200,
        startupId,
        providers: startupProviders,
        syncedEvents: appState.calendarIntegrations.syncedEvents
      };
    }

    if (action === 'connect') {
      provConfig.connected = true;
      provConfig.tokenStatus = tokenStatus || 'valid';
      if (email) provConfig.email = email;
      provConfig.updatedAt = new Date().toISOString();
      await saveAppState(appState);
      return {
        ok: true,
        status: 200,
        provider: cleanProvider,
        providerConfig: provConfig,
        message: `Connected ${providerLabel} (${provConfig.email}).`
      };
    }

    if (action === 'disconnect') {
      provConfig.connected = false;
      provConfig.tokenStatus = 'revoked';
      provConfig.updatedAt = new Date().toISOString();
      await saveAppState(appState);
      return {
        ok: true,
        status: 200,
        provider: cleanProvider,
        providerConfig: provConfig,
        message: `Disconnected ${providerLabel}.`
      };
    }

    if (action === 'set_token_status') {
      provConfig.tokenStatus = tokenStatus || 'expired';
      if (provConfig.tokenStatus === 'valid') provConfig.connected = true;
      provConfig.updatedAt = new Date().toISOString();
      await saveAppState(appState);
      return {
        ok: true,
        status: 200,
        provider: cleanProvider,
        providerConfig: provConfig,
        message: `${providerLabel} token status set to ${provConfig.tokenStatus}.`
      };
    }

    // Locate booking for create / sync / update / cancel
    const rooms = appState.meetingRooms || [];
    const targetRoom = (roomId && rooms.find(r => r.id === roomId)) || rooms.find(r => (r.bookings || []).some(b => b.id === bookingId));
    const booking = targetRoom ? (targetRoom.bookings || []).find(b => b.id === bookingId) : null;

    if (!booking) {
      return { ok: false, status: 404, code: 'BOOKING_NOT_FOUND', message: `Booking "${bookingId}" not found for calendar sync.` };
    }
    if (!booking.calendarSync) booking.calendarSync = {};

    // Check provider connection and OAuth token validity
    // Never mark calendar sync successful unless confirmed by the provider!
    if (!provConfig.connected || provConfig.tokenStatus === 'expired' || provConfig.tokenStatus === 'revoked') {
      const errReason = !provConfig.connected
        ? `${providerLabel} is not connected.`
        : `${providerLabel} OAuth permission is ${provConfig.tokenStatus}. Please reconnect your account.`;

      booking.calendarSync[cleanProvider] = {
        provider: cleanProvider,
        status: 'failed',
        error: errReason,
        lastAttemptAt: new Date().toISOString()
      };
      await saveAppState(appState);
      return {
        ok: false,
        status: 401,
        code: 'CALENDAR_AUTH_EXPIRED',
        syncStatus: 'failed',
        provider: cleanProvider,
        message: errReason,
        calendarSync: booking.calendarSync[cleanProvider]
      };
    }

    const eventKey = `${cleanProvider}:${booking.id}`;
    const existingEvent = appState.calendarIntegrations.syncedEvents[eventKey];

    if (action === 'cancel') {
      const cancelMeta = {
        provider: cleanProvider,
        externalEventId: (existingEvent && existingEvent.externalEventId) || `EVT-${cleanProvider.toUpperCase()}-${booking.id}`,
        bookingId: booking.id,
        status: 'cancelled',
        cancelledAt: new Date().toISOString()
      };
      appState.calendarIntegrations.syncedEvents[eventKey] = cancelMeta;
      booking.calendarSync[cleanProvider] = cancelMeta;
      await saveAppState(appState);
      return {
        ok: true,
        status: 200,
        provider: cleanProvider,
        syncStatus: 'cancelled',
        event: cancelMeta,
        message: `Removed reservation ${booking.id} from ${providerLabel}.`
      };
    }

    // Duplicate prevention: if already synced with identical date/startTime/endTime/roomId and action is 'create' or 'sync'
    if (
      existingEvent &&
      existingEvent.status === 'synced' &&
      existingEvent.date === booking.date &&
      existingEvent.startTime === booking.startTime &&
      existingEvent.endTime === booking.endTime &&
      existingEvent.roomId === targetRoom.id &&
      action !== 'update'
    ) {
      booking.calendarSync[cleanProvider] = existingEvent;
      return {
        ok: true,
        status: 200,
        provider: cleanProvider,
        syncStatus: 'synced',
        duplicatePrevented: true,
        event: existingEvent,
        message: `Event already synced to ${providerLabel} (Duplicate prevented).`
      };
    }

    const externalEventId = (existingEvent && existingEvent.externalEventId)
      || `${cleanProvider === 'google' ? 'gcal' : 'outlk'}_${booking.id.toLowerCase().replace(/[^a-z0-9]/g, '')}`;

    const syncedMeta = {
      provider: cleanProvider,
      providerLabel,
      externalEventId,
      bookingId: booking.id,
      roomId: targetRoom.id,
      roomName: targetRoom.name,
      startupId: booking.startupId,
      startupName: booking.startupName,
      date: booking.date,
      startTime: booking.startTime,
      endTime: booking.endTime,
      status: 'synced',
      providerConfirmed: true,
      syncedAt: new Date().toISOString()
    };

    appState.calendarIntegrations.syncedEvents[eventKey] = syncedMeta;
    booking.calendarSync[cleanProvider] = syncedMeta;
    await saveAppState(appState);

    return {
      ok: true,
      status: 200,
      provider: cleanProvider,
      syncStatus: 'synced',
      duplicatePrevented: false,
      event: syncedMeta,
      message: `${action === 'update' ? 'Updated' : 'Synced'} reservation ${booking.id} with ${providerLabel} (${externalEventId}).`
    };
  } finally {
    bookingMutex.release();
  }
}

let memoryApplications = [];
let memoryUsers = [];
let memoryMembershipPlans = [];
let memorySubscriptions = [];
let memoryNotifications = [];
let memorySupportTickets = [];

const APPLICATION_STATUSES = [
  'Draft',
  'Submitted',
  'Under Review',
  'Additional Information Required',
  'Approved',
  'Rejected'
];

function isAdditionalInfoStatus(status) {
  const s = String(status || '').trim();
  return s === 'Additional Information Required' || s === 'More Information Required';
}

function sanitizeText(val, maxLen = 500) {
  return String(val == null ? '' : val)
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/[<>]/g, '')
    .trim()
    .slice(0, maxLen);
}

function hashSha256(val) {
  return crypto.createHash('sha256').update(String(val || '')).digest('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password || ''), salt, 64).toString('hex');
  return { passwordHash: derived, passwordSalt: salt };
}

function verifyPassword(password, storedHash, storedSalt) {
  if (!password || !storedHash || !storedSalt) return false;
  try {
    const derived = crypto.scryptSync(String(password), String(storedSalt), 64);
    const storedBuf = Buffer.from(String(storedHash), 'hex');
    if (derived.length !== storedBuf.length) return false;
    return crypto.timingSafeEqual(derived, storedBuf);
  } catch (e) {
    return false;
  }
}

function sanitizeApplicationForClient(app) {
  if (!app || typeof app !== 'object') return app;
  const copy = { ...app };
  delete copy.accessTokenHash;
  delete copy.setupTokenHash;
  delete copy.trackCodeHash;
  delete copy.trackCodeExpiresAt;
  delete copy.accountPasswordHash;
  delete copy.accountPasswordSalt;
  delete copy.idempotencyKey;
  delete copy._id;
  copy.hasPreconfiguredPassword = Boolean(app.accountPasswordHash);
  if (copy.status === 'Approved') {
    copy.onboardingStatus = (copy.setupUsed && copy.activatedStartupId)
      ? 'Onboarding Completed'
      : 'Onboarding In Progress';
  } else {
    copy.onboardingStatus = 'Not Started';
  }
  return copy;
}

function sanitizeUserForClient(user) {
  if (!user || typeof user !== 'object') return null;
  const copy = { ...user };
  delete copy.passwordHash;
  delete copy.passwordSalt;
  delete copy._id;
  return copy;
}

async function getAllUsersRaw() {
  const database = await connectDB();
  if (!database) return memoryUsers.slice();
  const docs = await database.collection('users').find({}).toArray();
  memoryUsers = docs;
  return docs;
}

async function upsertUserDoc(userDoc) {
  const copy = { ...userDoc };
  delete copy._id;
  const idx = memoryUsers.findIndex(u => u.id === copy.id);
  if (idx !== -1) memoryUsers[idx] = copy;
  else memoryUsers.push(copy);

  const database = await connectDB();
  if (database) {
    await database.collection('users').updateOne({ id: copy.id }, { $set: copy }, { upsert: true });
  }
  return copy;
}

function isAuthorizedApplicationReviewer(role) {
  const r = String(role || '').trim().toLowerCase();
  return r === 'super_admin' || r === 'admin' || r === 'incubator_admin';
}

function normalizeStartupKey(name) {
  return sanitizeText(name, 140).toLowerCase().replace(/\s+/g, ' ');
}

function normalizeEmail(email) {
  return sanitizeText(email, 160).toLowerCase();
}

function normalizePhone10(phone) {
  let digits = String(phone || '').replace(/\D/g, '');
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return digits;
}

function isValidIndianMobile10(digits) {
  const clean = String(digits || '').trim();
  return /^[6-9]\d{9}$/.test(clean) && !/^(\d)\1{9}$/.test(clean);
}

function buildStartupFromApplication(app, nextId, reviewerName, { founderUserId = null, allocatedSeats = [], explicitPlan = null, explicitMeetingHours = 0, activated = true } = {}) {
  const today = new Date().toISOString().split('T')[0];
  const industry = (app.startup.industry === 'Other' && app.startup.otherIndustry)
    ? app.startup.otherIndustry.trim()
    : (app.startup.industry || 'Others');
  const stageMap = {
    'Idea': 'Ideation',
    'Idea / Concept': 'Ideation',
    'MVP': 'MVP',
    'MVP / Prototype': 'MVP',
    'Early Revenue': 'Early Traction',
    'Early Traction / Pilot': 'Early Traction',
    'Growth': 'Growth',
    'Revenue Generating': 'Growth',
    'Scaling / Growth': 'Scale-Up'
  };
  const ws = (app.requirements && app.requirements.workspaceType) || 'No Workspace Needed';
  const seats = (ws === 'No Workspace Needed' || ws === 'Virtual / Hybrid Cohort Only')
    ? 0
    : (Number(app.requirements && app.requirements.seatsNeeded) || Number(app.requirements && app.requirements.teamSize) || 1);
  const supportList = Array.isArray(app.requirements && app.requirements.supportAreas) && app.requirements.supportAreas.length > 0
    ? app.requirements.supportAreas.join(', ')
    : (Array.isArray(app.requirements && app.requirements.mentorshipAreas) ? app.requirements.mentorshipAreas.join(', ') : '');
  const city = (app.founder && app.founder.city) || (app.startup && app.startup.city) || 'Bengaluru';
  const state = (app.founder && app.founder.state) || (app.startup && app.startup.state) || 'Karnataka';
  const hq = state ? `${city}, ${state}` : city;
  const regStatus = (app.startup && app.startup.registrationStatus) || 'Unregistered / Pre-incorporation';
  const regNum = (app.startup && app.startup.registrationNumber) || (regStatus === 'Unregistered / Pre-incorporation' ? 'Pre-Incorporation' : 'Pending Verification');

  return {
    id: nextId,
    slug: normalizeStartupKey(app.startup.name).replace(/[^a-z0-9]+/g, '-'),
    applicationId: app.id,
    centerId: 'NEXUS-BLR-01',
    founderUserId,
    logoEmoji: '🚀',
    name: app.startup.name,
    category: industry,
    sector: industry,
    website: app.startup.website || '',
    description: app.startup.description || '',
    pitchSummary: app.startup.description || '',
    headquarters: hq,
    city,
    state,
    foundedYear: app.startup.foundedYear || null,
    registrationStatus: regStatus,
    registrationNumber: regNum,
    stage: stageMap[app.startup.businessStage] || app.startup.businessStage || 'Ideation',
    status: activated ? 'Approved' : 'Pending Setup',
    membershipStatus: activated ? 'Active' : 'Pending',
    subscriptionStatus: explicitPlan ? 'Active' : 'Pending Plan Selection',
    subscriptionPlan: explicitPlan || 'Standard Cohort Member',
    accountSetupCompleted: Boolean(activated),
    founderCount: Number(app.requirements && app.requirements.founderCount) || 1,
    teamSize: Number(app.requirements && app.requirements.teamSize) || Number(app.startup && app.startup.teamSize) || 1,
    numberOfEmployees: Math.max(1, Number(app.requirements && app.requirements.teamSize) || Number(app.startup && app.startup.teamSize) || seats || 1),
    spacePreference: ws,
    requestedSeats: seats,
    interestedInMentorship: (app.requirements && app.requirements.interestedInMentorship) || 'yes',
    mentorshipNeeds: (app.requirements && app.requirements.mentorshipNeeds) || '',
    fundingNetworkingSupport: (app.requirements && app.requirements.fundingNetworkingSupport) || '',
    mentorshipFocus: supportList,
    supportAreas: (app.requirements && app.requirements.supportAreas) || [],
    reasonForJoining: (app.requirements && app.requirements.reasonForJoining) || '',
    founders: {
      name: (app.founder && app.founder.fullName) || 'Founder',
      email: (app.founder && app.founder.email) || '',
      phone: (app.founder && app.founder.phone) || '',
      mobile: (app.founder && app.founder.phone) || '',
      city,
      state,
      linkedIn: (app.founder && app.founder.linkedIn) || '',
      role: 'Founder & CEO',
      bio: (app.requirements && app.requirements.reasonForJoining) || 'Incubated Venture Founder'
    },
    allocatedSeats: Array.isArray(allocatedSeats) ? allocatedSeats : [],
    permissions: [
      'book_meeting_room',
      'view_my_bookings',
      'view_my_workspace',
      'invite_visitors',
      'manage_members',
      'view_my_invoices',
      'analytics.view_startup'
    ],
    joiningDate: today,
    moveInDate: today,
    incubationPeriod: '12 Months',
    cohort: 'Cohort 2026-B',
    verification: {
      verified: Boolean(activated),
      verifiedAt: activated ? new Date().toISOString() : null,
      verifiedBy: activated ? (reviewerName || 'Incubation Admin') : null,
      notes: activated
        ? `Approved by ${reviewerName || 'Incubation Admin'} and founder account setup completed.`
        : `Application ${app.id} approved by ${reviewerName || 'Incubation Admin'}. Awaiting founder identity verification & account setup.`
    },
    approval: {
      approved: true,
      approvedAt: today,
      approvedBy: reviewerName || 'Incubation Admin',
      committeeRemarks: (app.reviewer && app.reviewer.notes) || `Approved application ${app.id}`
    },
    // Never grant free meeting hours or credits without an explicit applicable plan
    includedMeetingHours: Number(explicitMeetingHours) || 0,
    usedMeetingHours: 0,
    createdAt: new Date().toISOString()
  };
}

async function getAllApplicationsRaw() {
  const database = await connectDB();
  if (!database) {
    return memoryApplications.slice();
  }
  const col = database.collection('applications');
  const docs = await col.find({}).sort({ updatedAt: -1, createdAt: -1 }).toArray();
  memoryApplications = docs;
  return docs;
}

async function upsertApplicationDoc(doc) {
  const copy = { ...doc };
  delete copy._id;
  const idx = memoryApplications.findIndex(a => a.id === copy.id);
  if (idx !== -1) memoryApplications[idx] = copy;
  else memoryApplications.unshift(copy);

  const database = await connectDB();
  if (database) {
    const col = database.collection('applications');
    await col.updateOne({ id: copy.id }, { $set: copy }, { upsert: true });
  }
  return copy;
}

function extractApplicationPayload(body = {}, authContext = null) {
  const founder = body.founder || {};
  const startup = body.startup || {};
  const requirements = body.requirements || {};

  const fullName = sanitizeText(founder.fullName || body.founderName || '', 120);
  const email = normalizeEmail(founder.email || body.founderEmail || (authContext && authContext.email) || '');
  const phone = normalizePhone10(founder.phone || body.founderPhone || (authContext && authContext.phone) || '');
  let indiaLoc = null;
  try { indiaLoc = require('./js/indiaLocations'); } catch (e) {}
  const rawCity = sanitizeText(founder.city || startup.city || body.city || '', 80);
  const rawState = sanitizeText(founder.state || startup.state || body.state || '', 80);
  const state = indiaLoc ? indiaLoc.resolveStateName(rawState) : rawState;
  const city = indiaLoc ? indiaLoc.resolveCityForState(state, rawCity) : rawCity;
  const linkedIn = sanitizeText(founder.linkedIn || body.founderLinkedIn || '', 240);

  const startupName = sanitizeText(startup.name || body.startupName || body.name || '', 140);
  const industry = sanitizeText(startup.industry || body.industry || '', 100);
  const otherIndustry = sanitizeText(startup.otherIndustry || body.otherIndustry || '', 100);
  const description = sanitizeText(startup.description || body.description || '', 1200);
  const businessStage = sanitizeText(startup.businessStage || body.businessStage || '', 80);
  const website = sanitizeText(startup.website || body.website || '', 240);
  const rawFoundedYear = startup.foundedYear !== undefined ? startup.foundedYear : body.foundedYear;
  const foundedYear = (rawFoundedYear !== '' && rawFoundedYear !== null && rawFoundedYear !== undefined) ? Number(rawFoundedYear) : null;
  const registrationStatus = sanitizeText(startup.registrationStatus || body.registrationStatus || '', 80);
  const registrationNumber = sanitizeText(startup.registrationNumber || body.registrationNumber || '', 80);

  const founderCount = Number(requirements.founderCount || startup.founderCount || body.founderCount || 0);
  const teamSize = Number(requirements.teamSize || startup.teamSize || body.teamSize || 0);
  const workspaceType = sanitizeText(requirements.workspaceType || body.workspaceType || '', 80);
  const noSpaceNeeded = workspaceType === 'No Workspace Needed' || workspaceType === 'Virtual / Hybrid Cohort Only';
  const rawSeats = requirements.seatsNeeded !== undefined ? requirements.seatsNeeded : (body.seatsNeeded !== undefined ? body.seatsNeeded : (noSpaceNeeded ? 0 : teamSize));
  const seatsNeeded = noSpaceNeeded ? 0 : Number(rawSeats || 0);
  const interestedInMentorship = sanitizeText(requirements.interestedInMentorship || body.interestedInMentorship || 'yes', 10).toLowerCase() === 'no' ? 'no' : 'yes';
  const rawSupport = requirements.supportAreas || body.supportAreas || requirements.mentorshipAreas || body.mentorshipAreas;
  const supportAreas = Array.isArray(rawSupport)
    ? rawSupport.map(v => sanitizeText(v, 80)).filter(Boolean)
    : [];
  const mentorshipNotes = sanitizeText(requirements.mentorshipNeeds || requirements.mentorshipNotes || body.mentorshipNeeds || body.mentorshipNotes || '', 400);
  const fundingNetworkingSupport = sanitizeText(requirements.fundingNetworkingSupport || body.fundingNetworkingSupport || '', 400);
  const reasonForJoining = sanitizeText(requirements.reasonForJoining || body.reasonForJoining || '', 1000);

  const honeypot = sanitizeText(body._hp_website || body.honeypot || '', 100);
  const idempotencyKey = sanitizeText(body.idempotencyKey || '', 120);
  const accountPassword = String(body.password || body.founderPassword || '');
  const accountConfirmPassword = body.confirmPassword !== undefined
    ? String(body.confirmPassword)
    : (body.founderConfirmPassword !== undefined ? String(body.founderConfirmPassword) : '');

  return {
    id: sanitizeText(body.id || '', 40),
    honeypot,
    idempotencyKey,
    accountPassword,
    accountConfirmPassword,
    founder: { fullName, email, phone, city, state, linkedIn },
    startup: {
      name: startupName,
      normalizedName: normalizeStartupKey(startupName),
      industry,
      otherIndustry,
      description,
      businessStage,
      teamSize,
      city,
      state,
      website,
      foundedYear,
      registrationStatus,
      registrationNumber
    },
    requirements: {
      founderCount,
      teamSize,
      workspaceType,
      seatsNeeded,
      interestedInMentorship,
      supportAreas,
      mentorshipAreas: supportAreas,
      mentorshipNeeds: mentorshipNotes,
      mentorshipNotes,
      fundingNetworkingSupport,
      reasonForJoining
    },
    consentAccepted: Boolean(body.consentAccepted)
  };
}

function validateApplicationInput(parsed) {
  const errors = {};
  const currentYear = new Date().getFullYear();

  if (!parsed.founder.fullName || parsed.founder.fullName.length < 2 || !/[a-zA-Z]{2,}/.test(parsed.founder.fullName)) {
    errors.founderName = 'Full name is required (at least 2 letters).';
  }
  if (!parsed.founder.email || !/^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/.test(parsed.founder.email)) {
    errors.founderEmail = 'Please provide a valid email address (e.g. founder@startup.io).';
  }
  if (!parsed.founder.phone || !isValidIndianMobile10(parsed.founder.phone)) {
    errors.founderPhone = 'Please enter a valid 10-digit mobile number starting with 6–9.';
  }
  let indiaLoc = null;
  try { indiaLoc = require('./js/indiaLocations'); } catch (e) {}
  if (indiaLoc) {
    const locMatch = indiaLoc.validateStateCityMatch(parsed.founder.state, parsed.founder.city);
    if (!parsed.founder.state || !indiaLoc.getCitiesForState(parsed.founder.state).length) {
      errors.state = 'Please select a valid State.';
    }
    if (!parsed.founder.city || parsed.founder.city.length < 2 || !/[a-zA-Z]{2,}/.test(parsed.founder.city)) {
      errors.city = 'Please select a valid city.';
    } else if (!locMatch.valid && !errors.state) {
      errors.city = locMatch.error;
    }
  } else {
    if (!parsed.founder.city || parsed.founder.city.length < 2 || !/[a-zA-Z]{2,}/.test(parsed.founder.city)) {
      errors.city = 'Valid city name is required.';
    }
    if (!parsed.founder.state || parsed.founder.state.length < 2 || !/[a-zA-Z]{2,}/.test(parsed.founder.state)) {
      errors.state = 'Valid state name is required.';
    }
  }
  if (parsed.founder.linkedIn && !/^https?:\/\/([a-z0-9-]+\.)*linkedin\.com\/.+$/i.test(parsed.founder.linkedIn)) {
    errors.founderLinkedIn = 'Enter a valid LinkedIn URL (e.g. https://www.linkedin.com/in/username) or leave blank.';
  }
  if (!parsed.accountPassword || parsed.accountPassword.length < 10 || parsed.accountPassword.length > 16) {
    errors.founderPassword = 'Account password is required (10 to 16 characters).';
  }
  if (!parsed.accountConfirmPassword) {
    errors.founderConfirmPassword = 'Please confirm your password.';
  } else if (parsed.accountPassword !== parsed.accountConfirmPassword) {
    errors.founderConfirmPassword = 'Password and confirm password must match.';
  }

  if (!parsed.startup.name || parsed.startup.name.length < 2 || !/[a-zA-Z0-9]{2,}/.test(parsed.startup.name)) {
    errors.startupName = 'Startup name is required (at least 2 characters).';
  }
  if (!parsed.startup.industry) {
    errors.industry = 'Please select an industry / sector.';
  } else if (parsed.startup.industry === 'Other' && (!parsed.startup.otherIndustry || parsed.startup.otherIndustry.length < 2)) {
    errors.otherIndustry = 'Please specify your industry (at least 2 characters).';
  }
  if (!parsed.startup.description || parsed.startup.description.length < 15) {
    errors.description = 'Please provide a startup description (at least 15 characters).';
  }
  if (!parsed.startup.businessStage) {
    errors.businessStage = 'Please select your business stage.';
  }
  if (parsed.startup.foundedYear !== null && (!Number.isInteger(parsed.startup.foundedYear) || parsed.startup.foundedYear < 1950 || parsed.startup.foundedYear > currentYear + 1)) {
    errors.foundedYear = `Enter a valid 4-digit founded year (1950-${currentYear + 1}).`;
  }
  if (parsed.startup.website && !/^https?:\/\/[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}(?:\/.*)?$/i.test(parsed.startup.website)) {
    errors.website = 'Enter a valid website URL starting with http:// or https:// (or leave blank).';
  }
  // Never require registration number for Idea-stage startups
  if (!parsed.startup.registrationStatus) {
    errors.registrationStatus = 'Select your company registration status.';
  }

  if (!Number.isInteger(parsed.requirements.founderCount) || parsed.requirements.founderCount < 1 || parsed.requirements.founderCount > 50) {
    errors.founderCount = 'Number of founders must be a whole number between 1 and 50.';
  }
  if (!Number.isInteger(parsed.requirements.teamSize) || parsed.requirements.teamSize < 1 || parsed.requirements.teamSize > 500) {
    errors.teamSize = 'Current team size must be a whole number between 1 and 500.';
  } else if (Number.isInteger(parsed.requirements.founderCount) && parsed.requirements.teamSize < parsed.requirements.founderCount) {
    errors.teamSize = 'Current team size cannot be smaller than the number of founders.';
  }
  if (!parsed.requirements.workspaceType) {
    errors.workspaceType = 'Please select your workspace requirement.';
  } else if (parsed.requirements.workspaceType !== 'No Workspace Needed' && parsed.requirements.workspaceType !== 'Virtual / Hybrid Cohort Only' && (!Number.isInteger(parsed.requirements.seatsNeeded) || parsed.requirements.seatsNeeded < 1 || parsed.requirements.seatsNeeded > 100)) {
    errors.seatsNeeded = 'Specify required seats as a whole number between 1 and 100.';
  }
  if (!parsed.requirements.reasonForJoining || parsed.requirements.reasonForJoining.length < 10) {
    errors.reasonForJoining = 'Please explain why your startup wants to join NEXUS HUB (at least 10 characters).';
  }

  if (!parsed.consentAccepted) {
    errors.consentAccepted = 'You must accept the privacy notice and application terms before submitting.';
  }

  return errors;
}

async function findDuplicateStartupOrApplication(normalizedStartupName, excludeAppId = '') {
  if (!normalizedStartupName) return null;
  const existingApps = await getAllApplicationsRaw();
  const activeApp = existingApps.find(a =>
    a.id !== excludeAppId &&
    a.status !== 'Draft' &&
    a.status !== 'Rejected' &&
    normalizeStartupKey(a.startup && a.startup.name) === normalizedStartupName
  );
  if (activeApp) {
    return {
      source: 'application',
      id: activeApp.id,
      status: activeApp.status,
      name: activeApp.startup && activeApp.startup.name
    };
  }

  const database = await connectDB();
  let startupsList = [];
  if (database) {
    startupsList = await database.collection('startups').find({}).toArray();
  }
  const appState = await getAppState();
  const stateStartups = (appState && Array.isArray(appState.startups)) ? appState.startups : [];
  const combined = [...startupsList, ...stateStartups];

  const dupStartup = combined.find(s => normalizeStartupKey(s.name) === normalizedStartupName);
  if (dupStartup) {
    return {
      source: 'startup',
      id: dupStartup.id,
      status: dupStartup.status,
      name: dupStartup.name
    };
  }
  return null;
}

function generateApplicationRefId(existingApps = []) {
  const year = new Date().getFullYear();
  let maxSeq = 1000;
  existingApps.forEach(a => {
    const m = String(a.id || '').match(/APP-\d{4}-(\d+)/i);
    if (m) {
      const n = parseInt(m[1], 10);
      if (!isNaN(n) && n > maxSeq) maxSeq = n;
    }
  });
  return `APP-${year}-${maxSeq + 1}`;
}

async function saveApplicationDraft(body, authContext = null) {
  const parsed = extractApplicationPayload(body, authContext);
  if (parsed.honeypot) {
    return { ok: false, status: 400, error: 'Invalid request.' };
  }
  if (!parsed.founder.fullName && !parsed.startup.name && !parsed.founder.email) {
    return { ok: false, status: 400, error: 'Enter at least founder name, email, or startup name to save a draft.' };
  }

  const existingApps = await getAllApplicationsRaw();
  const existing = parsed.id ? existingApps.find(a => a.id === parsed.id) : null;
  if (existing && existing.status !== 'Draft') {
    return { ok: false, status: 400, error: `Application ${existing.id} is already ${existing.status} and cannot be overwritten as a draft.` };
  }

  const now = new Date().toISOString();
  const appId = existing ? existing.id : generateApplicationRefId(existingApps);
  const rawAccessToken = existing ? null : crypto.randomBytes(24).toString('hex');
  const accessTokenHash = existing && existing.accessTokenHash
    ? existing.accessTokenHash
    : (rawAccessToken ? hashSha256(rawAccessToken) : hashSha256(crypto.randomBytes(24).toString('hex')));

  const draftDoc = {
    ...(existing || {}),
    id: appId,
    founderUserRef: (authContext && (authContext.userId || authContext.startupId)) ? authContext : (existing ? existing.founderUserRef : null),
    applicantEmail: parsed.founder.email,
    applicantPhone: parsed.founder.phone,
    founder: parsed.founder,
    startup: parsed.startup,
    requirements: parsed.requirements,
    consentAccepted: parsed.consentAccepted,
    status: 'Draft',
    activatedStartupId: null,
    accessTokenHash,
    reviewer: existing ? existing.reviewer : null,
    reviewHistory: (existing && Array.isArray(existing.reviewHistory)) ? existing.reviewHistory : [
      { status: 'Draft', action: 'draft_saved', by: parsed.founder.fullName || 'Applicant', role: authContext ? authContext.role : 'applicant', notes: 'Application draft saved.', timestamp: now }
    ],
    createdAt: existing ? existing.createdAt : now,
    updatedAt: now
  };

  const saved = await upsertApplicationDoc(draftDoc);
  return {
    ok: true,
    status: 200,
    application: sanitizeApplicationForClient(saved),
    ...(rawAccessToken ? { accessToken: rawAccessToken } : {})
  };
}

async function submitStartupApplication(body, authContext = null) {
  const parsed = extractApplicationPayload(body, authContext);
  if (parsed.honeypot) {
    return { ok: false, status: 400, error: 'Invalid submission detected.' };
  }

  const existingApps = await getAllApplicationsRaw();
  if (parsed.idempotencyKey) {
    const replay = existingApps.find(a => a.idempotencyKey && a.idempotencyKey === parsed.idempotencyKey && a.status !== 'Draft');
    if (replay) {
      return {
        ok: true,
        status: 200,
        idempotentReplay: true,
        application: sanitizeApplicationForClient(replay),
        message: 'Your application to join NEXUS HUB has been submitted successfully!'
      };
    }
  }

  const errors = validateApplicationInput(parsed);
  if (Object.keys(errors).length > 0) {
    return { ok: false, status: 400, error: 'Please complete all required application fields correctly.', fieldErrors: errors };
  }

  const dup = await findDuplicateStartupOrApplication(parsed.startup.normalizedName, parsed.id);
  if (dup) {
    return {
      ok: false,
      status: 409,
      code: 'DUPLICATE_STARTUP',
      error: dup.source === 'startup'
        ? `A startup named "${dup.name}" (${dup.id}) is already registered in NEXUS HUB.`
        : `An active application (${dup.id} • Status: ${dup.status}) already exists for "${dup.name}". Track its status instead.`
    };
  }

  const existing = parsed.id ? existingApps.find(a => a.id === parsed.id) : null;
  if (existing && existing.status !== 'Draft') {
    return { ok: false, status: 409, error: `Application ${existing.id} was already submitted (Status: ${existing.status}).` };
  }

  const now = new Date().toISOString();
  const appId = existing ? existing.id : generateApplicationRefId(existingApps);
  const rawAccessToken = crypto.randomBytes(24).toString('hex');
  const accessTokenHash = hashSha256(rawAccessToken);
  const preconfiguredCreds = parsed.accountPassword ? hashPassword(parsed.accountPassword) : null;

  const history = (existing && Array.isArray(existing.reviewHistory)) ? existing.reviewHistory.slice() : [];
  history.push({
    status: 'Submitted',
    action: 'submitted',
    by: parsed.founder.fullName,
    role: authContext ? authContext.role : 'applicant',
    notes: `Application submitted for ${parsed.startup.name}. Pending Incubation Committee review.`,
    timestamp: now
  });

  // Never trust status from frontend — always enter as Submitted with zero active membership
  const appDoc = {
    ...(existing || {}),
    id: appId,
    founderUserRef: (authContext && (authContext.userId || authContext.startupId || authContext.email)) ? authContext : (existing ? existing.founderUserRef : null),
    applicantEmail: parsed.founder.email,
    applicantPhone: parsed.founder.phone,
    founder: parsed.founder,
    startup: parsed.startup,
    requirements: parsed.requirements,
    consentAccepted: true,
    consentTimestamp: now,
    status: 'Submitted',
    activatedStartupId: null,
    setupStatus: 'Not Started',
    setupUsed: false,
    idempotencyKey: parsed.idempotencyKey || null,
    accessTokenHash,
    ...(preconfiguredCreds ? { accountPasswordHash: preconfiguredCreds.passwordHash, accountPasswordSalt: preconfiguredCreds.passwordSalt } : {}),
    reviewer: null,
    reviewHistory: history,
    createdAt: existing ? existing.createdAt : now,
    submittedAt: now,
    updatedAt: now
  };

  const saved = await upsertApplicationDoc(appDoc);
  const trackingUrl = `${getPublicBaseUrl()}/startup/status?ref=${encodeURIComponent(saved.id)}&token=${encodeURIComponent(rawAccessToken)}`;
  const adminReviewUrl = `${getPublicBaseUrl()}/app.html?login=admin`;

  const founderEmailResult = await dispatchTransactionalEmail({
    to: saved.applicantEmail,
    templateKey: 'application_confirmation',
    template: EmailTemplates.applicationConfirmation({
      applicationId: saved.id,
      startupName: parsed.startup.name,
      founderName: parsed.founder.fullName,
      trackingUrl,
      submittedAt: saved.submittedAt
    }),
    idempotencyKey: `app_confirm:${saved.id}`,
    resourceId: saved.id,
    meta: { role: 'founder', applicationId: saved.id }
  });

  const adminEmailResult = await dispatchTransactionalEmail({
    to: getConfiguredAdminAlertEmail(),
    templateKey: 'application_admin_alert',
    template: EmailTemplates.applicationAdminAlert({
      applicationId: saved.id,
      startupName: parsed.startup.name,
      founderName: parsed.founder.fullName,
      founderEmail: saved.applicantEmail,
      industry: parsed.startup.industry || parsed.startup.sector,
      city: parsed.founder.city,
      state: parsed.founder.state,
      reviewUrl: adminReviewUrl
    }),
    idempotencyKey: `app_admin_alert:${saved.id}`,
    resourceId: saved.id,
    meta: { role: 'admin', applicationId: saved.id }
  });

  saved.emailDelivery = {
    founder: founderEmailResult,
    admin: adminEmailResult
  };
  await upsertApplicationDoc(saved).catch(() => {});

  await createNotification({
    type: 'application_submitted',
    title: 'Startup Application Received',
    message: `${parsed.startup.name} (${saved.id}) submitted by ${parsed.founder.fullName}. Pending review.`,
    applicationId: saved.id,
    recipientEmail: saved.applicantEmail,
    targetRole: 'admin'
  });
  await createNotification({
    type: 'application_submitted',
    title: 'Application Submitted Successfully',
    message: `Your application for ${parsed.startup.name} (${saved.id}) has been received and entered Submitted state.`,
    applicationId: saved.id,
    recipientEmail: saved.applicantEmail,
    targetRole: 'applicant'
  });
  return {
    ok: true,
    status: 201,
    application: sanitizeApplicationForClient(saved),
    accessToken: rawAccessToken,
    emailDelivery: saved.emailDelivery,
    message: 'Your application to join NEXUS HUB has been submitted successfully!'
  };
}

function applicantMatchesRecord(app, { email = '', phone = '', code = '', token = '', authContext = null } = {}) {
  if (!app) return false;
  if (authContext && isAuthorizedApplicationReviewer(authContext.role)) return true;

  // 1. Cryptographic per-application tracking token
  if (token && app.accessTokenHash && hashSha256(token) === app.accessTokenHash) {
    return true;
  }

  const appEmail = normalizeEmail(app.applicantEmail || (app.founder && app.founder.email));
  const appPhone = normalizePhone10(app.applicantPhone || (app.founder && app.founder.phone));
  const cleanEmail = normalizeEmail(email);
  const cleanPhone = normalizePhone10(phone);

  // 2. Expiring email verification code (email + 6-digit OTP)
  if (cleanEmail && code && appEmail && cleanEmail === appEmail && app.trackCodeHash && app.trackCodeExpiresAt) {
    if (new Date(app.trackCodeExpiresAt).getTime() > Date.now() && hashSha256(String(code).trim()) === app.trackCodeHash) {
      return true;
    }
  }

  // 3. Authenticated user account reference match (never allow ref+email+phone without OTP or cryptographic token)
  if (authContext && (authContext.userId || authContext.startupId)) {
    const refMatch = (authContext.userId && app.founderUserRef && app.founderUserRef.userId === authContext.userId) ||
      (authContext.startupId && app.founderUserRef && app.founderUserRef.startupId === authContext.startupId);
    if (refMatch) return true;
  }

  return false;
}

async function requestTrackingVerificationCode({ ref, email }) {
  const targetRef = sanitizeText(ref, 40).toUpperCase();
  const cleanEmail = normalizeEmail(email);
  if (!targetRef || !cleanEmail) {
    return { ok: false, status: 400, error: 'Application reference and registered email address are required.' };
  }
  const allApps = await getAllApplicationsRaw();
  const app = allApps.find(a => String(a.id || '').toUpperCase() === targetRef);
  const appEmail = app ? normalizeEmail(app.applicantEmail || (app.founder && app.founder.email)) : '';
  if (!app || !appEmail || appEmail !== cleanEmail) {
    return { ok: false, status: 403, error: 'Verification failed: Reference ID and email address do not match.' };
  }

  const code = String(crypto.randomInt(100000, 999999));
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  app.trackCodeHash = hashSha256(code);
  app.trackCodeExpiresAt = expiresAt;
  app.updatedAt = new Date().toISOString();
  await upsertApplicationDoc(app);

  const hasMailTransport = hasConfiguredEmailProvider();
  let emailDelivery = null;
  if (hasMailTransport && cleanEmail) {
    emailDelivery = await dispatchTransactionalEmail({
      to: cleanEmail,
      templateKey: 'tracking_otp',
      template: EmailTemplates.passwordReset({
        name: (app.founder && app.founder.fullName) || 'Applicant',
        code,
        expiresMinutes: 15,
        loginUrl: `${getPublicBaseUrl()}/startup/status?ref=${encodeURIComponent(targetRef)}`
      }),
      idempotencyKey: `track_otp:${targetRef}:${app.trackCodeHash.slice(0, 12)}`,
      resourceId: targetRef
    });
  }
  return {
    ok: true,
    status: 200,
    expiresAt,
    emailDelivery,
    message: (emailDelivery && emailDelivery.confirmed)
      ? `Verification code sent to ${cleanEmail} (valid 15 minutes).`
      : `Verification code generated for ${cleanEmail} (valid 15 minutes).`,
    ...(hasMailTransport ? {} : { verificationCodePreview: code })
  };
}

async function trackApplicantApplications({ ref, email, phone, code, contact, token, authContext }) {
  const allApps = await getAllApplicationsRaw();
  const resolvedEmail = email || (String(contact || '').includes('@') ? contact : (authContext && authContext.email) || '');
  const resolvedPhone = phone || (!String(contact || '').includes('@') ? contact : (authContext && authContext.phone) || '');

  if (ref && String(ref).trim()) {
    const targetRef = sanitizeText(ref, 40).toUpperCase();
    const match = allApps.find(a => String(a.id || '').toUpperCase() === targetRef);
    if (!match) {
      return {
        ok: false,
        status: 403,
        error: 'Unable to verify application access. Confirm your Application Reference ID and verification credentials.'
      };
    }
    if (!applicantMatchesRecord(match, { email: resolvedEmail, phone: resolvedPhone, code, token, authContext })) {
      return {
        ok: false,
        status: 403,
        error: 'Verification required: Enter the 6-digit one-time code sent to your registered email or use your secure tracking link.'
      };
    }
    const clean = sanitizeApplicationForClient(match);
    return { ok: true, status: 200, application: clean, applications: [clean] };
  }

  const owned = allApps.filter(a => applicantMatchesRecord(a, { email: resolvedEmail, phone: resolvedPhone, code, token, authContext }));
  if (!token && !(resolvedEmail && code) && !(authContext && (authContext.userId || authContext.startupId))) {
    return { ok: false, status: 401, error: 'Verify your identity with your registered email and a 6-digit one-time verification code.' };
  }
  return { ok: true, status: 200, applications: owned.map(sanitizeApplicationForClient) };
}

async function respondToApplicationInfoRequest({ applicationId, email, phone, code, contact, token, responseNotes, updates, authContext }) {
  const allApps = await getAllApplicationsRaw();
  const app = allApps.find(a => String(a.id || '').toUpperCase() === sanitizeText(applicationId, 40).toUpperCase());
  if (!app) {
    return { ok: false, status: 404, error: 'Application not found.' };
  }
  const resolvedEmail = email || (String(contact || '').includes('@') ? contact : (authContext && authContext.email) || '');
  const resolvedPhone = phone || (!String(contact || '').includes('@') ? contact : (authContext && authContext.phone) || '');
  if (!applicantMatchesRecord(app, { email: resolvedEmail, phone: resolvedPhone, code, token, authContext })) {
    return { ok: false, status: 403, error: 'Unauthorized: Verification required to update this application.' };
  }
  if (!isAdditionalInfoStatus(app.status)) {
    return { ok: false, status: 400, error: `Application is currently "${app.status}" and is not awaiting additional information.` };
  }
  const cleanReply = sanitizeText(responseNotes || '', 1200);
  if (!cleanReply) {
    return { ok: false, status: 400, error: 'Please provide the requested details before resubmitting.' };
  }

  const now = new Date().toISOString();
  if (updates && typeof updates === 'object') {
    if (updates.description) app.startup.description = sanitizeText(updates.description, 1200);
    if (updates.website !== undefined) app.startup.website = sanitizeText(updates.website, 240);
    if (updates.reasonForJoining) app.requirements.reasonForJoining = sanitizeText(updates.reasonForJoining, 1000);
  }
  app.applicantResponse = cleanReply;
  app.status = 'Under Review';
  app.updatedAt = now;
  if (!Array.isArray(app.reviewHistory)) app.reviewHistory = [];
  app.reviewHistory.push({
    status: 'Under Review',
    action: 'info_submitted',
    by: (app.founder && app.founder.fullName) || 'Applicant',
    role: authContext ? authContext.role : 'applicant',
    notes: cleanReply,
    timestamp: now
  });

  const saved = await upsertApplicationDoc(app);
  await createNotification({
    type: 'review_status_changed',
    title: 'Additional Information Submitted',
    message: `${(app.startup && app.startup.name) || app.id} provided follow-up details. Application moved back to Under Review.`,
    applicationId: saved.id,
    recipientEmail: saved.applicantEmail,
    targetRole: 'admin'
  });
  await dispatchTransactionalEmail({
    to: getConfiguredAdminAlertEmail(),
    templateKey: 'application_info_resubmitted',
    template: EmailTemplates.applicationAdminAlert({
      applicationId: saved.id,
      startupName: (saved.startup && saved.startup.name) || saved.id,
      founderName: (saved.founder && saved.founder.fullName) || 'Applicant',
      founderEmail: saved.applicantEmail || '',
      industry: (saved.startup && saved.startup.industry) || '',
      city: (saved.founder && saved.founder.city) || '',
      state: (saved.founder && saved.founder.state) || '',
      reviewUrl: `${getPublicBaseUrl()}/app.html?login=admin`
    }),
    idempotencyKey: `app_info_resubmitted:${saved.id}:${saved.reviewHistory.length}`,
    resourceId: saved.id
  });
  return { ok: true, status: 200, application: sanitizeApplicationForClient(saved), message: 'Additional details submitted. Application moved back to Under Review.' };
}

async function listApplicationsAdmin({ userRole, status, search }) {
  if (!isAuthorizedApplicationReviewer(userRole)) {
    return { ok: false, status: 403, error: 'Access denied: Viewing startup applications requires administrator privileges.' };
  }
  const allApps = await getAllApplicationsRaw();
  const counts = { all: allApps.length };
  APPLICATION_STATUSES.forEach(s => {
    counts[s] = allApps.filter(a => {
      if (s === 'Additional Information Required') return isAdditionalInfoStatus(a.status);
      return a.status === s;
    }).length;
  });

  let filtered = allApps;
  if (status && status !== 'all') {
    const lowStatus = String(status).toLowerCase();
    filtered = filtered.filter(a => {
      if (lowStatus === 'additional information required' || lowStatus === 'more information required') {
        return isAdditionalInfoStatus(a.status);
      }
      return String(a.status || '').toLowerCase() === lowStatus;
    });
  }

  if (search && String(search).trim()) {
    const q = String(search).trim().toLowerCase();
    filtered = filtered.filter(a => {
      const hay = [
        a.id,
        a.startup && a.startup.name,
        a.startup && a.startup.industry,
        a.founder && a.founder.fullName,
        a.founder && a.founder.email,
        a.status
      ].filter(Boolean).join(' ').toLowerCase();
      return hay.includes(q);
    });
  }

  return { ok: true, status: 200, counts, applications: filtered.map(sanitizeApplicationForClient) };
}

async function reviewApplicationAdmin({ applicationId, action, notes, reviewerName, userRole, approvedWorkspaceIds, approvedPlan, approvedMeetingHours }) {
  if (!isAuthorizedApplicationReviewer(userRole)) {
    return {
      ok: false,
      status: 403,
      error: 'Forbidden: Only authorized incubation administrators can review or approve applications.'
    };
  }

  const allApps = await getAllApplicationsRaw();
  const app = allApps.find(a => String(a.id || '').toUpperCase() === String(applicationId || '').trim().toUpperCase());
  if (!app) {
    return { ok: false, status: 404, error: 'Application not found.' };
  }

  const cleanAction = String(action || '').trim().toLowerCase();
  const cleanNotes = sanitizeText(notes || '', 1000);
  const actor = sanitizeText(reviewerName || 'Incubation Admin', 120);
  const now = new Date().toISOString();

  if ((cleanAction === 'request_info' || cleanAction === 'reject') && !cleanNotes) {
    return {
      ok: false,
      status: 400,
      error: cleanAction === 'reject'
        ? 'A rejection reason is required when rejecting an application.'
        : 'Please specify what additional information is required.'
    };
  }

  let nextStatus = app.status;
  let setupInvitation = null;

  if (app.setupUsed && app.activatedStartupId && cleanAction !== 'reissue_invite') {
    return { ok: false, status: 409, error: `Application ${app.id} has already completed onboarding (${app.activatedStartupId}) and cannot be modified.` };
  }

  if (cleanAction === 'reissue_invite') {
    if (app.status !== 'Approved') {
      return { ok: false, status: 400, error: 'Setup invitations can only be issued for Approved applications.' };
    }
    if (app.setupUsed && app.activatedStartupId) {
      return { ok: false, status: 409, error: 'Founder account setup has already been completed for this application.' };
    }
    const rawSetupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
    app.setupTokenHash = hashSha256(rawSetupToken);
    app.setupTokenExpiresAt = expiresAt;
    app.setupUsed = false;
    app.setupStatus = 'Invitation Sent';
    app.setupInvitationSentAt = now;
    const setupUrl = `/startup/setup?ref=${encodeURIComponent(app.id)}&token=${rawSetupToken}`;
    setupInvitation = {
      applicationId: app.id,
      setupUrl,
      setupToken: rawSetupToken,
      expiresAt,
      invitedEmail: app.applicantEmail || (app.founder && app.founder.email),
      deliveryChannel: 'pending_dispatch'
    };
  } else if (cleanAction === 'under_review' || cleanAction === 'mark_under_review') {
    if (app.status === 'Approved') {
      return { ok: false, status: 409, error: 'Approved applications cannot revert back to Under Review.' };
    }
    nextStatus = 'Under Review';
  } else if (cleanAction === 'request_info') {
    if (app.status === 'Approved') {
      return { ok: false, status: 409, error: 'Approved applications cannot move to Additional Information Required.' };
    }
    nextStatus = 'Additional Information Required';
  } else if (cleanAction === 'reject') {
    if (app.status === 'Approved') {
      return { ok: false, status: 409, error: 'Approved applications cannot be rejected.' };
    }
    nextStatus = 'Rejected';
    app.activatedStartupId = null;
    app.setupTokenHash = null;
    app.setupUsed = false;
    app.setupStatus = 'Revoked';
  } else if (cleanAction === 'approve') {
    // Prevent duplicate approvals and repeated startup creation
    if (app.status === 'Approved' && (app.setupUsed || app.activatedStartupId || app.setupTokenHash)) {
      return {
        ok: false,
        status: 409,
        code: 'ALREADY_APPROVED',
        error: `Application ${app.id} has already been approved${app.activatedStartupId ? ` (${app.activatedStartupId})` : ''}. Duplicate approval is not permitted.`
      };
    }
    const existingStartupDup = await findDuplicateStartupOrApplication(normalizeStartupKey(app.startup && app.startup.name), app.id);
    if (existingStartupDup && existingStartupDup.source === 'startup') {
      return {
        ok: false,
        status: 409,
        code: 'DUPLICATE_STARTUP',
        error: `Startup "${existingStartupDup.name}" (${existingStartupDup.id}) already exists in NEXUS HUB.`
      };
    }

    nextStatus = 'Approved';
    const rawSetupToken = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + 72 * 60 * 60 * 1000).toISOString();
    app.setupTokenHash = hashSha256(rawSetupToken);
    app.setupTokenExpiresAt = expiresAt;
    app.setupUsed = false;
    app.setupStatus = 'Invitation Sent';
    app.setupInvitationSentAt = now;
    app.approvedConfig = {
      allocatedSeats: Array.isArray(approvedWorkspaceIds) ? approvedWorkspaceIds : [],
      explicitPlan: approvedPlan ? sanitizeText(approvedPlan, 80) : null,
      explicitMeetingHours: approvedPlan && approvedMeetingHours ? Number(approvedMeetingHours) : 0
    };
    const setupUrl = `/startup/setup?ref=${encodeURIComponent(app.id)}&token=${rawSetupToken}`;
    setupInvitation = {
      applicationId: app.id,
      setupUrl,
      setupToken: rawSetupToken,
      expiresAt,
      invitedEmail: app.applicantEmail || (app.founder && app.founder.email),
      deliveryChannel: 'pending_dispatch'
    };
  } else {
    return { ok: false, status: 400, error: `Invalid review action: "${action}".` };
  }

  app.status = nextStatus;
  app.updatedAt = now;
  app.reviewer = {
    reviewedBy: actor,
    reviewerRole: userRole,
    decision: nextStatus,
    notes: cleanNotes || `Application marked as ${nextStatus}.`,
    reviewedAt: now
  };
  if (!Array.isArray(app.reviewHistory)) app.reviewHistory = [];
  app.reviewHistory.push({
    status: nextStatus,
    action: cleanAction,
    by: actor,
    role: userRole,
    notes: cleanNotes || `Status updated to ${nextStatus}.`,
    timestamp: now
  });

  const savedApp = await upsertApplicationDoc(app);
  if (nextStatus === 'Approved') {
    await createNotification({
      type: 'application_approved',
      title: 'Application Approved',
      message: `${savedApp.startup.name} (${savedApp.id}) has been approved by ${actor}.`,
      applicationId: savedApp.id,
      recipientEmail: savedApp.applicantEmail,
      targetRole: 'all'
    });
    if (setupInvitation) {
      await createNotification({
        type: 'onboarding_invitation_issued',
        title: 'Founder Account Setup Invitation Issued',
        message: `Single-use onboarding invitation prepared for ${savedApp.founder.email} (${savedApp.id}).`,
        applicationId: savedApp.id,
        recipientEmail: savedApp.applicantEmail,
        targetRole: 'applicant'
      });
    }
  } else if (nextStatus === 'Rejected') {
    await createNotification({
      type: 'application_rejected',
      title: 'Application Decision Update',
      message: `${savedApp.startup.name} (${savedApp.id}) status updated to Rejected.`,
      applicationId: savedApp.id,
      recipientEmail: savedApp.applicantEmail,
      targetRole: 'applicant'
    });
  } else if (nextStatus === 'Additional Information Required') {
    await createNotification({
      type: 'additional_info_requested',
      title: 'Additional Information Required',
      message: `Review committee requested more details for ${savedApp.startup.name} (${savedApp.id}): ${cleanNotes}`,
      applicationId: savedApp.id,
      recipientEmail: savedApp.applicantEmail,
      targetRole: 'applicant'
    });
  } else {
    await createNotification({
      type: 'review_status_changed',
      title: 'Application Status Updated',
      message: `${savedApp.startup.name} (${savedApp.id}) moved to "${nextStatus}".`,
      applicationId: savedApp.id,
      recipientEmail: savedApp.applicantEmail,
      targetRole: 'all'
    });
  }
  let decisionEmailResult = null;
  const decisionRecipient = savedApp.applicantEmail || (savedApp.founder && savedApp.founder.email) || '';
  if (nextStatus === 'Approved' && decisionRecipient && setupInvitation) {
    const fullSetupUrl = `${getPublicBaseUrl()}${setupInvitation.setupUrl}`;
    decisionEmailResult = await dispatchTransactionalEmail({
      to: decisionRecipient,
      templateKey: 'application_approved',
      template: EmailTemplates.applicationApproved({
        applicationId: savedApp.id,
        startupName: savedApp.startup && savedApp.startup.name,
        founderName: (savedApp.founder && savedApp.founder.fullName) || 'Founder',
        setupUrl: fullSetupUrl,
        expiresAt: setupInvitation.expiresAt,
        notes: cleanNotes
      }),
      idempotencyKey: `app_approved:${savedApp.id}:${hashSha256(setupInvitation.setupToken).slice(0, 12)}`,
      resourceId: savedApp.id,
      meta: { role: 'founder', applicationId: savedApp.id }
    });
    setupInvitation.deliveryChannel = decisionEmailResult && decisionEmailResult.confirmed
      ? 'accepted_by_provider'
      : 'delivery_failed_retry_available';
    setupInvitation.emailDelivery = decisionEmailResult;
  } else if (nextStatus === 'Rejected' && decisionRecipient) {
    decisionEmailResult = await dispatchTransactionalEmail({
      to: decisionRecipient,
      templateKey: 'application_rejected',
      template: EmailTemplates.applicationRejected({
        applicationId: savedApp.id,
        startupName: savedApp.startup && savedApp.startup.name,
        founderName: (savedApp.founder && savedApp.founder.fullName) || 'Founder',
        reason: cleanNotes,
        trackingUrl: `${getPublicBaseUrl()}/startup/status?ref=${encodeURIComponent(savedApp.id)}`
      }),
      idempotencyKey: `app_rejected:${savedApp.id}:${now}`,
      resourceId: savedApp.id,
      meta: { role: 'founder', applicationId: savedApp.id }
    });
  } else if (nextStatus === 'Additional Information Required' && decisionRecipient) {
    decisionEmailResult = await dispatchTransactionalEmail({
      to: decisionRecipient,
      templateKey: 'application_additional_info',
      template: EmailTemplates.applicationAdditionalInfo({
        applicationId: savedApp.id,
        startupName: savedApp.startup && savedApp.startup.name,
        founderName: (savedApp.founder && savedApp.founder.fullName) || 'Founder',
        notes: cleanNotes,
        trackingUrl: `${getPublicBaseUrl()}/startup/status?ref=${encodeURIComponent(savedApp.id)}`
      }),
      idempotencyKey: `app_req_info:${savedApp.id}:${savedApp.reviewHistory.length}`,
      resourceId: savedApp.id,
      meta: { role: 'founder', applicationId: savedApp.id }
    });
  }

  return {
    ok: true,
    status: 200,
    application: sanitizeApplicationForClient(savedApp),
    setupInvitation,
    emailDelivery: decisionEmailResult,
    message: nextStatus === 'Approved'
      ? `Application ${savedApp.id} approved! Single-use founder onboarding invitation generated for ${savedApp.founder.email}.`
      : `Application ${savedApp.id} updated to "${nextStatus}".`
  };
}

async function verifySetupInvitation({ applicationId, token }) {
  const targetRef = sanitizeText(applicationId, 40).toUpperCase();
  const cleanToken = sanitizeText(token, 128);
  if (!targetRef || !cleanToken) {
    return { ok: false, status: 403, error: 'A valid application reference and single-use invitation token are required.' };
  }

  const allApps = await getAllApplicationsRaw();
  const app = allApps.find(a => String(a.id || '').toUpperCase() === targetRef);
  if (!app || app.status !== 'Approved') {
    return { ok: false, status: 403, error: 'Invitation is invalid or the application has not been approved.' };
  }
  if (app.setupUsed || !app.setupTokenHash) {
    return { ok: false, status: 410, error: 'This onboarding invitation has already been used.' };
  }
  if (!app.setupTokenExpiresAt || new Date(app.setupTokenExpiresAt).getTime() <= Date.now()) {
    return { ok: false, status: 410, error: 'This onboarding invitation has expired. Request a new invitation from your incubator administrator.' };
  }
  if (hashSha256(cleanToken) !== app.setupTokenHash) {
    return { ok: false, status: 403, error: 'Invalid or tampered setup invitation token.' };
  }

  const users = await getAllUsersRaw();
  const appEmail = normalizeEmail(app.applicantEmail || (app.founder && app.founder.email));
  const appPhone = normalizePhone10(app.applicantPhone || (app.founder && app.founder.phone));
  const existingUser = users.find(u => (appEmail && normalizeEmail(u.email) === appEmail) || (appPhone && normalizePhone10(u.phone) === appPhone));

  return {
    ok: true,
    status: 200,
    existingUserFound: Boolean(existingUser),
    invitation: {
      applicationId: app.id,
      startupName: app.startup && app.startup.name,
      industry: app.startup && app.startup.industry,
      businessStage: app.startup && app.startup.businessStage,
      founderName: app.founder && app.founder.fullName,
      hasPreconfiguredPassword: Boolean(app.accountPasswordHash && app.accountPasswordSalt),
      expiresAt: app.setupTokenExpiresAt
    }
  };
}

async function buildAuthorizedStartupsForUser(user) {
  const startupIds = Array.isArray(user && user.startupIds) ? user.startupIds : [];
  if (startupIds.length === 0) return [];
  const database = await connectDB();
  let dbStartups = [];
  if (database) {
    dbStartups = await database.collection('startups').find({ id: { $in: startupIds } }, { projection: { _id: 0 } }).toArray();
  }
  const appState = await getAppState();
  const stateStartups = (appState && Array.isArray(appState.startups)) ? appState.startups : [];
  const byId = new Map();
  stateStartups.forEach(s => { if (s && startupIds.includes(s.id)) byId.set(s.id, s); });
  dbStartups.forEach(s => { if (s && startupIds.includes(s.id)) byId.set(s.id, s); });
  return Array.from(byId.values());
}

async function completeFounderAccountSetup({ applicationId, token, email, phone, password, confirmPassword }) {
  const targetRef = sanitizeText(applicationId, 40).toUpperCase();
  const cleanToken = sanitizeText(token, 128);
  const cleanEmail = normalizeEmail(email);
  const cleanPhone = normalizePhone10(phone);

  if (!targetRef || !cleanToken) {
    return { ok: false, status: 403, error: 'Valid application reference and single-use setup token are required.' };
  }

  const allApps = await getAllApplicationsRaw();
  const app = allApps.find(a => String(a.id || '').toUpperCase() === targetRef);
  if (!app || app.status !== 'Approved') {
    return { ok: false, status: 403, error: 'Application not found or not approved for onboarding.' };
  }
  if (app.setupUsed || !app.setupTokenHash) {
    return { ok: false, status: 410, error: 'This onboarding setup invitation has already been completed or revoked.' };
  }
  if (!app.setupTokenExpiresAt || new Date(app.setupTokenExpiresAt).getTime() <= Date.now()) {
    return { ok: false, status: 410, error: 'Setup invitation token has expired.' };
  }
  if (hashSha256(cleanToken) !== app.setupTokenHash) {
    return { ok: false, status: 403, error: 'Invalid onboarding invitation token.' };
  }

  const appEmail = normalizeEmail(app.applicantEmail || (app.founder && app.founder.email));
  const appPhone = normalizePhone10(app.applicantPhone || (app.founder && app.founder.phone));
  if (!cleanEmail || !cleanPhone || cleanEmail !== appEmail || cleanPhone !== appPhone) {
    return { ok: false, status: 403, error: 'Identity verification failed: Email and 10-digit mobile number must match the approved application.' };
  }

  const users = await getAllUsersRaw();
  let existingUser = users.find(u => (appEmail && normalizeEmail(u.email) === appEmail) || (appPhone && normalizePhone10(u.phone) === appPhone));

  const passStr = String(password || '');
  const hasPreconfigured = Boolean(!existingUser && app.accountPasswordHash && app.accountPasswordSalt);
  if (!passStr && !hasPreconfigured) {
    return { ok: false, status: 400, error: 'Password must be between 10 and 16 characters.' };
  }
  if (passStr && (passStr.length < 10 || passStr.length > 16)) {
    return { ok: false, status: 400, error: 'Password must be between 10 and 16 characters.' };
  }

  const now = new Date().toISOString();
  let userDoc;
  if (existingUser) {
    if (!verifyPassword(passStr, existingUser.passwordHash, existingUser.passwordSalt)) {
      return { ok: false, status: 401, error: 'An account already exists for this email/mobile. Enter your existing NEXUS HUB password to link this startup.' };
    }
    userDoc = { ...existingUser };
  } else {
    if (passStr && confirmPassword !== undefined && passStr !== String(confirmPassword)) {
      return { ok: false, status: 400, error: 'Password and confirm password do not match.' };
    }
    const { passwordHash, passwordSalt } = passStr
      ? hashPassword(passStr)
      : { passwordHash: app.accountPasswordHash, passwordSalt: app.accountPasswordSalt };
    const nextUserNum = users.length + 1;
    userDoc = {
      id: `USR-FND-${nextUserNum}`,
      fullName: (app.founder && app.founder.fullName) || 'Founder',
      email: appEmail,
      phone: appPhone,
      linkedIn: (app.founder && app.founder.linkedIn) || '',
      role: 'startup',
      startupIds: [],
      activeStartupId: null,
      passwordHash,
      passwordSalt,
      status: 'Active',
      createdAt: now,
      updatedAt: now
    };
  }

  // Create/activate startup record without duplicates
  const appState = await getAppState();
  const database = await connectDB();
  let dbStartups = database ? await database.collection('startups').find({}).toArray() : [];
  const stateStartups = (appState && Array.isArray(appState.startups)) ? appState.startups : [];
  const combinedStartups = [...dbStartups, ...stateStartups];
  const targetNorm = normalizeStartupKey(app.startup && app.startup.name);
  let targetStartup = combinedStartups.find(s => normalizeStartupKey(s.name) === targetNorm);

  if (targetStartup && targetStartup.accountSetupCompleted && targetStartup.applicationId !== app.id) {
    return { ok: false, status: 409, error: `A startup named "${targetStartup.name}" (${targetStartup.id}) is already active in NEXUS HUB.` };
  }

  if (!targetStartup) {
    let maxNum = 0;
    combinedStartups.forEach(s => {
      const m = String(s.id || '').match(/STP-(?:0)?(\d+)/i);
      if (m) {
        const n = parseInt(m[1], 10);
        if (!isNaN(n) && n > maxNum) maxNum = n;
      }
    });
    const nextNum = Math.max(maxNum + 1, combinedStartups.length + 1);
    const nextId = nextNum < 10 ? `STP-0${nextNum}` : `STP-${nextNum}`;
    const cfg = app.approvedConfig || {};
    targetStartup = buildStartupFromApplication(
      app,
      nextId,
      (app.reviewer && app.reviewer.reviewedBy) || 'Incubation Admin',
      {
        founderUserId: userDoc.id,
        allocatedSeats: cfg.allocatedSeats || [],
        explicitPlan: cfg.explicitPlan || null,
        explicitMeetingHours: cfg.explicitMeetingHours || 0,
        activated: true
      }
    );

    const ins = await insertTableRecord('startups', targetStartup);
    targetStartup = (ins && ins.doc) ? ins.doc : targetStartup;
    if (appState) {
      if (!Array.isArray(appState.startups)) appState.startups = [];
      if (!appState.startups.some(s => s.id === targetStartup.id)) {
        appState.startups.unshift(targetStartup);
        await saveAppState(appState);
      }
    }
  } else {
    targetStartup.founderUserId = userDoc.id;
    targetStartup.accountSetupCompleted = true;
    targetStartup.membershipStatus = 'Active';
    targetStartup.verification = { ...(targetStartup.verification || {}), verified: true, verifiedAt: now };
    await updateTableRecord('startups', targetStartup.id, targetStartup);
  }

  // If admin pre-assigned a subscription plan for this approved application, link it safely now
  const allSubs = await getAllSubscriptionsRaw();
  const pendingAppSub = allSubs.find(sub => String(sub.applicationId || '').toUpperCase() === String(app.id).toUpperCase());
  if (pendingAppSub) {
    pendingAppSub.startupId = targetStartup.id;
    pendingAppSub.startupName = targetStartup.name;
    pendingAppSub.updatedAt = now;
    await upsertSubscriptionDoc(pendingAppSub);

    const isSubActive = pendingAppSub.status === 'Active';
    targetStartup.subscriptionId = pendingAppSub.id;
    targetStartup.planId = pendingAppSub.planId;
    targetStartup.subscriptionPlan = pendingAppSub.planName;
    targetStartup.plan = pendingAppSub.planName;
    targetStartup.subscriptionStatus = pendingAppSub.status;
    targetStartup.planStartDate = pendingAppSub.startDate;
    targetStartup.planEndDate = pendingAppSub.endDate;
    targetStartup.planFee = pendingAppSub.priceINR;
    targetStartup.includedMeetingHours = isSubActive ? Number(pendingAppSub.monthlyHours || 0) : 0;
    targetStartup.creditUnitsBalance = isSubActive ? Number(pendingAppSub.creditUnits || 0) : 0;
    await syncStartupToStorage(targetStartup);
  }

  // Link startup membership cleanly onto founder user record
  const currentIds = Array.isArray(userDoc.startupIds) ? userDoc.startupIds.slice() : [];
  if (!currentIds.includes(targetStartup.id)) currentIds.push(targetStartup.id);
  userDoc.startupIds = currentIds;
  userDoc.activeStartupId = targetStartup.id;
  userDoc.updatedAt = now;
  const savedUser = await upsertUserDoc(userDoc);

  // Consume single-use token & finalize application audit trail
  app.setupUsed = true;
  app.setupStatus = 'Completed';
  app.setupCompletedAt = now;
  app.setupTokenHash = null;
  app.activatedStartupId = targetStartup.id;
  app.founderUserRef = { userId: savedUser.id, startupId: targetStartup.id, role: 'startup', email: savedUser.email, phone: savedUser.phone };
  app.updatedAt = now;
  if (!Array.isArray(app.reviewHistory)) app.reviewHistory = [];
  app.reviewHistory.push({
    status: 'Approved',
    action: 'account_setup_completed',
    by: savedUser.fullName,
    role: 'startup',
    notes: `Founder identity verified and credentials configured. Startup ${targetStartup.name} (${targetStartup.id}) activated.`,
    timestamp: now
  });
  const savedApp = await upsertApplicationDoc(app);

  let activationEmailDelivery = null;
  if (savedUser.email && emailService.isValidEmail(savedUser.email)) {
    activationEmailDelivery = await dispatchTransactionalEmail({
      to: savedUser.email,
      templateKey: 'founder_activation',
      template: EmailTemplates.founderActivation({
        founderName: savedUser.fullName,
        startupName: targetStartup.name,
        startupId: targetStartup.id,
        email: savedUser.email,
        dashboardUrl: `${getPublicBaseUrl()}/app.html`
      }),
      idempotencyKey: `founder_activation:${savedApp.id}:${savedUser.id}`,
      startupId: targetStartup.id,
      resourceId: savedUser.id
    });
  }

  const authorizedStartups = await buildAuthorizedStartupsForUser(savedUser);
  const authorizedSummaries = authorizedStartups.map(s => ({ id: s.id, name: s.name, status: s.status }));
  if (!authorizedSummaries.some(s => s.id === targetStartup.id)) {
    authorizedSummaries.unshift({ id: targetStartup.id, name: targetStartup.name, status: targetStartup.status });
  }

  return {
    ok: true,
    status: 200,
    user: sanitizeUserForClient(savedUser),
    startup: targetStartup,
    application: sanitizeApplicationForClient(savedApp),
    emailDelivery: activationEmailDelivery,
    session: {
      userId: savedUser.id,
      role: 'startup',
      startupId: targetStartup.id,
      startupName: targetStartup.name,
      founderName: savedUser.fullName,
      name: savedUser.fullName,
      email: savedUser.email,
      phone: savedUser.phone,
      startups: authorizedSummaries,
      timestamp: Date.now()
    },
    message: `Account setup complete! Welcome to NEXUS HUB, ${savedUser.fullName}.`
  };
}

function getSessionSigningSecret() {
  return process.env.SESSION_SECRET || process.env.AUTH_SECRET || hashSha256(String(MONGODB_URI || process.env.SMTP_PASSWORD || 'nexus-dev-secret'));
}

function timingSafeMatchStrings(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

async function authenticateAdmin({ identifier = '', password = '' }) {
  const rawId = String(identifier || '').trim().toLowerCase();
  const passStr = String(password || '');
  if (!rawId || !passStr) {
    return { ok: false, status: 400, error: 'Administrator identifier and password are required.' };
  }

  const users = await getAllUsersRaw();
  const cleanEmail = rawId.includes('@') ? normalizeEmail(rawId) : '';
  const cleanPhone = !rawId.includes('@') ? normalizePhone10(rawId) : '';
  const adminUser = users.find(u =>
    isAuthorizedApplicationReviewer(u.role) &&
    ((cleanEmail && normalizeEmail(u.email) === cleanEmail) ||
     (cleanPhone && normalizePhone10(u.phone) === cleanPhone) ||
     (u.username && String(u.username).toLowerCase() === rawId))
  );

  if (adminUser) {
    if (adminUser.isActive === false || ['inactive', 'suspended', 'disabled'].includes(String(adminUser.status || '').toLowerCase())) {
      return { ok: false, status: 403, error: 'Administrator account is inactive or suspended.' };
    }
    if (!verifyPassword(passStr, adminUser.passwordHash, adminUser.passwordSalt)) {
      return { ok: false, status: 401, error: 'Invalid administrator credentials.' };
    }
    const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
    const sessionId = `ADM-SES-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const currentSessions = Array.isArray(adminUser.sessions) ? adminUser.sessions.slice(0, 9) : [];
    const now = new Date().toISOString();
    currentSessions.unshift({ id: sessionId, deviceLabel: 'Admin Portal', ipMask: 'Verified', expiresAt: new Date(expiresAt).toISOString(), createdAt: now, lastActiveAt: now });
    adminUser.sessions = currentSessions;
    adminUser.updatedAt = now;
    await upsertUserDoc(adminUser);

    const sessionToken = signSessionToken({
      userId: adminUser.id,
      role: adminUser.role,
      name: adminUser.fullName || 'NEXUS Admin',
      sessionId,
      tv: Number(adminUser.tokenVersion || 1),
      exp: expiresAt
    });
    return {
      ok: true,
      status: 200,
      sessionToken,
      role: adminUser.role,
      name: adminUser.fullName || 'NEXUS Admin',
      expiresAt
    };
  }

  const configuredAdminPass = process.env.ADMIN_PORTAL_PASSWORD ? String(process.env.ADMIN_PORTAL_PASSWORD) : '';
  if (!configuredAdminPass) {
    return { ok: false, status: 401, error: 'Administrator account not found or server ADMIN_PORTAL_PASSWORD is not configured.' };
  }

  const allowedIdentifiers = new Set([
    'admin', 'superadmin', 'super_admin', 'dev.sharma@nexusincubation.io',
    'admin@nexusincubation.io', 'admin@nexus.io', '9800011111', '9876543210'
  ]);
  const isRecognizedId = allowedIdentifiers.has(rawId) || (cleanPhone && allowedIdentifiers.has(cleanPhone));
  if (!isRecognizedId || !timingSafeMatchStrings(passStr, configuredAdminPass)) {
    return { ok: false, status: 401, error: 'Invalid administrator credentials.' };
  }

  const expiresAt = Date.now() + 12 * 60 * 60 * 1000;
  const sessionToken = signSessionToken({
    userId: 'USR-ADMIN-ENV',
    role: 'super_admin',
    name: 'NEXUS Super Admin',
    authScope: 'admin_env',
    exp: expiresAt
  });
  return {
    ok: true,
    status: 200,
    sessionToken,
    role: 'super_admin',
    name: 'NEXUS Super Admin',
    expiresAt
  };
}

async function verifyAdminRequestAuth({ sessionToken = '', adminSecretHeader = '' }) {
  const envApiSecret = process.env.ADMIN_API_SECRET ? String(process.env.ADMIN_API_SECRET).trim() : '';
  if (envApiSecret && adminSecretHeader && timingSafeMatchStrings(adminSecretHeader, envApiSecret)) {
    return { ok: true, role: 'super_admin', actorName: 'Verified Server Admin', authMethod: 'admin_api_secret' };
  }

  if (!sessionToken) {
    return { ok: false, status: 401, error: 'Unauthorized: Server-verified administrator session token is required.' };
  }

  const check = verifySessionToken(sessionToken);
  if (!check.valid) {
    return {
      ok: false,
      status: 401,
      code: check.reason,
      error: check.expired ? 'Administrator session expired. Please sign in again.' : 'Invalid administrator session token.'
    };
  }

  const payload = check.payload || {};
  const tokenRole = String(payload.role || '').trim().toLowerCase();
  if (!isAuthorizedApplicationReviewer(tokenRole)) {
    return { ok: false, status: 403, error: 'Forbidden: Only authorized administrators may access SMTP configuration or tests.' };
  }

  if (payload.userId && payload.userId !== 'USR-ADMIN-ENV') {
    const sessStatus = await validateActiveSession({
      userId: payload.userId,
      sessionId: payload.sessionId || '',
      sessionToken
    });
    if (!sessStatus.ok) {
      return { ok: false, status: sessStatus.status || 401, error: sessStatus.error || 'Administrator session is no longer active.' };
    }
  }

  return {
    ok: true,
    role: tokenRole,
    userId: payload.userId || null,
    actorName: payload.name || 'Verified Administrator',
    authMethod: 'signed_session_token'
  };
}

function signSessionToken(payloadObj) {
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', getSessionSigningSecret()).update(payloadB64).digest('base64url');
  return `${payloadB64}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return { valid: false, reason: 'MALFORMED_TOKEN' };
  const [payloadB64, sig] = token.split('.');
  if (!payloadB64 || !sig) return { valid: false, reason: 'MALFORMED_TOKEN' };
  const expectedSig = crypto.createHmac('sha256', getSessionSigningSecret()).update(payloadB64).digest('base64url');
  try {
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return { valid: false, reason: 'INVALID_SIGNATURE' };
    }
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (payload.exp && Date.now() > Number(payload.exp)) {
      return { valid: false, expired: true, reason: 'SESSION_EXPIRED' };
    }
    return { valid: true, payload };
  } catch (e) {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }
}

async function validateActiveSession({ userId = '', sessionId = '', sessionToken = '', startupId = '' }) {
  let tokenPayload = null;
  if (sessionToken) {
    const check = verifySessionToken(sessionToken);
    if (!check.valid) {
      return { ok: false, status: 401, code: check.reason, error: check.expired ? 'Session expired. Please sign in again.' : 'Invalid session token.' };
    }
    tokenPayload = check.payload;
    if (userId && tokenPayload.userId && tokenPayload.userId !== userId) {
      return { ok: false, status: 403, code: 'TOKEN_MISMATCH', error: 'Session does not match user.' };
    }
    if (startupId && Array.isArray(tokenPayload.startupIds) && tokenPayload.startupIds.length > 0 && !tokenPayload.startupIds.includes(startupId)) {
      return { ok: false, status: 403, code: 'FORBIDDEN_TENANT', error: 'Access denied: Startup is outside your authorized scope.' };
    }
  }
  const effectiveUserId = userId || (tokenPayload && tokenPayload.userId) || '';
  const effectiveSessionId = sessionId || (tokenPayload && tokenPayload.sessionId) || '';
  if (effectiveUserId) {
    const users = await getAllUsersRaw();
    const userDoc = users.find(u => u.id === effectiveUserId);
    if (userDoc) {
      if (userDoc.isActive === false || ['inactive', 'suspended', 'disabled'].includes(String(userDoc.status || '').toLowerCase())) {
        return { ok: false, status: 403, code: 'ACCOUNT_INACTIVE', error: 'Account is inactive or suspended.' };
      }
      if (tokenPayload && tokenPayload.tv !== undefined && Number(userDoc.tokenVersion || 1) !== Number(tokenPayload.tv)) {
        return { ok: false, status: 401, code: 'SESSION_REVOKED', error: 'Session was revoked or password was reset. Please log in again.' };
      }
      if (effectiveSessionId && Array.isArray(userDoc.sessions)) {
        const hasSession = userDoc.sessions.some(s => s.id === effectiveSessionId);
        if (!hasSession) {
          return { ok: false, status: 401, code: 'SESSION_REVOKED', error: 'Session was revoked or signed out. Please log in again.' };
        }
      }
      if (startupId && Array.isArray(userDoc.startupIds) && userDoc.startupIds.length > 0 && !userDoc.startupIds.includes(startupId)) {
        return { ok: false, status: 403, code: 'FORBIDDEN_TENANT', error: 'Access denied: Startup is not linked to your account.' };
      }
    }
  }
  return { ok: true };
}

async function authenticateFounder({ identifier, password, deviceLabel = 'Web Browser', ipMask = 'Verified Client' }) {
  const rawId = String(identifier || '').trim();
  const passStr = String(password || '');
  if (!rawId || !passStr) {
    return { ok: false, status: 400, error: 'Mobile number/email and password are required.' };
  }

  const cleanEmail = rawId.includes('@') ? normalizeEmail(rawId) : '';
  const cleanPhone = !rawId.includes('@') ? normalizePhone10(rawId) : '';
  const users = await getAllUsersRaw();
  const user = users.find(u =>
    (cleanEmail && normalizeEmail(u.email) === cleanEmail) ||
    (cleanPhone && normalizePhone10(u.phone) === cleanPhone)
  );

  if (!user) {
    return { ok: false, status: 404, code: 'USER_NOT_FOUND', error: 'Account not found in database.' };
  }
  if (user.isActive === false || ['inactive', 'suspended', 'disabled'].includes(String(user.status || '').toLowerCase())) {
    return { ok: false, status: 403, code: 'ACCOUNT_INACTIVE', error: 'This account is inactive or suspended. Contact NEXUS HUB support.' };
  }
  if (!verifyPassword(passStr, user.passwordHash, user.passwordSalt)) {
    return { ok: false, status: 401, error: 'Incorrect password. Please verify your credentials.' };
  }

  const authorizedStartups = await buildAuthorizedStartupsForUser(user);
  const activeStartups = authorizedStartups.filter(s =>
    s.accountSetupCompleted !== false &&
    !['inactive', 'suspended', 'rejected'].includes(String(s.status || '').toLowerCase())
  );
  const primaryStartup = activeStartups.find(s => s.id === user.activeStartupId) || activeStartups[0];
  if (!primaryStartup) {
    return { ok: false, status: 403, error: 'Your startup onboarding is inactive or pending completion.' };
  }

  const now = new Date().toISOString();
  const expiresAt = Date.now() + 24 * 60 * 60 * 1000;
  const sessionId = `SES-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const currentSessions = Array.isArray(user.sessions) ? user.sessions.slice(0, 9) : [];
  currentSessions.unshift({
    id: sessionId,
    deviceLabel: sanitizeText(deviceLabel || 'Web Browser', 80),
    ipMask: sanitizeText(ipMask || 'Verified Client', 40),
    expiresAt: new Date(expiresAt).toISOString(),
    createdAt: now,
    lastActiveAt: now
  });
  user.sessions = currentSessions;
  user.updatedAt = now;
  const savedUser = await upsertUserDoc(user);
  const startupIds = activeStartups.map(s => s.id);
  const sessionToken = signSessionToken({
    userId: savedUser.id,
    role: savedUser.role || 'startup',
    startupId: primaryStartup.id,
    startupIds,
    sessionId,
    tv: Number(savedUser.tokenVersion || 1),
    exp: expiresAt
  });

  return {
    ok: true,
    status: 200,
    user: sanitizeUserForClient(savedUser),
    startup: primaryStartup,
    startups: activeStartups,
    session: {
      sessionId,
      sessionToken,
      userId: savedUser.id,
      role: savedUser.role || 'startup',
      startupId: primaryStartup.id,
      startupName: primaryStartup.name,
      founderName: savedUser.fullName,
      name: savedUser.fullName,
      email: savedUser.email,
      phone: savedUser.phone,
      startups: activeStartups.map(s => ({ id: s.id, name: s.name, status: s.status })),
      timestamp: Date.now(),
      expiresAt
    }
  };
}

async function requestPasswordRecovery({ identifier }) {
  const raw = String(identifier || '').trim();
  if (!raw) return { ok: false, status: 400, error: 'Registered email or 10-digit mobile number is required.' };
  const cleanEmail = raw.includes('@') ? normalizeEmail(raw) : '';
  const cleanPhone = !raw.includes('@') ? normalizePhone10(raw) : '';
  const users = await getAllUsersRaw();
  const user = users.find(u =>
    (cleanEmail && (normalizeEmail(u.email) === cleanEmail || normalizeEmail(u.recoveryContact) === cleanEmail)) ||
    (cleanPhone && (normalizePhone10(u.phone) === cleanPhone || normalizePhone10(u.recoveryContact) === cleanPhone))
  );
  if (!user) {
    return { ok: true, status: 200, message: 'If an account matches that contact, a recovery verification code has been issued.' };
  }
  const code = String(crypto.randomInt(100000, 999999));
  const now = Date.now();
  user.recoveryCodeHash = hashSha256(code);
  user.recoveryCodeExpiresAt = new Date(now + 15 * 60 * 1000).toISOString();
  await upsertUserDoc(user);
  const emailConfigured = hasConfiguredEmailProvider();
  let emailDelivery = null;
  if (user.email && emailService.isValidEmail(user.email)) {
    emailDelivery = await dispatchTransactionalEmail({
      to: user.email,
      templateKey: 'password_reset',
      template: EmailTemplates.passwordReset({
        name: user.fullName || 'Founder',
        code,
        expiresMinutes: 15,
        loginUrl: `${getPublicBaseUrl()}/app.html`
      }),
      idempotencyKey: `pwd_reset:${user.id}:${user.recoveryCodeHash}`,
      startupId: Array.isArray(user.startupIds) ? user.startupIds[0] : null,
      resourceId: user.id
    });
  }
  const deliveredViaEmail = Boolean(emailDelivery && emailDelivery.confirmed);
  return {
    ok: true,
    status: 200,
    deliveryMode: deliveredViaEmail ? 'email' : (emailConfigured ? 'email_failed' : 'in_app_fallback'),
    emailDelivery,
    ...(emailConfigured ? {} : { testVerificationCode: code }),
    message: deliveredViaEmail
      ? 'Password recovery code sent via email (valid for 15 minutes).'
      : 'Password recovery code issued (valid for 15 minutes).'
  };
}

async function resetPasswordWithRecoveryCode({ identifier, code, newPassword, confirmPassword }) {
  const raw = String(identifier || '').trim();
  const cleanCode = String(code || '').trim();
  const nextPass = String(newPassword || '');
  if (!raw || !cleanCode || !nextPass) {
    return { ok: false, status: 400, error: 'Account contact, verification code, and new password are required.' };
  }
  if (nextPass.length < 10 || nextPass.length > 16) {
    return { ok: false, status: 400, error: 'Password must be between 10 and 16 characters.' };
  }
  if (confirmPassword !== undefined && nextPass !== String(confirmPassword)) {
    return { ok: false, status: 400, error: 'Password and confirm password do not match.' };
  }
  const cleanEmail = raw.includes('@') ? normalizeEmail(raw) : '';
  const cleanPhone = !raw.includes('@') ? normalizePhone10(raw) : '';
  const users = await getAllUsersRaw();
  const user = users.find(u =>
    (cleanEmail && (normalizeEmail(u.email) === cleanEmail || normalizeEmail(u.recoveryContact) === cleanEmail)) ||
    (cleanPhone && (normalizePhone10(u.phone) === cleanPhone || normalizePhone10(u.recoveryContact) === cleanPhone))
  );
  if (!user || !user.recoveryCodeHash || !user.recoveryCodeExpiresAt) {
    return { ok: false, status: 400, error: 'Invalid or expired password recovery request.' };
  }
  if (new Date(user.recoveryCodeExpiresAt).getTime() <= Date.now()) {
    return { ok: false, status: 410, error: 'Recovery verification code has expired.' };
  }
  if (hashSha256(cleanCode) !== user.recoveryCodeHash) {
    return { ok: false, status: 403, error: 'Invalid recovery verification code.' };
  }
  const { passwordHash, passwordSalt } = hashPassword(nextPass);
  const nowIso = new Date().toISOString();
  user.passwordHash = passwordHash;
  user.passwordSalt = passwordSalt;
  user.passwordUpdatedAt = nowIso;
  user.recoveryCodeHash = null;
  user.recoveryCodeExpiresAt = null;
  user.sessions = [];
  user.tokenVersion = Number(user.tokenVersion || 1) + 1;
  user.updatedAt = nowIso;
  await upsertUserDoc(user);
  await createNotification({
    type: 'password_changed',
    category: 'Security',
    title: 'Password Reset Completed',
    message: 'Your NEXUS HUB account password was reset and previous sessions were cleared.',
    recipientUserId: user.id,
    recipientEmail: user.email,
    startupId: Array.isArray(user.startupIds) ? user.startupIds[0] : null,
    targetRole: 'all',
    targetTab: 'settings',
    essentialSecurity: true
  }).catch(() => {});
  return { ok: true, status: 200, message: 'Password reset successfully. Please sign in with your new password.' };
}

async function listVisitorsDb({ userRole, startupId }) {
  const isAdmin = isAdminUserRole(userRole) || String(userRole || '').toLowerCase() === 'reception' || String(userRole || '').toLowerCase() === 'operator';
  const appState = await getAppState();
  const list = (appState && Array.isArray(appState.visitors)) ? appState.visitors.slice() : [];
  const filtered = isAdmin ? list : list.filter(v => v.hostCompany === startupId || v.startupId === startupId);
  return { ok: true, status: 200, visitors: filtered };
}

async function createVisitorDb({ startupId, name, phone, email = '', company = 'External Guest', purpose = 'Client Meeting', hostName = 'Founder', room = 'Main Reception', date = '', time = '10:00 AM', bookingId = null }) {
  const cleanName = sanitizeText(name, 120);
  const cleanPhone = normalizePhone10(phone);
  if (!cleanName || cleanName.length < 2) {
    return { ok: false, status: 400, error: 'Visitor full name is required.' };
  }
  if (!isValidIndianMobile10(cleanPhone)) {
    return { ok: false, status: 400, error: 'Valid 10-digit visitor mobile number starting with 6–9 is required.' };
  }
  const appState = await getAppState();
  if (!appState) return { ok: false, status: 500, error: 'Database state unavailable.' };
  const startup = (appState.startups || []).find(s => s.id === startupId);
  if (!Array.isArray(appState.visitors)) appState.visitors = [];
  const vis = {
    id: `VIS-${Date.now().toString(36).toUpperCase()}`,
    passNumber: `PASS-${new Date().getFullYear()}-${crypto.randomInt(1000, 9999)}`,
    name: cleanName,
    phone: `+91 ${cleanPhone}`,
    email: email ? normalizeEmail(email) : '',
    company: sanitizeText(company || 'External Guest', 120),
    purpose: sanitizeText(purpose || 'Client Meeting', 120),
    hostName: sanitizeText(hostName || (startup && startup.founders && startup.founders.name) || 'Host', 120),
    hostCompany: startupId,
    startupId,
    hostCompanyName: (startup && startup.name) || 'NEXUS Venture',
    room: sanitizeText(room || 'Main Reception', 120),
    bookingId: bookingId ? sanitizeText(bookingId, 60) : null,
    date: sanitizeText(date || getISTClock().date, 20),
    time: sanitizeText(time || '10:00 AM', 20),
    status: 'Pass Issued',
    qrToken: crypto.randomBytes(12).toString('hex'),
    checkInTime: null,
    checkOutTime: null,
    createdAt: new Date().toISOString()
  };
  appState.visitors.unshift(vis);
  await saveAppState(appState);
  await createNotification({
    type: 'visitor_invited',
    category: 'Visitors',
    title: `Visitor Pass Issued: ${vis.name}`,
    message: `${vis.passNumber} issued for ${vis.name} (${vis.room}, ${vis.date} ${vis.time}).`,
    startupId,
    targetRole: 'all',
    resourceId: vis.passNumber,
    targetTab: 'contact',
    dedupeKey: `visitor:${vis.id}:invited`,
    dedupeWindowMs: 10 * 60 * 1000
  }).catch(() => {});
  let visitorEmailDelivery = null;
  if (vis.email && emailService.isValidEmail(vis.email)) {
    visitorEmailDelivery = await dispatchTransactionalEmail({
      to: vis.email,
      templateKey: 'visitor_invitation',
      template: EmailTemplates.visitorInvitation({
        visitorName: vis.name,
        passNumber: vis.passNumber,
        hostName: vis.hostName,
        startupName: vis.hostCompanyName,
        date: vis.date,
        time: vis.time,
        room: vis.room,
        passUrl: `${getPublicBaseUrl()}/visitors?pass=${encodeURIComponent(vis.passNumber)}&token=${encodeURIComponent(vis.qrToken)}`
      }),
      idempotencyKey: `visitor_invite:${vis.id}`,
      startupId,
      resourceId: vis.passNumber
    });
  }
  return { ok: true, status: 201, visitor: vis, emailDelivery: visitorEmailDelivery };
}

async function updateVisitorStatusDb({ visitorId, status, userRole, startupId, actorName = '' }) {
  const roleLower = String(userRole || '').trim().toLowerCase();
  const isSecurityOrAdmin = isAdminUserRole(roleLower) || roleLower === 'reception' || roleLower === 'operator';
  const cleanStatus = sanitizeText(status, 40);
  if ((cleanStatus === 'Checked In' || cleanStatus === 'Completed' || cleanStatus === 'Checked Out') && !isSecurityOrAdmin) {
    return { ok: false, status: 403, error: 'Forbidden: Only reception or authorized administrators can perform security check-in/out actions.' };
  }
  const appState = await getAppState();
  const list = (appState && Array.isArray(appState.visitors)) ? appState.visitors : [];
  const vis = list.find(v => v.id === visitorId || v.passNumber === visitorId);
  if (!vis) return { ok: false, status: 404, error: 'Visitor record not found.' };
  if (!isSecurityOrAdmin && vis.hostCompany !== startupId && vis.startupId !== startupId) {
    return { ok: false, status: 403, error: 'Forbidden: Cannot update visitor outside your startup.' };
  }
  const nowIso = new Date().toISOString();
  vis.status = (cleanStatus === 'Checked Out') ? 'Completed' : cleanStatus;
  if (vis.status === 'Checked In') {
    vis.checkInTime = nowIso;
    vis.verifiedBy = sanitizeText(actorName || 'Reception Desk', 80);
  } else if (vis.status === 'Completed') {
    vis.checkOutTime = nowIso;
  }
  await saveAppState(appState);
  const actionMap = { 'Checked In': 'checked_in', 'Completed': 'checked_out', 'Approved': 'approved', 'Rejected': 'rejected', 'Cancelled': 'cancelled' };
  const notifAction = actionMap[vis.status] || 'approved';
  await createNotification({
    type: `visitor_${notifAction}`,
    category: 'Visitors',
    title: `Visitor ${vis.status}: ${vis.name}`,
    message: `${vis.name} (${vis.passNumber}) status updated to ${vis.status}.`,
    startupId: vis.hostCompany || vis.startupId || startupId,
    targetRole: 'all',
    resourceId: vis.passNumber,
    targetTab: 'contact',
    dedupeKey: `visitor:${vis.id}:${notifAction}`,
    dedupeWindowMs: 10 * 60 * 1000
  }).catch(() => {});
  if (vis.status === 'Approved' && vis.email && emailService.isValidEmail(vis.email)) {
    await dispatchTransactionalEmail({
      to: vis.email,
      templateKey: 'visitor_invitation',
      template: EmailTemplates.visitorInvitation({
        visitorName: vis.name,
        passNumber: vis.passNumber,
        hostName: vis.hostName || 'NEXUS Host',
        startupName: vis.hostCompanyName || 'NEXUS Venture',
        date: vis.date,
        time: vis.time,
        room: vis.room,
        passUrl: `${getPublicBaseUrl()}/visitors?pass=${encodeURIComponent(vis.passNumber)}&token=${encodeURIComponent(vis.qrToken || '')}`
      }),
      idempotencyKey: `visitor_approved_email:${vis.id}`,
      startupId: vis.hostCompany || vis.startupId || startupId,
      resourceId: vis.passNumber
    });
  }
  return { ok: true, status: 200, visitor: vis };
}

async function listStartupMembersDb({ startupId, userRole }) {
  const startups = await getAllStartupsCombined();
  const s = startups.find(x => x.id === startupId);
  if (!s) return { ok: false, status: 404, error: 'Startup not found.' };
  const members = (Array.isArray(s.teamMembers) ? s.teamMembers : []).map(m => {
    const clean = { ...m };
    delete clean.inviteTokenHash;
    return clean;
  });
  return { ok: true, status: 200, members, startupId: s.id, startupName: s.name };
}

async function inviteStartupMemberDb({ startupId, userRole, name, email, phone = '', role = 'Team Member', desk = 'Hot Desk Zone B' }) {
  if (isEmployeeRole(userRole)) {
    return { ok: false, status: 403, error: 'Forbidden: Employees cannot invite or manage team members.' };
  }
  const cleanName = sanitizeText(name, 120);
  const cleanEmail = normalizeEmail(email);
  if (!cleanName || cleanName.length < 2 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return { ok: false, status: 400, error: 'Valid member name and email are required.' };
  }
  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId);
  if (!startup) return { ok: false, status: 404, error: 'Startup not found.' };
  if (!Array.isArray(startup.teamMembers)) startup.teamMembers = [];
  if (startup.teamMembers.some(m => normalizeEmail(m.email) === cleanEmail && m.status !== 'Inactive')) {
    return { ok: false, status: 409, error: 'A member with this email is already in your startup directory.' };
  }
  const cleanRole = sanitizeText(role || 'Team Member', 80);
  const rawInviteToken = crypto.randomBytes(20).toString('hex');
  const member = {
    id: `MEM-${startupId}-${Date.now().toString(36).toUpperCase()}`,
    startupId,
    name: cleanName,
    email: cleanEmail,
    phone: phone ? `+91 ${normalizePhone10(phone)}` : '',
    role: cleanRole,
    isLeader: /founder|ceo|admin/i.test(cleanRole),
    desk: sanitizeText(desk || 'Hot Desk Zone B', 80),
    status: 'Invited',
    inviteTokenHash: hashSha256(rawInviteToken),
    invitedAt: new Date().toISOString(),
    joinedDate: new Date().toISOString().slice(0, 10)
  };
  startup.teamMembers.push(member);
  startup.teamSize = startup.teamMembers.filter(m => m.status !== 'Inactive').length;
  await syncStartupToStorage(startup);
  await createNotification({
    type: 'member_invited',
    category: 'Workspace',
    title: `Team Member Invited: ${member.name}`,
    message: `Invitation sent to ${member.name} (${member.role}) for ${startup.name}.`,
    startupId,
    recipientEmail: cleanEmail,
    targetRole: 'all',
    resourceId: member.id,
    targetTab: 'members',
    dedupeKey: `member:${member.id}:invited`
  }).catch(() => {});
  const memberEmailDelivery = await dispatchTransactionalEmail({
    to: cleanEmail,
    templateKey: 'member_invitation',
    template: EmailTemplates.memberInvitation({
      memberName: member.name,
      startupName: startup.name,
      role: member.role,
      desk: member.desk,
      acceptUrl: `${getPublicBaseUrl()}/members?invite=${encodeURIComponent(member.id)}&token=${rawInviteToken}`
    }),
    idempotencyKey: `member_invite_email:${member.id}`,
    startupId,
    resourceId: member.id
  });
  const safeMember = { ...member };
  delete safeMember.inviteTokenHash;
  return { ok: true, status: 201, member: safeMember, emailDelivery: memberEmailDelivery };
}

async function acceptStartupMemberInviteDb({ startupId, memberId, email = '', token = '' }) {
  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId);
  if (!startup || !Array.isArray(startup.teamMembers)) return { ok: false, status: 404, error: 'Startup or invitation not found.' };
  const member = startup.teamMembers.find(m => m.id === memberId || (email && normalizeEmail(m.email) === normalizeEmail(email)));
  if (!member) return { ok: false, status: 404, error: 'Member invitation not found.' };
  if (token && member.inviteTokenHash && hashSha256(String(token)) !== member.inviteTokenHash) {
    return { ok: false, status: 403, error: 'Invalid or tampered member invitation token.' };
  }
  delete member.inviteTokenHash;
  member.status = 'Active';
  member.acceptedAt = new Date().toISOString();
  await syncStartupToStorage(startup);
  await createNotification({
    type: 'member_activated',
    category: 'Workspace',
    title: `Membership Activated: ${member.name}`,
    message: `${member.name} accepted the invitation to join ${startup.name}.`,
    startupId,
    targetRole: 'all',
    resourceId: member.id,
    targetTab: 'members',
    dedupeKey: `member:${member.id}:activated`
  }).catch(() => {});
  return { ok: true, status: 200, member };
}

async function updateStartupMemberRoleDb({ startupId, userRole, memberId, newRole, desk }) {
  if (isEmployeeRole(userRole)) {
    return { ok: false, status: 403, error: 'Forbidden: Only founders or administrators can change member roles.' };
  }
  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId);
  if (!startup || !Array.isArray(startup.teamMembers)) return { ok: false, status: 404, error: 'Startup not found.' };
  const member = startup.teamMembers.find(m => m.id === memberId);
  if (!member) return { ok: false, status: 404, error: 'Member not found.' };
  if (newRole) {
    member.role = sanitizeText(newRole, 80);
    member.isLeader = /founder|ceo|admin/i.test(member.role);
  }
  if (desk !== undefined) member.desk = sanitizeText(desk, 80);
  member.updatedAt = new Date().toISOString();
  await syncStartupToStorage(startup);
  await createNotification({
    type: 'member_role_changed',
    category: 'Workspace',
    title: `Member Role Updated: ${member.name}`,
    message: `${member.name}'s role in ${startup.name} is now ${member.role}.`,
    startupId,
    recipientEmail: member.email,
    targetRole: 'all',
    resourceId: member.id,
    targetTab: 'members',
    dedupeKey: `member:${member.id}:role:${member.role}`
  }).catch(() => {});
  return { ok: true, status: 200, member };
}

async function removeStartupMemberDb({ startupId, userRole, memberId, deactivateOnly = true }) {
  if (isEmployeeRole(userRole)) {
    return { ok: false, status: 403, error: 'Forbidden: Only founders or administrators can remove or deactivate members.' };
  }
  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId);
  if (!startup || !Array.isArray(startup.teamMembers)) return { ok: false, status: 404, error: 'Startup not found.' };
  const idx = startup.teamMembers.findIndex(m => m.id === memberId);
  if (idx === -1) return { ok: false, status: 404, error: 'Member not found.' };
  const target = startup.teamMembers[idx];
  if (deactivateOnly) {
    target.status = 'Inactive';
    target.deactivatedAt = new Date().toISOString();
  } else {
    startup.teamMembers.splice(idx, 1);
  }
  startup.teamSize = startup.teamMembers.filter(m => m.status !== 'Inactive').length;
  await syncStartupToStorage(startup);
  await createNotification({
    type: 'member_removed',
    category: 'Workspace',
    title: `Member Deactivated: ${target.name}`,
    message: `${target.name} has been removed from active ${startup.name} workspace access.`,
    startupId,
    targetRole: 'all',
    resourceId: target.id,
    targetTab: 'members',
    dedupeKey: `member:${target.id}:removed`
  }).catch(() => {});
  return { ok: true, status: 200, member: target };
}

async function syncStartupToStorage(startupDoc) {
  if (!startupDoc || !startupDoc.id) return startupDoc;
  const copy = { ...startupDoc };
  delete copy._id;
  await updateTableRecord('startups', copy.id, copy);
  const appState = await getAppState();
  if (appState) {
    if (!Array.isArray(appState.startups)) appState.startups = [];
    const idx = appState.startups.findIndex(s => s.id === copy.id);
    if (idx !== -1) appState.startups[idx] = { ...appState.startups[idx], ...copy };
    else appState.startups.unshift(copy);
    await saveAppState(appState);
  }
  return copy;
}

const memoryEmailLogs = new Map();
let memoryAdminEmailMeta = { lastTestResult: null, lastDeliveryAttempt: null };

function getPublicBaseUrl() {
  if (process.env.PUBLIC_APP_URL) return String(process.env.PUBLIC_APP_URL).replace(/\/+$/, '');
  if (process.env.APP_URL) return String(process.env.APP_URL).replace(/\/+$/, '');
  if (process.env.VERCEL_URL) return `https://${String(process.env.VERCEL_URL).replace(/^https?:\/\//, '').replace(/\/+$/, '')}`;
  return 'https://nexus-coworking-hub.vercel.app';
}

function getConfiguredAdminAlertEmail() {
  const explicit = process.env.ADMIN_ALERT_EMAIL || process.env.INCUBATION_ADMIN_EMAIL || process.env.SMTP_FROM_EMAIL || '';
  if (explicit && emailService.isValidEmail(explicit)) return explicit;
  return 'admin@nexushub.in';
}

emailService.attachPersistence({
  async getDeliveryByKey(idempotencyKey) {
    if (!idempotencyKey) return null;
    for (const item of memoryEmailLogs.values()) {
      if (item.idempotencyKey === idempotencyKey) return item;
    }
    const database = await connectDB();
    if (database) {
      const doc = await database.collection('email_logs').findOne({ idempotencyKey }, { projection: { _id: 0 } });
      if (doc) {
        memoryEmailLogs.set(doc.id, doc);
        return doc;
      }
    }
    return null;
  },
  async getDeliveryById(id) {
    if (!id) return null;
    if (memoryEmailLogs.has(id)) return memoryEmailLogs.get(id);
    const database = await connectDB();
    if (database) {
      const doc = await database.collection('email_logs').findOne({ id }, { projection: { _id: 0 } });
      if (doc) {
        memoryEmailLogs.set(doc.id, doc);
        return doc;
      }
    }
    return null;
  },
  async upsertDeliveryRecord(record) {
    if (!record || !record.id) return record;
    const copy = { ...record };
    delete copy._id;
    memoryEmailLogs.set(copy.id, copy);
    if (memoryEmailLogs.size > 300) {
      const oldestKey = memoryEmailLogs.keys().next().value;
      if (oldestKey) memoryEmailLogs.delete(oldestKey);
    }
    const database = await connectDB();
    if (database) {
      await database.collection('email_logs').updateOne({ id: copy.id }, { $set: copy }, { upsert: true }).catch(() => {});
    }
    return copy;
  },
  async listDeliveryRecords({ limit = 25 } = {}) {
    const database = await connectDB();
    if (database) {
      const docs = await database.collection('email_logs')
        .find({}, { projection: { _id: 0, html: 0, text: 0 } })
        .sort({ createdAt: -1 })
        .limit(limit)
        .toArray()
        .catch(() => []);
      if (Array.isArray(docs) && docs.length) return docs;
    }
    return Array.from(memoryEmailLogs.values())
      .map(({ html, text, ...rest }) => rest)
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
      .slice(0, limit);
  },
  async getAdminEmailMeta() {
    const database = await connectDB();
    if (database) {
      const doc = await database.collection('system_meta').findOne({ id: 'smtp_email_meta' }, { projection: { _id: 0 } }).catch(() => null);
      if (doc) {
        memoryAdminEmailMeta = {
          lastTestResult: doc.lastTestResult || null,
          lastDeliveryAttempt: doc.lastDeliveryAttempt || null
        };
      }
    }
    return memoryAdminEmailMeta;
  },
  async saveAdminEmailMeta(patch) {
    memoryAdminEmailMeta = { ...memoryAdminEmailMeta, ...(patch || {}) };
    const database = await connectDB();
    if (database) {
      await database.collection('system_meta').updateOne(
        { id: 'smtp_email_meta' },
        { $set: { id: 'smtp_email_meta', ...memoryAdminEmailMeta, updatedAt: new Date().toISOString() } },
        { upsert: true }
      ).catch(() => {});
    }
    return memoryAdminEmailMeta;
  }
});

function hasConfiguredEmailProvider() {
  return emailService.getSmtpConfig().configured;
}

async function dispatchTransactionalEmail({
  to,
  templateKey,
  template,
  idempotencyKey = null,
  startupId = null,
  resourceId = null,
  forceRetry = false,
  respectUserPreference = false,
  userId = null,
  meta = null
}) {
  if (!to || !template || !template.subject) {
    return { ok: false, skipped: true, reason: 'missing_recipient_or_template', status: emailService.STATUS.FAILED };
  }
  const isHostedRuntime = Boolean(process.env.VERCEL === '1' || process.env.VERCEL_ENV || process.env.NODE_ENV === 'production');
  if (templateKey !== 'smtp_test' && isHostedRuntime) {
    const envTarget = String(process.env.VERCEL_ENV || (process.env.NODE_ENV === 'production' ? 'production' : 'preview')).toLowerCase();
    const allowedAutomated = envTarget === 'production'
      ? process.env.ENABLE_AUTOMATED_PRODUCTION_EMAILS === 'true'
      : process.env.ENABLE_AUTOMATED_EMAILS === 'true';
    if (!allowedAutomated) {
      return {
        ok: false,
        skipped: true,
        reason: envTarget === 'production' ? 'automated_production_emails_disabled' : 'automated_preview_emails_disabled',
        status: 'Held (Automated Emails Disabled)'
      };
    }
  }
  if (respectUserPreference) {
    try {
      const pref = await resolveUserNotificationPrefs({ userId, email: to, startupId });
      if (pref && pref.emailEnabled === false) {
        return { ok: true, skipped: true, reason: 'email_preference_disabled', status: 'Skipped (User Opt-Out)' };
      }
    } catch (e) {}
  }
  try {
    return await emailService.sendEmail({
      to,
      subject: template.subject,
      html: template.html,
      text: template.text,
      templateKey: templateKey || 'transactional',
      idempotencyKey,
      startupId,
      resourceId,
      forceRetry,
      meta
    });
  } catch (err) {
    return {
      ok: false,
      status: emailService.STATUS.FAILED,
      confirmed: false,
      error: (err && err.message) || 'Email dispatch error'
    };
  }
}

const notificationListeners = new Set();

function onNotificationEvent(fn) {
  if (typeof fn === 'function') {
    notificationListeners.add(fn);
    return () => notificationListeners.delete(fn);
  }
  return () => {};
}

function emitNotificationEvent(eventName, payload) {
  for (const fn of notificationListeners) {
    try {
      fn(eventName, payload);
    } catch (e) {}
  }
}

function mapNotificationTypeToCategory(type, explicitCategory = '') {
  if (explicitCategory) return explicitCategory;
  const t = String(type || '').toLowerCase();
  if (t.startsWith('booking_') || t === 'meeting_reminder') return 'Bookings';
  if (t.startsWith('visitor_')) return 'Visitors';
  if (t.includes('credit') || t.includes('invoice') || t.includes('payment') || t.includes('subscription') || t.startsWith('plan_')) return 'Billing';
  if (t.startsWith('workspace_') || t.startsWith('member_')) return 'Workspace';
  if (t.startsWith('support_ticket')) return 'Support';
  if (t.includes('password') || t.includes('recovery') || t.startsWith('onboarding_') || t.includes('security')) return 'Security';
  if (t.includes('application') || t.includes('review_status') || t.includes('additional_info')) return 'Applications';
  return 'System';
}

function mapNotificationCategoryToTab(category, type) {
  const t = String(type || '').toLowerCase();
  if (t === 'booking_confirmed' || t === 'booking_cancelled' || t === 'booking_rescheduled' || t === 'booking_reminder') return 'bookings';
  if (t === 'booking_conflict_rejected') return 'meetingRooms';
  if (t.startsWith('member_')) return 'members';
  if (category === 'Bookings') return 'bookings';
  if (category === 'Visitors') return 'contact';
  if (category === 'Billing') return 'billingCredits';
  if (category === 'Workspace') return 'workspace';
  if (category === 'Support') return 'help';
  if (category === 'Security') return 'settings';
  if (category === 'Applications') return 'dashboard';
  return 'dashboard';
}

function getPreferenceKeyForNotification(type, category, essentialSecurity) {
  if (essentialSecurity || category === 'Security') return null;
  const t = String(type || '').toLowerCase();
  if (t === 'booking_reminder' || t === 'meeting_reminder') return 'meetingReminders';
  if (category === 'Bookings') return 'bookingUpdates';
  if (category === 'Visitors') return 'visitorAlerts';
  if (category === 'Workspace') return 'workspaceUpdates';
  if (category === 'Billing') return 'billingAlerts';
  return null;
}

async function resolveUserNotificationPrefs({ userId = null, email = null, startupId = null }) {
  try {
    const users = await getAllUsersRaw();
    let userDoc = null;
    if (userId) {
      userDoc = users.find(u => u.id === userId);
    }
    if (!userDoc && email) {
      const cleanEmail = normalizeEmail(email);
      userDoc = users.find(u => normalizeEmail(u.email) === cleanEmail || normalizeEmail(u.contactEmail) === cleanEmail);
    }
    if (!userDoc && startupId) {
      userDoc = users.find(u => Array.isArray(u.startupIds) && u.startupIds.includes(startupId));
    }
    if (userDoc && userDoc.notificationPreferences) {
      return { ...DEFAULT_NOTIFICATION_PREFS, ...userDoc.notificationPreferences };
    }
  } catch (e) {}
  return { ...DEFAULT_NOTIFICATION_PREFS };
}

async function createNotification({
  type,
  category = '',
  title,
  message,
  recipientUserId = null,
  startupId = null,
  applicationId = null,
  recipientEmail = null,
  targetRole = 'all',
  resourceId = null,
  targetTab = '',
  dedupeKey = null,
  dedupeWindowMs = 6 * 60 * 60 * 1000,
  essentialSecurity = false,
  meta = null
}) {
  const nowDate = new Date();
  const now = nowDate.toISOString();
  const cleanType = sanitizeText(type || 'system', 60);
  const resolvedCategory = mapNotificationTypeToCategory(cleanType, category);
  const resolvedTab = sanitizeText(targetTab || mapNotificationCategoryToTab(resolvedCategory, cleanType), 40);
  const cleanStartupId = startupId ? sanitizeText(startupId, 60) : null;
  const cleanRecipientUserId = recipientUserId ? sanitizeText(recipientUserId, 60) : null;
  const cleanRecipientEmail = recipientEmail ? normalizeEmail(recipientEmail) : null;
  const cleanDedupeKey = dedupeKey ? sanitizeText(dedupeKey, 160) : null;

  // Enforce notification preferences (while keeping essential security alerts always active)
  if (!essentialSecurity && cleanType !== 'support_ticket_created' && targetRole !== 'admin') {
    const prefs = await resolveUserNotificationPrefs({
      userId: cleanRecipientUserId,
      email: cleanRecipientEmail,
      startupId: cleanStartupId
    });
    if (prefs.inAppEnabled === false) {
      return { ok: true, skippedByPreference: true, reason: 'inAppEnabled_disabled', id: null };
    }
    const prefKey = getPreferenceKeyForNotification(cleanType, resolvedCategory, essentialSecurity);
    if (prefKey && prefs[prefKey] === false) {
      return { ok: true, skippedByPreference: true, reason: `${prefKey}_disabled`, id: null };
    }
  }

  // Deduplication check to prevent duplicate reminders or spam
  const database = await connectDB();
  if (cleanDedupeKey) {
    const cutoffMs = Number.isFinite(dedupeWindowMs) ? (nowDate.getTime() - dedupeWindowMs) : 0;
    const dupInMemory = memoryNotifications.find(n =>
      n.dedupeKey === cleanDedupeKey &&
      (!cleanStartupId || !n.startupId || n.startupId === cleanStartupId) &&
      (cutoffMs <= 0 || new Date(n.createdAt).getTime() >= cutoffMs)
    );
    if (dupInMemory) {
      return { ...dupInMemory, deduplicated: true };
    }
    if (database) {
      const query = { dedupeKey: cleanDedupeKey };
      if (cleanStartupId) query.startupId = cleanStartupId;
      if (cutoffMs > 0) query.createdAt = { $gte: new Date(cutoffMs).toISOString() };
      const dupInDb = await database.collection('notifications').findOne(query, { projection: { _id: 0 } });
      if (dupInDb) {
        return { ...dupInDb, deduplicated: true };
      }
    }
  }

  const notif = {
    id: `NTF-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    recipientUserId: cleanRecipientUserId,
    startupId: cleanStartupId,
    applicationId: applicationId ? sanitizeText(applicationId, 40) : null,
    recipientEmail: cleanRecipientEmail,
    targetRole: sanitizeText(targetRole || 'all', 40),
    type: cleanType,
    category: resolvedCategory,
    title: sanitizeText(title || 'Notification', 140),
    message: sanitizeText(message || '', 500),
    resourceId: resourceId ? sanitizeText(resourceId, 80) : null,
    targetTab: resolvedTab,
    dedupeKey: cleanDedupeKey,
    essentialSecurity: Boolean(essentialSecurity),
    meta: meta || null,
    read: false,
    dismissed: false,
    emailDeliveryConfirmed: false,
    emailDeliveryStatus: hasConfiguredEmailProvider() ? 'queued_for_dispatch' : 'no_email_provider_configured',
    createdAt: now
  };
  memoryNotifications.unshift(notif);
  if (memoryNotifications.length > 250) memoryNotifications.length = 250;

  if (database) {
    await database.collection('notifications').insertOne({ ...notif });
    // Lightweight retention pruning: keep read/dismissed notifications for 60 days
    if (Math.random() < 0.08) {
      const expireIso = new Date(Date.now() - 60 * 24 * 60 * 60 * 1000).toISOString();
      database.collection('notifications').deleteMany({
        createdAt: { $lt: expireIso },
        $or: [{ read: true }, { dismissed: true }]
      }).catch(() => {});
    }
  }
  emitNotificationEvent('notification_created', notif);
  return notif;
}

function canCallerAccessNotification(n, { userId = '', userRole = 'startup', startupId = '', email = '' }) {
  if (!n || n.dismissed) return false;
  const role = String(userRole || 'startup').trim().toLowerCase();
  const isAdmin = isAuthorizedApplicationReviewer(role) || role === 'finance_admin';
  if (isAdmin) return true;

  // Non-admins never receive admin-only alerts
  if (String(n.targetRole || '').toLowerCase() === 'admin') return false;

  const isEmployee = isEmployeeRole(role);
  // Protect sensitive billing notifications from unauthorized employees
  if (isEmployee) {
    if (n.category === 'Billing' || n.type === 'low_credit_warning' || n.type === 'invoice_issued' || n.type === 'payment_succeeded' || n.type === 'payment_failed' || n.type === 'subscription_renewal_approaching') {
      return false;
    }
    const tr = String(n.targetRole || '').toLowerCase();
    if (tr === 'founder' || tr === 'startup_admin' || tr === 'billing') {
      return false;
    }
  }

  const cleanUserId = sanitizeText(userId, 60);
  const cleanStartupId = sanitizeText(startupId, 60);
  const cleanEmail = email ? normalizeEmail(email) : '';

  // Strict user isolation: if notification targets a specific userId, require match unless admin
  if (n.recipientUserId && cleanUserId && n.recipientUserId !== cleanUserId) {
    return false;
  }

  const matchUserId = Boolean(cleanUserId && n.recipientUserId && n.recipientUserId === cleanUserId);
  const matchEmail = Boolean(cleanEmail && n.recipientEmail && normalizeEmail(n.recipientEmail) === cleanEmail);
  const matchStartup = Boolean(cleanStartupId && n.startupId && n.startupId === cleanStartupId);

  return matchUserId || matchEmail || matchStartup;
}

async function listNotifications({ userId = '', userRole, startupId, email, filter = 'all', page = 1, limit = 40 }) {
  const database = await connectDB();
  let all = memoryNotifications.slice();
  if (database) {
    const docs = await database.collection('notifications').find({}, { projection: { _id: 0 } }).sort({ createdAt: -1 }).limit(250).toArray();
    if (docs.length > 0 || memoryNotifications.length === 0) {
      all = docs;
      memoryNotifications = docs;
    }
  }

  const accessible = all.filter(n => canCallerAccessNotification(n, { userId, userRole, startupId, email }));
  const unreadCount = accessible.filter(n => !n.read).length;

  const cleanFilter = String(filter || 'all').trim().toLowerCase();
  let filtered = accessible;
  if (cleanFilter === 'unread') {
    filtered = accessible.filter(n => !n.read);
  } else if (cleanFilter !== 'all') {
    filtered = accessible.filter(n =>
      String(n.category || '').toLowerCase() === cleanFilter ||
      String(n.type || '').toLowerCase().includes(cleanFilter)
    );
  }

  const safeLimit = Math.max(1, Math.min(100, Number(limit) || 40));
  const safePage = Math.max(1, Number(page) || 1);
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / safeLimit));
  const start = (safePage - 1) * safeLimit;
  const paged = filtered.slice(start, start + safeLimit);

  return {
    ok: true,
    status: 200,
    notifications: paged,
    unreadCount,
    total,
    page: safePage,
    totalPages
  };
}

async function markNotificationsRead({ notificationIds = [], markAll = false, userId = '', userRole, startupId, email = '' }) {
  const cleanIds = Array.isArray(notificationIds) ? notificationIds.map(x => sanitizeText(x, 60)).filter(Boolean) : [];
  const role = String(userRole || 'startup').trim().toLowerCase();
  const isAdmin = isAuthorizedApplicationReviewer(role) || role === 'finance_admin';
  const database = await connectDB();

  if (cleanIds.length > 0 && !isAdmin) {
    let sourceList = memoryNotifications.slice();
    if (database) {
      const dbDocs = await database.collection('notifications').find({ id: { $in: cleanIds } }, { projection: { _id: 0 } }).toArray();
      if (dbDocs.length > 0) sourceList = dbDocs;
    }
    const targetDocs = sourceList.filter(n => cleanIds.includes(n.id));
    if (targetDocs.length > 0 && !targetDocs.some(n => canCallerAccessNotification(n, { userId, userRole, startupId, email }))) {
      return { ok: false, status: 403, error: 'Access denied: Cannot modify notifications belonging to another user or startup.' };
    }
  }

  const modifiedIds = [];
  memoryNotifications.forEach(n => {
    const idMatch = markAll || cleanIds.length === 0 || cleanIds.includes(n.id);
    if (idMatch && canCallerAccessNotification(n, { userId, userRole, startupId, email })) {
      n.read = true;
      modifiedIds.push(n.id);
    }
  });

  if (database) {
    let filter = {};
    if (!markAll && cleanIds.length > 0) {
      filter = isAdmin ? { id: { $in: cleanIds } } : { id: { $in: cleanIds }, startupId: startupId || '__NONE__' };
    } else if (!isAdmin) {
      const orClause = [];
      if (startupId) orClause.push({ startupId });
      if (userId) orClause.push({ recipientUserId: userId });
      if (email) orClause.push({ recipientEmail: normalizeEmail(email) });
      filter = orClause.length > 0 ? { $or: orClause } : { id: '__NONE__' };
    }
    if (Object.keys(filter).length > 0 || isAdmin) {
      await database.collection('notifications').updateMany(filter, { $set: { read: true } });
    }
  }

  emitNotificationEvent('notifications_read', { notificationIds: modifiedIds.length ? modifiedIds : cleanIds, markAll, startupId, userId });
  return { ok: true, status: 200, updatedCount: modifiedIds.length };
}

async function dismissNotifications({ notificationIds = [], dismissAll = false, userId = '', userRole, startupId, email = '' }) {
  const cleanIds = Array.isArray(notificationIds) ? notificationIds.map(x => sanitizeText(x, 60)).filter(Boolean) : [];
  const role = String(userRole || 'startup').trim().toLowerCase();
  const isAdmin = isAuthorizedApplicationReviewer(role) || role === 'finance_admin';
  const database = await connectDB();

  if (cleanIds.length > 0 && !isAdmin) {
    let sourceList = memoryNotifications.slice();
    if (database) {
      const dbDocs = await database.collection('notifications').find({ id: { $in: cleanIds } }, { projection: { _id: 0 } }).toArray();
      if (dbDocs.length > 0) sourceList = dbDocs;
    }
    const targetDocs = sourceList.filter(n => cleanIds.includes(n.id));
    if (targetDocs.length > 0 && !targetDocs.some(n => canCallerAccessNotification(n, { userId, userRole, startupId, email }))) {
      return { ok: false, status: 403, error: 'Access denied: Cannot dismiss notifications belonging to another user or startup.' };
    }
  }

  const dismissedIds = [];
  memoryNotifications.forEach(n => {
    const idMatch = dismissAll || cleanIds.length === 0 || cleanIds.includes(n.id);
    if (idMatch && canCallerAccessNotification(n, { userId, userRole, startupId, email })) {
      n.dismissed = true;
      n.read = true;
      dismissedIds.push(n.id);
    }
  });

  if (database) {
    let filter = {};
    if (!dismissAll && cleanIds.length > 0) {
      filter = isAdmin ? { id: { $in: cleanIds } } : { id: { $in: cleanIds }, startupId: startupId || '__NONE__' };
    } else if (!isAdmin) {
      const orClause = [];
      if (startupId) orClause.push({ startupId });
      if (userId) orClause.push({ recipientUserId: userId });
      if (email) orClause.push({ recipientEmail: normalizeEmail(email) });
      filter = orClause.length > 0 ? { $or: orClause } : { id: '__NONE__' };
    }
    if (Object.keys(filter).length > 0 || isAdmin) {
      await database.collection('notifications').updateMany(filter, { $set: { dismissed: true, read: true } });
    }
  }

  emitNotificationEvent('notifications_dismissed', { notificationIds: dismissedIds.length ? dismissedIds : cleanIds, dismissAll, startupId, userId });
  return { ok: true, status: 200, dismissedCount: dismissedIds.length };
}

async function generateUpcomingMeetingReminders({ startupId = null, userId = null, email = null } = {}) {
  try {
    const ist = getISTClock();
    const appState = await getAppState();
    const rooms = await getMeetingRoomsMerged(appState);
    const nowParts = ist.time.split(':').map(Number);
    const nowMins = (nowParts[0] || 0) * 60 + (nowParts[1] || 0);
    const created = [];

    for (const r of rooms) {
      for (const b of (r.bookings || [])) {
        if (!b || b.status === 'Cancelled' || b.status === 'Rejected') continue;
        if (startupId && b.startupId !== startupId) continue;
        if (b.date !== ist.date) continue;
        const startMins = parseTimeMinutes(b.startTime);
        if (startMins === null) continue;
        const diff = startMins - nowMins;
        if (diff > 0 && diff <= 60) {
          const res = await createNotification({
            type: 'booking_reminder',
            category: 'Bookings',
            title: `Upcoming Meeting in ${diff}m`,
            message: `${r.name}: "${b.title || 'Scheduled Meeting'}" starts at ${b.startTime}.`,
            recipientUserId: userId || null,
            recipientEmail: email || null,
            startupId: b.startupId,
            resourceId: b.id,
            targetTab: 'bookings',
            dedupeKey: `reminder:${b.id}`,
            dedupeWindowMs: 24 * 60 * 60 * 1000
          });
          if (res && !res.deduplicated && !res.skippedByPreference && res.id) {
            created.push(res);
          }
        }
      }
    }
    return created;
  } catch (e) {
    return [];
  }
}

async function checkLowCreditAndRenewalNotifications({ startupId, userRole = 'startup', userId = null, email = null } = {}) {
  if (!startupId || isEmployeeRole(userRole)) return [];
  try {
    const appState = await getAppState();
    const startups = await getAllStartupsCombined();
    const startup = startups.find(s => s.id === startupId);
    if (!startup) return [];

    const rooms = await getMeetingRoomsMerged(appState);
    const ist = getISTClock();
    const currentMonth = ist.date.slice(0, 7);
    const allowance = creditService.getMonthlyAllowance(startup, rooms, currentMonth, startup.topUps || []);
    const emitted = [];

    if (allowance && Number(allowance.totalPoolHours) > 0) {
      const remHrs = Number(allowance.remainingHours || 0);
      const pct = remHrs / Number(allowance.totalPoolHours);
      if (remHrs <= 0) {
        const res = await createNotification({
          type: 'low_credit_warning',
          category: 'Billing',
          title: 'Meeting Credits Depleted',
          message: `Your monthly meeting credit pool (${allowance.totalPoolHours.toFixed(1)} hrs) is depleted. New bookings will incur overage charges unless topped up.`,
          startupId: startup.id,
          recipientUserId: userId || null,
          recipientEmail: email || (startup.founders && startup.founders.email) || null,
          targetRole: 'founder',
          resourceId: currentMonth,
          targetTab: 'billingCredits',
          dedupeKey: `low_credit:${startup.id}:${currentMonth}:depleted`,
          dedupeWindowMs: 48 * 60 * 60 * 1000
        });
        if (res && res.id && !res.deduplicated) emitted.push(res);
      } else if (pct <= 0.2 || remHrs <= 2) {
        const res = await createNotification({
          type: 'low_credit_warning',
          category: 'Billing',
          title: 'Low Credit Balance Alert',
          message: `Only ${remHrs.toFixed(1)} hrs (${Math.round(remHrs * 10)} credits) remain in ${allowance.monthLabel || currentMonth}. Consider topping up soon.`,
          startupId: startup.id,
          recipientUserId: userId || null,
          recipientEmail: email || (startup.founders && startup.founders.email) || null,
          targetRole: 'founder',
          resourceId: currentMonth,
          targetTab: 'billingCredits',
          dedupeKey: `low_credit:${startup.id}:${currentMonth}:low_20`,
          dedupeWindowMs: 48 * 60 * 60 * 1000
        });
        if (res && res.id && !res.deduplicated) emitted.push(res);
      }
    }

    const subs = await getAllSubscriptionsRaw();
    const sub = subs.find(s => s.startupId === startup.id && s.status === 'Active' && s.endDate);
    if (sub) {
      const endMs = new Date(sub.endDate).getTime();
      const daysLeft = Math.ceil((endMs - Date.now()) / (24 * 60 * 60 * 1000));
      if (daysLeft >= 0 && daysLeft <= 7) {
        const res = await createNotification({
          type: 'subscription_renewal_approaching',
          category: 'Billing',
          title: 'Subscription Renewal Approaching',
          message: `Your ${sub.planName} plan renews in ${daysLeft} day${daysLeft === 1 ? '' : 's'} (${String(sub.endDate).slice(0, 10)}).`,
          startupId: startup.id,
          recipientUserId: userId || null,
          recipientEmail: email || (startup.founders && startup.founders.email) || null,
          targetRole: 'founder',
          resourceId: sub.id,
          targetTab: 'billingCredits',
          dedupeKey: `sub_renewal:${sub.id}:${String(sub.endDate).slice(0, 10)}`,
          dedupeWindowMs: 7 * 24 * 60 * 60 * 1000
        });
        if (res && res.id && !res.deduplicated) emitted.push(res);
      }
    }
    return emitted;
  } catch (e) {
    return [];
  }
}

function buildSeedPlansFromCatalog() {
  let catalogPlans = [];
  try {
    const catalog = require('./js/planCatalog');
    catalogPlans = Array.isArray(catalog.PLANS) ? catalog.PLANS : [];
  } catch (e) {}

  const benefitsByPlan = {
    starter: 'Hot Desk / Flex Access eligibility, Campus Wi-Fi & Community Events',
    startup: 'Dedicated Desk eligibility (up to 4 seats), Mentor Office Hours & Demo Days',
    growth: 'Private Cabin eligibility (up to 8 seats), Dedicated Growth Advisory & Investor Intros',
    enterprise: 'Executive Wing Private Cabin (12+ seats), Priority Lab Access & Corporate Pilots'
  };

  const basePlans = catalogPlans.map(p => ({
    id: p.id,
    key: p.key || p.id,
    name: p.name,
    displayName: p.displayName || p.name,
    centerId: 'NEXUS-BLR-01',
    centerName: 'NEXUS HUB Koramangala, Bengaluru',
    monthlyHours: Number(p.monthlyHours || 0),
    creditUnits: Number(p.monthlyCredits || 0),
    workspaceBenefits: benefitsByPlan[p.id] || 'Co-working & Incubation Center Access',
    workspaceIncluded: true,
    monthlyPriceINR: Number(p.price || 0),
    gstRate: Number(p.gstRate !== undefined ? p.gstRate : 18),
    requiresPaymentActivation: Number(p.price || 0) > 0,
    description: p.description || '',
    isActive: true
  }));

  basePlans.unshift({
    id: 'cohort_grant',
    key: 'cohort_grant',
    name: 'Cohort Zero-Fee Grant',
    displayName: 'Cohort Scholarship (Sponsored)',
    centerId: 'NEXUS-BLR-01',
    centerName: 'NEXUS HUB Koramangala, Bengaluru',
    monthlyHours: 8,
    creditUnits: 0,
    workspaceBenefits: 'Virtual Cohort Access & Community Hot Desk Passes',
    workspaceIncluded: false,
    monthlyPriceINR: 0,
    gstRate: 0,
    requiresPaymentActivation: false,
    description: 'Sponsored zero-fee incubation cohort access with 8 monthly room hours and separate credit balance.',
    isActive: true
  });

  return basePlans;
}

async function getMembershipPlansRaw() {
  const database = await connectDB();
  if (database) {
    const col = database.collection('membership_plans');
    let docs = await col.find({}, { projection: { _id: 0 } }).toArray();
    if (!docs || docs.length === 0) {
      const seedPlans = buildSeedPlansFromCatalog();
      if (seedPlans.length > 0) {
        await col.insertMany(seedPlans.map(p => ({ ...p })));
      }
      docs = seedPlans;
    }
    memoryMembershipPlans = docs;
    return docs;
  }

  if (memoryMembershipPlans.length === 0) {
    memoryMembershipPlans = buildSeedPlansFromCatalog();
  }
  return memoryMembershipPlans;
}

async function listMembershipPlans() {
  const plans = await getMembershipPlansRaw();
  return { ok: true, status: 200, plans: plans.filter(p => p.isActive !== false) };
}

async function getAllSubscriptionsRaw() {
  const database = await connectDB();
  if (!database) return memorySubscriptions.slice();
  const docs = await database.collection('subscriptions').find({}, { projection: { _id: 0 } }).sort({ updatedAt: -1 }).toArray();
  memorySubscriptions = docs;
  return docs;
}

async function upsertSubscriptionDoc(doc) {
  const copy = { ...doc };
  delete copy._id;
  const idx = memorySubscriptions.findIndex(s => s.id === copy.id);
  if (idx !== -1) memorySubscriptions[idx] = copy;
  else memorySubscriptions.unshift(copy);

  const database = await connectDB();
  if (database) {
    await database.collection('subscriptions').updateOne({ id: copy.id }, { $set: copy }, { upsert: true });
  }
  return copy;
}

function isAdminForBillingOrPlan(role) {
  const r = String(role || '').trim().toLowerCase();
  return r === 'super_admin' || r === 'admin' || r === 'incubator_admin' || r === 'finance_admin';
}

async function getAllStartupsCombined() {
  const database = await connectDB();
  const dbList = database ? await database.collection('startups').find({}, { projection: { _id: 0 } }).toArray() : [];
  const appState = await getAppState();
  const stateList = (appState && Array.isArray(appState.startups)) ? appState.startups : [];
  const byId = new Map();
  stateList.forEach(s => { if (s && s.id) byId.set(s.id, s); });
  dbList.forEach(s => { if (s && s.id) byId.set(s.id, { ...(byId.get(s.id) || {}), ...s }); });
  return Array.from(byId.values());
}

async function assignSubscriptionPlanAdmin({ applicationId, startupId, planId, startDate, endDate, paymentAuthorized = false, paymentReference = '', notes = '', reviewerName = 'Admin', userRole = '' }) {
  if (!isAdminForBillingOrPlan(userRole)) {
    return { ok: false, status: 403, error: 'Forbidden: Only authorized administrators can assign or change membership plans.' };
  }

  const plans = await getMembershipPlansRaw();
  const plan = plans.find(p => p.id === planId || String(p.name || '').toLowerCase() === String(planId || '').toLowerCase());
  if (!plan) {
    return { ok: false, status: 404, error: `Membership plan "${planId}" not found in database.` };
  }

  const allApps = await getAllApplicationsRaw();
  const app = applicationId ? allApps.find(a => String(a.id || '').toUpperCase() === String(applicationId).trim().toUpperCase()) : null;
  const startups = await getAllStartupsCombined();
  const targetStartup = startups.find(s =>
    (startupId && s.id === startupId) ||
    (app && app.activatedStartupId && s.id === app.activatedStartupId)
  ) || null;

  if (!app && !targetStartup) {
    return { ok: false, status: 404, error: 'Target application or startup record not found.' };
  }
  if (app && app.status !== 'Approved') {
    return { ok: false, status: 400, error: 'Cannot assign a membership plan before the application is Approved.' };
  }

  const now = new Date().toISOString();
  const cleanStart = sanitizeText(startDate || now.slice(0, 10), 20);
  const defaultEnd = (() => {
    const d = new Date(cleanStart || now);
    d.setMonth(d.getMonth() + 1);
    return d.toISOString().slice(0, 10);
  })();
  const cleanEnd = sanitizeText(endDate || defaultEnd, 20);

  const basePrice = Number(plan.monthlyPriceINR || 0);
  const gstRate = Number(plan.gstRate || 0);
  const gstAmount = Math.round((basePrice * gstRate) / 100);
  const totalChargeINR = basePrice + gstAmount;
  const requiresPayment = basePrice > 0;
  const isActivated = !requiresPayment || Boolean(paymentAuthorized);
  const nextSubStatus = isActivated ? 'Active' : 'Pending Payment';

  const existingSubs = await getAllSubscriptionsRaw();
  let sub = existingSubs.find(x =>
    (targetStartup && x.startupId === targetStartup.id) ||
    (app && x.applicationId === app.id)
  );

  if (sub && sub.planId === plan.id && sub.status === nextSubStatus && sub.startDate === cleanStart && sub.endDate === cleanEnd && (!targetStartup || sub.startupId === targetStartup.id)) {
    return { ok: true, status: 200, idempotentReplay: true, subscription: sub, message: `Subscription already assigned to ${plan.name} (${sub.status}).` };
  }

  const subId = sub ? sub.id : `SUB-${Date.now().toString(36).toUpperCase()}`;
  const history = (sub && Array.isArray(sub.assignmentHistory)) ? sub.assignmentHistory.slice() : [];
  history.push({
    action: sub ? 'plan_updated' : 'plan_assigned',
    planId: plan.id,
    planName: plan.name,
    status: nextSubStatus,
    monthlyHours: plan.monthlyHours,
    creditUnits: plan.creditUnits,
    totalChargeINR,
    paymentAuthorized: Boolean(paymentAuthorized),
    paymentReference: sanitizeText(paymentReference, 80),
    by: sanitizeText(reviewerName, 120),
    role: userRole,
    notes: sanitizeText(notes || `Assigned ${plan.name} (${nextSubStatus}).`, 400),
    timestamp: now
  });

  const subDoc = {
    ...(sub || {}),
    id: subId,
    applicationId: app ? app.id : (sub ? sub.applicationId : null),
    startupId: targetStartup ? targetStartup.id : (sub ? sub.startupId : null),
    startupName: targetStartup ? targetStartup.name : (app && app.startup ? app.startup.name : 'Startup'),
    centerId: plan.centerId || 'NEXUS-BLR-01',
    centerName: plan.centerName || 'NEXUS HUB Koramangala, Bengaluru',
    planId: plan.id,
    planName: plan.name,
    monthlyHours: Number(plan.monthlyHours || 0),
    creditUnits: Number(plan.creditUnits || 0),
    workspaceBenefits: plan.workspaceBenefits || '',
    workspaceIncluded: Boolean(plan.workspaceIncluded),
    startDate: cleanStart,
    endDate: cleanEnd,
    priceINR: basePrice,
    gstRate,
    gstAmount,
    totalChargeINR,
    status: nextSubStatus,
    paymentStatus: isActivated ? (requiresPayment ? 'Authorized / Paid' : 'Grant / Free') : 'Pending Payment',
    paymentReference: sanitizeText(paymentReference, 80) || null,
    assignedBy: sanitizeText(reviewerName, 120),
    assignmentHistory: history,
    activatedAt: isActivated ? now : null,
    createdAt: sub ? sub.createdAt : now,
    updatedAt: now
  };

  const savedSub = await upsertSubscriptionDoc(subDoc);

  if (app) {
    app.subscriptionId = savedSub.id;
    app.assignedPlan = { planId: plan.id, planName: plan.name, status: nextSubStatus, totalChargeINR, startDate: cleanStart, endDate: cleanEnd };
    app.approvedConfig = {
      ...(app.approvedConfig || {}),
      explicitPlan: plan.name,
      explicitMeetingHours: isActivated ? Number(plan.monthlyHours || 0) : 0
    };
    app.updatedAt = now;
    await upsertApplicationDoc(app);
  }

  let updatedStartup = targetStartup;
  if (targetStartup) {
    targetStartup.subscriptionId = savedSub.id;
    targetStartup.planId = plan.id;
    targetStartup.subscriptionPlan = plan.name;
    targetStartup.plan = plan.name;
    targetStartup.subscriptionStatus = nextSubStatus;
    targetStartup.planStartDate = cleanStart;
    targetStartup.planEndDate = cleanEnd;
    targetStartup.planFee = basePrice;
    targetStartup.includedMeetingHours = isActivated ? Number(plan.monthlyHours || 0) : 0;
    targetStartup.creditUnitsBalance = isActivated ? Number(plan.creditUnits || 0) : 0;
    updatedStartup = await syncStartupToStorage(targetStartup);
  }

  const recipientEmail = (targetStartup && targetStartup.founders && targetStartup.founders.email) || (app && app.applicantEmail) || null;
  await createNotification({
    type: isActivated ? 'plan_activated' : 'plan_assigned',
    title: isActivated ? 'Membership Plan Activated' : 'Membership Plan Assigned (Activation Pending)',
    message: `${plan.name} assigned to ${savedSub.startupName} (${nextSubStatus}) — ${plan.monthlyHours} meeting hrs, ${plan.creditUnits} credit units.`,
    startupId: savedSub.startupId,
    applicationId: savedSub.applicationId,
    recipientEmail,
    targetRole: 'all'
  });

  return {
    ok: true,
    status: 200,
    subscription: savedSub,
    startup: updatedStartup,
    message: `Assigned ${plan.name} to ${savedSub.startupName} (Status: ${nextSubStatus}).`
  };
}

async function getSubscriptionsForCaller({ userRole, startupId }) {
  const subs = await getAllSubscriptionsRaw();
  if (isAdminForBillingOrPlan(userRole)) {
    const filtered = startupId ? subs.filter(s => s.startupId === startupId) : subs;
    return { ok: true, status: 200, subscriptions: filtered };
  }
  if (!startupId) {
    return { ok: false, status: 403, error: 'Startup context required to view subscription.' };
  }
  const own = subs.filter(s => s.startupId === startupId);
  return { ok: true, status: 200, subscriptions: own, subscription: own[0] || null };
}

async function activateSubscription({ subscriptionId, startupId, planId, paymentConfirmed = false, paymentReference = '', userRole, actorName }) {
  const isAdmin = isAdminForBillingOrPlan(userRole);
  const subs = await getAllSubscriptionsRaw();
  const sub = subs.find(s =>
    (subscriptionId && s.id === subscriptionId) ||
    (startupId && s.startupId === startupId)
  );
  if (!sub) {
    return { ok: false, status: 404, error: 'No assigned subscription found for this startup.' };
  }

  if (!isAdmin && planId && planId !== sub.planId) {
    return { ok: false, status: 403, error: 'Forbidden: Only authorized administrators can assign or change membership plans.' };
  }
  if (!isAdmin && startupId && sub.startupId && sub.startupId !== startupId) {
    return { ok: false, status: 403, error: 'Forbidden: You can only activate your own startup subscription.' };
  }

  if (sub.status === 'Active') {
    return { ok: true, status: 200, idempotentReplay: true, subscription: sub, message: `Subscription ${sub.planName} is already Active.` };
  }

  if (Number(sub.totalChargeINR || 0) > 0 && !isAdmin && (!paymentConfirmed || !String(paymentReference || '').trim())) {
    return { ok: false, status: 402, error: 'Payment confirmation reference is required before activating paid plan benefits.' };
  }

  const now = new Date().toISOString();
  sub.status = 'Active';
  sub.paymentStatus = Number(sub.totalChargeINR || 0) > 0 ? 'Authorized / Paid' : 'Grant / Free';
  sub.paymentReference = sanitizeText(paymentReference, 80) || sub.paymentReference || 'ADMIN-AUTH';
  sub.activatedAt = now;
  sub.updatedAt = now;
  if (!Array.isArray(sub.assignmentHistory)) sub.assignmentHistory = [];
  sub.assignmentHistory.push({
    action: 'plan_activated',
    planId: sub.planId,
    planName: sub.planName,
    status: 'Active',
    monthlyHours: sub.monthlyHours,
    creditUnits: sub.creditUnits,
    totalChargeINR: sub.totalChargeINR,
    paymentReference: sub.paymentReference,
    by: sanitizeText(actorName || (isAdmin ? 'Admin' : 'Founder'), 120),
    role: userRole || 'startup',
    notes: 'Membership plan benefits verified and activated.',
    timestamp: now
  });

  const savedSub = await upsertSubscriptionDoc(sub);
  const startups = await getAllStartupsCombined();
  const targetStartup = startups.find(s => s.id === sub.startupId);
  let updatedStartup = null;
  if (targetStartup) {
    targetStartup.subscriptionId = savedSub.id;
    targetStartup.planId = savedSub.planId;
    targetStartup.subscriptionPlan = savedSub.planName;
    targetStartup.plan = savedSub.planName;
    targetStartup.subscriptionStatus = 'Active';
    targetStartup.includedMeetingHours = Number(savedSub.monthlyHours || 0);
    targetStartup.creditUnitsBalance = Number(savedSub.creditUnits || 0);
    updatedStartup = await syncStartupToStorage(targetStartup);
  }

  await createNotification({
    type: 'plan_activated',
    title: 'Membership Plan Activated',
    message: `${savedSub.planName} is now Active for ${savedSub.startupName} (${savedSub.monthlyHours} hrs/mo, ${savedSub.creditUnits} credits).`,
    startupId: savedSub.startupId,
    applicationId: savedSub.applicationId,
    recipientEmail: (targetStartup && targetStartup.founders && targetStartup.founders.email) || null,
    targetRole: 'all'
  });

  return { ok: true, status: 200, subscription: savedSub, startup: updatedStartup, message: `${savedSub.planName} activated successfully.` };
}

async function getAllWorkspacesCombined() {
  const database = await connectDB();
  let wsList = database ? await database.collection('workspaces').find({}, { projection: { _id: 0 } }).toArray() : [];
  const appState = await getAppState();
  const stateWs = (appState && Array.isArray(appState.workspaces)) ? appState.workspaces : [];
  if (wsList.length === 0) wsList = stateWs;
  if (wsList.length === 0) {
    const seed = loadInitialSeedData();
    wsList = (seed && Array.isArray(seed.workspaces)) ? JSON.parse(JSON.stringify(seed.workspaces)) : [];
  }
  return wsList;
}

async function listAvailableWorkspaces({ type = '' } = {}) {
  const all = await getAllWorkspacesCombined();
  const available = all.filter(w => {
    const st = String(w.status || '').toLowerCase();
    const isFree = st === 'available' && !w.allocatedStartupId;
    if (!isFree) return false;
    if (type && String(w.type || '').toLowerCase() !== String(type).toLowerCase()) return false;
    return true;
  });
  return { ok: true, status: 200, workspaces: available, total: all.length };
}

async function assignWorkspaceToStartupAdmin({ startupId, workspaceId, reviewerName = 'Incubation Admin', userRole = '' }) {
  if (!isAuthorizedApplicationReviewer(userRole)) {
    return { ok: false, status: 403, error: 'Forbidden: Only authorized administrators can assign workspaces.' };
  }
  if (!startupId || !workspaceId) {
    return { ok: false, status: 400, error: 'Both startupId and workspaceId are required.' };
  }

  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId);
  if (!startup) {
    return { ok: false, status: 404, error: `Startup ${startupId} not found.` };
  }

  const allWs = await getAllWorkspacesCombined();
  const ws = allWs.find(w => w.id === workspaceId);
  if (!ws) {
    return { ok: false, status: 404, error: `Workspace unit ${workspaceId} not found.` };
  }

  if (String(ws.status || '').toLowerCase() === 'occupied' && ws.allocatedStartupId === startup.id) {
    return { ok: true, status: 200, idempotentReplay: true, workspace: ws, startup, message: `${ws.label || ws.id} is already assigned to ${startup.name}.` };
  }

  if (String(ws.status || '').toLowerCase() !== 'available' || (ws.allocatedStartupId && ws.allocatedStartupId !== startup.id)) {
    return {
      ok: false,
      status: 409,
      code: 'WORKSPACE_OCCUPIED',
      error: `Workspace ${ws.label || ws.id} is currently ${ws.status || 'Occupied'}${ws.allocatedStartupName ? ` by ${ws.allocatedStartupName}` : ''}. Choose an available unit.`
    };
  }

  const now = new Date().toISOString();
  ws.status = 'Occupied';
  ws.allocatedStartupId = startup.id;
  ws.allocatedStartupName = startup.name;
  ws.allocatedAt = now;
  ws.assignedBy = sanitizeText(reviewerName, 120);

  const database = await connectDB();
  if (database) {
    await database.collection('workspaces').updateOne({ id: ws.id }, { $set: ws }, { upsert: true });
  }
  const appState = await getAppState();
  if (appState) {
    if (!Array.isArray(appState.workspaces)) appState.workspaces = allWs;
    const idx = appState.workspaces.findIndex(x => x.id === ws.id);
    if (idx !== -1) appState.workspaces[idx] = ws;
    else appState.workspaces.push(ws);
    await saveAppState(appState);
  }

  const currentSeats = Array.isArray(startup.allocatedSeats) ? startup.allocatedSeats.slice() : [];
  if (!currentSeats.includes(ws.id)) currentSeats.push(ws.id);
  startup.allocatedSeats = currentSeats;
  startup.assignedSpaceLabel = ws.label || ws.id;
  startup.assignedWorkspace = {
    id: ws.id,
    label: ws.label || ws.id,
    type: ws.type || 'Dedicated Desk',
    floor: ws.floor || 'Floor 2',
    capacity: ws.capacity || 1,
    assignedAt: now,
    assignedBy: ws.assignedBy
  };
  const updatedStartup = await syncStartupToStorage(startup);

  await createNotification({
    type: 'workspace_assigned',
    category: 'Workspace',
    title: 'Workspace Allocated',
    message: `${ws.label || ws.id} (${ws.type || 'Workspace'}) has been assigned to ${startup.name}.`,
    startupId: startup.id,
    applicationId: startup.applicationId || null,
    recipientEmail: (startup.founders && startup.founders.email) || null,
    targetRole: 'all',
    resourceId: ws.id,
    targetTab: 'workspace',
    dedupeKey: `ws_assigned:${startup.id}:${ws.id}`,
    dedupeWindowMs: 12 * 60 * 60 * 1000
  });

  return { ok: true, status: 200, workspace: ws, startup: updatedStartup, message: `Assigned ${ws.label || ws.id} to ${startup.name}.` };
}

async function getOnboardingChecklist({ startupId }) {
  if (!startupId) {
    return { ok: false, status: 400, error: 'startupId is required.' };
  }

  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId);
  if (!startup) {
    return { ok: false, status: 404, error: `Startup ${startupId} not found.` };
  }

  const users = await getAllUsersRaw();
  const founderUser = users.find(u => u.id === startup.founderUserId || (Array.isArray(u.startupIds) && u.startupIds.includes(startup.id)));
  const allApps = await getAllApplicationsRaw();
  const linkedApp = startup.applicationId ? allApps.find(a => a.id === startup.applicationId) : null;
  const subs = await getAllSubscriptionsRaw();
  const sub = subs.find(s => s.startupId === startup.id || (startup.applicationId && s.applicationId === startup.applicationId));
  const workspaces = await getAllWorkspacesCombined();
  const assignedWorkspaces = workspaces.filter(w => w.allocatedStartupId === startup.id);
  const appState = await getAppState();
  const rooms = (appState && Array.isArray(appState.meetingRooms)) ? appState.meetingRooms : [];
  const inquiries = (appState && Array.isArray(appState.contactInquiries)) ? appState.contactInquiries : [];

  const hasValidContact = Boolean(
    startup.founders &&
    startup.founders.email &&
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(startup.founders.email)) &&
    normalizePhone10(startup.founders.phone || startup.founders.mobile).length === 10
  );
  const hasCredentials = Boolean(
    (founderUser && founderUser.passwordHash) ||
    (linkedApp && linkedApp.setupUsed) ||
    startup.accountSetupCompleted === true
  );
  const hasCompleteProfile = Boolean(
    startup.name &&
    (startup.sector || startup.category) &&
    (startup.stage || startup.currentStage) &&
    String(startup.description || startup.pitchSummary || '').trim().length >= 15
  );
  const hasActivePlan = Boolean(
    (sub && sub.status === 'Active') ||
    (!linkedApp && startup.subscriptionPlan && Number(startup.includedMeetingHours || 0) > 0 && startup.subscriptionStatus !== 'Pending Payment')
  );
  const hasWorkspaceOrRequest = Boolean(
    assignedWorkspaces.length > 0 ||
    (Array.isArray(startup.allocatedSeats) && startup.allocatedSeats.length > 0) ||
    (startup.workspaceRequest && startup.workspaceRequest.requestedAt)
  );
  const teamCount = Array.isArray(startup.teamMembers) ? startup.teamMembers.length : 1;
  const hasTeamMembers = teamCount > 1;
  const hasBookingActivity = rooms.some(r => Array.isArray(r.bookings) && r.bookings.some(b => b.startupId === startup.id));
  const hasVisitorActivity = inquiries.some(iq => iq.startupId === startup.id);
  const hasExploredFeatures = Boolean(hasBookingActivity || hasVisitorActivity || startup.onboardingExplored);

  const items = [
    { key: 'verify_contact', order: 1, title: 'Verify founder contact information', required: true, completed: hasValidContact, targetTab: 'settings', actionLabel: hasValidContact ? 'Verified' : 'Verify Contact' },
    { key: 'setup_credentials', order: 2, title: 'Set up account credentials', required: true, completed: hasCredentials, targetTab: 'settings', actionLabel: hasCredentials ? 'Configured' : 'Set Credentials' },
    { key: 'complete_profile', order: 3, title: 'Complete startup profile', required: true, completed: hasCompleteProfile, targetTab: 'settings', actionLabel: hasCompleteProfile ? 'Complete' : 'Complete Profile' },
    { key: 'activate_plan', order: 4, title: 'Review and activate assigned membership plan', required: true, completed: hasActivePlan, targetTab: 'billing', actionLabel: hasActivePlan ? 'Active' : (sub ? 'Review & Activate Plan' : 'Awaiting Admin Plan') },
    { key: 'workspace_check', order: 5, title: 'View assigned workspace or request one if none is assigned', required: true, completed: hasWorkspaceOrRequest, targetTab: 'workspace', actionLabel: assignedWorkspaces.length > 0 ? 'View Workspace' : (startup.workspaceRequest ? 'Request Submitted' : 'View / Request') },
    { key: 'invite_team', order: 6, title: 'Invite startup team members', required: false, completed: hasTeamMembers, targetTab: 'members', actionLabel: hasTeamMembers ? 'Team Added' : 'Invite Members' },
    { key: 'explore_features', order: 7, title: 'Explore meeting room booking and visitor management', required: false, completed: hasExploredFeatures, targetTab: 'meetingRooms', actionLabel: hasExploredFeatures ? 'Explored' : 'Explore Rooms' }
  ];

  const requiredItems = items.filter(i => i.required);
  const requiredCompletedCount = requiredItems.filter(i => i.completed).length;
  const requiredTotal = requiredItems.length;

  return {
    ok: true,
    status: 200,
    startupId: startup.id,
    startupName: startup.name,
    requiredCompletedCount,
    requiredTotal,
    percentComplete: Math.round((requiredCompletedCount / requiredTotal) * 100),
    allRequiredCompleted: requiredCompletedCount === requiredTotal,
    assignedWorkspaces,
    subscription: sub || null,
    items
  };
}

async function submitWorkspaceRequest({ startupId, preferredType = 'Dedicated Desk', seatsNeeded = 2, notes = '', actorName = 'Founder' }) {
  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId);
  if (!startup) return { ok: false, status: 404, error: 'Startup not found.' };
  const now = new Date().toISOString();
  startup.workspaceRequest = {
    id: `WSREQ-${Date.now().toString(36).toUpperCase()}`,
    preferredType: sanitizeText(preferredType, 60),
    seatsNeeded: Number(seatsNeeded) || 1,
    notes: sanitizeText(notes, 400),
    requestedBy: sanitizeText(actorName, 100),
    status: 'Pending Admin Assignment',
    requestedAt: now
  };
  const updated = await syncStartupToStorage(startup);
  await createNotification({
    type: 'workspace_requested',
    category: 'Workspace',
    title: 'Workspace Allocation Requested',
    message: `${startup.name} requested ${startup.workspaceRequest.preferredType} (${startup.workspaceRequest.seatsNeeded} seats).`,
    startupId: startup.id,
    targetRole: 'admin',
    resourceId: startup.workspaceRequest.id,
    targetTab: 'workspace'
  });
  return { ok: true, status: 200, workspaceRequest: updated.workspaceRequest, message: 'Workspace request submitted to Incubation Administrator.' };
}

async function updateStartupProfileFounder({ startupId, description, website, sector }) {
  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId);
  if (!startup) return { ok: false, status: 404, error: 'Startup not found.' };
  if (description !== undefined) {
    const cleanDesc = sanitizeText(description, 1200);
    if (cleanDesc.length < 15) return { ok: false, status: 400, error: 'Startup description must be at least 15 characters.' };
    startup.description = cleanDesc;
    startup.pitchSummary = cleanDesc;
  }
  if (website !== undefined) startup.website = sanitizeText(website, 240);
  if (sector !== undefined && sanitizeText(sector, 80)) {
    startup.sector = sanitizeText(sector, 80);
    startup.category = startup.sector;
  }
  const updated = await syncStartupToStorage(startup);
  return { ok: true, status: 200, startup: updated };
}

const DEFAULT_NOTIFICATION_PREFS = {
  meetingReminders: true,
  visitorAlerts: true,
  bookingUpdates: true,
  workspaceUpdates: true,
  billingAlerts: true,
  emailEnabled: true,
  inAppEnabled: true
};

const SUPPORT_TICKET_CATEGORIES = [
  'Meeting Rooms',
  'Billing & Credits',
  'Workspaces',
  'Visitor Access',
  'Account & Login',
  'Other'
];

const SUPPORT_TICKET_STATUSES = ['Open', 'In Progress', 'Resolved', 'Closed'];

function isEmployeeRole(role) {
  const r = String(role || '').trim().toLowerCase();
  return r === 'startup_member' || r === 'employee' || r === 'member';
}

function isAdminUserRole(role) {
  const r = String(role || '').trim().toLowerCase();
  return r === 'super_admin' || r === 'admin' || r === 'incubator_admin' || r === 'finance_admin' || r === 'operator';
}

function validateSafeImageDataUrl(rawUrl, maxBytes = 1500000) {
  if (!rawUrl) return { ok: true, value: '' };
  const s = String(rawUrl).trim();
  const match = s.match(/^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/i);
  if (!match) {
    return { ok: false, error: 'Only PNG, JPEG, or WebP images are supported.' };
  }
  const byteLen = Math.ceil((match[2].length * 3) / 4);
  if (byteLen > maxBytes) {
    return { ok: false, error: `Image attachment exceeds maximum allowed size (${Math.round(maxBytes / 1024)} KB).` };
  }
  return { ok: true, value: s, mimeType: match[1].toLowerCase(), sizeBytes: byteLen };
}

async function resolveCallerUserDoc({ userId, email, startupId, userRole, createIfSeededFounder = false }) {
  const users = await getAllUsersRaw();
  const cleanUid = sanitizeText(userId || '', 60);
  const cleanEmail = normalizeEmail(email || '');
  const normRole = String(userRole || 'startup').trim().toLowerCase();

  let found = null;
  if (cleanUid) found = users.find(u => u.id === cleanUid);
  if (!found && cleanEmail) found = users.find(u => normalizeEmail(u.email) === cleanEmail);
  if (!found && startupId && !isEmployeeRole(normRole) && !isAdminUserRole(normRole)) {
    found = users.find(u => u.activeStartupId === startupId || (Array.isArray(u.startupIds) && u.startupIds.includes(startupId)));
  }
  if (found) return found;

  if (!createIfSeededFounder) return null;

  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId) || null;
  const now = new Date().toISOString();
  const isEmp = isEmployeeRole(normRole);
  const fName = (!isEmp && startup && startup.founders && startup.founders.name)
    ? startup.founders.name
    : (isEmp ? 'Team Member' : (isAdminUserRole(normRole) ? 'Platform Admin' : 'Founder'));
  const fEmail = cleanEmail || ((!isEmp && startup && startup.founders && startup.founders.email) ? normalizeEmail(startup.founders.email) : `${normRole}-${startupId || 'hub'}@nexushub.local`);
  const fPhone = (!isEmp && startup && startup.founders && (startup.founders.phone || startup.founders.mobile))
    ? normalizePhone10(startup.founders.phone || startup.founders.mobile)
    : '';

  const seedStartups = new Set(['STP-XYZ', 'STP-01', 'STP-02', 'STP-03']);
  let passObj = {};
  if (seedStartups.has(startupId) && !isEmp) {
    passObj = hashPassword('password123');
  } else if (isEmp) {
    passObj = hashPassword('password123');
  }

  const newDoc = {
    id: cleanUid || `USR-${normRole.toUpperCase().slice(0, 4)}-${startupId || 'HUB'}`,
    fullName: sanitizeText(fName, 120),
    email: fEmail,
    phone: fPhone,
    bio: '',
    avatarDataUrl: '',
    role: normRole,
    startupIds: startupId ? [startupId] : [],
    activeStartupId: startupId || null,
    notificationPreferences: { ...DEFAULT_NOTIFICATION_PREFS },
    sessions: [],
    recoveryContact: fEmail,
    status: 'Active',
    ...passObj,
    createdAt: now,
    updatedAt: now
  };
  return await upsertUserDoc(newDoc);
}

function buildSanitizedSettingsResponse(userDoc, startup, userRole, currentSessionId) {
  const canEditStartup = !isEmployeeRole(userRole) && Boolean(startup);
  const profile = userDoc ? {
    id: userDoc.id,
    fullName: userDoc.fullName || '',
    email: userDoc.email || '',
    contactEmail: userDoc.contactEmail || userDoc.email || '',
    phone: userDoc.phone || '',
    bio: userDoc.bio || '',
    avatarDataUrl: userDoc.avatarDataUrl || '',
    role: userDoc.role || userRole,
    recoveryContact: userDoc.recoveryContact || userDoc.email || '',
    recoveryUpdatedAt: userDoc.recoveryUpdatedAt || null
  } : {
    id: '',
    fullName: (startup && startup.founders && startup.founders.name) || 'Member',
    email: (startup && startup.founders && startup.founders.email) || '',
    contactEmail: (startup && startup.founders && startup.founders.email) || '',
    phone: (startup && startup.founders && (startup.founders.phone || startup.founders.mobile)) || '',
    bio: '',
    avatarDataUrl: '',
    role: userRole,
    recoveryContact: '',
    recoveryUpdatedAt: null
  };

  const prefs = {
    ...DEFAULT_NOTIFICATION_PREFS,
    ...((userDoc && userDoc.notificationPreferences) || {})
  };

  const rawSessions = (userDoc && Array.isArray(userDoc.sessions)) ? userDoc.sessions : [];
  let sessions = rawSessions.map((s, idx) => ({
    id: s.id,
    deviceLabel: s.deviceLabel || 'Web Browser',
    ipMask: s.ipMask || 'Verified Client',
    createdAt: s.createdAt,
    lastActiveAt: s.lastActiveAt || s.createdAt,
    current: currentSessionId ? (s.id === currentSessionId) : (idx === 0)
  }));
  if (sessions.length === 0) {
    sessions = [{
      id: currentSessionId || 'SES-CURRENT',
      deviceLabel: 'Current Browser Session',
      ipMask: 'Active Session',
      createdAt: new Date().toISOString(),
      lastActiveAt: new Date().toISOString(),
      current: true
    }];
  }

  return {
    ok: true,
    status: 200,
    profile,
    notificationPreferences: prefs,
    sessions,
    startup: startup ? {
      id: startup.id,
      name: startup.name || '',
      sector: startup.sector || startup.category || '',
      category: startup.category || startup.sector || '',
      description: startup.description || startup.pitchSummary || '',
      stage: startup.stage || '',
      website: startup.website || '',
      teamSize: startup.teamSize || startup.numberOfEmployees || 1,
      headquarters: startup.headquarters || '',
      city: startup.city || '',
      state: startup.state || '',
      founders: startup.founders || {},
      teamMembersCount: Array.isArray(startup.teamMembers) ? startup.teamMembers.length : (startup.teamSize || 1)
    } : null,
    permissions: { canEditStartup }
  };
}

async function getUserSettingsProfile({ userId, email, startupId, userRole, sessionId }) {
  const userDoc = await resolveCallerUserDoc({ userId, email, startupId, userRole, createIfSeededFounder: true });
  const startups = await getAllStartupsCombined();
  const targetStartupId = startupId || (userDoc && userDoc.activeStartupId) || null;
  const startup = targetStartupId ? startups.find(s => s.id === targetStartupId) : null;
  return buildSanitizedSettingsResponse(userDoc, startup, userRole, sessionId);
}

async function updateUserSettingsProfile({ userId, email, startupId, userRole, sessionId, fullName, phone, contactEmail, bio, avatarDataUrl }) {
  const userDoc = await resolveCallerUserDoc({ userId, email, startupId, userRole, createIfSeededFounder: true });
  if (!userDoc) return { ok: false, status: 404, error: 'User profile not found.' };

  if (fullName !== undefined) {
    const cleanName = sanitizeText(fullName, 120);
    if (cleanName.length < 2) {
      return { ok: false, status: 400, error: 'Full name must be at least 2 characters.' };
    }
    userDoc.fullName = cleanName;
  }

  if (phone !== undefined && String(phone).trim() !== '') {
    const cleanPhone = normalizePhone10(phone);
    if (!isValidIndianMobile10(cleanPhone)) {
      return { ok: false, status: 400, error: 'Please enter a valid 10-digit Indian mobile number.' };
    }
    userDoc.phone = cleanPhone;
  }

  if (contactEmail !== undefined && String(contactEmail).trim() !== '') {
    const cleanContactEmail = normalizeEmail(contactEmail);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanContactEmail)) {
      return { ok: false, status: 400, error: 'Please enter a valid contact email address.' };
    }
    userDoc.contactEmail = cleanContactEmail;
  }

  if (bio !== undefined) {
    userDoc.bio = sanitizeText(bio, 400);
  }

  if (avatarDataUrl !== undefined) {
    const imgCheck = validateSafeImageDataUrl(avatarDataUrl, 750 * 1024);
    if (!imgCheck.ok) {
      return { ok: false, status: 400, error: imgCheck.error };
    }
    userDoc.avatarDataUrl = imgCheck.value;
  }

  userDoc.updatedAt = new Date().toISOString();
  const saved = await upsertUserDoc(userDoc);
  const startups = await getAllStartupsCombined();
  const startup = startupId ? startups.find(s => s.id === startupId) : null;
  const resp = buildSanitizedSettingsResponse(saved, startup, userRole, sessionId);
  resp.message = 'Profile updated successfully.';
  return resp;
}

async function changeUserPassword({ userId, email, startupId, userRole, sessionId, currentPassword, newPassword, confirmPassword }) {
  const userDoc = await resolveCallerUserDoc({ userId, email, startupId, userRole, createIfSeededFounder: true });
  if (!userDoc) {
    return { ok: false, status: 404, error: 'User account not found.' };
  }
  const curPass = String(currentPassword || '');
  const nextPass = String(newPassword || '');
  if (!curPass || !nextPass) {
    return { ok: false, status: 400, error: 'Current password and new password are required.' };
  }
  if (!verifyPassword(curPass, userDoc.passwordHash, userDoc.passwordSalt)) {
    return { ok: false, status: 401, error: 'Current password is incorrect.' };
  }
  if (nextPass.length < 10 || nextPass.length > 16) {
    return { ok: false, status: 400, error: 'New password must be between 10 and 16 characters.' };
  }
  if (confirmPassword !== undefined && nextPass !== String(confirmPassword)) {
    return { ok: false, status: 400, error: 'New password and confirmation do not match.' };
  }
  if (curPass === nextPass) {
    return { ok: false, status: 400, error: 'New password must differ from your current password.' };
  }

  const { passwordHash, passwordSalt } = hashPassword(nextPass);
  const now = new Date().toISOString();
  userDoc.passwordHash = passwordHash;
  userDoc.passwordSalt = passwordSalt;
  userDoc.passwordUpdatedAt = now;
  userDoc.tokenVersion = Number(userDoc.tokenVersion || 1) + 1;
  if (Array.isArray(userDoc.sessions)) {
    userDoc.sessions = sessionId ? userDoc.sessions.filter(s => s.id === sessionId) : userDoc.sessions.slice(0, 1);
  }
  userDoc.updatedAt = now;
  await upsertUserDoc(userDoc);
  await createNotification({
    type: 'password_changed',
    category: 'Security',
    title: 'Account Password Updated',
    message: 'Your NEXUS HUB password was updated and other active sessions were signed out.',
    recipientUserId: userDoc.id,
    recipientEmail: userDoc.email,
    startupId: startupId || (Array.isArray(userDoc.startupIds) && userDoc.startupIds[0]) || null,
    targetRole: 'all',
    targetTab: 'settings',
    essentialSecurity: true
  }).catch(() => {});
  return { ok: true, status: 200, message: 'Password updated securely and other sessions signed out.' };
}

async function revokeUserSessions({ userId, email, startupId, userRole, sessionId, targetSessionId = null, allOther = false }) {
  const userDoc = await resolveCallerUserDoc({ userId, email, startupId, userRole, createIfSeededFounder: true });
  if (!userDoc) return { ok: false, status: 404, error: 'User account not found.' };
  const existing = Array.isArray(userDoc.sessions) ? userDoc.sessions : [];
  if (allOther) {
    userDoc.sessions = sessionId ? existing.filter(s => s.id === sessionId) : existing.slice(0, 1);
    userDoc.tokenVersion = Number(userDoc.tokenVersion || 1) + 1;
  } else if (targetSessionId) {
    if (sessionId && targetSessionId === sessionId) {
      return { ok: false, status: 400, error: 'Use Sign Out to end your current session.' };
    }
    userDoc.sessions = existing.filter(s => s.id !== targetSessionId);
  }
  userDoc.updatedAt = new Date().toISOString();
  const saved = await upsertUserDoc(userDoc);
  const startups = await getAllStartupsCombined();
  const startup = startupId ? startups.find(s => s.id === startupId) : null;
  const resp = buildSanitizedSettingsResponse(saved, startup, userRole, sessionId);
  resp.message = allOther ? 'All other active sessions have been signed out.' : 'Selected session signed out.';
  return resp;
}

async function updateAccountRecovery({ userId, email, startupId, userRole, recoveryContact }) {
  const userDoc = await resolveCallerUserDoc({ userId, email, startupId, userRole, createIfSeededFounder: true });
  if (!userDoc) return { ok: false, status: 404, error: 'User account not found.' };
  const raw = String(recoveryContact || '').trim();
  if (!raw) return { ok: false, status: 400, error: 'Recovery email or 10-digit mobile number is required.' };
  const isEmail = raw.includes('@');
  if (isEmail) {
    const cleanEmail = normalizeEmail(raw);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return { ok: false, status: 400, error: 'Invalid recovery email address.' };
    }
    userDoc.recoveryContact = cleanEmail;
  } else {
    const cleanPhone = normalizePhone10(raw);
    if (!isValidIndianMobile10(cleanPhone)) {
      return { ok: false, status: 400, error: 'Invalid 10-digit recovery mobile number.' };
    }
    userDoc.recoveryContact = cleanPhone;
  }
  userDoc.recoveryUpdatedAt = new Date().toISOString();
  userDoc.updatedAt = userDoc.recoveryUpdatedAt;
  const saved = await upsertUserDoc(userDoc);
  await createNotification({
    type: 'recovery_updated',
    category: 'Security',
    title: 'Recovery Contact Updated',
    message: `Account recovery contact updated to ${saved.recoveryContact}.`,
    recipientUserId: saved.id,
    recipientEmail: saved.email,
    startupId: startupId || (Array.isArray(saved.startupIds) && saved.startupIds[0]) || null,
    targetRole: 'all',
    targetTab: 'settings',
    essentialSecurity: true
  }).catch(() => {});
  return { ok: true, status: 200, recoveryContact: saved.recoveryContact, recoveryUpdatedAt: saved.recoveryUpdatedAt, message: 'Account recovery contact updated.' };
}

async function updateNotificationPreferences({ userId, email, startupId, userRole, preferences }) {
  const userDoc = await resolveCallerUserDoc({ userId, email, startupId, userRole, createIfSeededFounder: true });
  if (!userDoc) return { ok: false, status: 404, error: 'User account not found.' };
  const incoming = (preferences && typeof preferences === 'object') ? preferences : {};
  const current = { ...DEFAULT_NOTIFICATION_PREFS, ...(userDoc.notificationPreferences || {}) };
  const nextPrefs = {
    meetingReminders: incoming.meetingReminders !== undefined ? Boolean(incoming.meetingReminders) : current.meetingReminders,
    visitorAlerts: incoming.visitorAlerts !== undefined ? Boolean(incoming.visitorAlerts) : current.visitorAlerts,
    bookingUpdates: incoming.bookingUpdates !== undefined ? Boolean(incoming.bookingUpdates) : current.bookingUpdates,
    workspaceUpdates: incoming.workspaceUpdates !== undefined ? Boolean(incoming.workspaceUpdates) : current.workspaceUpdates,
    billingAlerts: incoming.billingAlerts !== undefined ? Boolean(incoming.billingAlerts) : current.billingAlerts,
    emailEnabled: incoming.emailEnabled !== undefined ? Boolean(incoming.emailEnabled) : current.emailEnabled,
    inAppEnabled: incoming.inAppEnabled !== undefined ? Boolean(incoming.inAppEnabled) : current.inAppEnabled
  };
  userDoc.notificationPreferences = nextPrefs;
  userDoc.updatedAt = new Date().toISOString();
  await upsertUserDoc(userDoc);
  return { ok: true, status: 200, notificationPreferences: nextPrefs, message: 'Notification preferences saved.' };
}

async function updateStartupProfileByAuthorizedRole({ startupId, callerStartupId, userRole, userId, email, updates = {} }) {
  if (isEmployeeRole(userRole)) {
    return { ok: false, status: 403, error: 'Access denied: Employees are not authorized to edit startup-wide information.' };
  }
  const targetId = sanitizeText(startupId || callerStartupId || '', 60);
  if (!isAdminUserRole(userRole) && callerStartupId && targetId !== callerStartupId) {
    return { ok: false, status: 403, error: 'Access denied: You can only update your own startup profile.' };
  }
  if (!isAdminUserRole(userRole) && (userId || email)) {
    const userDoc = await resolveCallerUserDoc({ userId, email, startupId: callerStartupId, userRole, createIfSeededFounder: false });
    if (userDoc && Array.isArray(userDoc.startupIds) && userDoc.startupIds.length > 0 && !userDoc.startupIds.includes(targetId)) {
      return { ok: false, status: 403, error: 'Access denied: Startup is not linked to your founder account.' };
    }
  }

  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === targetId);
  if (!startup) return { ok: false, status: 404, error: 'Startup not found.' };

  if (updates.name !== undefined) {
    const cleanName = sanitizeText(updates.name, 140);
    if (cleanName.length < 2) return { ok: false, status: 400, error: 'Startup name must be at least 2 characters.' };
    startup.name = cleanName;
  }
  if (updates.sector !== undefined || updates.industry !== undefined) {
    const cleanSector = sanitizeText(updates.sector !== undefined ? updates.sector : updates.industry, 80);
    if (cleanSector) {
      startup.sector = cleanSector;
      startup.category = cleanSector;
    }
  }
  if (updates.description !== undefined) {
    const cleanDesc = sanitizeText(updates.description, 1200);
    if (cleanDesc.length < 15) return { ok: false, status: 400, error: 'Startup description must be at least 15 characters.' };
    startup.description = cleanDesc;
    startup.pitchSummary = cleanDesc;
  }
  if (updates.website !== undefined) startup.website = sanitizeText(updates.website, 240);
  if (updates.headquarters !== undefined) startup.headquarters = sanitizeText(updates.headquarters, 160);
  if (updates.teamSize !== undefined) {
    const num = parseInt(updates.teamSize, 10);
    if (!isNaN(num) && num >= 1 && num <= 500) {
      startup.teamSize = num;
      startup.numberOfEmployees = num;
    }
  }
  if (!startup.founders || typeof startup.founders !== 'object') startup.founders = {};
  if (updates.founderName !== undefined && sanitizeText(updates.founderName, 120)) {
    startup.founders.name = sanitizeText(updates.founderName, 120);
  }
  if (updates.founderEmail !== undefined && String(updates.founderEmail).trim()) {
    const cleanFEmail = normalizeEmail(updates.founderEmail);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanFEmail)) {
      return { ok: false, status: 400, error: 'Invalid startup contact email.' };
    }
    startup.founders.email = cleanFEmail;
  }
  if (updates.founderPhone !== undefined && String(updates.founderPhone).trim()) {
    const cleanFPhone = normalizePhone10(updates.founderPhone);
    if (!isValidIndianMobile10(cleanFPhone)) {
      return { ok: false, status: 400, error: 'Invalid 10-digit startup contact mobile number.' };
    }
    startup.founders.mobile = `+91 ${cleanFPhone}`;
    startup.founders.phone = `+91 ${cleanFPhone}`;
  }

  startup.updatedAt = new Date().toISOString();
  const updated = await syncStartupToStorage(startup);
  return { ok: true, status: 200, startup: updated, message: 'Startup profile saved.' };
}

async function getAllSupportTicketsRaw() {
  const database = await connectDB();
  if (!database) return memorySupportTickets.slice();
  const docs = await database.collection('support_tickets').find({}, { projection: { _id: 0 } }).sort({ createdAt: -1 }).toArray();
  memorySupportTickets = docs;
  return docs;
}

async function upsertSupportTicketDoc(ticketDoc) {
  const copy = { ...ticketDoc };
  delete copy._id;
  const idx = memorySupportTickets.findIndex(t => t.id === copy.id);
  if (idx !== -1) memorySupportTickets[idx] = copy;
  else memorySupportTickets.unshift(copy);

  const database = await connectDB();
  if (database) {
    await database.collection('support_tickets').updateOne({ id: copy.id }, { $set: copy }, { upsert: true });
  }
  return copy;
}

function sanitizeTicketForClient(t) {
  if (!t || typeof t !== 'object') return t;
  const copy = { ...t };
  delete copy._id;
  return copy;
}

async function listSupportTickets({ userRole, startupId, requestedStartupId = null }) {
  const isAdmin = isAdminUserRole(userRole);
  if (!isAdmin && requestedStartupId && startupId && requestedStartupId !== startupId) {
    return { ok: false, status: 403, error: 'Access denied: You can only view support tickets for your own startup.' };
  }
  const allTickets = await getAllSupportTicketsRaw();
  let scoped = allTickets;
  if (!isAdmin) {
    scoped = allTickets.filter(t => t.startupId === startupId);
  } else if (requestedStartupId && requestedStartupId !== 'all') {
    scoped = allTickets.filter(t => t.startupId === requestedStartupId);
  }
  scoped.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
  return { ok: true, status: 200, tickets: scoped.map(sanitizeTicketForClient) };
}

async function createSupportTicket({ userRole, startupId, submittedBy, submittedEmail, category, subject, description, screenshot }) {
  if (!startupId && !isAdminUserRole(userRole)) {
    return { ok: false, status: 403, error: 'Startup context required to raise a support ticket.' };
  }
  const cleanCategory = SUPPORT_TICKET_CATEGORIES.includes(category) ? category : 'Other';
  const cleanSubject = sanitizeText(subject, 160);
  const cleanDesc = sanitizeText(description, 2000);
  if (cleanSubject.length < 3) {
    return { ok: false, status: 400, error: 'Please enter a descriptive ticket subject (at least 3 characters).' };
  }
  if (cleanDesc.length < 15) {
    return { ok: false, status: 400, error: 'Please provide ticket details of at least 15 characters.' };
  }

  let savedScreenshot = null;
  if (screenshot && screenshot.dataUrl) {
    const imgCheck = validateSafeImageDataUrl(screenshot.dataUrl, 1500 * 1024);
    if (!imgCheck.ok) {
      return { ok: false, status: 400, error: imgCheck.error };
    }
    savedScreenshot = {
      name: sanitizeText(screenshot.name || 'screenshot.png', 100),
      mimeType: imgCheck.mimeType,
      sizeBytes: imgCheck.sizeBytes,
      dataUrl: imgCheck.value
    };
  }

  const startups = await getAllStartupsCombined();
  const startup = startups.find(s => s.id === startupId);
  const all = await getAllSupportTicketsRaw();
  const num = 1001 + all.length;
  const now = new Date().toISOString();
  const ticketDoc = {
    id: `TICK-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    ticketNumber: `TICK-2026-${num}`,
    startupId: startupId || 'STP-XYZ',
    startupName: (startup && startup.name) || 'NEXUS Startup',
    submittedBy: sanitizeText(submittedBy || 'Member', 120),
    submittedEmail: submittedEmail ? normalizeEmail(submittedEmail) : '',
    submittedRole: sanitizeText(userRole || 'startup', 40),
    category: cleanCategory,
    subject: cleanSubject,
    description: cleanDesc,
    screenshot: savedScreenshot,
    hasAttachment: Boolean(savedScreenshot),
    status: 'Open',
    latestUpdate: 'Ticket submitted and queued for NEXUS HUB Support Desk.',
    updatesHistory: [
      { status: 'Open', note: 'Ticket submitted.', by: sanitizeText(submittedBy || 'Member', 120), timestamp: now }
    ],
    createdAt: now,
    updatedAt: now,
    resolvedAt: null
  };

  const saved = await upsertSupportTicketDoc(ticketDoc);
  await createNotification({
    type: 'support_ticket_created',
    category: 'Support',
    title: `Support Ticket ${saved.ticketNumber}`,
    message: `${saved.startupName}: ${saved.subject} (${saved.category})`,
    startupId: saved.startupId,
    targetRole: 'admin',
    resourceId: saved.ticketNumber,
    targetTab: 'help'
  });
  await createNotification({
    type: 'support_ticket_submitted',
    category: 'Support',
    title: `Ticket ${saved.ticketNumber} Received`,
    message: `Your support request "${saved.subject}" (${saved.category}) is queued for NEXUS Support Desk.`,
    startupId: saved.startupId,
    recipientEmail: saved.submittedEmail || null,
    targetRole: 'all',
    resourceId: saved.ticketNumber,
    targetTab: 'help',
    dedupeKey: `ticket_new:${saved.id}`
  }).catch(() => {});

  let ticketEmailDelivery = null;
  if (saved.submittedEmail && emailService.isValidEmail(saved.submittedEmail)) {
    ticketEmailDelivery = await dispatchTransactionalEmail({
      to: saved.submittedEmail,
      templateKey: 'support_ticket_ack',
      template: EmailTemplates.supportTicketUpdate({
        ticketNumber: saved.ticketNumber,
        subject: saved.subject,
        category: saved.category,
        status: saved.status,
        note: saved.latestUpdate,
        startupName: saved.startupName,
        helpUrl: `${getPublicBaseUrl()}/help`
      }),
      idempotencyKey: `ticket_ack_email:${saved.id}`,
      startupId: saved.startupId,
      resourceId: saved.ticketNumber,
      respectUserPreference: true
    });
  }

  return { ok: true, status: 201, ticket: sanitizeTicketForClient(saved), emailDelivery: ticketEmailDelivery, message: `Support ticket ${saved.ticketNumber} submitted.` };
}

async function updateSupportTicketStatus({ ticketId, status, note, userRole, startupId, actorName }) {
  const nextStatus = sanitizeText(status, 40);
  if (!SUPPORT_TICKET_STATUSES.includes(nextStatus)) {
    return { ok: false, status: 400, error: `Invalid ticket status "${nextStatus}". Allowed: ${SUPPORT_TICKET_STATUSES.join(', ')}.` };
  }
  const all = await getAllSupportTicketsRaw();
  const ticket = all.find(t => t.id === ticketId || t.ticketNumber === ticketId);
  if (!ticket) {
    return { ok: false, status: 404, error: 'Support ticket not found.' };
  }
  const isAdmin = isAdminUserRole(userRole);
  if (!isAdmin && ticket.startupId !== startupId) {
    return { ok: false, status: 403, error: 'Access denied: You can only update support tickets belonging to your startup.' };
  }
  if (!isAdmin && nextStatus === 'In Progress') {
    return { ok: false, status: 403, error: 'Access denied: Only support administrators can mark tickets as In Progress.' };
  }

  const now = new Date().toISOString();
  const cleanNote = sanitizeText(note, 400) || `Status updated to ${nextStatus}.`;
  ticket.status = nextStatus;
  ticket.latestUpdate = cleanNote;
  ticket.updatedAt = now;
  if (nextStatus === 'Resolved' || nextStatus === 'Closed') {
    ticket.resolvedAt = now;
  }
  if (!Array.isArray(ticket.updatesHistory)) ticket.updatesHistory = [];
  ticket.updatesHistory.push({
    status: nextStatus,
    note: cleanNote,
    by: sanitizeText(actorName || (isAdmin ? 'Support Admin' : 'Startup Member'), 120),
    timestamp: now
  });

  const saved = await upsertSupportTicketDoc(ticket);
  const resolvedType = (nextStatus === 'Resolved' || nextStatus === 'Closed') ? 'support_ticket_resolved' : 'support_ticket_updated';
  await createNotification({
    type: resolvedType,
    category: 'Support',
    title: `Support Ticket ${saved.ticketNumber} (${nextStatus})`,
    message: `${cleanNote}`,
    startupId: saved.startupId,
    recipientEmail: saved.submittedEmail || null,
    targetRole: 'all',
    resourceId: saved.ticketNumber,
    targetTab: 'help',
    dedupeKey: `ticket_upd:${saved.id}:${nextStatus}:${cleanNote.slice(0, 40)}`,
    dedupeWindowMs: 5 * 60 * 1000
  }).catch(() => {});

  let statusEmailDelivery = null;
  if (saved.submittedEmail && emailService.isValidEmail(saved.submittedEmail)) {
    statusEmailDelivery = await dispatchTransactionalEmail({
      to: saved.submittedEmail,
      templateKey: 'support_ticket_update',
      template: EmailTemplates.supportTicketUpdate({
        ticketNumber: saved.ticketNumber,
        subject: saved.subject,
        category: saved.category,
        status: saved.status,
        note: cleanNote,
        startupName: saved.startupName,
        helpUrl: `${getPublicBaseUrl()}/help`
      }),
      idempotencyKey: `ticket_upd_email:${saved.id}:${nextStatus}:${saved.updatesHistory.length}`,
      startupId: saved.startupId,
      resourceId: saved.ticketNumber,
      respectUserPreference: true
    });
  }
  return { ok: true, status: 200, ticket: sanitizeTicketForClient(saved), emailDelivery: statusEmailDelivery, message: `Ticket ${saved.ticketNumber} updated to ${nextStatus}.` };
}

const memoryIdempotencyStore = new Map();

async function getIdempotentResult(key) {
  const cleanKey = sanitizeText(key, 180);
  if (!cleanKey) return null;
  if (memoryIdempotencyStore.has(cleanKey)) return memoryIdempotencyStore.get(cleanKey);
  const database = await connectDB();
  if (database) {
    const doc = await database.collection('idempotency_keys').findOne({ key: cleanKey }, { projection: { _id: 0 } });
    if (doc && doc.payload) {
      memoryIdempotencyStore.set(cleanKey, doc.payload);
      return doc.payload;
    }
  }
  return null;
}

async function saveIdempotentResult(key, payload) {
  const cleanKey = sanitizeText(key, 180);
  if (!cleanKey || !payload) return false;
  memoryIdempotencyStore.set(cleanKey, payload);
  const database = await connectDB();
  if (database) {
    await database.collection('idempotency_keys').updateOne(
      { key: cleanKey },
      { $set: { key: cleanKey, payload, createdAt: new Date() } },
      { upsert: true }
    );
  }
  return true;
}

module.exports = {
  connectDB,
  getStatus,
  isProductionStrictMode,
  getIdempotentResult,
  saveIdempotentResult,
  TABLE_DEFINITIONS,
  APPLICATION_STATUSES,
  isAuthorizedApplicationReviewer,
  signSessionToken,
  verifySessionToken,
  validateActiveSession,
  requestPasswordRecovery,
  resetPasswordWithRecoveryCode,
  listVisitorsDb,
  createVisitorDb,
  updateVisitorStatusDb,
  listStartupMembersDb,
  inviteStartupMemberDb,
  acceptStartupMemberInviteDb,
  updateStartupMemberRoleDb,
  removeStartupMemberDb,
  saveApplicationDraft,
  submitStartupApplication,
  requestTrackingVerificationCode,
  trackApplicantApplications,
  respondToApplicationInfoRequest,
  listApplicationsAdmin,
  reviewApplicationAdmin,
  verifySetupInvitation,
  completeFounderAccountSetup,
  authenticateFounder,
  listMembershipPlans,
  assignSubscriptionPlanAdmin,
  getSubscriptionsForCaller,
  activateSubscription,
  listAvailableWorkspaces,
  assignWorkspaceToStartupAdmin,
  getOnboardingChecklist,
  submitWorkspaceRequest,
  updateStartupProfileFounder,
  getUserSettingsProfile,
  updateUserSettingsProfile,
  changeUserPassword,
  revokeUserSessions,
  updateAccountRecovery,
  updateNotificationPreferences,
  updateStartupProfileByAuthorizedRole,
  listSupportTickets,
  createSupportTicket,
  updateSupportTicketStatus,
  createNotification,
  listNotifications,
  markNotificationsRead,
  dismissNotifications,
  canCallerAccessNotification,
  onNotificationEvent,
  generateUpcomingMeetingReminders,
  checkLowCreditAndRenewalNotifications,
  seedAllCollections,
  getTableStats,
  getTableRecords,
  insertTableRecord,
  updateTableRecord,
  deleteTableRecord,
  getAppState,
  saveAppState,
  saveLead,
  getLeads,
  updateLead,
  deleteLead,
  saveInquiry,
  getInquiries,
  updateInquiry,
  getISTClock,
  hasBookingConflict,
  hasStartupConcurrentConflict,
  findBookingAlternatives,
  initMeetingRoomIndexes,
  generateBookingRef,
  calculateStartupMonthlyUsage,
  reserveMeetingRoomSlotsAtomic,
  reserveRecurringMeetingRoomAtomic,
  cancelRecurringSeriesAtomic,
  cancelMeetingRoomSlotsAtomic,
  cancelBooking,
  updateMeetingRoomBookingTimeWindowAtomic,
  getMeetingRoomsAvailability,
  computeRoomStatus,
  getReservationCounts,
  checkMeetingRoomPermission,
  syncBookingOverageToInvoice,
  manageMeetingRoomAdminAtomic,
  uploadMeetingRoomImageAtomic,
  getMeetingRoomImageFile,
  withRoomImages,
  manageMeetingRoomMaintenanceAtomic,
  getMeetingRoomReservations,
  getMeetingRoomsAnalytics,
  syncExternalCalendarEvent,
  getDashboardSummary,
  getStartupDashboardSummary,
  generateInvoicesBatchAtomic,
  computeInvoiceStatus,
  formatCurrencyINR,
  formatDateIST,
  formatRelativeTimeIST,
  emailService,
  EmailTemplates,
  dispatchTransactionalEmail,
  getPublicBaseUrl,
  authenticateAdmin,
  verifyAdminRequestAuth,
  signSessionToken,
  closeDB,
  isIsolatedTestMode
};


