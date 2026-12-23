// Centralized Responsive Email Templates for NEXUS HUB (HTML + Plain Text)
// Strict HTML escaping on all dynamic user/entity inputs.

function escapeHtml(val) {
  return String(val == null ? '' : val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getBaseUrl() {
  return String(process.env.APP_BASE_URL || 'https://nexus-coworking-hub.vercel.app').replace(/\/+$/, '');
}

function wrapNexusEmailShell({ preheader = '', badge = 'NEXUS HUB', heading = '', bodyHtml = '', ctaLabel = '', ctaUrl = '', footerNote = '' }) {
  const safeBadge = escapeHtml(badge);
  const safeHeading = escapeHtml(heading);
  const safePreheader = escapeHtml(preheader);
  const safeCtaUrl = ctaUrl ? escapeHtml(ctaUrl) : '';
  const safeCtaLabel = ctaLabel ? escapeHtml(ctaLabel) : '';
  const safeFooter = escapeHtml(footerNote || 'NEXUS HUB — Co-Working & Startup Incubation OS • Bengaluru');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${safeHeading}</title>
</head>
<body style="margin:0;padding:0;background-color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Plus Jakarta Sans',Arial,sans-serif;color:#0f172a;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">${safePreheader}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="background-color:#f8fafc;padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="max-width:600px;background-color:#ffffff;border:1px solid #e2e8f0;border-radius:16px;overflow:hidden;">
          <tr>
            <td style="padding:20px 24px;border-bottom:1px solid #f1f5f9;background-color:#ffffff;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td style="vertical-align:middle;">
                    <span style="display:inline-block;width:30px;height:30px;line-height:30px;text-align:center;border-radius:8px;background-color:#ED441B;color:#ffffff;font-weight:900;font-size:15px;margin-right:8px;">N</span>
                    <span style="font-size:16px;font-weight:900;color:#0f172a;letter-spacing:-0.3px;">NEXUS <span style="color:#ED441B;">HUB</span></span>
                  </td>
                  <td align="right" style="vertical-align:middle;">
                    <span style="display:inline-block;padding:4px 10px;border-radius:999px;background-color:#eef2ff;color:#4f46e5;font-size:11px;font-weight:700;">${safeBadge}</span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:26px 24px;">
              <h1 style="margin:0 0 14px;font-size:20px;line-height:1.3;font-weight:800;color:#0f172a;">${safeHeading}</h1>
              <div style="font-size:14px;line-height:1.6;color:#334155;">
                ${bodyHtml}
              </div>
              ${safeCtaUrl && safeCtaLabel ? `
                <div style="margin:24px 0 8px;">
                  <a href="${safeCtaUrl}" style="display:inline-block;padding:12px 22px;background-color:#4f46e5;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;border-radius:10px;">
                    ${safeCtaLabel}
                  </a>
                </div>
              ` : ''}
            </td>
          </tr>
          <tr>
            <td style="padding:16px 24px;background-color:#f8fafc;border-top:1px solid #e2e8f0;font-size:12px;line-height:1.5;color:#64748b;">
              <div>${safeFooter}</div>
              <div style="margin-top:4px;">This is an automated transactional notification from NEXUS HUB. Please do not share confidential links or codes.</div>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function buildInfoTable(rows = []) {
  return `
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin:16px 0;background-color:#f8fafc;border:1px solid #e2e8f0;border-radius:10px;">
      ${rows.filter(Boolean).map(([k, v]) => `
        <tr>
          <td style="padding:9px 14px;border-bottom:1px solid #e2e8f0;font-size:12px;font-weight:700;color:#64748b;width:38%;">${escapeHtml(k)}</td>
          <td style="padding:9px 14px;border-bottom:1px solid #e2e8f0;font-size:13px;font-weight:700;color:#0f172a;">${escapeHtml(v)}</td>
        </tr>
      `).join('')}
    </table>
  `;
}

const EmailTemplates = {
  // 1. New Startup Application Confirmation
  applicationConfirmation({ applicationId, startupName, founderName, trackingUrl, submittedAt }) {
    const url = trackingUrl || `${getBaseUrl()}/startup/status?ref=${encodeURIComponent(applicationId || '')}`;
    const subject = `Application Received (${applicationId}) – ${startupName} | NEXUS HUB`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Hello ${escapeHtml(founderName || 'Founder')},</p>
      <p style="margin:0 0 12px;">Thank you for applying to <strong>NEXUS HUB</strong>. Your incubation application for <strong>${escapeHtml(startupName)}</strong> has been securely saved and queued for committee review.</p>
      ${buildInfoTable([
        ['Application Reference', applicationId],
        ['Startup Name', startupName],
        ['Current Status', 'Submitted (Awaiting Admin Review)'],
        ['Submitted On', submittedAt ? String(submittedAt).slice(0, 10) : 'Today']
      ])}
      <p style="margin:0;">Account onboarding remains inactive until an incubation administrator reviews and approves your application.</p>
    `;
    const text = [
      `Hello ${founderName || 'Founder'},`,
      '',
      `Your NEXUS HUB application for "${startupName}" has been received.`,
      `Application Reference: ${applicationId}`,
      `Current Status: Submitted (Awaiting Admin Review)`,
      '',
      `Track your application status: ${url}`
    ].join('\n');

    return {
      templateKey: 'application_confirmation',
      subject,
      html: wrapNexusEmailShell({
        preheader: `Application ${applicationId} submitted for ${startupName}`,
        badge: 'Application Received',
        heading: 'Startup Application Submitted',
        bodyHtml,
        ctaLabel: 'Track Application Status →',
        ctaUrl: url
      }),
      text
    };
  },

  // 2. New Application Admin Alert
  applicationAdminAlert({ applicationId, startupName, founderName, founderEmail, industry, city, state, reviewUrl }) {
    const url = reviewUrl || `${getBaseUrl()}/admin`;
    const subject = `[Admin Alert] New Startup Application: ${startupName} (${applicationId})`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">A new startup incubation application has been submitted and awaits review in the NEXUS HUB Admin Portal.</p>
      ${buildInfoTable([
        ['Reference ID', applicationId],
        ['Startup', startupName],
        ['Primary Founder', `${founderName || ''} (${founderEmail || ''})`],
        ['Sector / Industry', industry || 'Startup'],
        ['Location', [city, state].filter(Boolean).join(', ') || 'India']
      ])}
    `;
    const text = [
      `New NEXUS HUB Startup Application`,
      `Reference: ${applicationId}`,
      `Startup: ${startupName}`,
      `Founder: ${founderName} (${founderEmail})`,
      `Sector: ${industry || 'Startup'}`,
      `Location: ${[city, state].filter(Boolean).join(', ') || 'India'}`,
      '',
      `Review in Admin Portal: ${url}`
    ].join('\n');

    return {
      templateKey: 'application_admin_alert',
      subject,
      html: wrapNexusEmailShell({
        preheader: `Review required: ${startupName} (${applicationId})`,
        badge: 'Admin Review Needed',
        heading: 'New Startup Application Alert',
        bodyHtml,
        ctaLabel: 'Open Admin Review Portal →',
        ctaUrl: url
      }),
      text
    };
  },

  // 3. Startup Application Approved
  applicationApproved({ applicationId, startupName, founderName, setupUrl, expiresAt, notes }) {
    const fullUrl = setupUrl && setupUrl.startsWith('http') ? setupUrl : `${getBaseUrl()}${setupUrl || '/startup/setup'}`;
    const expiryLabel = expiresAt ? new Date(expiresAt).toUTCString() : '72 hours';
    const subject = `Congratulations! ${startupName} Approved for NEXUS HUB (${applicationId})`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Hello ${escapeHtml(founderName || 'Founder')},</p>
      <p style="margin:0 0 12px;">Your application <strong>${escapeHtml(applicationId)}</strong> for <strong>${escapeHtml(startupName)}</strong> has been <strong>Approved</strong> by the NEXUS HUB Incubation Committee.</p>
      ${notes ? `<p style="margin:0 0 12px;padding:10px 14px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:8px;color:#166534;font-size:13px;">Reviewer Note: ${escapeHtml(notes)}</p>` : ''}
      ${buildInfoTable([
        ['Application Ref', applicationId],
        ['Approved Startup', startupName],
        ['Next Step', 'Complete Single-Use Founder Setup'],
        ['Invitation Expires', expiryLabel]
      ])}
      <p style="margin:0;">Use the secure single-use invitation link below to activate your Founder account and startup workspace.</p>
    `;
    const text = [
      `Hello ${founderName || 'Founder'},`,
      '',
      `Your application (${applicationId}) for "${startupName}" has been APPROVED.`,
      notes ? `Reviewer Note: ${notes}` : '',
      `Invitation Expires: ${expiryLabel}`,
      '',
      `Complete your Founder Account Setup: ${fullUrl}`
    ].filter(Boolean).join('\n');

    return {
      templateKey: 'application_approved',
      subject,
      html: wrapNexusEmailShell({
        preheader: `${startupName} approved! Complete your founder account setup.`,
        badge: 'Application Approved',
        heading: 'Complete Founder Account Setup',
        bodyHtml,
        ctaLabel: 'Activate Founder Account →',
        ctaUrl: fullUrl
      }),
      text
    };
  },

  // 4. Startup Application Rejected
  applicationRejected({ applicationId, startupName, founderName, reason, trackingUrl }) {
    const url = trackingUrl || `${getBaseUrl()}/startup/status?ref=${encodeURIComponent(applicationId || '')}`;
    const subject = `Update on Startup Application ${applicationId} – ${startupName} | NEXUS HUB`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Hello ${escapeHtml(founderName || 'Founder')},</p>
      <p style="margin:0 0 12px;">Thank you for applying to NEXUS HUB with <strong>${escapeHtml(startupName)}</strong>. After careful evaluation, your application (<strong>${escapeHtml(applicationId)}</strong>) was not approved for the current cohort.</p>
      ${reason ? `<p style="margin:0 0 12px;padding:10px 14px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px;color:#991b1b;font-size:13px;">Decision Feedback: ${escapeHtml(reason)}</p>` : ''}
      <p style="margin:0;">You may view the full decision record on your application tracking page.</p>
    `;
    const text = [
      `Hello ${founderName || 'Founder'},`,
      '',
      `Your application (${applicationId}) for "${startupName}" was not approved for the current cohort.`,
      reason ? `Decision Feedback: ${reason}` : '',
      '',
      `Application Status: ${url}`
    ].filter(Boolean).join('\n');

    return {
      templateKey: 'application_rejected',
      subject,
      html: wrapNexusEmailShell({
        preheader: `Decision update for ${applicationId}`,
        badge: 'Application Update',
        heading: 'Application Status Update',
        bodyHtml,
        ctaLabel: 'View Status Details',
        ctaUrl: url
      }),
      text
    };
  },

  // 4b. Additional Information Required (Applicant Resubmission Prompt)
  applicationAdditionalInfo({ applicationId, startupName, founderName, notes, trackingUrl }) {
    const url = trackingUrl || `${getBaseUrl()}/startup/status?ref=${encodeURIComponent(applicationId)}`;
    const subject = `[${applicationId}] Action Required: Additional Information Needed – ${startupName}`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Hi ${escapeHtml(founderName || 'Founder')},</p>
      <p style="margin:0 0 12px;">Our incubation review committee reviewed your application for <strong>${escapeHtml(startupName)}</strong> and requires additional details before continuing.</p>
      ${buildInfoTable([
        ['Application Ref', applicationId],
        ['Startup', startupName],
        ['Status', 'Additional Information Required'],
        ['Requested Details', notes || 'Please log in to Track Status and submit the requested clarifications.']
      ])}
      <p style="margin:0;">Please submit your response from the Application Tracking portal so your review can resume.</p>
    `;
    const text = [
      `Hi ${founderName || 'Founder'},`,
      '',
      `Additional information is requested for ${startupName} (${applicationId}).`,
      `Status: Additional Information Required`,
      `Requested Details: ${notes || 'Please check the tracking portal.'}`,
      '',
      `Submit Details: ${url}`
    ].join('\n');

    return {
      templateKey: 'application_additional_info',
      subject,
      html: wrapNexusEmailShell({
        preheader: `Additional details requested for ${startupName} (${applicationId})`,
        badge: 'Action Required',
        heading: 'Additional Information Requested',
        bodyHtml,
        ctaLabel: 'Provide Requested Details →',
        ctaUrl: url
      }),
      text
    };
  },

  // 5. Founder Account Activation
  founderActivation({ founderName, startupName, startupId, email, dashboardUrl }) {
    const url = dashboardUrl || `${getBaseUrl()}/dashboard`;
    const subject = `Welcome to NEXUS HUB — ${startupName} (${startupId}) is Now Active`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Hello ${escapeHtml(founderName || 'Founder')},</p>
      <p style="margin:0 0 12px;">Your NEXUS HUB Founder account and startup profile for <strong>${escapeHtml(startupName)}</strong> are now active.</p>
      ${buildInfoTable([
        ['Startup Name', startupName],
        ['Startup ID', startupId],
        ['Role', 'Startup Founder'],
        ['Registered Email', email || 'Verified']
      ])}
      <p style="margin:0;">You can now book meeting rooms, manage workspace access, invite team members &amp; visitors, and track billing from your portal.</p>
    `;
    const text = [
      `Welcome ${founderName || 'Founder'},`,
      '',
      `Your NEXUS HUB account for "${startupName}" (${startupId}) is now active.`,
      `Open your Startup Dashboard: ${url}`
    ].join('\n');

    return {
      templateKey: 'founder_activation',
      subject,
      html: wrapNexusEmailShell({
        preheader: `${startupName} (${startupId}) is now active on NEXUS HUB`,
        badge: 'Account Active',
        heading: 'Welcome to NEXUS HUB',
        bodyHtml,
        ctaLabel: 'Open Startup Dashboard →',
        ctaUrl: url
      }),
      text
    };
  },

  // 6. Password Reset / Recovery Code
  passwordReset({ name, code, expiresMinutes = 15, loginUrl }) {
    const url = loginUrl || `${getBaseUrl()}/app`;
    const subject = `NEXUS HUB Security Code: Password Reset Verification`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Hello ${escapeHtml(name || 'Member')},</p>
      <p style="margin:0 0 12px;">We received a request to reset the password for your NEXUS HUB account. Use the verification code below within <strong>${escapeHtml(String(expiresMinutes))} minutes</strong>:</p>
      <div style="margin:16px 0;padding:14px 20px;background:#eef2ff;border:1px solid #c7d2fe;border-radius:12px;text-align:center;font-size:26px;font-weight:900;letter-spacing:6px;color:#4338ca;">
        ${escapeHtml(code)}
      </div>
      <p style="margin:0;color:#64748b;font-size:12.5px;">If you did not request a password reset, you can safely ignore this message. Your current password remains unchanged.</p>
    `;
    const text = [
      `Hello ${name || 'Member'},`,
      '',
      `Your NEXUS HUB password recovery verification code is: ${code}`,
      `This code expires in ${expiresMinutes} minutes.`,
      '',
      `Sign in at: ${url}`
    ].join('\n');

    return {
      templateKey: 'password_reset',
      subject,
      html: wrapNexusEmailShell({
        preheader: `Your NEXUS HUB verification code (${expiresMinutes}m expiry)`,
        badge: 'Security Alert',
        heading: 'Password Reset Verification',
        bodyHtml,
        ctaLabel: 'Return to NEXUS HUB',
        ctaUrl: url
      }),
      text
    };
  },

  // 7. Meeting Room Booking Confirmation
  bookingConfirmation({ bookingId, roomName, date, startTime, endTime, startupName, title, bookingsUrl }) {
    const url = bookingsUrl || `${getBaseUrl()}/my-bookings`;
    const subject = `Booking Confirmed: ${roomName} on ${date} (${bookingId})`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Your meeting room reservation for <strong>${escapeHtml(startupName || 'your startup')}</strong> is confirmed.</p>
      ${buildInfoTable([
        ['Booking Ref', bookingId],
        ['Meeting Room', roomName],
        ['Session Title', title || 'Team Meeting'],
        ['Date', date],
        ['Time Window', `${startTime} – ${endTime} IST`]
      ])}
    `;
    const text = [
      `Meeting Room Booking Confirmed`,
      `Booking Ref: ${bookingId}`,
      `Room: ${roomName}`,
      `Date: ${date}`,
      `Time: ${startTime} - ${endTime} IST`,
      `Manage Bookings: ${url}`
    ].join('\n');

    return {
      templateKey: 'booking_confirmation',
      subject,
      html: wrapNexusEmailShell({
        preheader: `${roomName} confirmed for ${date} (${startTime}–${endTime})`,
        badge: 'Booking Confirmed',
        heading: `Reserved: ${roomName}`,
        bodyHtml,
        ctaLabel: 'View My Bookings →',
        ctaUrl: url
      }),
      text
    };
  },

  // 8. Booking Cancellation / Rescheduling
  bookingUpdate({ action = 'rescheduled', bookingId, roomName, date, startTime, endTime, startupName, summaryText, bookingsUrl }) {
    const isCancel = String(action).toLowerCase() === 'cancelled';
    const url = bookingsUrl || `${getBaseUrl()}/my-bookings`;
    const label = isCancel ? 'Cancelled' : 'Rescheduled';
    const subject = `Booking ${label}: ${roomName} (${bookingId}) | NEXUS HUB`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Your meeting room booking <strong>${escapeHtml(bookingId)}</strong> for <strong>${escapeHtml(startupName || 'your startup')}</strong> has been <strong>${escapeHtml(label.toLowerCase())}</strong>.</p>
      ${buildInfoTable([
        ['Booking Ref', bookingId],
        ['Room', roomName],
        ['Date', date],
        ['Time Window', `${startTime} – ${endTime} IST`],
        ['Details', summaryText || `Reservation ${label.toLowerCase()}.`]
      ])}
    `;
    const text = [
      `Booking ${label}: ${roomName} (${bookingId})`,
      `Date: ${date}`,
      `Time: ${startTime} - ${endTime} IST`,
      summaryText || '',
      `View My Bookings: ${url}`
    ].filter(Boolean).join('\n');

    return {
      templateKey: isCancel ? 'booking_cancelled' : 'booking_rescheduled',
      subject,
      html: wrapNexusEmailShell({
        preheader: `Booking ${bookingId} ${label.toLowerCase()} (${roomName})`,
        badge: `Booking ${label}`,
        heading: `Booking ${label}: ${roomName}`,
        bodyHtml,
        ctaLabel: 'Open My Bookings →',
        ctaUrl: url
      }),
      text
    };
  },

  // 9. Visitor Invitation
  visitorInvitation({ visitorName, passNumber, hostName, startupName, date, time, room, passUrl }) {
    const url = passUrl || `${getBaseUrl()}/visitors?pass=${encodeURIComponent(passNumber || '')}`;
    const subject = `NEXUS HUB Visitor Pass ${passNumber} – Invited by ${startupName}`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Hello ${escapeHtml(visitorName || 'Guest')},</p>
      <p style="margin:0 0 12px;"><strong>${escapeHtml(hostName || 'Host')}</strong> (${escapeHtml(startupName || 'NEXUS HUB Member')}) has issued a campus visitor gate pass for you.</p>
      ${buildInfoTable([
        ['Pass Number', passNumber],
        ['Guest Name', visitorName],
        ['Host Startup', startupName],
        ['Location / Room', room || 'Main Reception'],
        ['Scheduled Time', `${date || ''} ${time || ''}`.trim()]
      ])}
      <p style="margin:0;">Please present a valid government-issued photo ID along with pass number <strong>${escapeHtml(passNumber)}</strong> at Gate 1 Reception upon arrival.</p>
    `;
    const text = [
      `Hello ${visitorName || 'Guest'},`,
      '',
      `${hostName || 'Host'} (${startupName}) has invited you to NEXUS HUB.`,
      `Pass Number: ${passNumber}`,
      `Location / Room: ${room || 'Main Reception'}`,
      `When: ${date || ''} ${time || ''}`,
      '',
      `Visitor Portal: ${url}`
    ].join('\n');

    return {
      templateKey: 'visitor_invitation',
      subject,
      html: wrapNexusEmailShell({
        preheader: `Visitor pass ${passNumber} from ${startupName}`,
        badge: 'Visitor Gate Pass',
        heading: `Campus Pass: ${passNumber}`,
        bodyHtml,
        ctaLabel: 'View Visitor Details →',
        ctaUrl: url
      }),
      text
    };
  },

  // 10. Member Invitation
  memberInvitation({ memberName, startupName, role, desk, acceptUrl }) {
    const url = acceptUrl || `${getBaseUrl()}/members`;
    const subject = `Team Invitation: Join ${startupName} on NEXUS HUB`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Hello ${escapeHtml(memberName || 'Team Member')},</p>
      <p style="margin:0 0 12px;">You have been invited to join <strong>${escapeHtml(startupName)}</strong> on the <strong>NEXUS HUB</strong> workspace portal.</p>
      ${buildInfoTable([
        ['Startup', startupName],
        ['Assigned Role', role || 'Team Member'],
        ['Workspace Allocation', desk || 'Hot Desk Zone B']
      ])}
    `;
    const text = [
      `Hello ${memberName || 'Team Member'},`,
      '',
      `You are invited to join ${startupName} on NEXUS HUB as ${role || 'Team Member'}.`,
      `Workspace: ${desk || 'Hot Desk Zone B'}`,
      '',
      `Accept & open Team Directory: ${url}`
    ].join('\n');

    return {
      templateKey: 'member_invitation',
      subject,
      html: wrapNexusEmailShell({
        preheader: `Invitation to join ${startupName} on NEXUS HUB`,
        badge: 'Team Invitation',
        heading: `Join ${startupName}`,
        bodyHtml,
        ctaLabel: 'Open Team Directory →',
        ctaUrl: url
      }),
      text
    };
  },

  // 11. Invoice Notification / Payment Receipt
  invoiceNotification({ variant = 'invoice_issued', invoiceId, startupName, amount, status, dueDate, paymentReference, billingUrl }) {
    const isReceipt = variant === 'payment_receipt';
    const url = billingUrl || `${getBaseUrl()}/billing-credits`;
    const formattedAmt = `₹${Number(amount || 0).toLocaleString('en-IN')}`;
    const subject = isReceipt
      ? `Payment Receipt ${invoiceId} (${formattedAmt}) – ${startupName} | NEXUS HUB`
      : `Invoice ${invoiceId} Issued (${formattedAmt}) – ${startupName} | NEXUS HUB`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">${isReceipt ? `Thank you! Your payment for invoice <strong>${escapeHtml(invoiceId)}</strong> has been confirmed.` : `A billing statement for <strong>${escapeHtml(startupName)}</strong> has been issued.`}</p>
      ${buildInfoTable([
        ['Invoice Number', invoiceId],
        ['Startup', startupName],
        ['Total Amount', formattedAmt],
        ['Status', status || (isReceipt ? 'Paid' : 'Pending')],
        isReceipt && paymentReference ? ['Payment Reference', paymentReference] : null,
        !isReceipt && dueDate ? ['Due Date', dueDate] : null
      ])}
    `;
    const text = [
      isReceipt ? `Payment Receipt: ${invoiceId}` : `New Invoice Issued: ${invoiceId}`,
      `Startup: ${startupName}`,
      `Amount: ${formattedAmt}`,
      `Status: ${status || (isReceipt ? 'Paid' : 'Pending')}`,
      paymentReference ? `Payment Ref: ${paymentReference}` : (dueDate ? `Due Date: ${dueDate}` : ''),
      '',
      `View Billing & Credits: ${url}`
    ].filter(Boolean).join('\n');

    return {
      templateKey: isReceipt ? 'payment_receipt' : 'invoice_notification',
      subject,
      html: wrapNexusEmailShell({
        preheader: `${isReceipt ? 'Payment confirmed' : 'Invoice issued'} for ${invoiceId} (${formattedAmt})`,
        badge: isReceipt ? 'Payment Receipt' : 'Tax Invoice',
        heading: isReceipt ? `Payment Received (${invoiceId})` : `Invoice ${invoiceId}`,
        bodyHtml,
        ctaLabel: 'Open Billing & Credits →',
        ctaUrl: url
      }),
      text
    };
  },

  // 12. Support Ticket Acknowledgement / Status Update
  supportTicketUpdate({ ticketNumber, subject: ticketSubject, category, status, note, startupName, helpUrl }) {
    const url = helpUrl || `${getBaseUrl()}/help`;
    const subject = `[Support ${ticketNumber}] Status: ${status || 'Open'} – ${ticketSubject}`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Here is the latest update on your NEXUS HUB Help &amp; Support ticket for <strong>${escapeHtml(startupName || 'your startup')}</strong>.</p>
      ${buildInfoTable([
        ['Ticket Reference', ticketNumber],
        ['Subject', ticketSubject],
        ['Category', category || 'General'],
        ['Current Status', status || 'Open']
      ])}
      ${note ? `<p style="margin:0;padding:10px 14px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:8px;font-size:13px;"><strong>Latest Update:</strong> ${escapeHtml(note)}</p>` : ''}
    `;
    const text = [
      `Support Ticket ${ticketNumber}`,
      `Subject: ${ticketSubject}`,
      `Category: ${category || 'General'}`,
      `Status: ${status || 'Open'}`,
      note ? `Latest Update: ${note}` : '',
      '',
      `Help & Support Portal: ${url}`
    ].filter(Boolean).join('\n');

    return {
      templateKey: 'support_ticket_update',
      subject,
      html: wrapNexusEmailShell({
        preheader: `Ticket ${ticketNumber} is ${status || 'Open'}`,
        badge: `Ticket ${status || 'Open'}`,
        heading: `Support Ticket ${ticketNumber}`,
        bodyHtml,
        ctaLabel: 'Open Help & Support →',
        ctaUrl: url
      }),
      text
    };
  },

  // 13. Admin SMTP Test Email
  smtpTestEmail({ actorName, verifiedSender, testedAt }) {
    const url = `${getBaseUrl()}/settings`;
    const subject = `NEXUS HUB SMTP Configuration Verification Test`;
    const bodyHtml = `
      <p style="margin:0 0 12px;">Hello,</p>
      <p style="margin:0 0 12px;">This test email verifies that the NEXUS HUB SMTP transport is connected and accepted by your configured mail provider.</p>
      ${buildInfoTable([
        ['Initiated By', actorName || 'System Administrator'],
        ['Verified Sender', verifiedSender],
        ['Timestamp (UTC)', testedAt || new Date().toISOString()]
      ])}
    `;
    const text = [
      `NEXUS HUB SMTP Test Email`,
      `Initiated By: ${actorName || 'System Administrator'}`,
      `Verified Sender: ${verifiedSender}`,
      `Timestamp: ${testedAt || new Date().toISOString()}`
    ].join('\n');

    return {
      templateKey: 'smtp_test',
      subject,
      html: wrapNexusEmailShell({
        preheader: 'NEXUS HUB SMTP configuration verified',
        badge: 'SMTP Test',
        heading: 'SMTP Email Transport Verified',
        bodyHtml,
        ctaLabel: 'Open NEXUS HUB Settings',
        ctaUrl: url
      }),
      text
    };
  }
};

module.exports = EmailTemplates;
