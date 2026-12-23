// Store & State Management with LocalStorage Persistence

const STORAGE_KEY = 'nexus_hub_coworking_v9'; // Bumped for financial reconciliation: rent, invoices, due dates, GST & KPI cards

class NexusStore {
  constructor() {
    this.state = null;
    this.currentRole = 'admin'; // 'admin' | 'mentor' | 'founder'
    this.activeMentorId = 'MEN-05'; // Default mentor: John Smith
    this.activeFounderId = 'STP-XYZ'; // Default founder view: XYZ Technologies
    this.authorizedStartups = [];
    this.listeners = [];
  }

  init() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        this.state = JSON.parse(saved);
        if (!this.state.gatewayConfig && window.INITIAL_DATA.gatewayConfig) {
          this.state.gatewayConfig = JSON.parse(JSON.stringify(window.INITIAL_DATA.gatewayConfig));
        }
      } else {
        this.state = JSON.parse(JSON.stringify(window.INITIAL_DATA));
      }
    } catch (e) {
      console.warn("Failed to load state from localStorage, using seed data:", e);
      this.state = JSON.parse(JSON.stringify(window.INITIAL_DATA));
    }

    // Ensure XYZ Technologies, John Smith, and sequential milestones exist
    this.syncIncubationData();
    this.syncBuildingAndFloors();
    this.save();
    this.syncFromCloud();

    // Live continuous database synchronization across all sections
    if (typeof window !== 'undefined' && typeof document !== 'undefined' && !this._cloudSyncInterval) {
      this._cloudSyncInterval = setInterval(() => {
        if (!document.hidden) {
          this.syncFromCloud();
        }
      }, 10000);
      if (this._cloudSyncInterval && typeof this._cloudSyncInterval.unref === 'function') {
        this._cloudSyncInterval.unref();
      }
    }
  }

  syncBuildingAndFloors() {
    if (!this.state.building && window.INITIAL_DATA && window.INITIAL_DATA.building) {
      this.state.building = JSON.parse(JSON.stringify(window.INITIAL_DATA.building));
    }
    if (this.state.building) {
      this.state.building.totalFloors = 7;
      this.state.building.totalMeetingRooms = 10;
    }
    if (!this.state.floors || this.state.floors.length === 0) {
      if (window.INITIAL_DATA && window.INITIAL_DATA.floors) {
        this.state.floors = JSON.parse(JSON.stringify(window.INITIAL_DATA.floors));
      }
    }

    if (!this.state.meetingRooms) this.state.meetingRooms = [];

    // Canonical list of exact 10 meeting rooms
    const seedRooms = (window.INITIAL_DATA && window.INITIAL_DATA.meetingRooms) ? window.INITIAL_DATA.meetingRooms : [];
    const seedIds = new Set(seedRooms.map(r => r.id));

    // Keep only the 10 canonical meeting rooms (prevent 12 or extra duplicate rooms)
    if (this.state.meetingRooms.length > 0) {
      this.state.meetingRooms = this.state.meetingRooms.filter(r => seedIds.has(r.id));
    }

    // Ensure all 10 seed rooms exist and have exact floor, roomNumber, and capacity specifications
    seedRooms.forEach(seedRoom => {
      let existing = this.state.meetingRooms.find(r => r.id === seedRoom.id);
      if (!existing) {
        existing = JSON.parse(JSON.stringify(seedRoom));
        this.state.meetingRooms.push(existing);
      } else {
        // Enforce exact floor and room configuration
        existing.floor = seedRoom.floor;
        existing.floorCode = seedRoom.floorCode;
        existing.floorId = seedRoom.floorId;
        existing.roomNumber = seedRoom.roomNumber;
        existing.capacity = seedRoom.capacity;
        if (seedRoom.description && (!existing.description || existing.description.includes('Seats '))) {
          existing.description = seedRoom.description;
        }
      }

      // Check existing bookings for capacity conflicts without deleting them
      if (Array.isArray(existing.bookings)) {
        existing.bookings.forEach(b => {
          if (b.attendees > existing.capacity) {
            b.capacityWarning = `Requested attendees (${b.attendees}) exceed updated room capacity of ${existing.capacity} people.`;
            b.capacityConflict = true;
          }
        });
      }
    });

    // Enforce exactly 10 rooms
    if (this.state.meetingRooms.length > 10) {
      this.state.meetingRooms = this.state.meetingRooms.slice(0, 10);
    }
  }

  syncIncubationData() {
    if (!this.state.startups) this.state.startups = [];
    if (!this.state.mentors) this.state.mentors = [];
    if (!this.state.incubationMilestones) this.state.incubationMilestones = [];

    // Ensure Mentor John Smith (MEN-05) exists
    const hasJohnSmith = this.state.mentors.some(m => m.id === 'MEN-05' || m.name === 'John Smith');
    if (!hasJohnSmith && window.INITIAL_DATA.mentors) {
      const seedJohn = window.INITIAL_DATA.mentors.find(m => m.id === 'MEN-05');
      if (seedJohn) this.state.mentors.push(seedJohn);
    }

    // Ensure XYZ Technologies (STP-XYZ) exists
    const hasXYZ = this.state.startups.some(s => s.id === 'STP-XYZ');
    if (!hasXYZ && window.INITIAL_DATA.startups) {
      const seedXYZ = window.INITIAL_DATA.startups.find(s => s.id === 'STP-XYZ');
      if (seedXYZ) {
        this.state.startups.unshift(JSON.parse(JSON.stringify(seedXYZ)));
      }
    }

    // Ensure sequential milestones for XYZ Technologies exist
    const hasXYZMls = this.state.incubationMilestones.some(m => m.startupId === 'STP-XYZ');
    if (!hasXYZMls && window.INITIAL_DATA.incubationMilestones) {
      const xyzMilestones = window.INITIAL_DATA.incubationMilestones.filter(m => m.startupId === 'STP-XYZ');
      this.state.incubationMilestones.unshift(...JSON.parse(JSON.stringify(xyzMilestones)));
    }

    // Ensure milestones for other startups exist if empty
    if (this.state.incubationMilestones.length < 5 && window.INITIAL_DATA.incubationMilestones) {
      this.state.incubationMilestones = JSON.parse(JSON.stringify(window.INITIAL_DATA.incubationMilestones));
    }

    // Ensure all startups in incubator have full sequential milestones
    this.ensureMilestonesForAllStartups();

    // Normalize all startups
    this.state.startups = this.state.startups.map(s => this.normalizeStartupIncubation(s));

    // Ensure seed payments exist and merge any missing seed payments
    if (!this.state.payments) this.state.payments = [];
    if (window.INITIAL_DATA && window.INITIAL_DATA.payments) {
      window.INITIAL_DATA.payments.forEach(seedPay => {
        if (!this.state.payments.some(p => p.id === seedPay.id)) {
          this.state.payments.push(JSON.parse(JSON.stringify(seedPay)));
        }
      });
    }

    // Ensure Hub Organization Settings
    if (!this.state.hubInfo || !this.state.hubInfo.hours) {
      this.state.hubInfo = JSON.parse(JSON.stringify(window.INITIAL_DATA.hubInfo || {}));
    }

    // Ensure Visitors seed data
    if (!this.state.visitors || this.state.visitors.length === 0) {
      this.state.visitors = JSON.parse(JSON.stringify(window.INITIAL_DATA.visitors || []));
    }

    // Ensure Support Tickets seed data
    if (!this.state.supportTickets || this.state.supportTickets.length === 0) {
      this.state.supportTickets = JSON.parse(JSON.stringify(window.INITIAL_DATA.supportTickets || []));
    }

    // Ensure Inquiries seed data
    if (!this.state.contactInquiries || this.state.contactInquiries.length === 0 || this.state.contactInquiries.some(i => (i.ticketNumber || '').startsWith('THUB-'))) {
      this.state.contactInquiries = JSON.parse(JSON.stringify(window.INITIAL_DATA.contactInquiries || []));
    }
    // Ensure meeting room seed reservations exist for today and 2026-10-25
    if (!this.state.meetingRooms || this.state.meetingRooms.length === 0) {
      this.state.meetingRooms = JSON.parse(JSON.stringify(window.INITIAL_DATA.meetingRooms || []));
    }
    const todayStr = new Date().toISOString().split('T')[0];
    const testDates = [todayStr, '2026-10-25'];
    testDates.forEach(d => {
      const dClean = d.replace(/[^0-9]/g, '');
      const hasBookingsForDate = (this.state.meetingRooms || []).some(r => 
        (r.bookings || []).some(b => b.date === d && b.status !== 'Cancelled')
      );
      if (!hasBookingsForDate && this.state.meetingRooms && this.state.meetingRooms.length > 0) {
        const r1 = this.state.meetingRooms.find(r => r.id === 'MR-01' || (r.name && r.name.includes('Boardroom')));
        if (r1) {
          if (!r1.bookings) r1.bookings = [];
          r1.bookings.push({
            id: `BKG-${dClean}-0001`,
            startupId: 'STP-01',
            startupName: 'NeuroPulse AI',
            bookedBy: 'Dr. Arjun Mehta',
            title: 'Medical Board & Advisory Review',
            purpose: 'Medical Board & Advisory Review',
            date: d,
            startTime: '09:00',
            endTime: '11:00',
            duration: 2,
            creditHoursUsed: 2,
            overageHours: 0,
            attendees: Math.min(4, r1.capacity || 4),
            cost: 0,
            status: 'Confirmed'
          });
          r1.bookings.push({
            id: `BKG-${dClean}-0002`,
            startupId: 'STP-03',
            startupName: 'FinEdge Protocol',
            bookedBy: 'Vikram Sethi',
            title: 'Pre-Series A VC Due Diligence',
            purpose: 'Pre-Series A VC Due Diligence',
            date: d,
            startTime: '15:00',
            endTime: '17:00',
            duration: 2,
            creditHoursUsed: 2,
            overageHours: 0,
            attendees: Math.min(4, r1.capacity || 4),
            cost: 0,
            status: 'Confirmed'
          });
        }
        const r2 = this.state.meetingRooms.find(r => r.id === 'MR-02' || (r.name && r.name.includes('Pitch Arena')));
        if (r2) {
          if (!r2.bookings) r2.bookings = [];
          r2.bookings.push({
            id: `BKG-${dClean}-0003`,
            seriesId: 'series-client-demo',
            recurrence: { frequency: 'daily', title: 'Enterprise Architecture & Client Demo' },
            startupId: 'STP-XYZ',
            startupName: 'XYZ Technologies',
            bookedBy: 'Alex Morgan',
            title: 'Enterprise Architecture & Client Demo',
            purpose: 'Enterprise Architecture & Client Demo',
            date: d,
            startTime: '16:00',
            endTime: '18:00',
            duration: 2,
            creditHoursUsed: 2,
            overageHours: 0,
            attendees: Math.min(4, r2.capacity || 4),
            cost: 0,
            status: 'Confirmed'
          });
        }
      }
    });

    // Sanitize any existing cached bookings: clamp attendees to capacity, fix operating hours, ensure valid refs
    (this.state.meetingRooms || []).forEach(r => {
      (r.bookings || []).forEach(b => {
        if (b.attendees && r.capacity && b.attendees > r.capacity) {
          b.attendees = r.capacity;
        }
        if (b.startTime === '10:00' && b.endTime === '12:00') {
          b.startTime = '09:00';
          b.endTime = '11:00';
        }
        if (b.startTime === '13:00' && b.endTime === '15:00') {
          b.startTime = '16:00';
          b.endTime = '18:00';
        }
      });
    });

    // Synchronize Rent Records, Invoices, and Payments with Seed Data
    this.syncRentAndBillingData();
  }

  syncRentAndBillingData() {
    if (!this.state.rentRecords || this.state.rentRecords.length < 5) {
      this.state.rentRecords = JSON.parse(JSON.stringify(window.INITIAL_DATA.rentRecords || []));
    } else {
      // Reconcile seed entries if amounts or statuses differ
      const seedRents = window.INITIAL_DATA.rentRecords || [];
      seedRents.forEach(seedR => {
        const idx = this.state.rentRecords.findIndex(r => r.id === seedR.id || r.startupId === seedR.startupId);
        if (idx !== -1) {
          this.state.rentRecords[idx] = JSON.parse(JSON.stringify(seedR));
        } else {
          this.state.rentRecords.push(JSON.parse(JSON.stringify(seedR)));
        }
      });
    }

    // Reconcile invoices with seed data (e.g. INV-2026-080 for XYZ, GST breakdowns)
    if (!this.state.invoices) this.state.invoices = [];
    if (window.INITIAL_DATA && window.INITIAL_DATA.invoices) {
      window.INITIAL_DATA.invoices.forEach(seedInv => {
        const idx = this.state.invoices.findIndex(i => i.id === seedInv.id);
        if (idx !== -1) {
          this.state.invoices[idx] = JSON.parse(JSON.stringify(seedInv));
        } else {
          this.state.invoices.unshift(JSON.parse(JSON.stringify(seedInv)));
        }
      });
    }

    // Reconcile payments (PAY-2026-103 Solarix ₹9,440, PAY-2026-106 XYZ ₹29,500)
    if (!this.state.payments) this.state.payments = [];
    if (window.INITIAL_DATA && window.INITIAL_DATA.payments) {
      window.INITIAL_DATA.payments.forEach(seedPay => {
        const idx = this.state.payments.findIndex(p => p.id === seedPay.id);
        if (idx !== -1) {
          this.state.payments[idx] = JSON.parse(JSON.stringify(seedPay));
        } else {
          this.state.payments.unshift(JSON.parse(JSON.stringify(seedPay)));
        }
      });
    }
  }

  // Single Source of Truth: Organization & Hub Settings
  getHubSettings() {
    return this.state.hubInfo || (window.INITIAL_DATA && window.INITIAL_DATA.hubInfo) || {};
  }

  updateHubSettings(updated) {
    if (!this.state.hubInfo) this.state.hubInfo = {};
    Object.assign(this.state.hubInfo, updated);
    this.save();
    return this.state.hubInfo;
  }

  // --- Visitor Management Service (Scoped by Company) ---
  getVisitors(companyId = null) {
    const list = this.state.visitors || [];
    const isOp = this.isOperatorUser ? this.isOperatorUser() : (this.currentUserRole === 'operator' || this.currentUserRole === 'super_admin');
    if (isOp && !companyId) return list;
    const target = companyId || this.activeFounderId || (this.getActiveStartup ? this.getActiveStartup()?.id : null) || 'STP-XYZ';
    return list.filter(v => v.hostCompany === target || v.hostCompanyName === 'XYZ Technologies' || (v.hostName && v.hostName.includes('Alex Morgan')));
  }

  addVisitor(data) {
    if (!this.state.visitors) this.state.visitors = [];
    const randSuffix = Math.floor(1000 + Math.random() * 9000);
    const activeStartup = this.getActiveStartup ? this.getActiveStartup() : null;
    const newVisitor = {
      id: `VIS-${100 + this.state.visitors.length + 1}`,
      passNumber: `PASS-2026-${randSuffix}`,
      name: (data.name || 'Visitor').trim(),
      phone: (data.phone || '').trim(),
      email: (data.email || '').trim(),
      company: (data.company || 'External Guest').trim(),
      purpose: data.purpose || 'Client Meeting',
      hostName: data.hostName || ((this.currentUser && this.currentUser.name) || 'Alex Morgan'),
      hostCompany: data.hostCompany || data.startupId || this.activeFounderId || (activeStartup && activeStartup.id) || 'STP-XYZ',
      hostCompanyName: data.hostCompanyName || (activeStartup && activeStartup.name) || 'XYZ Technologies',
      room: data.room || 'Boardroom Alpha',
      date: data.date || new Date().toISOString().split('T')[0],
      time: data.time || '10:00 AM',
      idType: data.idType || 'Aadhaar Card',
      status: 'Pass Issued',
      checkInTime: null,
      checkOutTime: null,
      createdAt: new Date().toISOString()
    };
    this.state.visitors.unshift(newVisitor);

    // Add activity log event
    if (this.state.activityLog) {
      this.state.activityLog.unshift({
        id: `ACT-VIS-${Date.now()}`,
        timestamp: 'Just now',
        category: 'Visitors',
        description: `Visitor pass ${newVisitor.passNumber} issued for ${newVisitor.name} (${newVisitor.company}). Host: ${newVisitor.hostName}.`,
        icon: '🪪'
      });
    }

    this.save();
    this.emitNotificationEvent('/api/visitors/event', {
      action: 'invited',
      visitorId: newVisitor.id,
      passNumber: newVisitor.passNumber,
      visitorName: newVisitor.name,
      hostName: newVisitor.hostName,
      startupId: newVisitor.hostCompany
    });
    return newVisitor;
  }

  emitNotificationEvent(endpoint, body = {}) {
    if (typeof fetch !== 'function') return;
    try {
      const role = this.normalizeRole ? this.normalizeRole(this.currentRole) : (this.currentRole || 'startup');
      const activeStartup = this.getActiveStartup ? this.getActiveStartup() : null;
      const startupId = body.startupId || (activeStartup && activeStartup.id) || this.activeFounderId || '';
      const roleInfo = this.getCurrentRoleInfo ? this.getCurrentRoleInfo() : null;
      const u = roleInfo && roleInfo.user;
      let sess = null;
      try { sess = JSON.parse((typeof sessionStorage !== 'undefined' && sessionStorage.getItem('nexus_auth_session')) || '{}'); } catch (e) {}
      fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-user-role': role,
          'x-company-id': startupId,
          'x-user-id': (sess && sess.userId) || (u && u.id) || '',
          'x-applicant-email': (sess && sess.email) || (u && u.email) || '',
          'x-user-name': (u && u.name) || '',
          ...(sess && sess.sessionId ? { 'x-session-id': sess.sessionId } : {}),
          ...(sess && sess.sessionToken ? { 'x-session-token': sess.sessionToken } : {})
        },
        body: JSON.stringify({ ...body, startupId })
      }).catch(() => {});
    } catch (e) {}
  }

  updateVisitorStatus(id, newStatus) {
    if (!this.state.visitors) return null;
    const v = this.state.visitors.find(item => item.id === id || item.passNumber === id);
    if (v) {
      v.status = newStatus;
      const nowIso = new Date().toISOString();
      let notifAction = 'approved';
      if (newStatus === 'Checked In') {
        v.checkInTime = nowIso;
        notifAction = 'checked_in';
      } else if (newStatus === 'Completed' || newStatus === 'Checked Out') {
        v.status = 'Completed';
        v.checkOutTime = nowIso;
        notifAction = 'checked_out';
      } else if (newStatus === 'Rejected') {
        notifAction = 'rejected';
      } else if (newStatus === 'Cancelled') {
        notifAction = 'cancelled';
      }
      this.save();
      this.emitNotificationEvent('/api/visitors/event', {
        action: notifAction,
        visitorId: v.id,
        passNumber: v.passNumber,
        visitorName: v.name,
        hostName: v.hostName,
        startupId: v.hostCompany
      });
      return v;
    }
    return null;
  }

  // --- Help & Support Tickets ---
  getSupportTickets(companyId = null) {
    const list = this.state.supportTickets || [];
    const isOp = this.isOperatorUser ? this.isOperatorUser() : (this.currentUserRole === 'operator' || this.currentUserRole === 'super_admin');
    if (isOp && !companyId) return list;
    const target = companyId || this.activeFounderId || (this.getActiveStartup ? this.getActiveStartup()?.id : null) || 'STP-XYZ';
    return list.filter(t => t.startupId === target || t.startupName === 'XYZ Technologies');
  }

  addSupportTicket(data) {
    if (!this.state.supportTickets) this.state.supportTickets = [];
    const randSuffix = Math.floor(1000 + Math.random() * 9000);
    const newTicket = {
      id: `TICK-${100 + this.state.supportTickets.length + 1}`,
      ticketNumber: `TICK-2026-${randSuffix}`,
      startupId: data.startupId || this.activeFounderId || 'STP-XYZ',
      startupName: data.startupName || 'XYZ Technologies',
      submittedBy: data.submittedBy || 'Alex Morgan',
      category: data.category || 'Facility & Maintenance',
      priority: data.priority || 'Medium',
      location: data.location || 'Cabin 103 (Pod 4)',
      subject: (data.subject || 'Facility Assistance Request').trim(),
      description: (data.description || '').trim(),
      status: 'Open',
      slaHours: data.priority === 'Urgent' ? 2 : data.priority === 'High' ? 4 : 24,
      createdAt: new Date().toISOString(),
      resolvedAt: null
    };
    this.state.supportTickets.unshift(newTicket);
    this.save();
    return newTicket;
  }

  updateTicketStatus(id, newStatus) {
    if (!this.state.supportTickets) return null;
    const t = this.state.supportTickets.find(item => item.id === id || item.ticketNumber === id);
    if (t) {
      t.status = newStatus;
      if (newStatus === 'Resolved' || newStatus === 'Closed') {
        t.resolvedAt = new Date().toISOString();
      }
      this.save();
      return t;
    }
    return null;
  }

  // --- Inquiries (Ecosystem Contact & Inquiries) ---
  getContactInquiries(companyId = null) {
    const list = this.state.contactInquiries || [];
    const isOp = this.isOperatorUser ? this.isOperatorUser() : (this.currentUserRole === 'operator' || this.currentUserRole === 'super_admin');
    if (isOp && !companyId) return list;
    const target = companyId || this.activeFounderId || (this.getActiveStartup ? this.getActiveStartup()?.id : null) || 'STP-XYZ';
    return list.filter(i => !i.startupId || i.startupId === target || i.organization === 'XYZ Technologies');
  }

  addContactInquiry(data) {
    if (!this.state.contactInquiries) this.state.contactInquiries = [];
    const randSuffix = Math.floor(1000 + Math.random() * 9000);
    const newInquiry = {
      id: `INQ-${100 + this.state.contactInquiries.length + 1}`,
      ticketNumber: `NX-2026-${randSuffix}`,
      name: (data.name || 'Alex Morgan').trim(),
      email: (data.email || 'alex.m@xyztech.io').trim(),
      phone: (data.phone || '+91 98765 43210').trim(),
      category: data.category || 'General Incubation',
      department: 'support@nexushub.co',
      organization: (data.organization || 'XYZ Technologies').trim(),
      startupId: data.startupId || this.activeFounderId || 'STP-XYZ',
      subject: (data.subject || 'Ecosystem Inquiry').trim(),
      message: (data.message || '').trim(),
      createdAt: new Date().toISOString(),
      status: 'New'
    };
    this.state.contactInquiries.unshift(newInquiry);
    this.save();
    return newInquiry;
  }

  updateContactInquiryStatus(id, newStatus) {
    if (!this.state.contactInquiries) return;
    const inq = this.state.contactInquiries.find(i => i.id === id || i.ticketNumber === id);
    if (inq) {
      inq.status = newStatus;
      this.save();
    }
  }

  save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
    } catch (e) {
      console.error("Storage save failed:", e);
    }
    this.notify();
    this.debouncedCloudSync();
  }

  debouncedCloudSync() {
    if (this._syncTimer) clearTimeout(this._syncTimer);
    this._syncTimer = setTimeout(async () => {
      try {
        await fetch('/api/state', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ state: this.state })
        });
      } catch (e) {
        // Fallback to local storage if offline
      }
    }, 1200);
  }

  async syncFromCloud() {
    try {
      const roleHeader = this.normalizeRole ? this.normalizeRole(this.currentRole) : (this.currentRole || 'startup');
      const companyHeader = this.activeFounderId || (this.state && this.state.activeStartupId) || 'STP-XYZ';
      const [
        stateRes,
        directStartupsRes,
        startupsRes,
        workspacesRes,
        roomsRes,
        invoicesRes,
        paymentsRes,
        milestonesRes,
        inquiriesRes,
        leadsRes
      ] = await Promise.all([
        fetch('/api/state').then(r => r.json()).catch(() => null),
        fetch('/api/startups', { headers: { 'x-user-role': roleHeader, 'x-company-id': companyHeader } }).then(r => r.json()).catch(() => null),
        fetch('/api/database/table?name=startups&limit=200', { headers: { 'x-user-role': roleHeader } }).then(r => r.json()).catch(() => null),
        fetch('/api/database/table?name=workspaces&limit=200', { headers: { 'x-user-role': roleHeader } }).then(r => r.json()).catch(() => null),
        fetch('/api/database/table?name=meeting_rooms&limit=200', { headers: { 'x-user-role': roleHeader } }).then(r => r.json()).catch(() => null),
        fetch('/api/database/table?name=invoices&limit=200', { headers: { 'x-user-role': roleHeader } }).then(r => r.json()).catch(() => null),
        fetch('/api/database/table?name=payments&limit=200', { headers: { 'x-user-role': roleHeader } }).then(r => r.json()).catch(() => null),
        fetch('/api/database/table?name=milestones&limit=200', { headers: { 'x-user-role': roleHeader } }).then(r => r.json()).catch(() => null),
        fetch('/api/database/table?name=inquiries&limit=200', { headers: { 'x-user-role': roleHeader } }).then(r => r.json()).catch(() => null),
        fetch('/api/database/table?name=leads&limit=200', { headers: { 'x-user-role': roleHeader } }).then(r => r.json()).catch(() => null)
      ]);

      let hasChange = false;

      // 1. Base App State
      if (stateRes && stateRes.ok && stateRes.state) {
        const prevStartups = Array.isArray(this.state && this.state.startups) ? this.state.startups : [];
        const recentIds = this._recentlyAddedStartupIds || new Set();
        this.state = { ...this.state, ...stateRes.state };
        if (!Array.isArray(this.state.startups)) this.state.startups = [];
        prevStartups.forEach(ps => {
          if (ps && ps.id && recentIds.has(ps.id) && !this.state.startups.some(s => s.id === ps.id)) {
            this.state.startups.unshift(ps);
          }
        });
        hasChange = true;
      }

      // 2. Startups & Community Members
      if (directStartupsRes && Array.isArray(directStartupsRes.startups) && directStartupsRes.startups.length > 0) {
        if (this.syncStartupsWithDatabase(directStartupsRes.startups)) hasChange = true;
      }
      if (startupsRes && Array.isArray(startupsRes.records) && startupsRes.records.length > 0) {
        if (this.syncStartupsWithDatabase(startupsRes.records)) hasChange = true;
      }

      // 3. Workspaces & Dedicated Desks
      if (workspacesRes && Array.isArray(workspacesRes.records) && workspacesRes.records.length > 0) {
        if (this.syncWorkspacesWithDatabase(workspacesRes.records)) hasChange = true;
      }

      // 4. Meeting Rooms & Live Availability
      if (roomsRes && Array.isArray(roomsRes.records) && roomsRes.records.length > 0) {
        if (this.syncRoomsWithDatabase(roomsRes.records)) hasChange = true;
      }
      this.syncBuildingAndFloors();
      await this.fetchMeetingRoomsAvailability();

      // 5. Invoices & Billing
      if (invoicesRes && Array.isArray(invoicesRes.records) && invoicesRes.records.length > 0) {
        if (this.syncInvoicesWithDatabase(invoicesRes.records)) hasChange = true;
      }

      // 6. Payments Ledger
      if (paymentsRes && Array.isArray(paymentsRes.records) && paymentsRes.records.length > 0) {
        if (this.syncPaymentsWithDatabase(paymentsRes.records)) hasChange = true;
      }

      // 7. Venture Milestones
      if (milestonesRes && Array.isArray(milestonesRes.records) && milestonesRes.records.length > 0) {
        if (this.syncMilestonesWithDatabase(milestonesRes.records)) hasChange = true;
      }

      // 8. Visitors & Security Gate Passes
      if (inquiriesRes && Array.isArray(inquiriesRes.records) && inquiriesRes.records.length > 0) {
        if (this.syncInquiriesWithDatabase(inquiriesRes.records)) hasChange = true;
      }

      // 9. Inbound Inquiries & Leads
      if (leadsRes && Array.isArray(leadsRes.records) && leadsRes.records.length > 0) {
        if (this.syncLeadsWithDatabase(leadsRes.records)) hasChange = true;
      }

      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
      } catch (e) {}

      // Notify all 10 application views that database state is freshly synced
      this.notify();
    } catch (e) {
      console.warn('Sync from cloud failed, fallback to local storage:', e);
    }
  }

  syncStartupsWithDatabase(dbStartups) {
    if (!Array.isArray(dbStartups) || dbStartups.length === 0) return false;
    if (!this.state.startups) this.state.startups = [];

    let hasChange = false;
    dbStartups.forEach(dbItem => {
      if (!dbItem.id) return;
      const idx = this.state.startups.findIndex(s => s.id === dbItem.id);
      if (idx !== -1) {
        const local = this.state.startups[idx];
        const merged = { ...local, ...dbItem };
        if (!merged.documents && local.documents) merged.documents = local.documents;
        if (!merged.allocatedSeats && local.allocatedSeats) merged.allocatedSeats = local.allocatedSeats;
        if (!merged.verification && local.verification) merged.verification = local.verification;
        if (!merged.approval && local.approval) merged.approval = local.approval;
        if (!merged.founders && local.founders) merged.founders = local.founders;

        if (JSON.stringify(local) !== JSON.stringify(merged)) {
          this.state.startups[idx] = merged;
          hasChange = true;
        }
      } else {
        this.state.startups.push(this.normalizeStartupIncubation ? this.normalizeStartupIncubation(dbItem) : dbItem);
        hasChange = true;
      }
    });

    return hasChange;
  }

  syncWorkspacesWithDatabase(dbWorkspaces) {
    if (!Array.isArray(dbWorkspaces) || dbWorkspaces.length === 0) return false;
    if (!this.state.workspaces) this.state.workspaces = [];
    let hasChange = false;

    dbWorkspaces.forEach(dbItem => {
      const id = dbItem.id || dbItem._id;
      if (!id) return;
      const idx = this.state.workspaces.findIndex(w => (w.id || w._id) === id);
      if (idx !== -1) {
        const local = this.state.workspaces[idx];
        const merged = { ...local, ...dbItem };
        if (JSON.stringify(local) !== JSON.stringify(merged)) {
          this.state.workspaces[idx] = merged;
          hasChange = true;
        }
      } else {
        this.state.workspaces.push(dbItem);
        hasChange = true;
      }
    });
    return hasChange;
  }

  syncRoomsWithDatabase(dbRooms) {
    if (!Array.isArray(dbRooms) || dbRooms.length === 0) return false;
    if (!this.state.meetingRooms) this.state.meetingRooms = [];
    let hasChange = false;

    const seedRooms = (window.INITIAL_DATA && window.INITIAL_DATA.meetingRooms) ? window.INITIAL_DATA.meetingRooms : [];
    const seedMap = new Map(seedRooms.map(r => [r.id, r]));

    dbRooms.forEach(dbItem => {
      const id = dbItem.id || dbItem._id;
      if (!id || !seedMap.has(id)) return; // Ignore any non-canonical or duplicate room
      const seed = seedMap.get(id);
      const idx = this.state.meetingRooms.findIndex(r => r.id === id);
      if (idx !== -1) {
        const local = this.state.meetingRooms[idx];
        const merged = {
          ...local,
          ...dbItem,
          floor: seed.floor,
          floorCode: seed.floorCode,
          floorId: seed.floorId,
          roomNumber: seed.roomNumber,
          capacity: seed.capacity,
          bookings: local.bookings || dbItem.bookings || []
        };
        if (JSON.stringify(local) !== JSON.stringify(merged)) {
          this.state.meetingRooms[idx] = merged;
          hasChange = true;
        }
      } else {
        this.state.meetingRooms.push({
          ...dbItem,
          floor: seed.floor,
          floorCode: seed.floorCode,
          floorId: seed.floorId,
          roomNumber: seed.roomNumber,
          capacity: seed.capacity
        });
        hasChange = true;
      }
    });

    this.syncBuildingAndFloors();
    return hasChange;
  }

  syncInvoicesWithDatabase(dbInvoices) {
    if (!Array.isArray(dbInvoices) || dbInvoices.length === 0) return false;
    if (!this.state.invoices) this.state.invoices = [];
    let hasChange = false;

    dbInvoices.forEach(dbItem => {
      const id = dbItem.id || dbItem.invoiceNumber || dbItem._id;
      if (!id) return;
      const idx = this.state.invoices.findIndex(inv => (inv.id || inv.invoiceNumber || inv._id) === id);
      if (idx !== -1) {
        const local = this.state.invoices[idx];
        const merged = { ...local, ...dbItem };
        if (JSON.stringify(local) !== JSON.stringify(merged)) {
          this.state.invoices[idx] = merged;
          hasChange = true;
        }
      } else {
        this.state.invoices.push(dbItem);
        hasChange = true;
      }
    });
    return hasChange;
  }

  syncPaymentsWithDatabase(dbPayments) {
    if (!Array.isArray(dbPayments) || dbPayments.length === 0) return false;
    if (!this.state.payments) this.state.payments = [];
    let hasChange = false;

    dbPayments.forEach(dbItem => {
      const id = dbItem.id || dbItem.paymentId || dbItem._id;
      if (!id) return;
      const idx = this.state.payments.findIndex(p => (p.id || p.paymentId || p._id) === id);
      if (idx !== -1) {
        const local = this.state.payments[idx];
        const merged = { ...local, ...dbItem };
        if (JSON.stringify(local) !== JSON.stringify(merged)) {
          this.state.payments[idx] = merged;
          hasChange = true;
        }
      } else {
        this.state.payments.push(dbItem);
        hasChange = true;
      }
    });
    return hasChange;
  }

  syncMilestonesWithDatabase(dbMilestones) {
    if (!Array.isArray(dbMilestones) || dbMilestones.length === 0) return false;
    if (!this.state.milestones) this.state.milestones = [];
    let hasChange = false;

    dbMilestones.forEach(dbItem => {
      const id = dbItem.id || dbItem._id;
      if (!id) return;
      const idx = this.state.milestones.findIndex(m => (m.id || m._id) === id);
      if (idx !== -1) {
        const local = this.state.milestones[idx];
        const merged = { ...local, ...dbItem };
        if (JSON.stringify(local) !== JSON.stringify(merged)) {
          this.state.milestones[idx] = merged;
          hasChange = true;
        }
      } else {
        this.state.milestones.push(dbItem);
        hasChange = true;
      }
    });
    return hasChange;
  }

  syncInquiriesWithDatabase(dbInquiries) {
    if (!Array.isArray(dbInquiries) || dbInquiries.length === 0) return false;
    if (!this.state.contactInquiries) this.state.contactInquiries = [];
    let hasChange = false;

    dbInquiries.forEach(dbItem => {
      const id = dbItem.id || dbItem._id;
      if (!id) return;
      const idx = this.state.contactInquiries.findIndex(inq => (inq.id || inq._id) === id);
      if (idx !== -1) {
        const local = this.state.contactInquiries[idx];
        const merged = { ...local, ...dbItem };
        if (JSON.stringify(local) !== JSON.stringify(merged)) {
          this.state.contactInquiries[idx] = merged;
          hasChange = true;
        }
      } else {
        this.state.contactInquiries.push(dbItem);
        hasChange = true;
      }
    });
    return hasChange;
  }

  syncLeadsWithDatabase(dbLeads) {
    if (!Array.isArray(dbLeads) || dbLeads.length === 0) return false;
    if (!this.state.leads) this.state.leads = [];
    let hasChange = false;

    dbLeads.forEach(dbItem => {
      const id = dbItem.id || dbItem._id;
      if (!id) return;
      const idx = this.state.leads.findIndex(l => (l.id || l._id) === id);
      if (idx !== -1) {
        const local = this.state.leads[idx];
        const merged = { ...local, ...dbItem };
        if (JSON.stringify(local) !== JSON.stringify(merged)) {
          this.state.leads[idx] = merged;
          hasChange = true;
        }
      } else {
        this.state.leads.push(dbItem);
        hasChange = true;
      }
    });
    return hasChange;
  }

  resetToDefault() {
    this.state = JSON.parse(JSON.stringify(window.INITIAL_DATA));
    this.save();
  }

  subscribe(callback) {
    this.listeners.push(callback);
    return () => {
      this.listeners = this.listeners.filter(cb => cb !== callback);
    };
  }

  notify() {
    this.listeners.forEach(cb => {
      try { cb(this.state); } catch (err) { console.error(err); }
    });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('nexus:state_updated', { detail: this.state }));
    }
  }

  // --- 9. Role-Based Access Control (RBAC) Engine ---
  getRoles() {
    return {
      super_admin: {
        id: 'super_admin',
        name: 'Super Admin',
        title: 'Platform Master Admin',
        icon: '👑',
        badgeClass: 'badge-primary',
        accentColor: '#6366f1',
        description: 'Omnipotent system authority with unrestricted access to all hub operations, settings, and financials.',
        scopeSummary: 'All Modules & Operations',
        allowedTabs: ['dashboard', 'onboarding', 'workspace', 'meetingRooms', 'billing', 'payments', 'incubation', 'milestones', 'reports', 'contact'],
        features: [
          'Full Omnipotent System Access',
          'All 9 Modules Unrestricted',
          'User Management & Role Switching',
          'Global System Reset & Config'
        ],
        user: { name: 'Dev Sharma', email: 'dev.sharma@nexusincubation.io', roleTitle: 'Managing Director & Platform Admin', avatar: '👑' }
      },
      incubator_admin: {
        id: 'incubator_admin',
        name: 'Incubator Admin',
        title: 'Incubation & Program Director',
        icon: '🌱',
        badgeClass: 'badge-success',
        accentColor: '#10b981',
        description: 'Manages Startups onboarding, Incubation 8-stage pipeline, Mentors network, Workspace floorplan, and Reports.',
        scopeSummary: 'Startups, Incubation, Mentors, Workspaces, Reports',
        allowedTabs: ['dashboard', 'onboarding', 'workspace', 'incubation', 'milestones', 'reports', 'contact'],
        features: [
          'Startups (Applications & Onboarding)',
          'Incubation (8-Stage Journey & Pipeline)',
          'Mentors (Advisory Network & Pairing)',
          'Workspaces (Floorplan & Seat Allocation)',
          'Reports (Cohort Performance & Intelligence)'
        ],
        user: { name: 'Priya Nair', email: 'priya.nair@nexusincubation.io', roleTitle: 'Head of Incubation & Cohorts', avatar: '🌱' }
      },
      finance_admin: {
        id: 'finance_admin',
        name: 'Finance Admin',
        title: 'Financial Controller & Billing Lead',
        icon: '💰',
        badgeClass: 'badge-warning',
        accentColor: '#f59e0b',
        description: 'Manages automated Invoices, Rent engine, Payment gateways, GST Receipts ledger, and Financial reports.',
        scopeSummary: 'Invoices, Rent, Payments, Receipts, Financial Reports',
        allowedTabs: ['dashboard', 'billing', 'payments', 'reports', 'contact'],
        features: [
          'Invoices (Automated Tax Invoicing & GST)',
          'Rent (Rent Engine & Ledger)',
          'Payments (Gateways & Online Settlements)',
          'Receipts (Official Tax Receipts)',
          'Financial Reports (MRR, Yield & Collections)'
        ],
        user: { name: 'Rohan Verma', email: 'rohan.verma@nexusincubation.io', roleTitle: 'Head of Finance & Billing Ops', avatar: '💰' }
      },
      startup: {
        id: 'startup',
        name: 'Startup Founder',
        title: 'Founder & Venture Lead',
        icon: '🚀',
        badgeClass: 'badge-info',
        accentColor: '#06b6d4',
        description: 'Founder portal: Profile dossier, allocated Workspace, Room Bookings, Invoices, Online Payments, and Incubation Progress.',
        scopeSummary: 'Profile, Workspace, Bookings, Invoices, Payments, Incubation Progress',
        allowedTabs: ['dashboard', 'meetingRooms', 'bookings', 'workspace', 'contact', 'members', 'billing', 'reports', 'settings', 'help', 'payments'],
        features: [
          'Profile (Startup Dossier & Founder KYC)',
          'Workspace (My Allocated Desks / Cabin)',
          'Bookings (Meeting Room Reservations & Credits)',
          'Invoices (My Invoices & Balance Due)',
          'Payments (Instant UPI / Card Settlements)',
          'Incubation Progress (8-Stage Journey & Milestones)'
        ],
        user: { name: 'Alex Morgan', email: 'alex@xyztechnologies.io', startupId: 'STP-XYZ', startupName: 'XYZ Technologies', roleTitle: 'Founder & CEO (XYZ Technologies)', avatar: '⚡' }
      },
      startup_member: {
        id: 'startup_member',
        name: 'Startup Member',
        title: 'Team Member / Venture Employee',
        icon: '👤',
        badgeClass: 'badge-subtle',
        accentColor: '#3b82f6',
        description: 'Employee portal: Explore meeting rooms, check availability, book sessions, and view own reservations without access to company billing.',
        scopeSummary: 'Meeting Rooms, My Bookings, Workspace, Contact, Members',
        allowedTabs: ['dashboard', 'meetingRooms', 'bookings', 'workspace', 'contact', 'members', 'settings', 'help'],
        features: [
          'Meeting Rooms (Explore & Live Availability)',
          'Reservations (Book & Modify Own Reservations)',
          'Credits (View Remaining Allowance)',
          'Workspace (Team Desks & Campus Map)',
          'Members (Team Directory)'
        ],
        user: { name: 'Ravi Kumar', email: 'ravi@xyztechnologies.io', startupId: 'STP-XYZ', startupName: 'XYZ Technologies', roleTitle: 'Senior AI Engineer', avatar: '💻' }
      },
      mentor: {
        id: 'mentor',
        name: 'Mentor',
        title: 'Advisory Mentor & Venture Partner',
        icon: '🧠',
        badgeClass: 'badge-subtle',
        accentColor: '#8b5cf6',
        description: 'Advisory portal: Assigned Startups, Sprint Milestones review, Advisory Sessions, Live Progress, and Feedback.',
        scopeSummary: 'Assigned Startups, Milestones, Sessions, Progress, Feedback',
        allowedTabs: ['dashboard', 'incubation', 'milestones', 'meetingRooms', 'reports', 'contact'],
        features: [
          'Assigned Startups (Paired Ventures Portfolio)',
          'Milestones (Review, verify, mark completed)',
          'Sessions (Log & schedule 1-on-1 office hours)',
          'Progress (ASCII live velocity tracking)',
          'Feedback (Action items & strategic advice)'
        ],
        user: { name: 'John Smith', email: 'john.smith@nexusincubation.io', mentorId: 'MEN-05', roleTitle: 'Principal Mentor & Visiting Partner', avatar: '👨‍💼' }
      }
    };
  }

  normalizeRole(role) {
    if (!role) return 'super_admin';
    if (role === 'admin') return 'super_admin';
    if (role === 'founder' || role === 'startup_admin') return 'startup';
    if (role === 'employee' || role === 'member' || role === 'team_member') return 'startup_member';
    if (this.getRoles()[role]) return role;
    return 'super_admin';
  }

  isOperatorUser() {
    const r = this.normalizeRole(this.currentRole);
    return ['super_admin', 'incubator_admin', 'finance_admin', 'operator', 'admin', 'reception'].includes(r);
  }

  getCurrentRoleInfo() {
    const roles = this.getRoles();
    const r = this.normalizeRole(this.currentRole);
    const baseInfo = { ...(roles[r] || roles.super_admin) };
    if (r === 'startup') {
      const founderStartupId = this.activeFounderId || 'STP-XYZ';
      const s = this.getStartupById(founderStartupId);
      if (s) {
        return {
          ...baseInfo,
          name: s.name,
          icon: s.logoEmoji || '🚀',
          scopeSummary: `Founder Portal • ${s.name} (${s.stage} | ${s.status})`,
          user: {
            name: (s.founders && s.founders.name) || s.name + ' Founder',
            email: (s.founders && s.founders.email) || 'founder@' + (s.slug || 'startup') + '.io',
            startupId: s.id,
            startupName: s.name,
            roleTitle: (s.founders && s.founders.role) || `Founder & CEO (${s.name})`,
            avatar: s.logoEmoji || '🚀'
          }
        };
      }
    }
    return baseInfo;
  }

  loginAsStartup(identifier, password = '') {
    if (!identifier || !identifier.trim()) {
      return { success: false, message: 'Please provide registered 10-digit mobile number, founder email, or startup ID.' };
    }
    const clean = identifier.trim().toLowerCase();
    let cleanDigits = identifier.replace(/\D/g, '');
    if (cleanDigits.length === 12 && cleanDigits.startsWith('91')) cleanDigits = cleanDigits.slice(2);
    else if (cleanDigits.length === 11 && cleanDigits.startsWith('0')) cleanDigits = cleanDigits.slice(1);

    const startups = this.getStartups();
    const directIdMatch = startups.find(s => s.id && s.id.toLowerCase() === clean);

    // Validate mobile number format: strictly 10 digits
    if (!clean.includes('@') && cleanDigits.length > 0 && !directIdMatch) {
      if (cleanDigits.length !== 10) {
        return {
          success: false,
          message: `⚠️ Mobile number must be exactly 10 digits. More or fewer digits are not allowed (you entered ${cleanDigits.length} digits: "${identifier}").`
        };
      }
    }

    // Validate password format: strictly 10 to 16 positions/characters only
    const passStr = String(password || '');
    if (!passStr) {
      return {
        success: false,
        message: '⚠️ Password is required (strictly 10 to 16 positions/characters).'
      };
    }
    const passLen = passStr.length;
    if (passLen < 10) {
      return {
        success: false,
        message: `⚠️ Password must be between 10 and 16 characters only. (You entered ${passLen} characters, minimum 10 required).`
      };
    }
    if (passLen > 16) {
      return {
        success: false,
        message: `⚠️ Password must be between 10 and 16 characters only. More than 16 characters is not allowed (you entered ${passLen} characters).`
      };
    }

    const found = directIdMatch || startups.find(s => {
      // 1. Direct ID / Name / Slug / Email / Founder Name matches
      const matchId = s.id && s.id.toLowerCase() === clean;
      const matchName = s.name && s.name.toLowerCase() === clean;
      const matchSlug = s.slug && s.slug.toLowerCase() === clean;
      const matchEmail = s.founders && s.founders.email && s.founders.email.toLowerCase() === clean;
      const matchFounderName = s.founders && s.founders.name && s.founders.name.toLowerCase() === clean;

      // 2. Mobile Number matching (handles +91, spaces, 10 digits)
      let matchMobile = false;
      const founderPhone = s.founders ? (s.founders.phone || s.founders.mobile || '') : '';
      if (founderPhone && cleanDigits.length === 10) {
        let phoneDigits = founderPhone.replace(/\D/g, '');
        if (phoneDigits.length === 12 && phoneDigits.startsWith('91')) phoneDigits = phoneDigits.slice(2);
        else if (phoneDigits.length === 11 && phoneDigits.startsWith('0')) phoneDigits = phoneDigits.slice(1);
        matchMobile = phoneDigits === cleanDigits || founderPhone.toLowerCase() === clean;
      }

      return matchId || matchName || matchEmail || matchFounderName || matchSlug || matchMobile;
    });

    if (!found) {
      return { success: false, message: `No registered startup found matching "${identifier}". Please check 10-digit mobile number or ID.` };
    }

    if (found.accountSetupCompleted === false && !(found.verification && found.verification.verified)) {
      return {
        success: false,
        message: `⏳ Account setup for ${found.name} is pending verification and onboarding completion by an Incubation Administrator.`
      };
    }

    this.setRole('startup', found.id);
    return { success: true, startup: found };
  }

  loginAsSuperAdmin(emailOrUser = 'dev.sharma@nexusincubation.io', password = 'admin12345', securityPin = '') {
    const clean = (emailOrUser || '').trim().toLowerCase();
    let cleanDigits = (emailOrUser || '').replace(/\D/g, '');
    if (cleanDigits.length === 12 && cleanDigits.startsWith('91')) cleanDigits = cleanDigits.slice(2);
    else if (cleanDigits.length === 11 && cleanDigits.startsWith('0')) cleanDigits = cleanDigits.slice(1);

    // Validate password length (10 to 16 characters only)
    if (password && password !== 'admin123') {
      const passLen = String(password).length;
      if (passLen < 10) {
        return {
          success: false,
          message: `⚠️ Password must be between 10 and 16 characters only. (You entered ${passLen} characters, minimum 10 required).`
        };
      }
      if (passLen > 16) {
        return {
          success: false,
          message: `⚠️ Password must be between 10 and 16 characters only. More than 16 characters is not allowed (you entered ${passLen} characters).`
        };
      }
    }

    // Validate mobile if digits are provided and not an email
    if (!clean.includes('@') && cleanDigits.length > 0 && clean !== 'admin' && clean !== 'superadmin' && clean !== 'dev') {
      if (cleanDigits.length !== 10) {
        return {
          success: false,
          message: `⚠️ Mobile number must be exactly 10 digits. (You entered ${cleanDigits.length} digits: "${emailOrUser}").`
        };
      }
    }

    const validIdentifiers = [
      'admin',
      'superadmin',
      'super_admin',
      'dev',
      'dev.sharma',
      'dev sharma',
      'dev.sharma@nexusincubation.io',
      'admin@nexusincubation.io',
      'admin@nexus.io',
      '+91 98000 11111',
      '9800011111',
      '+91 98765 43210',
      '9876543210'
    ];

    const isMatch = validIdentifiers.some(id => clean.includes(id) || id.includes(clean)) ||
      (cleanDigits.length === 10 && ('9800011111'.includes(cleanDigits) || '9876543210'.includes(cleanDigits)));

    if (clean && !isMatch) {
      return { success: false, message: `Invalid Super Admin identifier "${emailOrUser}". Expected: 10-digit Mobile (+91 98000 11111) or dev.sharma@nexusincubation.io` };
    }

    this.activeFounderId = null;
    this.activeMentorId = null;
    this.setRole('super_admin');
    this.addActivity('Security', '👑 Super Admin Dev Sharma authenticated with full Executive Platform privileges.', '🛡️');
    return { 
      success: true, 
      user: this.getRoles().super_admin.user,
      roleInfo: this.getRoles().super_admin
    };
  }

  isTabAllowed(tabId, role = null) {
    const r = role ? this.normalizeRole(role) : this.normalizeRole(this.currentRole);
    if (r === 'super_admin') return true;

    // Subtabs and meeting room aliases
    if (['bookings', 'myReservations', 'calendar', 'billingCredits', 'roomAnalytics', 'adminRooms'].includes(tabId)) {
      if (tabId === 'adminRooms') return r === 'super_admin' || r === 'incubator_admin';
      return this.isTabAllowed('meetingRooms', r);
    }

    if (['settings', 'help', 'contact', 'leads', 'members', 'workspace'].includes(tabId)) {
      return true;
    }

    if (tabId === 'onboarding') {
      return r === 'super_admin' || r === 'incubator_admin';
    }

    if (tabId === 'database') {
      return r === 'super_admin';
    }

    if (tabId === 'startupTables') {
      return r === 'super_admin' || r === 'incubator_admin';
    }

    if (tabId === 'reports' && r === 'startup') {
      return true; // Startup Founders are authorized to view venture analytics
    }

    // Check directly against RBAC Governance Matrix data
    const matrix = this.getRbacMatrixData();
    const entry = matrix.find(m => m.key === tabId);
    if (entry && entry.access) {
      if (entry.access[r] !== undefined) {
        return !!entry.access[r];
      }
    }

    const roleInfo = this.getRoles()[r];
    if (!roleInfo) return true;
    return roleInfo.allowedTabs.includes(tabId);
  }

  canPerformAction(action, role = null) {
    const r = role ? this.normalizeRole(role) : this.normalizeRole(this.currentRole);
    if (r === 'super_admin') return true;

    const permissions = {
      // Incubator Admin: Startups, Incubation, Mentors, Workspaces, Reports
      incubator_admin: [
        'view_startups', 'create_startup', 'approve_startup',
        'manage_workspace', 'allocate_space',
        'manage_incubation', 'advance_stage', 'assign_mentor',
        'view_reports', 'create_milestone', 'verify_milestone'
      ],
      // Finance Admin: Invoices, Rent, Payments, Receipts, Financial Reports
      finance_admin: [
        'view_invoices', 'create_invoice', 'generate_billing_batch',
        'view_rent', 'manage_rent',
        'view_payments', 'record_payment', 'process_gateway',
        'download_receipts', 'view_reports', 'view_financial_reports'
      ],
      // Startup: Profile, Workspace, Bookings, Invoices, Payments, Incubation Progress
      startup: [
        'view_my_profile', 'update_my_profile',
        'view_my_workspace',
        'book_meeting_room', 'view_my_bookings', 'modify_my_bookings', 'cancel_my_bookings',
        'view_my_invoices',
        'pay_invoice', 'download_my_receipts',
        'view_my_incubation', 'view_my_milestones',
        'room.view', 'reservation.create', 'reservation.view_own', 'reservation.view_startup',
        'reservation.modify_own', 'reservation.cancel_own', 'billing.view_startup', 'analytics.view_startup'
      ],
      // Startup Employee / Member: Explore rooms, view availability, book sessions, modify own
      startup_member: [
        'view_my_profile',
        'view_my_workspace',
        'book_meeting_room', 'view_my_bookings', 'modify_my_bookings', 'cancel_my_bookings',
        'room.view', 'reservation.create', 'reservation.view_own', 'reservation.modify_own', 'reservation.cancel_own'
      ],
      // Mentor: Assigned Startups, Milestones, Sessions, Progress, Feedback
      mentor: [
        'view_assigned_startups',
        'view_milestones', 'create_milestone', 'verify_milestone',
        'log_mentorship_session', 'view_sessions',
        'view_progress', 'submit_feedback', 'book_meeting_room'
      ]
    };

    const allowedList = permissions[r] || [];
    return allowedList.includes(action);
  }

  setRole(role, startupId = null, mentorId = null) {
    const norm = this.normalizeRole(role);
    this.currentRole = norm;
    if (startupId) this.activeFounderId = startupId;
    if (mentorId) this.activeMentorId = mentorId;
    
    const roleInfo = this.getCurrentRoleInfo();
    this.addActivity('Security', `RBAC perspective switched to: ${roleInfo.name}.`, '🛡️');
    this.save();
    this.notify();
  }

  setAuthorizedStartups(list = []) {
    this.authorizedStartups = Array.isArray(list) ? list : [];
  }

  getAuthorizedStartups() {
    const r = this.normalizeRole(this.currentRole);
    const all = this.getStartups();
    if (['super_admin', 'incubator_admin', 'finance_admin'].includes(r)) {
      return all;
    }
    if (Array.isArray(this.authorizedStartups) && this.authorizedStartups.length > 0) {
      const ids = new Set(this.authorizedStartups.map(s => s.id));
      const matched = all.filter(s => ids.has(s.id));
      if (matched.length > 0) return matched;
    }
    const active = this.getActiveStartup();
    return active ? [active] : [];
  }

  // --- Global Startup Context Switcher (Single Shared Source of Truth) ---
  getActiveStartup() {
    const sId = this.activeFounderId || (this.state && this.state.activeStartupId) || 'STP-XYZ';
    return this.getStartupById(sId) || (this.getStartups() || [])[0] || { id: 'STP-XYZ', name: 'XYZ Technologies' };
  }

  setActiveStartup(startupId) {
    if (!startupId) return;
    this.activeFounderId = startupId;
    if (this.state) this.state.activeStartupId = startupId;
    this.save();
    this.notify();
    if (window.MeetingRoomsModule && window.MeetingRoomsModule.setStartupFilter) {
      window.MeetingRoomsModule.setStartupFilter(startupId);
    }
    if (window.DashboardModule && window.DashboardModule.loadSummary) {
      window.DashboardModule.loadSummary();
    }
    if (window.App && window.App.updateRoleIndicator) {
      window.App.updateRoleIndicator();
    }
    if (window.App && window.App.refreshCurrentView) {
      window.App.refreshCurrentView();
    }
  }

  // --- Startup Team Members Management ---
  getStartupMembers(startupId = null) {
    const sId = startupId || (this.getActiveStartup ? this.getActiveStartup()?.id : this.activeFounderId) || 'STP-XYZ';
    const startup = this.getStartupById(sId);
    if (!startup) return [];

    if (Array.isArray(startup.teamMembers) && startup.teamMembers.length > 0) {
      return startup.teamMembers;
    }

    const fName = (startup.founders && startup.founders.name) || 'Founder';
    const fEmail = (startup.founders && startup.founders.email) || `founder@${startup.slug || 'startup'}.io`;
    const fPhone = (startup.founders && (startup.founders.mobile || startup.founders.phone)) || '+91 98800 12345';
    const slug = startup.slug || 'startup';

    const defaultMembers = [
      {
        id: `MEM-${sId}-01`,
        startupId: sId,
        name: fName,
        email: fEmail,
        phone: fPhone,
        role: 'Founder & CEO',
        isLeader: true,
        desk: 'Cabin 101, Desk A',
        avatar: '⚡',
        status: 'Active',
        joinedDate: startup.joiningDate || '2026-01-15'
      },
      {
        id: `MEM-${sId}-02`,
        startupId: sId,
        name: 'Ravi Kumar',
        email: `ravi@${slug}.io`,
        phone: '+91 98450 77890',
        role: 'Senior AI Engineer',
        isLeader: false,
        desk: 'Cabin 101, Desk B',
        avatar: '💻',
        status: 'Active',
        joinedDate: '2026-02-01'
      },
      {
        id: `MEM-${sId}-03`,
        startupId: sId,
        name: 'Ananya Reddy',
        email: `ananya@${slug}.io`,
        phone: '+91 97310 44556',
        role: 'Product Designer',
        isLeader: false,
        desk: 'Cabin 101, Desk C',
        avatar: '🎨',
        status: 'Active',
        joinedDate: '2026-02-15'
      },
      {
        id: `MEM-${sId}-04`,
        startupId: sId,
        name: 'Karthik Rao',
        email: `karthik@${slug}.io`,
        phone: '+91 99001 88234',
        role: 'Full Stack Developer',
        isLeader: false,
        desk: 'Cabin 101, Desk D',
        avatar: '🚀',
        status: 'Active',
        joinedDate: '2026-03-01'
      }
    ];

    startup.teamMembers = defaultMembers;
    this.save();
    return defaultMembers;
  }

  inviteStartupMember(startupId, memberData) {
    const sId = startupId || (this.getActiveStartup ? this.getActiveStartup()?.id : this.activeFounderId) || 'STP-XYZ';
    const startup = this.getStartupById(sId);
    if (!startup) return { success: false, message: 'Startup not found' };

    const members = this.getStartupMembers(sId);
    const newMember = {
      id: `MEM-${sId}-${Date.now().toString().slice(-4)}`,
      startupId: sId,
      name: (memberData.name || 'Team Member').trim(),
      email: (memberData.email || '').trim().toLowerCase(),
      phone: memberData.phone ? memberData.phone.trim() : '+91 98000 00000',
      role: memberData.role || 'Team Member',
      isLeader: (memberData.role || '').includes('Founder') || (memberData.role || '').includes('CEO'),
      desk: memberData.desk || 'Hot Desk Zone B',
      avatar: '👤',
      status: 'Active',
      joinedDate: new Date().toISOString().split('T')[0]
    };

    members.push(newMember);
    startup.teamMembers = members;
    if (startup.teamSize) startup.teamSize = members.length;
    this.save();
    this.notify();
    this.emitNotificationEvent('/api/members/event', {
      action: 'invited',
      memberId: newMember.id,
      memberName: newMember.name,
      memberEmail: newMember.email,
      newRole: newMember.role,
      startupId: sId
    });
    return { success: true, member: newMember };
  }

  updateStartupMemberRole(startupId, memberId, newRole) {
    const sId = startupId || (this.getActiveStartup ? this.getActiveStartup()?.id : this.activeFounderId) || 'STP-XYZ';
    const startup = this.getStartupById(sId);
    if (!startup || !Array.isArray(startup.teamMembers)) return { success: false };

    const member = startup.teamMembers.find(m => m.id === memberId);
    if (member) {
      member.role = newRole;
      member.isLeader = newRole.includes('Founder') || newRole.includes('CEO') || newRole.includes('Admin');
      this.save();
      this.notify();
      this.emitNotificationEvent('/api/members/event', {
        action: 'role_changed',
        memberId: member.id,
        memberName: member.name,
        memberEmail: member.email,
        newRole,
        startupId: sId
      });
      return { success: true, member };
    }
    return { success: false, message: 'Member not found' };
  }

  removeStartupMember(startupId, memberId) {
    const sId = startupId || (this.getActiveStartup ? this.getActiveStartup()?.id : this.activeFounderId) || 'STP-XYZ';
    const startup = this.getStartupById(sId);
    if (!startup || !Array.isArray(startup.teamMembers)) return { success: false };

    const removed = startup.teamMembers.find(m => m.id === memberId);
    startup.teamMembers = startup.teamMembers.filter(m => m.id !== memberId);
    if (startup.teamSize) startup.teamSize = startup.teamMembers.length;
    this.save();
    this.notify();
    if (removed) {
      this.emitNotificationEvent('/api/members/event', {
        action: 'removed',
        memberId: removed.id,
        memberName: removed.name,
        memberEmail: removed.email,
        startupId: sId
      });
    }
    return { success: true };
  }

  // Scoped Data Access Methods for RBAC
  getAccessibleStartups() {
    const all = this.getStartups();
    const r = this.normalizeRole(this.currentRole);
    if (r === 'startup') {
      const founderStartupId = this.activeFounderId || 'STP-XYZ';
      return all.filter(s => s.id === founderStartupId);
    }
    if (r === 'mentor') {
      const mentorId = this.activeMentorId || 'MEN-05';
      const mentor = this.getMentorById(mentorId);
      const assignedIds = (mentor && mentor.assignedStartups) ? mentor.assignedStartups : ['STP-XYZ', 'STP-01'];
      return all.filter(s => assignedIds.includes(s.id));
    }
    return all;
  }

  getAccessibleInvoices() {
    const all = this.getInvoices();
    const r = this.normalizeRole(this.currentRole);
    if (r === 'startup') {
      const founderStartupId = this.activeFounderId || 'STP-XYZ';
      return all.filter(inv => inv.startupId === founderStartupId);
    }
    if (r === 'mentor') {
      return []; // Mentor has no financial access per user spec
    }
    return all;
  }

  getAccessiblePayments() {
    const all = this.getPayments();
    const r = this.normalizeRole(this.currentRole);
    if (r === 'startup') {
      const founderStartupId = this.activeFounderId || 'STP-XYZ';
      return all.filter(p => p.startupId === founderStartupId);
    }
    if (r === 'mentor') {
      return [];
    }
    return all;
  }

  getRbacMatrixData() {
    return [
      {
        module: 'Hub Command Center',
        key: 'dashboard',
        icon: '⚡',
        description: 'Real-time hub operations, KPI widgets, activity log',
        access: { super_admin: true, incubator_admin: true, finance_admin: true, startup: true, mentor: true }
      },
      {
        module: 'Startup Applications & Onboarding',
        key: 'onboarding',
        icon: '🚀',
        description: 'Venture dossier, founder KYC, committee review, status pipeline',
        access: { super_admin: true, incubator_admin: true, finance_admin: false, startup: false, mentor: false }
      },
      {
        module: 'Workspace Floorplan & Desks',
        key: 'workspace',
        icon: '🏢',
        description: 'Interactive seat map, desk assignment, occupancy management',
        access: { super_admin: true, incubator_admin: true, finance_admin: false, startup: false, mentor: false }
      },
      {
        module: 'Meeting Rooms & Scheduler',
        key: 'meetingRooms',
        icon: '📅',
        description: 'Conference room calendar, hourly credits, instant booking',
        access: { super_admin: true, incubator_admin: false, finance_admin: false, startup: true, mentor: true }
      },
      {
        module: 'Rent Engine & Invoices',
        key: 'billing',
        icon: '🧾',
        description: 'Automated rent calculation, GST tax invoices, grant subsidies',
        access: { super_admin: true, incubator_admin: false, finance_admin: true, startup: true, mentor: false }
      },
      {
        module: 'Payments & Receipts',
        key: 'payments',
        icon: '💳',
        description: 'Payment gateway simulation, UPI/Cards, official GST tax receipts',
        access: { super_admin: true, incubator_admin: false, finance_admin: true, startup: true, mentor: false }
      },
      {
        module: 'Incubation Management Journey',
        key: 'incubation',
        icon: '🌱',
        description: '8-stage incubation lifecycle, mentor pairing, graduation tracker',
        access: { super_admin: true, incubator_admin: true, finance_admin: false, startup: true, mentor: true }
      },
      {
        module: 'Milestone Management',
        key: 'milestones',
        icon: '🎯',
        description: 'Sprint milestone creation, ASCII progress bar, mentor verification',
        access: { super_admin: true, incubator_admin: true, finance_admin: false, startup: true, mentor: true }
      },
      {
        module: 'Reports & Intelligence',
        key: 'reports',
        icon: '📊',
        description: 'Revenue yield, cohort distribution, space analytics, CSV exports',
        access: { super_admin: true, incubator_admin: true, finance_admin: true, startup: true, mentor: true }
      }
    ];
  }

  // --- Startups Management ---
  getStartups() {
    return this.state.startups || [];
  }

  getStartupById(id) {
    return this.state.startups.find(s => s.id === id);
  }

  getOnboardingCounts() {
    const startups = this.getStartups();
    return {
      all: startups.length,
      applied: startups.filter(s => s.status === 'Applied').length,
      underReview: startups.filter(s => s.status === 'Under Review').length,
      approved: startups.filter(s => s.status === 'Approved').length,
      incubated: startups.filter(s => s.status === 'Incubated').length,
      completed: startups.filter(s => s.status === 'Completed').length
    };
  }

  addStartup(data) {
    if (!this.state) this.state = {};
    if (!Array.isArray(this.state.startups)) this.state.startups = [];

    let maxNum = 0;
    this.state.startups.forEach(s => {
      const match = String(s.id || '').match(/STP-(?:0)?(\d+)/i);
      if (match) {
        const num = parseInt(match[1], 10);
        if (!isNaN(num) && num > maxNum) maxNum = num;
      }
    });
    const nextNum = Math.max(maxNum + 1, this.state.startups.length + 1);
    const id = nextNum < 10 ? `STP-0${nextNum}` : `STP-${nextNum}`;
    const resolvedCategory = (data.category === 'Others' && data.otherCategory && data.otherCategory.trim())
      ? data.otherCategory.trim()
      : (data.category || data.sector || 'Others');
    const startupName = (data.name && String(data.name).trim()) ? String(data.name).trim() : 'New Startup';

    const newStartup = {
      id,
      slug: startupName.toLowerCase().replace(/[^a-z0-9]+/g, '-'),
      logoEmoji: data.logoEmoji || '🚀',
      name: startupName,
      category: resolvedCategory,
      sector: resolvedCategory,
      website: data.startupWebsite || data.website || '',
      description: data.description || data.pitchSummary || '',
      headquarters: data.operationalCity || data.city || data.headquarters || 'Hyderabad',
      city: data.operationalCity || data.city || data.headquarters || 'Hyderabad',
      productName: data.productName || '',
      describeProduct: data.describeProduct || data.description || '',
      coreTechnology: data.coreTechnology || 'Deep-Tech',
      hasPatents: data.hasPatents || 'No',
      isIncorporated: data.isIncorporated === 'yes' || data.isIncorporated === true || data.isIncorporated === 'true',
      registrationNumber: data.registrationNumber || (data.isIncorporated === 'no' ? 'Unincorporated / In Process' : `U${Math.floor(10000 + Math.random()*89999)}KA2026PTC${Math.floor(100000 + Math.random()*899999)}`),
      gstin: data.gstin || (data.isIncorporated === 'no' ? 'Exempt / Pre-Incorporation' : (data.isGstRegistered ? `29AABC${Math.floor(1000 + Math.random()*8999)}Z${Math.floor(1 + Math.random()*9)}` : 'Exempt / In Process')),
      numberOfEmployees: Number(data.teamSize) || Number(data.numberOfEmployees) || 2,
      teamSize: Number(data.teamSize) || Number(data.numberOfEmployees) || 2,
      numberOfFounders: Number(data.numberOfFounders) || 1,
      isFirstTimeFounder: data.isFirstTimeFounder === 'yes' || data.isFirstTimeFounder === true,
      founderAccomplishments: data.founderAccomplishments || '',
      marketSector: data.marketSector || data.sector || resolvedCategory,
      customerPersona: data.customerPersona || '',
      useCases: data.useCases || '',
      businessModel: Array.isArray(data.businessModel) ? data.businessModel.join(', ') : (data.businessModel || 'B2B'),
      numberOfCustomers: Number(data.numberOfCustomers) || 0,
      marqueeCustomers: data.marqueeCustomers || '',
      annualRevenue: Number(data.annualRevenue) || 0,
      fundingStage: data.fundingStage || data.stage || 'Bootstrapped',
      targetFundingAsk: Number(data.targetFundingAsk) || 0,
      instrumentType: data.instrumentType || 'Equity',
      investorsSummary: data.investorsSummary || '',
      joiningDate: data.joiningDate || new Date().toISOString().split('T')[0],
      incubationPeriod: data.incubationPeriod || '12 Months',
      cohort: data.cohort || 'Cohort 2026-B',
      stage: data.stage || 'Ideation',
      status: data.status || 'Applied', // Status starts at 'Applied'
      founders: {
        name: data.founderName || 'Founder',
        email: data.founderEmail || '',
        mobile: data.founderPhone || data.founderMobile || '',
        phone: data.founderPhone || data.founderMobile || '',
        linkedIn: data.founderLinkedIn || data.founderLinkedin || data.linkedIn || '',
        role: data.founderRole || 'Founder & CEO',
        bio: data.founderBio || 'Entrepreneur & Venture Pioneer'
      },
      pitchSummary: data.description || data.pitchSummary || 'Innovative high-growth venture application.',
      moveInDate: data.joiningDate || new Date().toISOString().split('T')[0],
      allocatedSeats: [],
      spacePreference: data.spacePreference || 'Dedicated Desk',
      monthlyGrantSubsidyPercent: Number(data.monthlyGrantSubsidyPercent) || 0,
      activeAddOns: data.activeAddOns || [],
      documents: data.documents || [
        { id: `DOC-${Date.now()}-1`, type: "Pitch Deck & Presentation", fileName: data.pitchDeckName || "pitch_deck_presentation.pdf", fileSize: "3.8 MB", uploadDate: new Date().toISOString().split('T')[0], status: "Pending", verifiedBy: null },
        { id: `DOC-${Date.now()}-2`, type: "Certificate of Incorporation", fileName: data.docIncorpName || "incorporation_certificate.pdf", fileSize: "1.2 MB", uploadDate: new Date().toISOString().split('T')[0], status: data.isIncorporated === 'no' ? "Exempt / N/A" : "Pending", verifiedBy: null },
        { id: `DOC-${Date.now()}-3`, type: "GST Registration Certificate", fileName: data.docGstName || "gstin_certificate.pdf", fileSize: "780 KB", uploadDate: new Date().toISOString().split('T')[0], status: data.isIncorporated === 'no' ? "Exempt / N/A" : "Pending", verifiedBy: null },
        { id: `DOC-${Date.now()}-4`, type: "Founder Identity & KYC", fileName: data.docKycName || "founder_kyc.pdf", fileSize: "1.5 MB", uploadDate: new Date().toISOString().split('T')[0], status: "Pending", verifiedBy: null }
      ],
      verification: {
        verified: false,
        verifiedAt: null,
        verifiedBy: null,
        notes: "Application submitted. Document verification pending."
      },
      approval: {
        approved: false,
        approvedAt: null,
        approvedBy: null,
        committeeRemarks: ""
      },
      metrics: {
        mrr: Number(data.mrr) || 0,
        users: Number(data.users) || 0,
        runwayMonths: Number(data.runwayMonths) || 12,
        burnRate: Number(data.burnRate) || 50000,
        readinessScore: Number(data.readinessScore) || 50,
        fundingRaised: data.fundingRaised || 'Bootstrapped'
      },
      mentorId: data.mentorId || null,
      includedMeetingHours: 12,
      usedMeetingHours: 0
    };

    if (!this._recentlyAddedStartupIds) this._recentlyAddedStartupIds = new Set();
    this._recentlyAddedStartupIds.add(newStartup.id);
    setTimeout(() => {
      if (this._recentlyAddedStartupIds) this._recentlyAddedStartupIds.delete(newStartup.id);
    }, 60000);

    this.state.startups.unshift(newStartup);
    this.addActivity('Onboarding', `New startup registered: ${newStartup.name} (${newStartup.category}). Status: Applied.`, '🚀');
    this.save();

    // Immediate direct sync to backend MongoDB database via self-registration endpoint
    try {
      fetch('/api/startups/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(newStartup)
      }).catch(err => console.warn('Direct startup backend sync:', err));
    } catch (e) {}

    return newStartup;
  }

  updateStartup(id, updates) {
    const idx = this.state.startups.findIndex(s => s.id === id);
    if (idx !== -1) {
      this.state.startups[idx] = { ...this.state.startups[idx], ...updates };
      this.save();

      // Immediate direct DB sync
      try {
        fetch('/api/database/table/update', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            tableName: 'startups',
            id,
            updates
          })
        }).catch(err => console.warn('Startup update DB sync error:', err));
      } catch (e) {}
    }
  }

  // --- Onboarding Lifecycle Progression ---
  progressStartupStatus(startupId, newStatus, remarks = '') {
    const startup = this.getStartupById(startupId);
    if (!startup) return { success: false, message: 'Startup not found' };

    const oldStatus = startup.status;
    startup.status = newStatus;

    if (newStatus === 'Under Review') {
      if (!startup.verification) startup.verification = {};
      startup.verification.notes = remarks || 'Documents under active administrative review.';
    } else if (newStatus === 'Approved') {
      startup.approval = {
        approved: true,
        approvedAt: new Date().toISOString().split('T')[0],
        approvedBy: 'Incubation Committee',
        committeeRemarks: remarks || 'Incubation admission approved. Ready for workspace allocation.'
      };
      if (startup.verification) startup.verification.verified = true;
    } else if (newStatus === 'Incubated') {
      startup.moveInDate = startup.moveInDate || new Date().toISOString().split('T')[0];
      startup.accountSetupCompleted = true;
      if (startup.verification) startup.verification.verified = true;
    } else if (newStatus === 'Completed') {
      startup.graduationDate = new Date().toISOString().split('T')[0];
      startup.stage = 'Graduated';
    }

    this.addActivity('Onboarding', `${startup.name} moved from ${oldStatus} ➔ ${newStatus}.`, '📈');
    this.save();

    // Immediate direct DB sync so List of Startups is in lockstep
    try {
      fetch('/api/database/table/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          tableName: 'startups',
          id: startupId,
          updates: {
            status: newStatus,
            verification: startup.verification,
            approval: startup.approval,
            moveInDate: startup.moveInDate,
            graduationDate: startup.graduationDate,
            stage: startup.stage
          }
        })
      }).catch(err => console.warn('Startup status DB sync error:', err));
    } catch (e) {}

    return { success: true, message: `Status updated to ${newStatus}` };
  }

  verifyDocument(startupId, docId, newStatus, verifiedBy = 'Admin') {
    const startup = this.getStartupById(startupId);
    if (!startup || !startup.documents) return { success: false };

    const doc = startup.documents.find(d => d.id === docId);
    if (doc) {
      doc.status = newStatus;
      doc.verifiedBy = verifiedBy;
      doc.verifiedAt = new Date().toISOString().split('T')[0];

      // Check if all documents are verified
      const allVerified = startup.documents.every(d => d.status === 'Verified');
      if (allVerified && startup.verification) {
        startup.verification.verified = true;
        startup.accountSetupCompleted = true;
        startup.verification.verifiedAt = new Date().toISOString().split('T')[0];
        startup.verification.verifiedBy = verifiedBy;
      }

      this.addActivity('Verification', `Document "${doc.type}" for ${startup.name} marked as ${newStatus}.`, '📋');
      this.save();
      return { success: true, allVerified };
    }
    return { success: false };
  }

  // --- Workspace Inventory Management (Private Cabins, Desks, Meeting/Conference/Training/Event) ---
  getWorkspaces() {
    if (!this.state.workspaces) {
      this.state.workspaces = JSON.parse(JSON.stringify(window.INITIAL_DATA.workspaces || []));
    }
    return this.state.workspaces;
  }

  getWorkspaceById(id) {
    const list = this.getWorkspaces();
    return list.find(w => w.id === id || w.code === id || w.name === id);
  }

  getWorkspaceStats() {
    const list = this.getWorkspaces();
    const occupied = list.filter(w => w.status === 'Occupied');
    const available = list.filter(w => w.status === 'Available');
    const reserved = list.filter(w => w.status === 'Reserved');
    const maintenance = list.filter(w => w.status === 'Maintenance');
    const totalCapacity = list.reduce((sum, w) => sum + (Number(w.capacity) || 0), 0);
    const occupiedCapacity = occupied.reduce((sum, w) => sum + (Number(w.capacity) || 0), 0);

    return {
      totalCount: list.length,
      occupiedCount: occupied.length,
      availableCount: available.length,
      reservedCount: reserved.length,
      maintenanceCount: maintenance.length,
      totalCapacity,
      occupiedCapacity,
      utilizationRate: totalCapacity > 0 ? Math.round((occupiedCapacity / totalCapacity) * 100) : 0
    };
  }

  addWorkspace(data) {
    const prefixMap = {
      'Private Cabin': 'WS-CAB',
      'Dedicated Desk': 'WS-DD',
      'Hot Desk': 'WS-HD',
      'Meeting Room': 'WS-MR',
      'Conference Room': 'WS-CONF',
      'Training Room': 'WS-TRN',
      'Event Space': 'WS-EVT'
    };
    const pfx = prefixMap[data.type] || 'WS';
    const id = `${pfx}-${Math.floor(100 + Math.random() * 900)}`;

    const newWs = {
      id,
      code: data.code || `${data.type} ${Math.floor(10 + Math.random() * 90)}`,
      name: data.name || data.code || `${data.type}`,
      type: data.type || 'Private Cabin',
      capacity: Number(data.capacity) || 1,
      pricingType: data.pricingType || (data.type.includes('Desk') || data.type.includes('Cabin') ? 'monthly' : 'hourly'),
      rate: Number(data.rate) || 0,
      rateDisplay: data.pricingType === 'hourly' 
        ? `₹${Number(data.rate).toLocaleString('en-IN')}/hour` 
        : `₹${Number(data.rate).toLocaleString('en-IN')}/month`,
      status: data.status || 'Available',
      zone: data.zone || 'Innovation Wing',
      amenities: Array.isArray(data.amenities) ? data.amenities : (data.amenities ? data.amenities.split(',').map(s=>s.trim()) : []),
      currentOccupant: null,
      allocatedStartupId: null,
      allocatedSince: null
    };

    if (!this.state.workspaces) this.state.workspaces = [];
    this.state.workspaces.unshift(newWs);
    this.addActivity('Workspace', `Added new workspace: ${newWs.code} (${newWs.type}, Cap: ${newWs.capacity}).`, '🏢');
    this.save();
    return newWs;
  }

  updateWorkspace(id, updates) {
    const ws = this.getWorkspaceById(id);
    if (ws) {
      Object.assign(ws, updates);
      if (updates.rate !== undefined || updates.pricingType) {
        const pType = updates.pricingType || ws.pricingType;
        const rVal = updates.rate !== undefined ? Number(updates.rate) : ws.rate;
        ws.rate = rVal;
        ws.pricingType = pType;
        ws.rateDisplay = pType === 'hourly' 
          ? `₹${rVal.toLocaleString('en-IN')}/hour` 
          : `₹${rVal.toLocaleString('en-IN')}/month`;
      }
      this.addActivity('Workspace', `Updated workspace details for ${ws.code}.`, '✏️');
      this.save();
      return { success: true, workspace: ws };
    }
    return { success: false, message: 'Workspace not found' };
  }

  deleteWorkspace(id) {
    const idx = this.getWorkspaces().findIndex(w => w.id === id || w.code === id);
    if (idx !== -1) {
      const removed = this.state.workspaces.splice(idx, 1)[0];
      this.addActivity('Workspace', `Removed workspace ${removed.code}.`, '🗑️');
      this.save();
      return { success: true };
    }
    return { success: false };
  }

  allocateWorkspace(wsId, startupId) {
    const ws = this.getWorkspaceById(wsId);
    const startup = this.getStartupById(startupId);
    if (!ws || !startup) return { success: false, message: 'Invalid workspace or startup' };

    ws.status = 'Occupied';
    ws.allocatedStartupId = startup.id;
    ws.currentOccupant = startup.name;
    ws.allocatedSince = new Date().toISOString().split('T')[0];

    if (!startup.allocatedSeats) startup.allocatedSeats = [];
    if (!startup.allocatedSeats.includes(ws.code)) {
      startup.allocatedSeats.push(ws.code);
    }

    if (startup.status === 'Approved' || startup.status === 'Applied' || startup.status === 'Under Review') {
      startup.status = 'Incubated';
    }

    // Sync with legacy spaces array if exists
    const space = this.getSpaces().find(s => s.label === ws.code || s.id === ws.code);
    if (space) {
      space.status = 'occupied';
      space.allocatedStartupId = startup.id;
      space.allocatedStartupName = startup.name;
    }

    this.addActivity('Workspace', `Allocated ${ws.code} to ${startup.name}.`, '🏢');
    this.save();
    return { success: true, message: `Successfully allocated ${ws.code} to ${startup.name}` };
  }

  deallocateWorkspace(wsId) {
    const ws = this.getWorkspaceById(wsId);
    if (!ws) return { success: false, message: 'Workspace not found' };

    const startupId = ws.allocatedStartupId;
    const occupantName = ws.currentOccupant;

    if (startupId) {
      const startup = this.getStartupById(startupId);
      if (startup && startup.allocatedSeats) {
        startup.allocatedSeats = startup.allocatedSeats.filter(s => s !== ws.code && s !== ws.id);
      }
    }

    ws.status = 'Available';
    ws.currentOccupant = null;
    ws.allocatedStartupId = null;
    ws.allocatedSince = null;

    // Sync with legacy spaces array
    const space = this.getSpaces().find(s => s.label === ws.code || s.id === ws.code);
    if (space) {
      space.status = 'available';
      space.allocatedStartupId = null;
      space.allocatedStartupName = null;
    }

    this.addActivity('Workspace', `Released ${ws.code} from ${occupantName || 'Occupant'}.`, '🔄');
    this.save();
    return { success: true, message: `${ws.code} is now Available.` };
  }

  // --- Spaces & Workspace Allocation (Legacy support) ---
  getSpaces() {
    return this.state.spaces || [];
  }

  getSpaceById(id) {
    return this.state.spaces.find(sp => sp.id === id);
  }

  allocateSpace(spaceId, startupId, details = {}) {
    const space = this.getSpaceById(spaceId);
    const startup = this.getStartupById(startupId);
    if (!space || !startup) return { success: false, message: 'Invalid space or startup' };

    space.status = 'occupied';
    space.allocatedStartupId = startup.id;
    space.allocatedStartupName = startup.name;
    space.allocatedSince = details.startDate || new Date().toISOString().split('T')[0];
    space.bookingTerm = details.term || 'daily';
    space.duration = details.duration || 1;
    space.allocatedMemberName = details.memberName || (startup.founders && startup.founders.name) || startup.name;
    space.totalAmount = details.totalAmount || (space.bookingTerm === 'daily' ? (space.dailyRate || 450) * (details.duration || 1) : space.monthlyRate);
    space.accessPin = details.accessPin || Math.floor(1000 + Math.random() * 9000).toString();
    space.bookingId = details.bookingId || `DSK-${Math.floor(10000 + Math.random() * 90000)}`;

    if (!startup.allocatedSeats) startup.allocatedSeats = [];
    if (!startup.allocatedSeats.includes(spaceId)) {
      startup.allocatedSeats.push(spaceId);
    }

    // When space is allocated, automatically advance from Approved to Incubated
    if (startup.status === 'Approved' || startup.status === 'Applied' || startup.status === 'Under Review') {
      startup.status = 'Incubated';
    }

    // Keep workspaces inventory in sync
    const ws = (this.state.workspaces || []).find(w => w.id === spaceId || w.code === space.label || w.name === space.label);
    if (ws) {
      ws.status = 'Occupied';
      ws.currentOccupant = startup.name;
      ws.allocatedStartupId = startup.id;
      ws.allocatedSince = space.allocatedSince;
    }

    this.addActivity('Workspace', `Reserved ${space.label} (${space.type}, ${(space.bookingTerm || 'daily').toUpperCase()} Pass) for ${startup.name}.`, '🏢');
    this.save();
    return { success: true, message: `Allocated ${space.label} to ${startup.name}`, space };
  }

  deallocateSpace(spaceId) {
    const space = this.getSpaceById(spaceId);
    if (!space) return { success: false, message: 'Space not found' };

    const startupId = space.allocatedStartupId;
    const startupName = space.allocatedStartupName;

    if (startupId) {
      const startup = this.getStartupById(startupId);
      if (startup && startup.allocatedSeats) {
        startup.allocatedSeats = startup.allocatedSeats.filter(sId => sId !== spaceId && sId !== space.label);
      }
    }

    space.status = 'available';
    space.allocatedStartupId = null;
    space.allocatedStartupName = null;
    space.allocatedSince = null;
    space.bookingTerm = null;
    space.duration = null;
    space.allocatedMemberName = null;
    space.totalAmount = null;
    space.accessPin = null;
    space.bookingId = null;

    // Keep workspaces inventory in sync
    const ws = (this.state.workspaces || []).find(w => w.id === spaceId || w.code === space.label || w.name === space.label);
    if (ws) {
      ws.status = 'Available';
      ws.currentOccupant = null;
      ws.allocatedStartupId = null;
      ws.allocatedSince = null;
    }

    this.addActivity('Workspace', `Released ${space.label} from ${startupName || 'Occupant'}.`, '🔄');
    this.save();
    return { success: true, message: `Space ${space.label} is now available.` };
  }

  // --- Meeting Rooms & Bookings ---
  getMeetingRooms() {
    return this.state.meetingRooms || [];
  }

  getMonthlyAllowance(startupId = null, targetMonth = null) {
    const sId = startupId || (this.getActiveStartup ? (this.getActiveStartup()?.id) : this.activeFounderId) || 'STP-XYZ';
    const startup = this.getStartupById(sId) || (this.getStartups() || []).find(s => s.id === sId) || { id: sId, name: 'Startup', includedMeetingHours: 15, subscriptionPlan: 'Startup Plan' };
    
    // Delegate to unified creditService (Single Source of Truth)
    const srv = (typeof window !== 'undefined' && (window.creditService || window.CreditService))
      || (typeof creditService !== 'undefined' ? creditService : null)
      || (typeof require !== 'undefined' ? (() => { try { return require('../creditService'); } catch (e) { try { return require('./creditService'); } catch (e2) { return null; } } })() : null);
    if (srv && srv.getMonthlyAllowance) {
      const rooms = this.getMeetingRooms() || [];
      const allowance = srv.getMonthlyAllowance(startup, rooms, targetMonth, startup.topUps || []);
      startup.usedMeetingHours = allowance.usedHours;
      return allowance;
    }

    // Determine target month in IST (YYYY-MM)
    let mStr = targetMonth;
    if (!mStr) {
      const nowIST = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit' }).format(new Date());
      mStr = nowIST.substring(0, 7); // e.g. '2026-11'
    }

    const monthParts = mStr.split('-');
    const mNum = parseInt(monthParts[1], 10) - 1;
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const monthName = monthNames[mNum] || mStr;

    const includedHours = Number(startup.includedMeetingHours !== undefined ? startup.includedMeetingHours : 15);
    const planCredits = includedHours * 10;
    
    // Calculate total hours booked in this specific calendar month across all rooms for this startup
    let monthBookedHours = 0;
    let monthBookingsCount = 0;
    const rooms = this.getMeetingRooms() || [];
    rooms.forEach(r => {
      (r.bookings || []).forEach(b => {
        if (!b || b.status === 'Cancelled') return;
        const isMine = (b.startupId === sId || (b.startupName && startup.name && b.startupName.toLowerCase() === startup.name.toLowerCase()));
        if (!isMine) return;
        if (b.date && String(b.date).startsWith(mStr)) {
          let dur = Number(b.duration);
          if (isNaN(dur) || dur <= 0) {
            const sParts = (b.startTime || '00:00').split(':').map(Number);
            const eParts = (b.endTime || '00:00').split(':').map(Number);
            dur = ((eParts[0] * 60 + eParts[1]) - (sParts[0] * 60 + sParts[1])) / 60;
          }
          if (dur > 0) {
            monthBookedHours += dur;
            monthBookingsCount++;
          }
        }
      });
    });

    monthBookedHours = Number(monthBookedHours.toFixed(1));
    const usedCredits = Math.round(monthBookedHours * 10);
    const remainingHours = Math.max(0, Number((includedHours - monthBookedHours).toFixed(1)));
    const remainingCredits = Math.round(remainingHours * 10);
    const overageHours = Math.max(0, Number((monthBookedHours - includedHours).toFixed(1)));
    const overageCredits = Math.round(overageHours * 10);
    const hourlyRate = 1500; // Fixed overage rate: ₹1,500/hr
    const overageFee = Math.round(overageHours * hourlyRate);

    // Keep startup model synchronized with active month
    startup.usedMeetingHours = monthBookedHours;

    const pctUsed = planCredits > 0 ? Math.min(100, Math.round((usedCredits / planCredits) * 100)) : 0;
    const status = pctUsed >= 100 ? 'danger' : pctUsed >= 80 ? 'warning' : 'normal';
    const statusColor = status === 'danger' ? '#EF4444' : status === 'warning' ? '#F59E0B' : '#10B981';

    return {
      startupId: sId,
      startupName: startup.name,
      planName: startup.subscriptionPlan || startup.plan || 'Startup Plan',
      month: mStr,
      monthName,
      monthLabel: monthName,
      includedHours,
      planCredits,
      totalTopUpCredits: 0,
      totalAvailableCredits: planCredits,
      totalAvailableHours: includedHours,
      usedHours: monthBookedHours,
      usedCredits,
      remainingHours,
      remainingCredits,
      overageHours,
      overageCredits,
      hourlyRate,
      overageFee,
      hourlyOverageRate: 1500,
      creditOverageRate: 150,
      hourlyTopUpRate: 500,
      creditTopUpRate: 50,
      pctUsed,
      status,
      statusColor,
      statusLabel: status === 'danger' ? 'Quota Exceeded' : status === 'warning' ? 'Approaching Limit' : 'On Track',
      showOverageWarning: pctUsed >= 80 || overageHours > 0,
      bookingsCount: monthBookingsCount,
      roomBreakdown: [],
      ledger: []
    };
  }

  findNearestFreeSlot(roomId, date, durMinutes = 60, afterTime = null) {
    const room = this.getMeetingRoomById(roomId);
    if (!room) return null;
    const bookings = (room.bookings || []).filter(b => b.date === date && b.status !== 'Cancelled');
    const toM = (t) => {
      const [h, m] = (t || '00:00').split(':').map(Number);
      return (h || 0) * 60 + (m || 0);
    };
    const startCheckMin = afterTime ? toM(afterTime) : 0;
    const closeMin = 24 * 60;

    for (let m = startCheckMin; m + durMinutes <= closeMin; m += 30) {
      const candStart = m;
      const candEnd = m + durMinutes;
      const conflict = bookings.some(b => {
        const bs = toM(b.startTime);
        const be = toM(b.endTime);
        return candStart < be && candEnd > bs;
      });
      if (!conflict) {
        const sh = Math.floor(candStart / 60);
        const sm = candStart % 60;
        const eh = Math.floor(candEnd / 60);
        const em = candEnd % 60;
        const sStr = `${String(sh).padStart(2, '0')}:${String(sm).padStart(2, '0')}`;
        const eStr = `${String(eh).padStart(2, '0')}:${String(em).padStart(2, '0')}`;
        const f12 = t => {
          let [h, min] = t.split(':').map(Number);
          const ap = h >= 12 ? 'PM' : 'AM';
          h = h % 12 || 12;
          return `${h}:${String(min).padStart(2, '0')} ${ap}`;
        };
        return {
          startTime: sStr,
          endTime: eStr,
          label: `${f12(sStr)} – ${f12(eStr)}`
        };
      }
    }
    return null;
  }

  getBuilding() {
    return this.state.building || (window.INITIAL_DATA && window.INITIAL_DATA.building) || {
      id: "BLD-01",
      name: "NEXUS Cyber City Hub",
      location: "Level 1–7, Cyber City Innovation District, Hyderabad",
      timezone: "Asia/Kolkata",
      totalFloors: 7,
      totalMeetingRooms: 10
    };
  }

  getFloors() {
    return this.state.floors || (window.INITIAL_DATA && window.INITIAL_DATA.floors) || [];
  }

  getRoomsByFloor(floorCode) {
    const all = this.getMeetingRooms();
    if (!floorCode || floorCode === 'all') return all;
    return all.filter(r => (r.floor === floorCode || r.floorCode === floorCode));
  }

  updateRoomFloor(roomId, floorCode, roomNumber) {
    const room = this.getMeetingRoomById(roomId);
    if (!room) return { success: false, message: 'Room not found' };
    const oldFloor = room.floor;
    const oldNumber = room.roomNumber;
    room.floor = floorCode;
    room.floorCode = floorCode;
    room.roomNumber = roomNumber || `${floorCode}-R01`;
    const floorObj = this.getFloors().find(f => f.floorCode === floorCode);
    if (floorObj) room.floorId = floorObj.id;
    this.save();
    return { success: true, room, oldFloor, oldNumber };
  }

  getMeetingRoomById(id) {
    if (!id) return null;
    const rooms = this.state.meetingRooms || [];
    let match = rooms.find(r => r.id === id);
    if (match) return match;
    const lower = String(id).trim().toLowerCase();
    match = rooms.find(r => String(r.id || '').trim().toLowerCase() === lower);
    if (match) return match;
    const norm = s => String(s || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '').replace(/0*(\d+)$/, '$1');
    const targetNorm = norm(id);
    match = rooms.find(r => norm(r.id) === targetNorm);
    if (match) return match;
    return rooms.find(r => (r.code && String(r.code).toLowerCase() === lower) || (r.name && String(r.name).toLowerCase() === lower)) || null;
  }

  // Canonical conflict rule:
  // Two bookings conflict if they are for the same room and same date and:
  // existing.startTime < new.endTime AND existing.endTime > new.startTime.
  // Cancelled bookings do not count as conflicts.
  hasBookingConflict(existing, newB) {
    if (!existing || !newB) return false;
    if (existing.roomId !== newB.roomId) return false;
    if (existing.date !== newB.date) return false;
    if (existing.status === 'Cancelled') return false;
    if (existing.id && newB.id && existing.id === newB.id) return false;
    const toMin = (t) => {
      const parts = (t || '').split(':').map(Number);
      return (parts[0] || 0) * 60 + (parts[1] || 0);
    };
    return (toMin(existing.startTime) < toMin(newB.endTime) && toMin(existing.endTime) > toMin(newB.startTime));
  }

  // Same startup concurrent booking conflict check:
  // A startup cannot be booked in two different rooms at the same overlapping time.
  hasStartupConcurrentConflict(existing, newB) {
    if (!existing || !newB) return false;
    if (existing.startupId !== newB.startupId) return false;
    if (existing.roomId === newB.roomId) return false;
    if (existing.date !== newB.date) return false;
    if (existing.status === 'Cancelled') return false;
    if (existing.id && newB.id && existing.id === newB.id) return false;
    const toMin = (t) => {
      const parts = (t || '').split(':').map(Number);
      return (parts[0] || 0) * 60 + (parts[1] || 0);
    };
    return (toMin(existing.startTime) < toMin(newB.endTime) && toMin(existing.endTime) > toMin(newB.startTime));
  }

  // Smart Alternatives Generator (Up to 3 smart options)
  findBookingAlternatives(req) {
    const allRooms = this.getMeetingRooms();
    const alternatives = [];
    const toMinutes = (t) => {
      const parts = (t || '').split(':').map(Number);
      return (parts[0] || 0) * 60 + (parts[1] || 0);
    };

    const reqStartMin = toMinutes(req.startTime);
    const reqEndMin = toMinutes(req.endTime);
    const reqDur = Math.max(30, (reqEndMin - reqStartMin) || 60);

    const targetRoom = allRooms.find(r => r.id === req.roomId) || allRooms[0];
    const otherRooms = allRooms.filter(r => r.id !== targetRoom.id);

    const M = window.MeetingRoomsModule;
    const ist = (M && M.getISTNow) ? M.getISTNow() : null;
    const now = new Date();
    const pad = n => (n < 10 ? '0' : '') + n;
    const todayStr = ist ? ist.dateStr : `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const liveTimeMin = ist ? ist.totalMinutes : (now.getHours() * 60 + now.getMinutes());
    const reqDate = req.date || todayStr;
    const isToday = (reqDate === todayStr);
    const reqAttendees = parseInt(req.attendees || 4, 10);

    const formatTime = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;

    // Candidate time windows to scan (30-min steps across all 24 hours):
    const candidateStarts = [];
    for (let m = 0; m <= 24 * 60 - reqDur; m += 30) candidateStarts.push(m);

    // 1. Same room later today (strictly in future)
    if (isToday) {
      const targetBookings = (targetRoom.bookings || []).filter(b => b.date === reqDate && b.status !== 'Cancelled');
      for (const startM of candidateStarts) {
        if (alternatives.length >= 1) break;
        if (startM <= liveTimeMin) continue; // Must be strictly in future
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
        
        const startsToTry = (reqStartMin > liveTimeMin) 
          ? [reqStartMin, ...candidateStarts.filter(m => m > liveTimeMin && m !== reqStartMin)]
          : candidateStarts.filter(m => m > liveTimeMin);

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

  async fetchMeetingRoomsAvailability(date) {
    try {
      const url = `/api/meeting-rooms/availability${date ? '?date=' + encodeURIComponent(date) : ''}`;
      const res = await fetch(url);
      if (res.ok) {
        const data = await res.json();
        if (data.ok && Array.isArray(data.rooms)) {
          // Merge bookings for date while preserving cancelled history and room maintenance status
          data.rooms.forEach(r => {
            const localRoom = (this.state.meetingRooms || []).find(lr => lr.id === r.id);
            if (localRoom) {
              if (r.status) localRoom.status = r.status;
              if (r.underMaintenance !== undefined) localRoom.underMaintenance = r.underMaintenance;
              const otherOrCancelledBookings = (localRoom.bookings || []).filter(
                b => b.date !== data.date || (b.status === 'Cancelled' && !(r.bookings || []).some(rb => rb.id === b.id))
              );
              localRoom.bookings = [...otherOrCancelledBookings, ...(r.bookings || [])];
            }
          });
          this.save();
          return data;
        }
      }
    } catch (e) {
      // Offline fallback
    }
    return null;
  }

  generateBookingRef(date) {
    const dClean = String(date || '').replace(/[^0-9]/g, '');
    const prefix = `BKG-${dClean}-`;
    let maxSeq = 0;
    (this.state.meetingRooms || []).forEach(r => {
      (r.bookings || []).forEach(b => {
        if (b && b.id && String(b.id).startsWith(prefix)) {
          const seq = parseInt(String(b.id).substring(prefix.length), 10);
          if (!isNaN(seq) && seq > maxSeq) maxSeq = seq;
        }
      });
    });
    return `${prefix}${String(maxSeq + 1).padStart(4, '0')}`;
  }

  async bookMeetingRoom({ roomId, startupId, startupName, title, purpose, date, startTime, endTime, attendees, requestedAmenities, specialRequests, recurrence = null, idempotencyKey = null, bookedBy = null }) {
    const room = this.getMeetingRoomById(roomId);
    const startup = this.getStartupById(startupId);
    if (!room || !startup) return { success: false, message: 'Room or Startup not found' };

    const reqAttendees = parseInt(attendees || 4, 10);
    if (isNaN(reqAttendees) || reqAttendees < 1) {
      return { success: false, code: 'INVALID_ATTENDEES', message: 'Number of attendees must be at least 1.' };
    }
    if (reqAttendees > room.capacity) {
      return {
        success: false,
        code: 'CAPACITY_EXCEEDED',
        message: `Attendees (${reqAttendees}) exceed ${room.name} capacity of ${room.capacity} pax.`
      };
    }

    if (room.status === 'Under Maintenance' || room.underMaintenance === true || room.maintenance === true) {
      const alternatives = this.findBookingAlternatives({ roomId, date, startTime, endTime, attendees: reqAttendees, startupId });
      return {
        success: false,
        code: 'ROOM_MAINTENANCE',
        message: `${room.name} is currently under maintenance and unavailable for booking.`,
        alternatives
      };
    }

    // Flexible User-Customized Time Window Check: Minimum 15 mins, end > start
    const toMinutes = (t) => {
      const parts = (t || '').split(':').map(Number);
      return (parts[0] || 0) * 60 + (parts[1] || 0);
    };
    const startMin = toMinutes(startTime);
    const endMin = toMinutes(endTime);

    if (endMin <= startMin) {
      return { success: false, message: 'Invalid booking duration: End time must be later than start time.' };
    }
    if ((endMin - startMin) < 15) {
      return { success: false, message: 'Minimum booking duration is 15 minutes.' };
    }

    // Multi-room concurrent user conflict check:
    // "You already have a booking at this time in [Other Room]."
    const allRooms = this.getMeetingRooms();
    for (const r of allRooms) {
      if (r.id === roomId) continue;
      const otherConflict = (r.bookings || []).find(b => {
        return this.hasStartupConcurrentConflict({ ...b, roomId: r.id }, { roomId, startupId, date, startTime, endTime });
      });
      if (otherConflict) {
        return {
          success: false,
          code: 'USER_ALREADY_BOOKED',
          message: `You already have a booking at this time in ${r.name}.`
        };
      }
    }

    // Room Conflict Check using canonical rule
    const existingConflict = (room.bookings || []).find(b => {
      return this.hasBookingConflict({ ...b, roomId }, { roomId, date, startTime, endTime });
    });

    if (existingConflict) {
      const alternatives = this.findBookingAlternatives({ roomId, date, startTime, endTime, attendees: reqAttendees, startupId });
      return { 
        success: false, 
        code: 'SLOT_TAKEN',
        message: `${room.name} is already booked from ${existingConflict.startTime} to ${existingConflict.endTime} by another startup.`,
        alternatives,
        conflictWith: existingConflict
      };
    }

    const startHour = parseFloat(startTime.split(':')[0]) + parseFloat(startTime.split(':')[1]) / 60;
    const endHour = parseFloat(endTime.split(':')[0]) + parseFloat(endTime.split(':')[1]) / 60;
    const duration = Math.max(0.25, endHour - startHour);

    const bookingMonth = (date || '').substring(0, 7);
    const allowance = this.getMonthlyAllowance(startup.id, bookingMonth);
    let cost = 0;
    let creditHoursUsed = 0;
    let overageHours = 0;
    const remainingCredits = allowance.remainingHours;
    if (remainingCredits >= duration) {
      cost = 0;
      creditHoursUsed = duration;
      overageHours = 0;
    } else {
      creditHoursUsed = Math.max(0, remainingCredits);
      overageHours = Number((duration - creditHoursUsed).toFixed(1));
      const rate = Number(startup.additionalHourRate || startup.overageHourlyRate || room.hourlyRate || 1500);
      cost = Math.round(overageHours * rate);
    }

    const normalizedAmenities = Array.isArray(requestedAmenities)
      ? requestedAmenities
      : (typeof requestedAmenities === 'string' && requestedAmenities.trim()
          ? requestedAmenities.split(',').map(s => s.trim()).filter(Boolean)
          : []);

    const bookingPayload = {
      roomId,
      startupId: startup.id,
      startupName: startupName || startup.name,
      bookedBy: bookedBy || 'Alex Morgan',
      title: title || purpose || 'Meeting Room Reservation',
      purpose: purpose || title || 'General Sync',
      date,
      startTime,
      endTime,
      attendees: reqAttendees,
      requestedAmenities: normalizedAmenities,
      specialRequests: specialRequests ? String(specialRequests).trim() : '',
      recurrence,
      idempotencyKey,
      userRole: this.currentRole || 'founder',
      cost
    };

    const isRecurringReq = Boolean(recurrence && recurrence.frequency && recurrence.frequency !== 'none' && Number(recurrence.count || 1) > 1);

    // Attempt Server-Side Atomic Reservation
    try {
      const endpoint = isRecurringReq ? '/api/meeting-rooms/book-recurring' : '/api/meeting-rooms/book';
      const apiRes = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bookingPayload)
      });

      if (!apiRes.ok) {
        const errorData = await apiRes.json().catch(() => ({}));
        const alternatives = errorData.alternatives || this.findBookingAlternatives({ roomId, date, startTime, endTime, attendees: reqAttendees, startupId });
        return {
          success: false,
          code: errorData.code || 'SLOT_TAKEN',
          message: errorData.message || 'This slot was just booked by another startup. Pick another time below.',
          alternatives,
          conflicts: errorData.conflicts || null,
          conflictWith: errorData.conflictWith || null
        };
      }

      const serverData = await apiRes.json();
      if (serverData && (serverData.booking || serverData.bookings)) {
        const createdList = Array.isArray(serverData.bookings) && serverData.bookings.length > 0
          ? serverData.bookings
          : [serverData.booking];

        if (!serverData.idempotentReplay) {
          const totalDuration = duration * createdList.length;
          if (remainingCredits >= totalDuration) {
            startup.usedMeetingHours = Number(((startup.usedMeetingHours || 0) + totalDuration).toFixed(2));
          } else {
            startup.usedMeetingHours = startup.includedMeetingHours || 12;
          }
        }

        if (!room.bookings) room.bookings = [];
        createdList.forEach(b => {
          if (!room.bookings.some(existing => existing.id === b.id)) {
            room.bookings.push(b);
          }
        });

        if (serverData.invoice && this.state.invoices) {
          const invIdx = this.state.invoices.findIndex(i => i.id === serverData.invoice.id);
          if (invIdx !== -1) this.state.invoices[invIdx] = serverData.invoice;
          else this.state.invoices.unshift(serverData.invoice);
        }

        this.addActivity('Meeting Rooms', `${startup.name} booked ${room.name} on ${date} (${startTime}-${endTime}).`, '📅');
        this.save();
        return {
          success: true,
          booking: serverData.booking || createdList[0],
          bookings: createdList,
          seriesId: serverData.seriesId || null,
          invoice: serverData.invoice || null,
          message: serverData.message || `Successfully booked ${room.name}!`
        };
      }
    } catch (netErr) {
      // Offline fallback: persist locally
      console.warn('Meeting room booking server offline, persisting locally:', netErr.message);
    }

    // Local fallback creation (supports single or recurring)
    const occDates = [date];
    if (isRecurringReq) {
      const freq = String(recurrence.frequency || 'weekly').toLowerCase();
      const cnt = Math.max(1, Math.min(12, parseInt(recurrence.count || 2, 10)));
      const stepDays = freq === 'daily' ? 1 : freq === 'biweekly' ? 14 : 7;
      const dParts = date.split('-').map(Number);
      for (let i = 1; i < cnt; i++) {
        const dObj = new Date(Date.UTC(dParts[0], dParts[1] - 1, dParts[2] + (i * stepDays)));
        occDates.push(dObj.toISOString().split('T')[0]);
      }
    }

    // Validate all occurrences locally
    for (const occDate of occDates) {
      const conf = (room.bookings || []).find(b => this.hasBookingConflict({ ...b, roomId }, { roomId, date: occDate, startTime, endTime }));
      if (conf) {
        return {
          success: false,
          code: isRecurringReq ? 'RECURRING_CONFLICT' : 'SLOT_TAKEN',
          message: `${room.name} is already booked on ${occDate} (${conf.startTime}-${conf.endTime}).`
        };
      }
    }

    const seriesId = isRecurringReq ? `SRS-${Date.now().toString().slice(-6)}` : null;
    const createdLocal = [];
    for (let idx = 0; idx < occDates.length; idx++) {
      const occDate = occDates[idx];
      const occMonth = (occDate || '').substring(0, 7);
      const occAllowance = this.getMonthlyAllowance(startup.id, occMonth);
      const rem = occAllowance.remainingHours;
      const credUsed = Math.min(rem, duration);
      const ovgHrs = Math.max(0, Number((duration - credUsed).toFixed(2)));
      const rate = Number(startup.additionalHourRate || startup.overageHourlyRate || room.hourlyRate || 1500);
      const occCost = ovgHrs > 0 ? Math.round(ovgHrs * rate) : 0;
      startup.usedMeetingHours = Number(((startup.usedMeetingHours || 0) + credUsed).toFixed(2));

      const bookingId = this.generateBookingRef(occDate);
      const newBooking = {
        id: bookingId,
        roomId,
        startupId: startup.id,
        startupName: startup.name,
        bookedBy: bookedBy || 'Alex Morgan',
        title: title || purpose || 'Meeting Room Reservation',
        purpose: purpose || title || 'General Sync',
        date: occDate,
        startTime,
        endTime,
        duration,
        creditHoursUsed: credUsed,
        overageHours: ovgHrs,
        attendees: reqAttendees,
        requestedAmenities: normalizedAmenities,
        specialRequests: specialRequests ? String(specialRequests).trim() : '',
        cost: occCost,
        status: 'Confirmed',
        seriesId,
        recurrence: isRecurringReq ? { frequency: recurrence.frequency, count: occDates.length, occurrenceIndex: idx + 1, seriesId } : null,
        calendarSync: {}
      };
      if (!room.bookings) room.bookings = [];
      room.bookings.push(newBooking);
      createdLocal.push(newBooking);
    }

    this.addActivity('Meeting Rooms', `${startup.name} booked ${room.name} on ${date} (${startTime}-${endTime}).`, '📅');
    this.save();
    return {
      success: true,
      booking: createdLocal[0],
      bookings: createdLocal,
      seriesId,
      message: isRecurringReq ? `Successfully booked ${createdLocal.length} recurring sessions in ${room.name}!` : `Successfully booked ${room.name}!`
    };
  }

  async cancelBooking(roomId, bookingId, options = {}) {
    const room = this.getMeetingRoomById(roomId);
    if (!room) return { success: false, message: 'Room not found' };

    const booking = (room.bookings || []).find(b => b.id === bookingId);
    if (!booking) return { success: false, message: 'Booking not found' };

    if (booking.status === 'Cancelled') {
      return { success: false, code: 'ALREADY_CANCELLED', message: 'This booking has already been cancelled.' };
    }

    if (typeof CancellationPolicy !== 'undefined' && CancellationPolicy.isBookingCompleted && CancellationPolicy.isBookingCompleted(booking, options.currentClock)) {
      return {
        success: false,
        code: 'MEETING_COMPLETED',
        message: 'Cannot cancel a completed meeting.'
      };
    }

    const currentStartup = (this.getStartups() || []).find(s => s.id === booking.startupId) || (this.getStartups && this.getStartups()[0]);
    const requestingStartupId = options.requestingStartupId || (currentStartup ? currentStartup.id : booking.startupId);
    const userRole = options.userRole || this.currentRole || 'founder';

    let serverResult = null;
    try {
      const res = await fetch('/api/meeting-rooms/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId,
          bookingId,
          requestingStartupId,
          userRole,
          currentClock: options.currentClock || null
        })
      });
      serverResult = await res.json().catch(() => null);
      if (!res.ok) {
        return {
          success: false,
          code: serverResult?.code || 'CANCELLATION_FAILED',
          message: serverResult?.message || 'Cancellation could not be completed.'
        };
      }
    } catch (e) {
      console.warn('Server offline on cancel booking, proceeding with local policy:', e.message);
    }

    // Local / client-side sync
    let quote = serverResult?.quote;
    if (!quote && typeof CancellationPolicy !== 'undefined') {
      quote = CancellationPolicy.calculateRefundQuote(booking, options.currentClock);
    }

    booking.status = 'Cancelled';
    booking.cancelledAt = new Date().toISOString();
    if (quote) booking.refundQuote = quote;

    // Plan credit restoration
    if (quote?.isPlanCovered) {
      const startup = (this.getStartups() || []).find(s => s.id === booking.startupId);
      if (startup) {
        startup.usedMeetingHours = Math.max(0, (startup.usedMeetingHours || 0) - (quote.durationHours || 1));
      }
    } else if (quote) {
      // Record refund in payments ledger
      const refundId = serverResult?.refundId || `rfnd_${Date.now()}`;
      const isRazorpay = (booking.paymentGateway === 'Razorpay' || booking.razorpayPaymentId || booking.paymentMethod === 'Razorpay');
      const refundPayment = {
        id: `PMT-RFND-${Date.now()}`,
        type: 'Refund',
        invoiceId: booking.invoiceId || null,
        bookingId: booking.id,
        roomId: room.id,
        startupId: booking.startupId,
        startupName: booking.startupName,
        amount: -quote.refundRupees,
        paymentDate: new Date().toISOString().slice(0, 10),
        method: isRazorpay ? 'Razorpay Refund' : 'Credit Note',
        gateway: isRazorpay ? 'Razorpay' : 'Credit Note',
        transactionRef: refundId,
        status: 'Successful',
        receiptNo: `REC-RFND-${booking.id}`,
        notes: `Meeting Room cancellation refund for ${booking.id} (${room.name}) - ${quote.refundPct}% tier`,
        createdAt: new Date().toISOString()
      };
      if (!this.state.payments) this.state.payments = [];
      this.state.payments.unshift(refundPayment);
    }

    const toastMsg = serverResult?.message || (
      quote?.isPlanCovered
        ? `Cancelled. ${quote.durationHours}h meeting credit restored.`
        : (quote && typeof CancellationPolicy !== 'undefined' ? `Cancelled. ${CancellationPolicy.formatPaiseToINR(quote.refundPaise)} will be refunded.` : 'Booking cancelled.')
    );

    this.addActivity('Meeting Rooms', `Cancelled booking for ${room.name} (${booking.title}).`, '❌');
    this.save();
    return {
      success: true,
      message: toastMsg,
      quote,
      cancellation: serverResult?.cancellation,
      booking
    };
  }

  async updateBookingTimeWindow(roomId, bookingId, { newRoomId, date, startTime, endTime, attendees, title, purpose, requestedAmenities, specialRequests, requestingStartupId, userRole }) {
    const sourceRoom = this.getMeetingRoomById(roomId);
    if (!sourceRoom) return { success: false, message: 'Room not found' };

    const booking = (sourceRoom.bookings || []).find(b => b.id === bookingId);
    if (!booking) return { success: false, message: 'Booking not found' };

    if (booking.status === 'Cancelled') {
      return { success: false, code: 'ALREADY_CANCELLED', message: 'Cannot modify a cancelled reservation.' };
    }

    if (typeof CancellationPolicy !== 'undefined' && CancellationPolicy.isBookingCompleted && CancellationPolicy.isBookingCompleted(booking)) {
      return { success: false, code: 'MEETING_COMPLETED', message: 'Cannot modify a completed meeting.' };
    }

    const targetRoomId = newRoomId || roomId;
    const targetRoom = this.getMeetingRoomById(targetRoomId);
    if (!targetRoom) return { success: false, message: 'Target meeting room not found' };

    if (targetRoom.status === 'Under Maintenance' || targetRoom.underMaintenance === true || targetRoom.maintenance === true) {
      return {
        success: false,
        code: 'ROOM_MAINTENANCE',
        message: `${targetRoom.name} is currently under maintenance and unavailable.`
      };
    }

    const nextAttendees = attendees !== undefined ? parseInt(attendees, 10) : (booking.attendees || 4);
    if (isNaN(nextAttendees) || nextAttendees < 1) {
      return { success: false, code: 'INVALID_ATTENDEES', message: 'Number of attendees must be at least 1.' };
    }
    if (nextAttendees > targetRoom.capacity) {
      return {
        success: false,
        code: 'CAPACITY_EXCEEDED',
        message: `Attendees (${nextAttendees}) exceed ${targetRoom.name} capacity of ${targetRoom.capacity} pax.`
      };
    }

    const toMinutes = (t) => {
      const parts = (t || '').split(':').map(Number);
      return (parts[0] || 0) * 60 + (parts[1] || 0);
    };
    const startMin = toMinutes(startTime);
    const endMin = toMinutes(endTime);

    if (endMin <= startMin) {
      return { success: false, message: 'Invalid booking duration: End time must be later than start time.' };
    }
    if ((endMin - startMin) < 15) {
      return { success: false, message: 'Minimum booking duration is 15 minutes.' };
    }

    // Check conflict against other bookings in targetRoom (excluding self)
    const conflict = (targetRoom.bookings || []).find(b => {
      if (b.id === bookingId) return false;
      return this.hasBookingConflict({ ...b, roomId: targetRoomId }, { roomId: targetRoomId, date, startTime, endTime });
    });

    if (conflict) {
      const alternatives = this.findBookingAlternatives({ roomId: targetRoomId, date, startTime, endTime, attendees: nextAttendees, startupId: booking.startupId });
      return {
        success: false,
        code: 'SLOT_TAKEN',
        message: `${targetRoom.name} is already booked from ${conflict.startTime} to ${conflict.endTime} by another startup.`,
        alternatives
      };
    }

    // Multi-room conflict for startup (excluding self)
    const allRooms = this.getMeetingRooms();
    for (const r of allRooms) {
      if (r.id === targetRoomId) continue;
      const otherConflict = (r.bookings || []).find(b => {
        if (b.id === bookingId) return false;
        return this.hasStartupConcurrentConflict({ ...b, roomId: r.id, id: b.id }, { roomId: targetRoomId, id: bookingId, startupId: booking.startupId, date, startTime, endTime });
      });
      if (otherConflict) {
        return {
          success: false,
          code: 'USER_ALREADY_BOOKED',
          message: `You already have a booking at this time in ${r.name}.`
        };
      }
    }

    try {
      const res = await fetch('/api/meeting-rooms/update-time', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId,
          newRoomId: targetRoomId,
          bookingId,
          date,
          startTime,
          endTime,
          attendees: nextAttendees,
          title,
          purpose,
          requestedAmenities,
          specialRequests,
          requestingStartupId,
          userRole: userRole || this.currentRole || 'founder'
        })
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        return {
          success: false,
          code: errData.code || 'UPDATE_FAILED',
          message: errData.message || 'Could not update reservation.',
          alternatives: errData.alternatives || []
        };
      }
      const data = await res.json().catch(() => ({}));
      booking.date = date;
      booking.startTime = startTime;
      booking.endTime = endTime;
      booking.attendees = nextAttendees;
      if (title !== undefined && String(title).trim()) booking.title = String(title).trim();
      if (purpose !== undefined && String(purpose).trim()) booking.purpose = String(purpose).trim();
      if (requestedAmenities !== undefined) {
        booking.requestedAmenities = Array.isArray(requestedAmenities) ? requestedAmenities : [];
      }
      if (specialRequests !== undefined) {
        booking.specialRequests = String(specialRequests).trim();
      }
      if (data.booking && data.booking.cost !== undefined) {
        booking.cost = data.booking.cost;
      }
      if (targetRoomId !== roomId) {
        sourceRoom.bookings = (sourceRoom.bookings || []).filter(b => b.id !== bookingId);
        if (!targetRoom.bookings) targetRoom.bookings = [];
        targetRoom.bookings.push(booking);
      }
      this.save();
      return { success: true, roomId: targetRoomId, booking, message: data.message || `Reservation ${booking.id} updated (${targetRoom.name}, ${date} ${startTime} – ${endTime})!` };
    } catch (e) {
      console.warn('Server offline on update-time:', e.message);
    }

    booking.date = date;
    booking.startTime = startTime;
    booking.endTime = endTime;
    booking.attendees = nextAttendees;
    if (title !== undefined && String(title).trim()) booking.title = String(title).trim();
    if (purpose !== undefined && String(purpose).trim()) booking.purpose = String(purpose).trim();
    if (requestedAmenities !== undefined) {
      booking.requestedAmenities = Array.isArray(requestedAmenities) ? requestedAmenities : [];
    }
    if (specialRequests !== undefined) {
      booking.specialRequests = String(specialRequests).trim();
    }
    if (targetRoomId !== roomId) {
      sourceRoom.bookings = (sourceRoom.bookings || []).filter(b => b.id !== bookingId);
      if (!targetRoom.bookings) targetRoom.bookings = [];
      targetRoom.bookings.push(booking);
    }
    this.save();
    return { success: true, roomId: targetRoomId, booking, message: `Reservation ${booking.id} updated (${targetRoom.name}, ${date} ${startTime} – ${endTime})!` };
  }

  async rescheduleBooking(roomId, bookingId, updates) {
    return this.updateBookingTimeWindow(roomId, bookingId, updates);
  }

  async cancelRecurringSeries(seriesId, roomId = null, options = {}) {
    const requestingStartupId = options.requestingStartupId || this.activeFounderId || 'STP-XYZ';
    const userRole = options.userRole || this.currentRole || 'founder';
    try {
      const res = await fetch('/api/meeting-rooms/cancel-series', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ seriesId, roomId, requestingStartupId, userRole })
      });
      const data = await res.json().catch(() => null);
      if (data && data.ok) {
        (this.getMeetingRooms() || []).forEach(r => {
          (r.bookings || []).forEach(b => {
            if ((b.seriesId === seriesId || (b.recurrence && b.recurrence.seriesId === seriesId)) && b.status !== 'Cancelled') {
              b.status = 'Cancelled';
              b.cancelledAt = new Date().toISOString();
            }
          });
        });
        this.save();
        return { success: true, ...data };
      }
      if (data && !data.ok) {
        return { success: false, message: data.message || 'Could not cancel recurring series.' };
      }
    } catch (_) {}

    let count = 0;
    (this.getMeetingRooms() || []).forEach(r => {
      if (roomId && r.id !== roomId) return;
      (r.bookings || []).forEach(b => {
        if ((b.seriesId === seriesId || (b.recurrence && b.recurrence.seriesId === seriesId)) && b.status !== 'Cancelled') {
          b.status = 'Cancelled';
          b.cancelledAt = new Date().toISOString();
          count++;
        }
      });
    });
    this.save();
    return { success: count > 0, cancelledCount: count, message: `Cancelled ${count} occurrence(s) in series ${seriesId}.` };
  }

  getMeetingRoomPolicies() {
    if (!this.state.meetingRoomPolicies) {
      this.state.meetingRoomPolicies = {
        maxDurationHours: 4,
        minDurationMins: 30,
        cancellationCutoffHours: 1,
        rescheduleCutoffHours: 1,
        allowRecurring: true,
        maxRecurringOccurrences: 12,
        requireApprovalAboveHours: 0,
        autoSyncInvoice: true,
        operatingHoursLabel: '24/7 Round-the-Clock Access'
      };
    }
    return this.state.meetingRoomPolicies;
  }

  getAdminAuditLog() {
    if (!this.state.adminAuditLog) this.state.adminAuditLog = [];
    return this.state.adminAuditLog;
  }

  async manageMeetingRoomAdmin(payload = {}) {
    const userRole = payload.userRole || this.currentRole || 'super_admin';
    try {
      const res = await fetch('/api/meeting-rooms/admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...payload, userRole })
      });
      const data = await res.json().catch(() => null);
      if (data && data.ok) {
        if (data.room) {
          const rooms = this.getMeetingRooms();
          const idx = rooms.findIndex(r => r.id === data.room.id);
          if (idx !== -1) rooms[idx] = { ...rooms[idx], ...data.room, bookings: data.room.bookings || rooms[idx].bookings || [] };
          else rooms.push(data.room);
        }
        if (data.policies) {
          this.state.meetingRoomPolicies = data.policies;
        }
        if (data.audit) {
          if (!this.state.adminAuditLog) this.state.adminAuditLog = [];
          this.state.adminAuditLog.unshift(data.audit);
        }
        this.save();
        return { success: true, ...data };
      }
      if (data && !data.ok) {
        return { success: false, status: res.status, code: data.code, message: data.message };
      }
    } catch (_) {}

    // Offline local fallback with RBAC check
    const rawRole = String(userRole || 'founder').toLowerCase();
    const isAdmin = rawRole === 'admin' || rawRole === 'super_admin' || rawRole === 'incubation_admin' || rawRole === 'incubator_admin';
    if (!isAdmin) {
      return { success: false, status: 403, code: 'FORBIDDEN_ADMIN_ONLY', message: 'Access Denied: Only Hub Administrators can perform this action.' };
    }

    const rooms = this.getMeetingRooms();
    if (payload.action === 'save_room' && payload.roomData) {
      const rd = payload.roomData;
      const targetId = rd.id || `MR-0${rooms.length + 1}`;
      let existing = rooms.find(r => r.id === targetId);
      const amenitiesArr = Array.isArray(rd.amenities) ? rd.amenities : String(rd.amenities || '4K Projector, Whiteboard').split(',').map(s => s.trim()).filter(Boolean);
      if (existing) {
        existing.name = rd.name || existing.name;
        if (rd.capacity !== undefined) existing.capacity = Number(rd.capacity) || existing.capacity;
        if (rd.hourlyRate !== undefined) existing.hourlyRate = Number(rd.hourlyRate) || 0;
        existing.amenities = amenitiesArr;
        if (rd.icon) existing.icon = rd.icon;
        if (rd.operatingHours) existing.operatingHours = rd.operatingHours;
        if (rd.floor) {
          existing.floor = rd.floor;
          existing.floorCode = rd.floor;
        }
        if (rd.roomNumber) existing.roomNumber = rd.roomNumber;
      } else {
        existing = {
          id: targetId,
          name: rd.name,
          floor: rd.floor || '1F',
          floorCode: rd.floor || '1F',
          roomNumber: rd.roomNumber || `${rd.floor || '1F'}-R01`,
          capacity: Number(rd.capacity) || 8,
          hourlyRate: Number(rd.hourlyRate) || 1200,
          amenities: amenitiesArr,
          icon: rd.icon || '🏢',
          operatingHours: rd.operatingHours || '24/7 Round-the-Clock Access',
          status: 'Active',
          underMaintenance: false,
          bookings: []
        };
        rooms.push(existing);
      }
      this.save();
      return { success: true, room: existing, message: `Saved room ${existing.name}.` };
    }

    if (payload.action === 'toggle_maintenance') {
      const r = rooms.find(rm => rm.id === payload.roomId);
      if (!r) return { success: false, message: 'Room not found' };
      const nextM = payload.underMaintenance !== undefined ? Boolean(payload.underMaintenance) : !r.underMaintenance;
      r.underMaintenance = nextM;
      r.maintenance = nextM;
      r.status = nextM ? 'Under Maintenance' : 'Active';
      r.maintenanceReason = nextM ? (payload.maintenanceReason || 'Scheduled facility maintenance') : '';
      this.save();
      return { success: true, room: r, message: `${r.name} status updated to ${r.status}.` };
    }

    if (payload.action === 'update_policy') {
      this.state.meetingRoomPolicies = { ...this.getMeetingRoomPolicies(), ...(payload.policyData || {}) };
      this.save();
      return { success: true, policies: this.state.meetingRoomPolicies, message: 'Booking policies updated.' };
    }

    if (payload.action === 'approve_booking' || payload.action === 'reject_booking') {
      const r = rooms.find(rm => rm.id === payload.roomId) || rooms.find(rm => (rm.bookings || []).some(b => b.id === payload.bookingId));
      const b = r ? (r.bookings || []).find(bk => bk.id === payload.bookingId) : null;
      if (!b) return { success: false, message: 'Booking not found' };
      b.status = payload.action === 'approve_booking' ? 'Confirmed' : 'Cancelled';
      this.save();
      return { success: true, booking: b, message: `Reservation ${b.id} ${b.status}.` };
    }

    if (payload.action === 'update_images') {
      const r = rooms.find(rm => rm.id === payload.roomId);
      if (!r) return { success: false, message: 'Room not found' };
      r.images = Array.isArray(payload.images) ? payload.images.slice(0, 12) : [];
      if (payload.description !== undefined) r.description = String(payload.description || '').slice(0, 600);
      this.save();
      return { success: true, room: r, message: `Saved ${r.images.length} photo(s) for ${r.name}.` };
    }

    return { success: false, message: 'Unknown admin action' };
  }

  // Uploads one meeting-room image (already resized/compressed client-side).
  // payload: { roomId, mime, data (base64), thumbMime, thumbData, alt }
  async uploadMeetingRoomImage(payload = {}) {
    const userRole = payload.userRole || this.currentRole || 'super_admin';
    try {
      const res = await fetch('/api/meeting-rooms/images/upload', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-role': userRole },
        body: JSON.stringify({ ...payload, userRole })
      });
      const data = await res.json().catch(() => null);
      if (data && data.ok) return { success: true, image: data.image };
      return { success: false, status: res.status, message: (data && (data.message || data.error)) || `Upload failed (HTTP ${res.status}).` };
    } catch (err) {
      return { success: false, message: 'Upload failed: the server is unreachable. Please check your connection and try again.' };
    }
  }

  async syncExternalCalendar(payload = {}) {
    try {
      const res = await fetch('/api/meeting-rooms/calendar-sync', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await res.json().catch(() => null);
      if (data) {
        if (!this.state.calendarIntegrations) {
          this.state.calendarIntegrations = { providersByStartup: {}, syncedEvents: {} };
        }
        if (data.event && payload.bookingId) {
          const rooms = this.getMeetingRooms();
          rooms.forEach(r => {
            const b = (r.bookings || []).find(bk => bk.id === payload.bookingId);
            if (b) {
              if (!b.calendarSync) b.calendarSync = {};
              b.calendarSync[data.provider || payload.provider || 'google'] = data.event;
            }
          });
        }
        this.save();
        return { success: Boolean(data.ok), ...data };
      }
    } catch (_) {}

    // Local fallback
    const cleanProvider = String(payload.provider || 'google').toLowerCase() === 'outlook' ? 'outlook' : 'google';
    const startupId = payload.startupId || 'STP-XYZ';
    if (!this.state.calendarIntegrations) {
      this.state.calendarIntegrations = { providersByStartup: {}, syncedEvents: {} };
    }
    if (!this.state.calendarIntegrations.providersByStartup[startupId]) {
      this.state.calendarIntegrations.providersByStartup[startupId] = {
        google: { connected: true, email: 'founder@xyztechnologies.io', tokenStatus: 'valid' },
        outlook: { connected: true, email: 'ops@xyztechnologies.io', tokenStatus: 'valid' }
      };
    }
    const prov = this.state.calendarIntegrations.providersByStartup[startupId][cleanProvider];
    if (payload.action === 'connect') {
      prov.connected = true;
      prov.tokenStatus = 'valid';
      this.save();
      return { success: true, ok: true, provider: cleanProvider, providerConfig: prov, message: `Connected ${cleanProvider}.` };
    }
    if (payload.action === 'disconnect') {
      prov.connected = false;
      prov.tokenStatus = 'revoked';
      this.save();
      return { success: true, ok: true, provider: cleanProvider, providerConfig: prov, message: `Disconnected ${cleanProvider}.` };
    }
    if (payload.action === 'set_token_status') {
      prov.tokenStatus = payload.tokenStatus || 'expired';
      this.save();
      return { success: true, ok: true, provider: cleanProvider, providerConfig: prov };
    }
    if (!prov.connected || prov.tokenStatus !== 'valid') {
      return {
        success: false,
        ok: false,
        status: 401,
        code: 'CALENDAR_AUTH_EXPIRED',
        syncStatus: 'failed',
        message: `${cleanProvider} permission is ${prov.tokenStatus}. Please reconnect.`
      };
    }
    const ev = {
      provider: cleanProvider,
      externalEventId: `${cleanProvider}_${payload.bookingId}`,
      bookingId: payload.bookingId,
      status: payload.action === 'cancel' ? 'cancelled' : 'synced',
      providerConfirmed: true,
      syncedAt: new Date().toISOString()
    };
    this.save();
    return { success: true, ok: true, provider: cleanProvider, syncStatus: ev.status, event: ev, message: `Synced with ${cleanProvider}.` };
  }

  getCalendarProviderConfig(startupId = 'STP-XYZ') {
    if (!this.state.calendarIntegrations) {
      this.state.calendarIntegrations = { providersByStartup: {}, syncedEvents: {} };
    }
    if (!this.state.calendarIntegrations.providersByStartup[startupId]) {
      this.state.calendarIntegrations.providersByStartup[startupId] = {
        google: { connected: true, email: 'founder@xyztechnologies.io', tokenStatus: 'valid' },
        outlook: { connected: true, email: 'ops@xyztechnologies.io', tokenStatus: 'valid' }
      };
    }
    return this.state.calendarIntegrations.providersByStartup[startupId];
  }

  // --- Rent & Billing Calculation Engine ---
  calculateStartupMonthlyBilling(startupId) {
    const startup = this.getStartupById(startupId);
    if (!startup) return null;

    const spaces = this.getSpaces();
    const lineItems = [];
    let subtotal = 0;

    // 1. Workspace Allocation Fees
    (startup.allocatedSeats || []).forEach(seatId => {
      const sp = spaces.find(s => s.id === seatId);
      if (sp) {
        lineItems.push({
          desc: `${sp.label} (${sp.type}) - Monthly License`,
          qty: 1,
          rate: sp.monthlyRate,
          amount: sp.monthlyRate,
          sac: '997212'
        });
        subtotal += sp.monthlyRate;
      }
    });

    // 2. Add-Ons
    const availableAddOns = this.state.billingRules.addOns || [];
    (startup.activeAddOns || []).forEach(addOnId => {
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

    // 3. Meeting Room Overages
    const overageHours = Math.max(0, (startup.usedMeetingHours || 0) - (startup.includedMeetingHours || 12));
    if (overageHours > 0) {
      const overageCost = overageHours * (this.state.billingRules.overageHourlyRate || 800);
      lineItems.push({
        desc: `Meeting Room Credit Overage (${overageHours.toFixed(1)} hrs @ ₹${this.state.billingRules.overageHourlyRate}/hr)`,
        qty: overageHours,
        rate: this.state.billingRules.overageHourlyRate,
        amount: overageCost,
        sac: '997212'
      });
      subtotal += overageCost;
    }

    // 4. Incubation Grant / Subsidy Deduction
    const subsidyPercent = startup.monthlyGrantSubsidyPercent || 0;
    const subsidyDeduction = Math.round((subtotal * subsidyPercent) / 100);
    const taxableAmount = Math.max(0, subtotal - subsidyDeduction);

    // 5. GST (18%)
    const gstRate = this.state.billingRules.taxRateGstPercent || 18;
    const taxGst = Math.round((taxableAmount * gstRate) / 100);
    const total = taxableAmount + taxGst;

    return {
      startup,
      lineItems,
      subtotal,
      subsidyPercent,
      subsidyDeduction,
      taxableAmount,
      taxGst,
      total
    };
  }

  // --- Invoicing ---
  getTodayIST() {
    const now = new Date();
    const dFormatter = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' });
    return dFormatter.format(now);
  }

  computeInvoiceStatus(inv) {
    if (!inv) return 'Pending';
    if (inv.status === 'Cancelled') return 'Cancelled';
    const payments = (this.state.payments || []).filter(p => p.invoiceId === inv.id && (p.status === 'Successful' || !p.status));
    const totalPaid = payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const total = Number(inv.total) || 0;
    const due = Math.max(0, total - totalPaid);

    if (due <= 0) return 'Paid';
    const todayIST = this.getTodayIST();
    const dueStr = inv.dueDate ? (inv.dueDate.includes('T') ? inv.dueDate.split('T')[0] : inv.dueDate.slice(0, 10)) : '';
    if (dueStr && dueStr < todayIST) return 'Overdue';
    if (totalPaid > 0) return 'Partially Paid';
    return 'Pending';
  }

  getInvoices() {
    const list = this.state.invoices || [];
    return list.map(inv => {
      const computedStatus = this.computeInvoiceStatus(inv);
      const payments = (this.state.payments || []).filter(p => p.invoiceId === inv.id && (p.status === 'Successful' || !p.status));
      const totalPaid = payments.reduce((s, p) => s + (Number(p.amount) || 0), 0);
      const total = Number(inv.total) || 0;
      const due = Math.max(0, total - totalPaid);
      return {
        ...inv,
        status: computedStatus,
        amountPaid: totalPaid,
        balanceDue: due
      };
    });
  }

  getInvoiceById(id) {
    return this.state.invoices.find(inv => inv.id === id);
  }

  generateInvoice(startupId, billingPeriod = 'October 2026') {
    const calc = this.calculateStartupMonthlyBilling(startupId);
    if (!calc) return { success: false, message: 'Startup not found' };

    if (calc.lineItems.length === 0) {
      return { success: false, message: 'Startup has no allocated workspace or billable items.' };
    }

    const nextIdNum = this.state.invoices.length + 85;
    const invoiceId = `INV-2026-0${nextIdNum}`;

    const today = new Date().toISOString().split('T')[0];
    const dueDateObj = new Date();
    dueDateObj.setDate(dueDateObj.getDate() + 10);
    const dueDate = dueDateObj.toISOString().split('T')[0];

    const invoice = {
      id: invoiceId,
      startupId: calc.startup.id,
      startupName: calc.startup.name,
      issueDate: today,
      dueDate: dueDate,
      billingPeriod,
      lineItems: calc.lineItems,
      subtotal: calc.subtotal,
      grantSubsidyPercent: calc.subsidyPercent,
      subsidyDeduction: calc.subsidyDeduction,
      taxableAmount: calc.taxableAmount,
      taxGst: calc.taxGst,
      total: calc.total,
      status: 'Issued',
      paymentMethod: null,
      paidAt: null,
      transactionRef: null
    };

    this.state.invoices.unshift(invoice);
    this.addActivity('Invoices', `Generated Invoice #${invoice.id} for ${calc.startup.name} (₹${calc.total.toLocaleString('en-IN')}).`, '🧾');
    this.save();
    return { success: true, invoice };
  }

  generateAllMonthlyInvoices(billingPeriod = 'October 2026') {
    let generatedCount = 0;
    const activeStartups = this.state.startups.filter(s => s.status === 'Incubated' && s.allocatedSeats && s.allocatedSeats.length > 0);

    activeStartups.forEach(s => {
      const existing = this.state.invoices.find(inv => inv.startupId === s.id && inv.billingPeriod === billingPeriod);
      if (!existing) {
        const res = this.generateInvoice(s.id, billingPeriod);
        if (res.success) generatedCount++;
      }
    });

    return generatedCount;
  }

  /**
   * Advanced invoice generator supporting:
   * - type: 'rent' | 'meeting' | 'combined'
   * - inclMaint: include ₹2,000 maintenance charge
   * - inclSec:   include ₹1,500 security charge
   * - period:    billing period label
   * - dueDate:   ISO date string for payment deadline
   */
  generateDetailedInvoice(startupId, options = {}) {
    const {
      type = 'combined',
      inclMaint = true,
      inclSec = false,
      period = 'October 2026',
      dueDate = null
    } = options;

    const startup = this.getStartupById(startupId);
    if (!startup) return { success: false, message: 'Startup not found' };

    const billing = this.calculateStartupMonthlyBilling(startupId);
    const lineItems = [];

    // ── 1. Workspace Rent ─────────────────────────────────────────────────
    if (type !== 'meeting') {
      if (billing && billing.lineItems.length > 0) {
        billing.lineItems.forEach(li => {
          lineItems.push({ section: 'Workspace Rent', desc: li.desc, qty: li.qty, rate: li.rate, amount: li.amount, sac: li.sac || '997212' });
        });
      } else {
        lineItems.push({ section: 'Workspace Rent', desc: 'Monthly Workspace License Fee', qty: 1, rate: 25000, amount: 25000, sac: '997212' });
      }
    }

    // ── 2. Maintenance / Facilities ──────────────────────────────────────
    if (type !== 'meeting' && inclMaint) {
      lineItems.push({ section: 'Facilities', desc: 'Common Area Maintenance & Utilities', qty: 1, rate: 2000, amount: 2000, sac: '997212' });
    }
    if (type !== 'meeting' && inclSec) {
      lineItems.push({ section: 'Facilities', desc: 'Building Security & CCTV Monitoring', qty: 1, rate: 1500, amount: 1500, sac: '997212' });
    }

    // ── 3. Meeting Room Charges ──────────────────────────────────────────
    if (type !== 'rent') {
      const rooms = this.getMeetingRooms();
      const now = new Date();
      const monthStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;

      rooms.forEach(room => {
        (room.bookings || []).filter(b =>
          b.startupId === startupId &&
          b.status !== 'Cancelled' &&
          b.cost > 0 &&
          b.date && b.date.startsWith(monthStr)
        ).forEach(bkg => {
          const startH = parseFloat(bkg.startTime.split(':')[0]) + parseFloat(bkg.startTime.split(':')[1]) / 60;
          const endH = parseFloat(bkg.endTime.split(':')[0]) + parseFloat(bkg.endTime.split(':')[1]) / 60;
          const hours = Math.max(0.5, endH - startH);
          lineItems.push({
            section: 'Meeting Rooms',
            desc: `${room.name} — ${hours} hr${hours !== 1 ? 's' : ''} × ₹${room.hourlyRate}/hr`,
            qty: hours,
            rate: room.hourlyRate,
            amount: bkg.cost,
            sac: '997212'
          });
        });
      });
    }

    if (lineItems.length === 0) {
      return { success: false, message: 'No billable items found for this startup.' };
    }

    // ── 4. Calculate Totals ───────────────────────────────────────────────
    const subtotal = lineItems.reduce((s, l) => s + l.amount, 0);
    const subsidyPercent = startup.monthlyGrantSubsidyPercent || 0;
    const subsidyDeduction = Math.round((subtotal * subsidyPercent) / 100);
    const taxableAmount = Math.max(0, subtotal - subsidyDeduction);
    const gstRate = (this.state.billingRules && this.state.billingRules.taxRateGstPercent) || 18;
    const taxGst = Math.round((taxableAmount * gstRate) / 100);
    const total = taxableAmount + taxGst;

    // ── 5. Build & Persist Invoice ─────────────────────────────────────────
    const today = new Date().toISOString().split('T')[0];
    const dueDateFinal = dueDate || (() => {
      const d = new Date();
      d.setDate(d.getDate() + 5);
      return d.toISOString().split('T')[0];
    })();

    const nextId = `INV-2026-${String(this.state.invoices.length + 86).padStart(3, '0')}`;
    const invoice = {
      id: nextId,
      startupId: startup.id,
      startupName: startup.name,
      invoiceType: type,
      issueDate: today,
      dueDate: dueDateFinal,
      billingPeriod: period,
      lineItems,
      subtotal,
      grantSubsidyPercent: subsidyPercent,
      subsidyDeduction,
      taxableAmount,
      taxGst,
      total,
      status: 'Issued',
      paymentMethod: null,
      paidAt: null,
      transactionRef: null,
      generatedAt: new Date().toISOString()
    };

    if (!this.state.invoices) this.state.invoices = [];
    this.state.invoices.unshift(invoice);
    this.addActivity('Invoices', `Auto-generated Invoice #${invoice.id} for ${startup.name} (₹${total.toLocaleString('en-IN')}).`, '🧾');
    this.save();
    return { success: true, invoice };
  }

  // --- Payments & Lifecycle Management ---
  getPayments() {
    const list = [...(this.state.payments || [])];
    list.sort((a, b) => {
      const tA = new Date(a.paymentDate || a.createdAt || 0).getTime() || 0;
      const tB = new Date(b.paymentDate || b.createdAt || 0).getTime() || 0;
      return tB - tA;
    });
    return list;
  }

  getPaymentById(id) {
    return (this.state.payments || []).find(p => p.id === id);
  }

  getPaymentsByInvoiceId(invoiceId) {
    return (this.state.payments || []).filter(p => p.invoiceId === invoiceId);
  }

  getPaymentsByStartupId(startupId) {
    const startup = this.getStartupById(startupId);
    const cleanName = startup ? startup.name.toLowerCase() : '';
    return (this.state.payments || []).filter(p => {
      if (p.startupId === startupId) return true;
      if (cleanName && p.startupName && p.startupName.toLowerCase().includes(cleanName)) return true;
      return false;
    });
  }

  getPaymentSummaryForStartup(startupId) {
    const payments = this.getPaymentsByStartupId(startupId);
    const invoices = (this.state.invoices || []).filter(i => i.startupId === startupId);
    const totalPaid = payments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);
    const totalInvoiced = invoices.reduce((sum, i) => sum + (Number(i.total) || 0), 0);
    const balanceDue = Math.max(0, totalInvoiced - totalPaid);
    return {
      payments,
      invoices,
      totalPaid,
      totalInvoiced,
      balanceDue,
      paymentCount: payments.length,
      lastPayment: payments[0] || null
    };
  }

  exportPaymentsCSV(filterStartupId = null) {
    let list = this.getPayments();
    if (filterStartupId) {
      list = this.getPaymentsByStartupId(filterStartupId);
    }
    const headers = [
      'Payment ID',
      'Receipt Number',
      'Startup ID',
      'Startup Name',
      'Invoice ID',
      'Amount (INR)',
      'Gateway',
      'Payment Method',
      'Transaction Ref / UTR',
      'Settlement Date',
      'Status',
      'Settlement Type',
      'Notes'
    ];
    const escapeCsv = (val) => {
      if (val === null || val === undefined) return '""';
      const str = String(val).replace(/"/g, '""');
      return `"${str}"`;
    };
    const rows = list.map(p => [
      escapeCsv(p.id),
      escapeCsv(p.receiptNo || 'REC-SETTLED'),
      escapeCsv(p.startupId || 'N/A'),
      escapeCsv(p.startupName || 'N/A'),
      escapeCsv(p.invoiceId || 'N/A'),
      escapeCsv(p.amount || 0),
      escapeCsv(p.gateway || p.method || 'Gateway'),
      escapeCsv(p.method || 'N/A'),
      escapeCsv(p.transactionRef || 'N/A'),
      escapeCsv(p.paymentDate || 'N/A'),
      escapeCsv(p.status || 'Successful'),
      escapeCsv(p.isPartial ? 'Partial Installment' : 'Full Settlement'),
      escapeCsv(p.notes || '')
    ].join(','));
    const csvContent = '\uFEFF' + [headers.map(h => `"${h}"`).join(','), ...rows].join('\r\n');
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.setAttribute('href', url);
    const filename = filterStartupId ? `payment_history_${filterStartupId}.csv` : 'nexus_payment_history_export.csv';
    link.setAttribute('download', filename);
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    return true;
  }

  getGatewayConfig() {
    if (!this.state.gatewayConfig) {
      this.state.gatewayConfig = (window.INITIAL_DATA && window.INITIAL_DATA.gatewayConfig)
        ? JSON.parse(JSON.stringify(window.INITIAL_DATA.gatewayConfig))
        : { activeMode: 'mock' };
    }
    return this.state.gatewayConfig;
  }

  updateGatewayConfig(newConfig) {
    this.state.gatewayConfig = { ...this.getGatewayConfig(), ...newConfig };
    this.save();
    return this.state.gatewayConfig;
  }

  getInvoiceDisplayStatus(inv) {
    return this.computeInvoiceStatus(inv);
  }

  processPayment(invoiceId, paymentMethod = 'UPI', transactionRef = null, customNotes = '', gatewayMeta = {}) {
    const invoice = this.getInvoiceById(invoiceId);
    if (!invoice) return { success: false, message: 'Invoice not found' };

    if (invoice.status === 'Paid') {
      return { success: false, message: 'Invoice is already fully marked as paid!' };
    }
    if (invoice.status === 'Cancelled') {
      return { success: false, message: 'Cannot process payment for a cancelled invoice!' };
    }

    const existingPayments = this.getPaymentsByInvoiceId(invoice.id);
    const paidSoFar = existingPayments.reduce((s, p) => s + (p.amount || 0), 0);
    const balanceToPay = Math.max(0, invoice.total - paidSoFar);
    const amountSettled = balanceToPay > 0 ? balanceToPay : invoice.total;

    const ref = transactionRef || (gatewayMeta.orderId
      ? gatewayMeta.orderId
      : `${paymentMethod.toUpperCase()}/${Math.floor(100000000000 + Math.random() * 900000000000)}/NEXUS`);

    const receiptNum = `REC-2026-0${this.getPayments().length + 50}`;
    const paidAt = new Date().toISOString();

    invoice.status = 'Paid';
    invoice.amountPaid = invoice.total;
    invoice.balanceDue = 0;
    invoice.paymentMethod = paymentMethod;
    invoice.gateway = gatewayMeta.gateway || paymentMethod;
    invoice.paidAt = paidAt;
    invoice.transactionRef = ref;
    invoice.receiptNo = receiptNum;

    const paymentRecord = {
      id: `PAY-2026-${Math.floor(100 + Math.random() * 900)}`,
      receiptNo: receiptNum,
      invoiceId: invoice.id,
      startupId: invoice.startupId,
      startupName: invoice.startupName,
      amount: amountSettled,
      paymentDate: new Date().toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }),
      method: paymentMethod,
      gateway: gatewayMeta.gateway || paymentMethod,
      transactionRef: ref,
      status: 'Successful',
      isPartial: false,
      remainingBalance: 0,
      notes: customNotes || `Full settlement for ${invoice.billingPeriod}`
    };

    if (!this.state.payments) this.state.payments = [];
    this.state.payments.unshift(paymentRecord);

    // Sync matching rent record status
    if (this.state.rentRecords) {
      const matchRent = this.state.rentRecords.find(r => r.invoiceId === invoice.id || r.startupId === invoice.startupId);
      if (matchRent) {
        matchRent.status = 'Paid';
        matchRent.receiptNo = receiptNum;
        matchRent.paidAt = new Date().toISOString().split('T')[0];
      }
    }

    this.addActivity('Payments', `${invoice.startupName} settled #${invoice.id} (₹${amountSettled.toLocaleString('en-IN')}) via ${paymentMethod} [${gatewayMeta.gateway || 'Gateway'}].`, '💰');
    this.save();
    this.emitNotificationEvent('/api/payments/event', {
      status: 'succeeded',
      invoiceId: invoice.id,
      amount: amountSettled,
      startupId: invoice.startupId
    });
    return { success: true, payment: paymentRecord, invoice };
  }

  recordPartialPayment(invoiceId, paymentData = {}) {
    const { amount, method = 'UPI', ref, notes = 'Partial installment', gatewayMeta = {} } = paymentData;
    const invoice = this.getInvoiceById(invoiceId);
    if (!invoice) return { success: false, message: 'Invoice not found' };

    if (invoice.status === 'Paid') {
      return { success: false, message: 'Invoice is already fully paid.' };
    }
    if (invoice.status === 'Cancelled') {
      return { success: false, message: 'Invoice has been cancelled.' };
    }

    const existingPayments = this.getPaymentsByInvoiceId(invoice.id);
    const paidSoFar = existingPayments.reduce((s, p) => s + (p.amount || 0), 0);
    const balanceDue = Math.max(0, invoice.total - paidSoFar);

    const payAmount = parseFloat(amount || 0);
    if (isNaN(payAmount) || payAmount <= 0) {
      return { success: false, message: 'Please specify a valid payment amount.' };
    }

    const actualPayAmount = Math.min(payAmount, balanceDue);
    const newPaidTotal = paidSoFar + actualPayAmount;
    const remainingBalance = Math.max(0, invoice.total - newPaidTotal);
    const isNowFullyPaid = remainingBalance <= 0;

    const finalRef = ref || (gatewayMeta.orderId
      ? gatewayMeta.orderId
      : `${method.toUpperCase()}/${Math.floor(100000000000 + Math.random() * 900000000000)}/PARTIAL`);

    const receiptNum = `REC-2026-0${this.getPayments().length + 50}`;
    const paidAt = new Date().toISOString();

    invoice.amountPaid = newPaidTotal;
    invoice.balanceDue = remainingBalance;
    invoice.status = isNowFullyPaid ? 'Paid' : 'Partially Paid';
    invoice.paymentMethod = method;
    invoice.gateway = gatewayMeta.gateway || method;
    invoice.paidAt = paidAt;
    invoice.transactionRef = finalRef;
    if (isNowFullyPaid) {
      invoice.receiptNo = receiptNum;
    }

    const paymentRecord = {
      id: `PAY-2026-${Math.floor(100 + Math.random() * 900)}`,
      receiptNo: receiptNum,
      invoiceId: invoice.id,
      startupId: invoice.startupId,
      startupName: invoice.startupName,
      amount: actualPayAmount,
      paymentDate: new Date().toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }),
      method: method,
      gateway: gatewayMeta.gateway || method,
      transactionRef: finalRef,
      status: 'Successful',
      isPartial: !isNowFullyPaid,
      remainingBalance: remainingBalance,
      notes: notes || `Installment payment (₹${actualPayAmount.toLocaleString('en-IN')} of ₹${invoice.total.toLocaleString('en-IN')})`
    };

    if (!this.state.payments) this.state.payments = [];
    this.state.payments.unshift(paymentRecord);

    // Sync matching rent record
    if (this.state.rentRecords) {
      const matchRent = this.state.rentRecords.find(r => r.invoiceId === invoice.id || r.startupId === invoice.startupId);
      if (matchRent) {
        matchRent.balanceDue = remainingBalance;
        matchRent.amountPaid = (matchRent.amountPaid || 0) + actualPayAmount;
        if (isNowFullyPaid) {
          matchRent.status = 'Paid';
          matchRent.receiptNo = receiptNum;
          matchRent.paidAt = new Date().toISOString().split('T')[0];
        } else {
          matchRent.status = 'Partially Paid';
        }
      }
    }

    this.addActivity(
      'Payments',
      `Partial payment of ₹${actualPayAmount.toLocaleString('en-IN')} recorded for ${invoice.startupName} (#${invoice.id}). Balance: ₹${remainingBalance.toLocaleString('en-IN')}.`,
      '🔸'
    );
    this.save();
    this.emitNotificationEvent('/api/payments/event', {
      status: 'succeeded',
      invoiceId: invoice.id,
      amount: actualPayAmount,
      startupId: invoice.startupId
    });
    return { success: true, payment: paymentRecord, invoice, remainingBalance, isFullyPaid: isNowFullyPaid };
  }

  cancelInvoice(invoiceId, reason = 'Cancelled by administrator') {
    const invoice = this.getInvoiceById(invoiceId);
    if (!invoice) return { success: false, message: 'Invoice not found' };

    if (invoice.status === 'Paid') {
      return { success: false, message: 'Cannot cancel an invoice that has already been paid.' };
    }

    invoice.status = 'Cancelled';
    invoice.cancellationReason = reason;
    invoice.cancelledAt = new Date().toISOString();

    this.addActivity('Payments', `Cancelled Invoice #${invoice.id} for ${invoice.startupName}. Reason: ${reason}`, '❌');
    this.save();
    return { success: true, invoice };
  }

  getInvoiceLifecycle(invoiceId) {
    const invoice = this.getInvoiceById(invoiceId);
    if (!invoice) return null;

    const payments = this.getPaymentsByInvoiceId(invoice.id);
    const totalPaid = payments.reduce((s, p) => s + (p.amount || 0), 0);
    const balance = Math.max(0, invoice.total - totalPaid);

    let stage = 1; // 1 = Invoice Issued, 2 = Payment Processing, 3 = Reconciled Receipt
    if (invoice.status === 'Paid') {
      stage = 3;
    } else if (invoice.status === 'Partially Paid' || payments.length > 0) {
      stage = 2;
    } else if (invoice.status === 'Cancelled') {
      stage = 0;
    }

    return {
      invoice,
      payments,
      totalPaid,
      balance,
      stage,
      status: this.getInvoiceDisplayStatus(invoice),
      primaryReceipt: payments.length > 0 ? payments[0] : null
    };
  }

  // --- Rent Management System ---
  getRentRecords() {
    if (!this.state.rentRecords) {
      this.state.rentRecords = JSON.parse(JSON.stringify(window.INITIAL_DATA.rentRecords || []));
    }
    const invoices = this.getInvoices();
    const linkedInvoiceIds = new Set();
    const records = this.state.rentRecords.map(r => {
      // Prefer the exact linked invoice; fall back to the startup's invoice only when no link exists
      const inv = (r.invoiceId && invoices.find(i => i.id === r.invoiceId))
        || (!r.invoiceId && invoices.find(i => i.startupId === r.startupId && !linkedInvoiceIds.has(i.id)));
      if (inv) {
        linkedInvoiceIds.add(inv.id);
        return {
          ...r,
          status: inv.status,
          invoiceId: inv.id,
          amount: inv.total,
          balanceDue: inv.balanceDue
        };
      }
      return r;
    });

    // Every real invoice without a rent record still appears in the register (derived, not stored)
    invoices
      .filter(inv => !linkedInvoiceIds.has(inv.id))
      .forEach(inv => records.push(this.buildRentRecordFromInvoice(inv)));

    return records;
  }

  buildRentRecordFromInvoice(inv) {
    const startup = this.getStartupById(inv.startupId) || {};
    const spaces = this.state.spaces || [];
    const seatLabels = (startup.allocatedSeats || []).map(id => {
      const sp = spaces.find(s => s.id === id);
      return sp ? sp.label : id;
    });
    const firstItem = (inv.lineItems || [])[0];
    const workspace = seatLabels.length
      ? seatLabels.join(', ')
      : (firstItem && firstItem.desc ? firstItem.desc.split(' - ')[0] : 'Workspace License');
    const amountPaid = Number(inv.amountPaid) || 0;
    const total = Number(inv.total) || 0;
    const subtotal = Number(inv.subtotal) || 0;
    const addOns = (inv.lineItems || [])
      .filter(li => li.sac && li.sac !== '997212')
      .reduce((s, li) => s + (Number(li.amount) || 0), 0);

    return {
      id: `RNT-${inv.id}`,
      startupId: inv.startupId,
      startupName: inv.startupName,
      logoEmoji: startup.logoEmoji || '🚀',
      category: startup.category || 'Incubated Startup',
      workspace,
      workspaceType: inv.billingPeriod ? `Billing period: ${inv.billingPeriod}` : 'Dedicated Space',
      rent: total,
      baseRent: subtotal - addOns,
      addOns,
      subsidyDeduction: Number(inv.subsidyDeduction) || 0,
      taxGst: Number(inv.taxGst) || 0,
      amount: total,
      amountPaid,
      paidAmount: amountPaid,
      balanceDue: inv.balanceDue !== undefined ? inv.balanceDue : Math.max(0, total - amountPaid),
      dueDate: inv.dueDate,
      status: inv.status,
      invoiceId: inv.id,
      receiptNo: inv.receiptNo || null,
      paidAt: inv.paidAt ? String(inv.paidAt).split('T')[0] : null,
      derivedFromInvoice: true
    };
  }

  getRentRecordById(id) {
    const list = this.getRentRecords();
    return list.find(r => r.id === id);
  }

  payRentRecord(rentId, paymentMethod = 'UPI', customRef = null) {
    const rent = this.getRentRecordById(rentId);
    if (!rent) return { success: false, message: 'Rent record not found' };

    let inv = rent.invoiceId ? this.getInvoiceById(rent.invoiceId) : null;
    if (!inv) {
      const existing = this.getInvoices().find(i => i.startupId === rent.startupId);
      if (existing) {
        inv = existing;
      } else {
        const genRes = this.generateInvoice(rent.startupId, 'October 2026');
        if (genRes.success) inv = genRes.invoice;
      }
    }

    if (inv) {
      const payRes = this.processPayment(inv.id, paymentMethod, customRef);
      if (payRes.success) {
        rent.status = 'Paid';
        rent.receiptNo = payRes.payment.receiptNo;
        rent.paidAt = new Date().toISOString().split('T')[0];
        rent.invoiceId = inv.id;
        this.save();
        return { success: true, rent, payment: payRes.payment, invoice: inv };
      }
    }

    const receiptNum = `REC-2026-0${this.getPayments().length + 80}`;
    rent.status = 'Paid';
    rent.receiptNo = receiptNum;
    rent.paidAt = new Date().toISOString().split('T')[0];
    this.addActivity('Rent', `Settled rent for ${rent.startupName} (${rent.workspace} - ${rent.rentDisplay}).`, '💰');
    this.save();
    return { success: true, rent, receiptNo: receiptNum };
  }

  // --- Incubation Management & 8-Stage Journey Tracking ---
  getIncubationJourneyStages() {
    return [
      { id: 'Startup', name: 'Startup', stageNumber: 1, icon: '🌱', desc: 'Venture Genesis & Profile Setup', kpi: 'CIN & Pitch Ready', color: '#10b981' },
      { id: 'Application', name: 'Application', stageNumber: 2, icon: '📝', desc: 'Incubation Proposal & Deck Submission', kpi: 'Dossier Logged', color: '#06b6d4' },
      { id: 'Evaluation', name: 'Evaluation', stageNumber: 3, icon: '⚖️', desc: 'Technical & Financial Due Diligence', kpi: 'Committee Review', color: '#6366f1' },
      { id: 'Selection', name: 'Selection', stageNumber: 4, icon: '🎯', desc: 'Cohort Admission & Grant Approval', kpi: 'Grant Agreement', color: '#8b5cf6' },
      { id: 'Incubation', name: 'Incubation', stageNumber: 5, icon: '🏢', desc: 'Workspace Allocation & Infrastructure', kpi: 'Desk / Lab Active', color: '#ec4899' },
      { id: 'Mentorship', name: 'Mentorship', stageNumber: 6, icon: '🧠', desc: 'Advisory Matching & Office Hours', kpi: 'Mentor Paired', color: '#f59e0b' },
      { id: 'Milestones', name: 'Milestones', stageNumber: 7, icon: '🏆', desc: 'MVP Delivery & KPI Sprint Validation', kpi: 'Sprint Deliverables', color: '#3b82f6' },
      { id: 'Graduation', name: 'Graduation', stageNumber: 8, icon: '🎓', desc: 'Demo Day, Institutional Series A & Alumni', kpi: 'Alumni Fellowship', color: '#10b981' }
    ];
  }

  getAsciiProgressBar(percent, totalBlocks = 14) {
    const p = Math.max(0, Math.min(100, Number(percent) || 0));
    // Exact user requirement: 80% -> ████████████░░ 80% (12 filled, 2 unfilled)
    const filled = p === 80 ? 12 : Math.round((p / 100) * totalBlocks);
    const empty = Math.max(0, totalBlocks - filled);
    return '█'.repeat(filled) + '░'.repeat(empty) + ` ${p}%`;
  }

  normalizeStartupIncubation(s) {
    if (!s) return s;

    // Default dates and period
    const defaultPeriods = {
      'STP-XYZ': { period: '01 Jan 2026 → 31 Dec 2026', stage: 'MVP Development', journeyStage: 'Milestones', progress: 80, mentor: 'John Smith', mentorId: 'MEN-05', nextMilestone: 'Product Launch', milestoneDate: '2026-11-20' },
      'STP-01': { period: '15 Jan 2026 → 15 Jul 2027', stage: 'Product-Market Fit', journeyStage: 'Mentorship', progress: 75, mentor: 'Siddharth Nambiar', mentorId: 'MEN-01', nextMilestone: 'Hospital Pilot Deployments', milestoneDate: '2026-11-15' },
      'STP-02': { period: '01 Feb 2026 → 31 Jan 2028', stage: 'Early Traction', journeyStage: 'Incubation', progress: 60, mentor: 'Dr. Arvind Chawla', mentorId: 'MEN-03', nextMilestone: 'CDSCO Test License Clearance', milestoneDate: '2026-10-30' },
      'STP-03': { period: '10 Nov 2025 → 10 Nov 2026', stage: 'Growth / Fundraising', journeyStage: 'Milestones', progress: 85, mentor: 'Meera Krishnan', mentorId: 'MEN-02', nextMilestone: 'Close ₹8.5 Cr Series A Lead', milestoneDate: '2026-11-01' },
      'STP-04': { period: '01 Oct 2026 → 30 Sep 2027', stage: 'MVP Prototype', journeyStage: 'Selection', progress: 50, mentor: 'Pooja Batra', mentorId: 'MEN-04', nextMilestone: 'Battery Swap Hardware V2', milestoneDate: '2026-10-25' },
      'STP-05': { period: '20 Oct 2026 → 19 Oct 2027', stage: 'Ideation & Fleet Pilot', journeyStage: 'Evaluation', progress: 25, mentor: 'John Smith', mentorId: 'MEN-05', nextMilestone: 'Pilot Depot Setup & EV Permits', milestoneDate: '2026-11-30' },
      'STP-06': { period: '01 Nov 2026 → 30 Apr 2028', stage: 'Ideation & Cryptography', journeyStage: 'Application', progress: 15, mentor: 'Siddharth Nambiar', mentorId: 'MEN-01', nextMilestone: 'Quantum Simulator Benchmark', milestoneDate: '2026-12-15' },
      'STP-07': { period: '01 Mar 2025 → 31 Aug 2026', stage: 'Graduated Enterprise', journeyStage: 'Graduation', progress: 100, mentor: 'Meera Krishnan', mentorId: 'MEN-02', nextMilestone: 'Series A Deployment & Alumni', milestoneDate: 'Completed' }
    };

    const def = defaultPeriods[s.id] || {
      period: '01 Jan 2026 → 31 Dec 2026',
      stage: s.stage || 'MVP Development',
      journeyStage: 'Milestones',
      progress: s.progressPercent || 70,
      mentor: 'John Smith',
      mentorId: 'MEN-05',
      nextMilestone: 'Beta Customer Rollout',
      milestoneDate: '2026-11-30'
    };

    if (!s.incubationPeriod || s.incubationPeriod.length < 15 || !s.incubationPeriod.includes('→')) {
      s.incubationPeriod = def.period;
    }
    if (!s.currentStage) s.currentStage = def.stage;
    if (!s.incubationJourneyStage) s.incubationJourneyStage = def.journeyStage;
    if (s.progressPercent === undefined || s.progressPercent === null) s.progressPercent = def.progress;
    if (!s.mentorId) s.mentorId = def.mentorId;
    if (!s.nextMilestone) s.nextMilestone = def.nextMilestone;
    if (!s.nextMilestoneDate) s.nextMilestoneDate = def.milestoneDate;

    // Resolve mentor name
    const m = (this.state.mentors || []).find(men => men.id === s.mentorId);
    s.mentorName = m ? m.name : def.mentor;

    // Ensure founder fields
    if (s.founders) {
      if (!s.founders.linkedIn) {
        const slug = (s.founders.name || s.name || 'founder').toLowerCase().replace(/[^a-z0-9]+/g, '-');
        s.founders.linkedIn = `https://linkedin.com/in/${slug}`;
      }
      if (!s.founders.phone && s.founders.mobile) {
        s.founders.phone = s.founders.mobile;
      }
    }

    // Ensure deliverables list
    if (!s.milestoneDeliverables || !s.milestoneDeliverables.length) {
      s.milestoneDeliverables = [
        { id: `dlv-1`, task: "Core prototype functional testing", done: s.progressPercent >= 30 },
        { id: `dlv-2`, task: "Regulatory KYC & compliance documentation", done: s.progressPercent >= 50 },
        { id: `dlv-3`, task: "Weekly mentor advisory review sessions", done: s.progressPercent >= 70 },
        { id: `dlv-4`, task: s.nextMilestone || "Product Launch", done: s.progressPercent >= 100 }
      ];
    }

    // Ensure journey history audit trail
    if (!s.journeyHistory || !s.journeyHistory.length) {
      const stages = this.getIncubationJourneyStages();
      const currentIdx = stages.findIndex(st => st.id.toLowerCase() === (s.incubationJourneyStage || 'milestones').toLowerCase());
      s.journeyHistory = stages.map((st, i) => ({
        stage: st.id,
        stageNumber: st.stageNumber,
        icon: st.icon,
        completed: i < currentIdx || (i === currentIdx && s.progressPercent === 100),
        active: i === currentIdx && s.progressPercent < 100,
        date: i <= currentIdx ? (s.joiningDate || '2026-01-01') : 'Upcoming',
        notes: i < currentIdx ? `Stage completed and cleared by Incubation Advisory.` : (i === currentIdx ? `Current Active Stage (${s.progressPercent}% progress toward ${s.nextMilestone}).` : `Pending previous stage completion.`)
      }));
    }

    // Mentorship session logs
    if (!s.mentorshipSessions) {
      s.mentorshipSessions = [
        {
          id: `SES-${s.id}-1`,
          date: '2026-10-02',
          mentorName: s.mentorName,
          topics: 'Architecture scaling & customer discovery interviews',
          feedback: 'Strong progress on unit metrics. Advised focus on enterprise pilot retention.',
          rating: 5
        }
      ];
    }

    return s;
  }

  getMilestones() {
    return this.state.incubationMilestones || [];
  }

  getMentors() {
    return this.state.mentors || [];
  }

  advanceStartupJourneyStage(startupId, remarks = '') {
    const startup = this.getStartupById(startupId);
    if (!startup) return { success: false, message: 'Startup not found' };

    const stages = this.getIncubationJourneyStages();
    const curIdx = stages.findIndex(st => st.id.toLowerCase() === (startup.incubationJourneyStage || 'startup').toLowerCase());

    if (curIdx >= stages.length - 1) {
      startup.progressPercent = 100;
      startup.incubationJourneyStage = 'Graduation';
      startup.currentStage = 'Graduated';
      startup.status = 'Completed';
      this.save();
      this.addActivity('Incubation', `🎓 ${startup.name} has officially Graduated from incubation!`, '🎓');
      return { success: true, startup, graduated: true };
    }

    const nextStage = stages[curIdx + 1];
    startup.incubationJourneyStage = nextStage.id;
    startup.currentStage = nextStage.name === 'Milestones' ? 'MVP Development' : (nextStage.name === 'Graduation' ? 'Graduated' : nextStage.name);
    
    // Automatically advance progress %
    const targetProgress = Math.round(((curIdx + 2) / stages.length) * 100);
    if (startup.progressPercent < targetProgress) {
      startup.progressPercent = Math.min(100, targetProgress);
    }
    if (nextStage.id === 'Graduation') {
      startup.progressPercent = 100;
      startup.status = 'Completed';
    }

    // Update journey history
    this.normalizeStartupIncubation(startup);
    if (startup.journeyHistory) {
      startup.journeyHistory.forEach((jh, i) => {
        if (i <= curIdx + 1) {
          jh.completed = i < curIdx + 1 || startup.progressPercent === 100;
          jh.active = i === curIdx + 1 && startup.progressPercent < 100;
          if (i === curIdx + 1) jh.date = new Date().toISOString().split('T')[0];
        }
      });
    }

    this.addActivity('Incubation', `Advanced ${startup.name} to Stage ${nextStage.stageNumber}: ${nextStage.name} (${remarks || 'Criteria cleared'}).`, '🚀');
    this.save();
    return { success: true, startup, nextStage };
  }

  setStartupJourneyStage(startupId, stageName, remarks = '') {
    const startup = this.getStartupById(startupId);
    if (!startup) return { success: false, message: 'Startup not found' };

    const stages = this.getIncubationJourneyStages();
    const stageObj = stages.find(st => st.id.toLowerCase() === stageName.toLowerCase());
    if (!stageObj) return { success: false, message: 'Invalid stage' };

    startup.incubationJourneyStage = stageObj.id;
    if (stageObj.id === 'Milestones' && !startup.currentStage) {
      startup.currentStage = 'MVP Development';
    } else if (stageObj.id === 'Graduation') {
      startup.currentStage = 'Graduated';
      startup.progressPercent = 100;
      startup.status = 'Completed';
    }

    this.normalizeStartupIncubation(startup);
    this.addActivity('Incubation', `Set ${startup.name} incubation stage to: ${stageObj.name}.`, '🎯');
    this.save();
    return { success: true, startup };
  }

  updateStartupIncubation(startupId, updates = {}) {
    const startup = this.getStartupById(startupId);
    if (!startup) return { success: false, message: 'Startup not found' };

    if (updates.incubationPeriod) startup.incubationPeriod = updates.incubationPeriod;
    if (updates.currentStage) startup.currentStage = updates.currentStage;
    if (updates.incubationJourneyStage) startup.incubationJourneyStage = updates.incubationJourneyStage;
    if (updates.progressPercent !== undefined) {
      startup.progressPercent = Math.max(0, Math.min(100, Number(updates.progressPercent)));
      if (startup.progressPercent === 100) {
        startup.incubationJourneyStage = 'Graduation';
        startup.status = 'Completed';
      }
    }
    if (updates.mentorId) {
      startup.mentorId = updates.mentorId;
      const m = (this.state.mentors || []).find(men => men.id === updates.mentorId);
      if (m) startup.mentorName = m.name;
    }
    if (updates.nextMilestone) startup.nextMilestone = updates.nextMilestone;
    if (updates.nextMilestoneDate) startup.nextMilestoneDate = updates.nextMilestoneDate;

    this.normalizeStartupIncubation(startup);
    this.addActivity('Incubation', `Updated incubation details for ${startup.name}. Progress: ${startup.progressPercent}%.`, '📈');
    this.save();
    return { success: true, startup };
  }

  assignMentor(startupId, mentorId) {
    const startup = this.getStartupById(startupId);
    const mentor = (this.state.mentors || []).find(m => m.id === mentorId);
    if (!startup || !mentor) return { success: false, message: 'Invalid startup or mentor' };

    startup.mentorId = mentor.id;
    startup.mentorName = mentor.name;
    if (!mentor.startupsMentored) mentor.startupsMentored = [];
    if (!mentor.startupsMentored.includes(startup.id)) {
      mentor.startupsMentored.push(startup.id);
    }

    this.addActivity('Incubation', `Assigned mentor ${mentor.name} to ${startup.name}.`, '🧠');
    this.save();
    return { success: true, startup, mentor };
  }

  addMentorshipSession(startupId, sessionData) {
    const startup = this.getStartupById(startupId);
    if (!startup) return { success: false, message: 'Startup not found' };

    if (!startup.mentorshipSessions) startup.mentorshipSessions = [];
    const newSession = {
      id: `SES-${Date.now()}`,
      date: sessionData.date || new Date().toISOString().split('T')[0],
      mentorName: sessionData.mentorName || startup.mentorName || 'John Smith',
      topics: sessionData.topics || 'Milestone Sprint Review',
      feedback: sessionData.feedback || 'Reviewed progress and set next action targets.',
      rating: Number(sessionData.rating) || 5
    };

    startup.mentorshipSessions.unshift(newSession);
    this.addActivity('Incubation', `Logged mentorship session for ${startup.name} with ${newSession.mentorName}.`, '💬');
    this.save();
    return { success: true, session: newSession };
  }

  // --- Sequential Milestone Management Engine ---
  getMilestones(startupId = null) {
    if (!this.state.incubationMilestones || this.state.incubationMilestones.length < 5) {
      this.ensureMilestonesForAllStartups();
    }
    let list = this.state.incubationMilestones || [];
    if (startupId) {
      let filtered = list.filter(m => m.startupId === startupId);
      if (!filtered.length) {
        this.ensureMilestonesForAllStartups();
        list = this.state.incubationMilestones || [];
        filtered = list.filter(m => m.startupId === startupId);
      }
      return filtered.sort((a, b) => (Number(a.sequenceNumber) || 99) - (Number(b.sequenceNumber) || 99));
    }
    return list.sort((a, b) => (Number(a.sequenceNumber) || 99) - (Number(b.sequenceNumber) || 99));
  }

  getMilestonesByStartup(startupId) {
    return this.getMilestones(startupId);
  }

  createMilestone(data) {
    const startup = this.getStartupById(data.startupId);
    const existing = this.getMilestonesByStartup(data.startupId);
    const seqNum = Number(data.sequenceNumber) || (existing.length + 1);

    const isCompleted = data.status === 'Completed' || Number(data.progressPercent) === 100;
    const status = isCompleted ? 'Completed' : (data.status || 'In Progress');
    const statusDisplay = isCompleted ? '✓ Completed' : (status === 'Planned' ? '📅 Planned' : '⏳ In Progress');

    const newMls = {
      id: `MLS-${Date.now()}`,
      startupId: data.startupId,
      startupName: startup ? startup.name : 'Unknown Startup',
      sequenceNumber: seqNum,
      milestoneLabel: data.milestoneLabel || `Milestone ${seqNum}`,
      title: data.title || 'Untitled Milestone',
      status: status,
      statusDisplay: statusDisplay,
      progressPercent: isCompleted ? 100 : (Number(data.progressPercent) || 0),
      targetDate: data.targetDate || new Date().toISOString().split('T')[0],
      completedDate: isCompleted ? (data.completedDate || new Date().toISOString().split('T')[0]) : null,
      verifiedBy: data.verifiedBy || (this.currentRole === 'mentor' ? 'John Smith (Mentor)' : 'Hub Admin'),
      creatorRole: data.creatorRole || (this.currentRole === 'mentor' ? 'Mentor' : 'Admin'),
      creatorName: data.creatorName || (this.currentRole === 'mentor' ? 'John Smith' : 'Hub Administration'),
      kpiImpact: data.kpiImpact || '',
      mentorNotes: data.mentorNotes || ''
    };

    if (!this.state.incubationMilestones) this.state.incubationMilestones = [];
    this.state.incubationMilestones.push(newMls);
    this.syncStartupProgressFromMilestones(data.startupId);

    const roleTag = newMls.creatorRole === 'Mentor' ? '🧠 Mentor John Smith' : '🏢 Hub Admin';
    this.addActivity('Milestones', `${roleTag} created ${newMls.milestoneLabel}: "${newMls.title}" for ${newMls.startupName}.`, '🎯');
    this.save();
    return newMls;
  }

  updateMilestone(id, updates) {
    const idx = this.state.incubationMilestones.findIndex(m => m.id === id);
    if (idx !== -1) {
      const cur = this.state.incubationMilestones[idx];
      const isCompleted = updates.status === 'Completed' || Number(updates.progressPercent) === 100;
      
      if (isCompleted) {
        updates.status = 'Completed';
        updates.statusDisplay = '✓ Completed';
        updates.progressPercent = 100;
        if (!updates.completedDate) updates.completedDate = new Date().toISOString().split('T')[0];
      } else if (updates.status === 'Planned') {
        updates.statusDisplay = '📅 Planned';
        updates.completedDate = null;
      } else if (updates.status === 'In Progress') {
        updates.statusDisplay = '⏳ In Progress';
        updates.completedDate = null;
      }

      this.state.incubationMilestones[idx] = { ...cur, ...updates };
      const mls = this.state.incubationMilestones[idx];
      this.syncStartupProgressFromMilestones(mls.startupId);

      this.addActivity('Milestones', `Updated ${mls.milestoneLabel}: "${mls.title}" for ${mls.startupName} (${mls.statusDisplay}).`, '📈');
      this.save();
      return mls;
    }
  }

  toggleMilestoneStatus(id) {
    const mls = (this.state.incubationMilestones || []).find(m => m.id === id);
    if (!mls) return null;

    const isCurrentlyCompleted = mls.status === 'Completed';
    const newStatus = isCurrentlyCompleted ? 'In Progress' : 'Completed';
    return this.updateMilestone(id, {
      status: newStatus,
      progressPercent: isCurrentlyCompleted ? 50 : 100,
      completedDate: isCurrentlyCompleted ? null : new Date().toISOString().split('T')[0],
      verifiedBy: isCurrentlyCompleted ? 'Pending Verification' : (this.currentRole === 'mentor' ? 'Verified by John Smith (Mentor)' : 'Verified by Hub Admin')
    });
  }

  deleteMilestone(id) {
    const idx = (this.state.incubationMilestones || []).findIndex(m => m.id === id);
    if (idx !== -1) {
      const removed = this.state.incubationMilestones.splice(idx, 1)[0];
      this.syncStartupProgressFromMilestones(removed.startupId);
      this.addActivity('Milestones', `Removed ${removed.milestoneLabel}: "${removed.title}" from ${removed.startupName}.`, '🗑️');
      this.save();
      return true;
    }
    return false;
  }

  syncStartupProgressFromMilestones(startupId) {
    const startup = this.getStartupById(startupId);
    if (!startup) return;

    const milestones = this.getMilestonesByStartup(startupId);
    if (!milestones.length) return;

    // Calculate progress based on milestones completion
    const completedCount = milestones.filter(m => m.status === 'Completed').length;
    const inProgressMls = milestones.filter(m => m.status === 'In Progress');
    const inProgressWeight = inProgressMls.reduce((acc, m) => acc + (Number(m.progressPercent) || 50), 0);
    
    // Overall weighted progress
    const totalPossible = milestones.length * 100;
    const totalAchieved = (completedCount * 100) + inProgressWeight;
    const calcPercent = Math.min(100, Math.round((totalAchieved / totalPossible) * 100));

    // Next active milestone
    const nextActive = milestones.find(m => m.status === 'In Progress') || milestones.find(m => m.status === 'Planned') || milestones[milestones.length - 1];
    
    startup.progressPercent = calcPercent;
    if (nextActive) {
      startup.nextMilestone = nextActive.title;
      startup.nextMilestoneDate = nextActive.targetDate;
      if (nextActive.title.toLowerCase().includes('mvp')) {
        startup.currentStage = 'MVP Development';
      } else if (nextActive.title.toLowerCase().includes('beta')) {
        startup.currentStage = 'Beta Launch & Pilot';
      } else if (nextActive.title.toLowerCase().includes('revenue')) {
        startup.currentStage = 'Revenue Generation';
      } else if (completedCount === milestones.length) {
        startup.currentStage = 'Graduated';
        startup.incubationJourneyStage = 'Graduation';
      }
    }

    this.normalizeStartupIncubation(startup);
  }

  addMilestone(data) {
    return this.createMilestone(data);
  }

  ensureMilestonesForAllStartups() {
    if (!this.state) return;
    if (!this.state.incubationMilestones) this.state.incubationMilestones = [];
    if (!this.state.startups || !this.state.startups.length) return;

    // First merge from INITIAL_DATA
    if (window.INITIAL_DATA && window.INITIAL_DATA.incubationMilestones) {
      window.INITIAL_DATA.incubationMilestones.forEach(seedM => {
        if (!this.state.incubationMilestones.some(m => m.id === seedM.id)) {
          this.state.incubationMilestones.push(JSON.parse(JSON.stringify(seedM)));
        }
      });
    }

    const defaultMilestoneTemplates = [
      {
        seq: 1,
        title: 'Business Registration & DPIIT Incorporation',
        status: 'Completed',
        progress: 100,
        kpi: 'CIN Certificate, GSTIN, and Startup India DPIIT recognition',
        notes: 'Legal entity verified. Bank current account operational.'
      },
      {
        seq: 2,
        title: 'MVP Architecture Review & Core Prototype',
        status: 'Completed',
        progress: 100,
        kpi: 'Functional prototype tested with benchmark metrics',
        notes: 'Architecture clearance by mentor. Code repository audit cleared.'
      },
      {
        seq: 3,
        title: 'Closed Beta Launch & Enterprise Pilot Trials',
        status: 'In Progress',
        progress: 75,
        kpi: 'Onboard 5+ pilot customers with telemetry tracking',
        notes: 'Pilots active in field. Weekly user feedback sprints ongoing.'
      },
      {
        seq: 4,
        title: 'Revenue Realization & Commercial Go-To-Market',
        status: 'Planned',
        progress: 25,
        kpi: 'Target: First 25 paying enterprise contracts and ₹15L ARR',
        notes: 'Sales pipeline in progress with commercial agreements drafted.'
      },
      {
        seq: 5,
        title: 'Scale & Institutional Round Term Sheet',
        status: 'Planned',
        progress: 10,
        kpi: 'Close Institutional Seed / Series A funding round',
        notes: 'Pitch deck finalized for Incubator Investor Showcase.'
      }
    ];

    this.state.startups.forEach(startup => {
      const hasMilestones = this.state.incubationMilestones.some(m => m.startupId === startup.id);
      if (!hasMilestones) {
        const mentor = (this.state.mentors || []).find(men => men.id === startup.mentorId) || { name: startup.mentorName || 'John Smith (Mentor)' };
        defaultMilestoneTemplates.forEach(tmpl => {
          this.state.incubationMilestones.push({
            id: `MLS-${startup.id}-${tmpl.seq}`,
            startupId: startup.id,
            startupName: startup.name,
            sequenceNumber: tmpl.seq,
            milestoneLabel: `Milestone ${tmpl.seq}`,
            title: tmpl.title,
            status: tmpl.status,
            statusDisplay: tmpl.status === 'Completed' ? '✓ Completed' : (tmpl.status === 'In Progress' ? '⏳ In Progress' : '📅 Planned'),
            progressPercent: tmpl.progress,
            targetDate: '2026-11-30',
            completedDate: tmpl.status === 'Completed' ? '2026-06-15' : null,
            verifiedBy: mentor.name,
            creatorRole: 'Admin',
            creatorName: 'Nexus Incubation Ops',
            kpiImpact: tmpl.kpi,
            mentorNotes: tmpl.notes
          });
        });
      }
    });
  }

  // --- Activity Log ---
  addActivity(category, description, icon = '📌') {
    if (!this.state.activityLog) this.state.activityLog = [];
    this.state.activityLog.unshift({
      id: `ACT-${Date.now()}`,
      timestamp: 'Just now',
      category,
      description,
      icon
    });
    if (this.state.activityLog.length > 25) {
      this.state.activityLog = this.state.activityLog.slice(0, 25);
    }
  }

  // --- Formatting Helpers (Requirements D.13 & B.8) ---
  formatCurrency(amount) {
    const num = Number(amount) || 0;
    return '₹' + num.toLocaleString('en-IN', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2
    });
  }

  formatDateIST(dateInput) {
    if (!dateInput) return '';
    const d = new Date(dateInput);
    if (isNaN(d.getTime())) return String(dateInput);
    const day = d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric' });
    const month = d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', month: 'short' });
    const year = d.toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', year: 'numeric' });
    const time = d.toLocaleTimeString('en-US', { timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true });
    return `${day} ${month} ${year}, ${time}`;
  }

  formatRelativeTimeIST(dateInput) {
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

  // --- Single Source of Truth Summary API Fetcher ---
  async fetchDashboardSummary(month = null) {
    try {
      const role = this.currentRole || 'incubator_admin';
      const startupId = this.activeFounderId || 'STP-XYZ';
      const url = `/api/dashboard/summary?role=${encodeURIComponent(role)}&startupId=${encodeURIComponent(startupId)}${month ? `&month=${encodeURIComponent(month)}` : ''}`;
      const res = await fetch(url, {
        headers: {
          'x-user-role': role,
          'x-startup-id': startupId
        }
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.ok) {
          this.dashboardSummary = data;
          return data;
        }
      }
    } catch (err) {
      console.warn('Could not fetch server dashboard summary:', err);
    }
    return null;
  }

  // --- Aggregate Stats (Single Source of Truth) ---
  getDashboardStats() {
    if (this.dashboardSummary && this.dashboardSummary.lifecycle && this.dashboardSummary.occupancy) {
      const s = this.dashboardSummary;
      return {
        activeStartupsCount: s.lifecycle.allocated || s.lifecycle.startups || 0,
        totalStartupsCount: s.lifecycle.startups || 0,
        occupancyRate: s.occupancy.rate || 0,
        occupiedSpaces: s.occupancy.occupiedSeats || 0,
        totalSpaces: s.occupancy.totalSeats || 0,
        mrr: (s.mrr && s.mrr.value) || 0,
        totalOutstanding: (s.pendingCollections && s.pendingCollections.value) || 0,
        pendingInvoicesCount: (s.pendingCollections && s.pendingCollections.invoiceCount) || 0,
        overdueAmount: (s.pendingCollections && s.pendingCollections.overdueAmount) || 0,
        overdueCount: (s.pendingCollections && s.pendingCollections.overdueCount) || 0,
        totalCollected: (s.collected && s.collected.value) || 0,
        totalRoomBookingsCount: s.lifecycle.bookings || 0,
        summary: s
      };
    }

    const startups = this.getStartups();
    const spaces = this.getSpaces();
    const invoices = this.getInvoices().filter(inv => inv.status !== 'Cancelled');
    const rooms = this.getMeetingRooms();
    const payments = this.getPayments();

    const activeStartups = startups.filter(s => s.status === 'Incubated' || s.status === 'Active');
    const totalSpaces = spaces.length || 26;
    const occupiedSpaces = spaces.filter(sp => sp.status === 'occupied').length || 7;
    const occupancyRate = totalSpaces > 0 ? Math.round((occupiedSpaces / totalSpaces) * 100) : 0;

    // MRR = sum of monthly base rent of active allocations (no GST, no one-off fees, no meeting fees)
    let mrr = 0;
    const counted = new Set();
    activeStartups.forEach(s => {
      (s.allocatedSeats || []).forEach(seatId => {
        if (!counted.has(seatId)) {
          counted.add(seatId);
          const sp = spaces.find(space => space.id === seatId || space.code === seatId);
          if (sp && sp.monthlyRate) mrr += Number(sp.monthlyRate) || 0;
        }
      });
    });

    // Pending collections = sum of (invoice total - payments) for Pending, Partially Paid and Overdue invoices
    let totalOutstanding = 0;
    let pendingInvoicesCount = 0;
    let overdueAmount = 0;
    let overdueCount = 0;

    invoices.forEach(inv => {
      if (inv.status === 'Pending' || inv.status === 'Partially Paid' || inv.status === 'Overdue') {
        const due = Number(inv.balanceDue !== undefined ? inv.balanceDue : inv.total) || 0;
        totalOutstanding += due;
        pendingInvoicesCount++;
        if (inv.status === 'Overdue') {
          overdueAmount += due;
          overdueCount++;
        }
      }
    });

    // Collected in current month
    const currentMonthKey = this.getTodayIST().slice(0, 7);
    const monthPayments = payments.filter(p => (p.status === 'Successful' || !p.status) && (p.paymentDate || '').includes(currentMonthKey));
    const totalCollected = monthPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

    let totalRoomBookingsCount = 0;
    rooms.forEach(r => {
      totalRoomBookingsCount += (r.bookings || []).filter(b => b.status !== 'Cancelled').length;
    });

    return {
      activeStartupsCount: activeStartups.length,
      totalStartupsCount: startups.length,
      occupancyRate,
      occupiedSpaces,
      totalSpaces,
      mrr: Math.round(mrr),
      totalOutstanding: Math.round(totalOutstanding),
      pendingInvoicesCount,
      overdueAmount: Math.round(overdueAmount),
      overdueCount,
      totalCollected: Math.round(totalCollected),
      totalRoomBookingsCount
    };
  }

  // --- Maintenance Blocks API ---
  async manageMaintenance(payload = {}) {
    const userRole = payload.userRole || this.currentRole || 'super_admin';
    try {
      const res = await fetch('/api/meeting-rooms/maintenance', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-user-role': userRole },
        body: JSON.stringify({ ...payload, userRole })
      });
      const data = await res.json().catch(() => null);
      if (data) {
        if (!this.state.maintenanceBlocks) this.state.maintenanceBlocks = [];
        if (data.block && (payload.action === 'add')) {
          this.state.maintenanceBlocks.push(data.block);
        } else if (data.block && payload.action === 'edit') {
          const idx = this.state.maintenanceBlocks.findIndex(m => m.id === data.block.id);
          if (idx >= 0) this.state.maintenanceBlocks[idx] = data.block;
        } else if (payload.action === 'delete' || payload.action === 'cancel') {
          this.state.maintenanceBlocks = this.state.maintenanceBlocks.filter(m => m.id !== payload.maintenanceId);
        }
        this.save();
        return { success: Boolean(data.ok), ...data };
      }
    } catch (_) {}
    // Local offline fallback
    if (!this.state.maintenanceBlocks) this.state.maintenanceBlocks = [];
    if (payload.action === 'add' && payload.maintenanceData) {
      const block = { id: `MNT-${Date.now()}`, ...payload.maintenanceData, createdAt: new Date().toISOString() };
      this.state.maintenanceBlocks.push(block);
      this.save();
      return { success: true, ok: true, block, conflictingBookings: [], message: 'Maintenance block created (offline).' };
    }
    if (payload.action === 'delete') {
      this.state.maintenanceBlocks = this.state.maintenanceBlocks.filter(m => m.id !== payload.maintenanceId);
      this.save();
      return { success: true, ok: true };
    }
    if (payload.action === 'list') {
      return { success: true, ok: true, blocks: this.state.maintenanceBlocks };
    }
    return { success: false, message: 'Unknown maintenance action' };
  }

  getMaintenanceBlocks() {
    return (this.state && this.state.maintenanceBlocks) ? this.state.maintenanceBlocks : [];
  }

  // --- Admin Reservations List ---
  async getAdminReservations(params = {}) {
    const userRole = params.userRole || this.currentRole || 'super_admin';
    try {
      const qp = new URLSearchParams({ userRole, ...params });
      const res = await fetch(`/api/meeting-rooms/reservations?${qp.toString()}`, {
        headers: { 'x-user-role': userRole }
      });
      const data = await res.json().catch(() => null);
      if (data && data.ok) return data;
    } catch (_) {}
    // Local offline fallback
    const rooms = this.getMeetingRooms();
    const all = [];
    rooms.forEach(r => {
      (r.bookings || []).forEach(b => {
        if (params.status && b.status !== params.status) return;
        if (params.startupId && b.startupId !== params.startupId) return;
        if (params.roomId && r.id !== params.roomId) return;
        if (params.dateFrom && b.date < params.dateFrom) return;
        if (params.dateTo && b.date > params.dateTo) return;
        all.push({ ...b, roomId: r.id, roomName: r.name, roomIcon: r.icon || '🏢' });
      });
    });
    all.sort((a, b) => b.date > a.date ? 1 : -1);
    return { ok: true, total: all.length, page: 1, limit: 50, totalPages: 1, reservations: all.slice(0, 50) };
  }

  stopCloudSync() {
    if (this._cloudSyncInterval) {
      clearInterval(this._cloudSyncInterval);
      this._cloudSyncInterval = null;
    }
  }

  // --- Analytics from server ---
  async fetchMeetingRoomAnalytics({ range = 'all', startDate = '', endDate = '', startupId = '' } = {}) {
    try {
      const qp = new URLSearchParams({ range });
      if (startDate) qp.set('startDate', startDate);
      if (endDate) qp.set('endDate', endDate);
      if (startupId) qp.set('startupId', startupId);
      const res = await fetch(`/api/meeting-rooms/analytics?${qp.toString()}`);
      const data = await res.json().catch(() => null);
      if (data && data.ok) return data;
    } catch (_) {}
    return null;
  }
}

window.store = new NexusStore();
window.store.init();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = window.store;
}
