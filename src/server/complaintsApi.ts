import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyJwtToken } from './authMiddleware.ts';
import { getWorkingInvoicesDb } from './invoicesPaymentApi.ts';
import { getResellerTier, type ResellerScope } from '../lib/resellerEngine.ts';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractMissingCol(err: any): string | null {
  const msg = String(err?.message || err?.details || err?.hint || '');
  const m =
    msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
    msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+(?:of relation|does not exist)/i) ||
    msg.match(/column\s+[a-zA-Z0-9_]+\.["']?([a-zA-Z0-9_]+)["']?\s+does not exist/i) ||
    msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+does not exist/i);
  return m?.[1] || null;
}

function isPriorityConstraintErr(err: any): boolean {
  const code = String(err?.code || '');
  const msg = String(err?.message || '').toLowerCase();
  return (
    code === '23514' ||
    msg.includes('tickets_priority_check') ||
    (msg.includes('check constraint') && msg.includes('priority'))
  );
}

function normalizeTicketPriority(raw?: string | null): 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL' {
  const upper = String(raw || 'MEDIUM').trim().toUpperCase();
  if (upper === 'CRITICAL') return 'CRITICAL';
  if (upper === 'HIGH') return 'HIGH';
  if (upper === 'LOW') return 'LOW';
  return 'MEDIUM';
}

function normalizeTicketStatus(raw?: string | null): 'OPEN' | 'IN_PROGRESS' | 'RESOLVED' | null {
  const upper = String(raw || '').trim().toUpperCase().replace(/\s+/g, '_');
  if (!upper) return null;
  if (upper === 'OPEN' || upper === 'PENDING') return 'OPEN';
  if (upper === 'IN_PROGRESS' || upper === 'ASSIGNED') return 'IN_PROGRESS';
  if (upper === 'RESOLVED' || upper === 'CLOSED') return 'RESOLVED';
  return null;
}

async function resolveComplaintActor(
  req: Request,
  db: SupabaseClient
): Promise<{
  ok: boolean;
  statusCode?: number;
  error?: string;
  caller: Record<string, any> | null;
  scope: ResellerScope;
}> {
  const emptyScope: ResellerScope = {
    isIsolated: false,
    tier: null,
    resellerId: null,
    allowedResellerIds: null,
    allowedSubscriberUsernames: null,
  };

  let callerId = String(req.headers['x-portal-user-id'] || '').trim();
  let callerUsername = String(req.headers['x-portal-username'] || '').trim().toLowerCase();
  let verifiedJwt: ReturnType<typeof verifyJwtToken> = null;

  const rawAuth = String(req.headers['x-portal-auth-token'] || req.headers['authorization'] || '');
  if (rawAuth.startsWith('Bearer ')) {
    const token = rawAuth.slice(7).trim();
    verifiedJwt = verifyJwtToken(token);
    if (verifiedJwt) {
      if (verifiedJwt.userId) callerId = String(verifiedJwt.userId);
      if (verifiedJwt.username) callerUsername = String(verifiedJwt.username).trim().toLowerCase();
    }
  }

  if (!callerId && !callerUsername) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Authentication required to edit or delete complaints.',
      caller: null,
      scope: emptyScope,
    };
  }

  let caller: Record<string, any> | null = null;
  if (callerId && UUID_REGEX.test(callerId)) {
    const { data } = await db.from('portal_users').select('*').eq('id', callerId).maybeSingle();
    if (data) caller = data;
  } else if (callerId) {
    const { data } = await db.from('portal_users').select('*').eq('id', callerId).maybeSingle();
    if (data) caller = data;
  }
  if (!caller && callerUsername) {
    const { data } = await db
      .from('portal_users')
      .select('*')
      .ilike('username', callerUsername)
      .limit(1)
      .maybeSingle();
    if (data) caller = data;
  }
  if (!caller && verifiedJwt) {
    caller = {
      id: verifiedJwt.userId || callerId || 'verified-jwt',
      username: verifiedJwt.username || callerUsername,
      full_name: verifiedJwt.fullName || verifiedJwt.username || 'Portal Staff',
      role: verifiedJwt.role || 'ADMIN',
      tenant_id: verifiedJwt.tenantId || verifiedJwt.tenant_id || 'youth-net',
    };
  }

  if (!caller || !caller.id) {
    return {
      ok: false,
      statusCode: 401,
      error: 'Invalid or expired portal session.',
      caller: null,
      scope: emptyScope,
    };
  }

  const roleUpper = String(caller.role || '').trim().toUpperCase();
  const allowedComplaintRoles = new Set([
    'ADMIN',
    'SUPER_ADMIN',
    'MANAGER',
    'AGENT',
    'TECHNICIAN',
    'FIELD_AGENT',
    'RECOVERY',
    'DEALER',
    'SUB_DEALER',
  ]);
  if (!allowedComplaintRoles.has(roleUpper)) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Access Denied: Staff or reseller permissions required to edit or delete complaints.',
      caller,
      scope: emptyScope,
    };
  }

  const tier = getResellerTier(caller as any);
  if (tier === 'DEALER' || tier === 'SUB_DEALER') {
    const allowedIds = new Set<string>([String(caller.id)]);
    if (tier === 'DEALER') {
      const { data: children } = await db
        .from('portal_users')
        .select('id')
        .eq('parent_dealer_id', caller.id);
      for (const ch of children || []) {
        if (ch?.id) allowedIds.add(String(ch.id));
      }
    }
    const { data: subs } = await db
      .from('portal_users')
      .select('username, dealer_id, sub_dealer_id, created_by_id')
      .eq('role', 'CLIENT');
    const allowedUsernames = new Set<string>();
    for (const s of subs || []) {
      const matchesSub = s.sub_dealer_id && allowedIds.has(String(s.sub_dealer_id));
      const matchesDealer = tier === 'DEALER' && s.dealer_id && allowedIds.has(String(s.dealer_id));
      const matchesCreator = s.created_by_id && allowedIds.has(String(s.created_by_id));
      if (matchesSub || matchesDealer || matchesCreator) {
        const u = String(s.username || '').trim().toLowerCase();
        if (u) allowedUsernames.add(u);
      }
    }
    return {
      ok: true,
      caller,
      scope: {
        isIsolated: true,
        tier,
        resellerId: String(caller.id),
        allowedResellerIds: allowedIds,
        allowedSubscriberUsernames: allowedUsernames,
      },
    };
  }

  return { ok: true, caller, scope: emptyScope };
}

async function findTicketByIdOrNo(
  db: SupabaseClient,
  idOrTicketNo: string,
  ticketNumberHint?: string
): Promise<{ row: Record<string, any> | null; error: any }> {
  const clean = String(idOrTicketNo || '').trim();
  const hint = String(ticketNumberHint || '').trim();

  if (UUID_REGEX.test(clean)) {
    const { data, error } = await db.from('tickets').select('*').eq('id', clean).maybeSingle();
    if (error) return { row: null, error };
    if (data) return { row: data, error: null };
  }

  if (clean) {
    const { data, error } = await db.from('tickets').select('*').eq('ticket_no', clean).maybeSingle();
    if (error) return { row: null, error };
    if (data) return { row: data, error: null };
  }

  if (hint && hint !== clean) {
    const { data, error } = await db.from('tickets').select('*').eq('ticket_no', hint).maybeSingle();
    if (error) return { row: null, error };
    if (data) return { row: data, error: null };
  }

  return { row: null, error: null };
}

async function safeUpdateTicketAdaptive(
  db: SupabaseClient,
  existingId: string,
  payload: Record<string, any>
): Promise<{ data: any; error: any; appliedPayload: Record<string, any> }> {
  const working: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) working[k] = v;
  }

  const coreCols = new Set(['issue', 'status', 'priority']);
  let lastError: any = null;

  for (let attempt = 0; attempt < 12; attempt++) {
    if (Object.keys(working).length === 0) {
      return { data: null, error: null, appliedPayload: working };
    }
    let { data, error } = await db
      .from('tickets')
      .update(working)
      .eq('id', existingId)
      .select('*')
      .maybeSingle();

    if (error && isPriorityConstraintErr(error) && working.priority) {
      working.priority = String(working.priority).toLowerCase();
      const retryRes = await db
        .from('tickets')
        .update(working)
        .eq('id', existingId)
        .select('*')
        .maybeSingle();
      data = retryRes.data;
      error = retryRes.error;
    }

    if (!error) {
      return { data, error: null, appliedPayload: working };
    }

    lastError = error;
    const missingCol = extractMissingCol(error);
    if (missingCol && missingCol in working && !coreCols.has(missingCol)) {
      delete working[missingCol];
      continue;
    }
    break;
  }

  return { data: null, error: lastError, appliedPayload: working };
}

export function registerComplaintsApi(app: Express, primaryDb: SupabaseClient): void {
  const handleUpdateComplaint = async (req: Request, res: Response) => {
    try {
      const db = await getWorkingInvoicesDb(primaryDb);
      const auth = await resolveComplaintActor(req, db);
      if (!auth.ok || !auth.caller) {
        return res.status(auth.statusCode || 401).json({ success: false, error: auth.error });
      }

      const ticketParam = String(req.params.id || '').trim();
      if (!ticketParam || ticketParam.length > 80) {
        return res.status(400).json({ success: false, error: 'Invalid complaint ID.' });
      }

      const ticketNoHint = req.body?.ticket_no || req.body?.ticketNumber;
      const { row: existing, error: fetchErr } = await findTicketByIdOrNo(
        db,
        ticketParam,
        ticketNoHint ? String(ticketNoHint) : undefined
      );

      if (fetchErr) {
        return res.status(500).json({ success: false, error: fetchErr.message });
      }
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Complaint ticket not found.' });
      }

      if (auth.scope.isIsolated) {
        const subUname = String(existing.subscriber_username || '').trim().toLowerCase();
        if (!subUname || !auth.scope.allowedSubscriberUsernames?.has(subUname)) {
          return res.status(403).json({
            success: false,
            error: 'Access Denied: Complaint ticket is outside your Dealer/Sub-Dealer scope.',
          });
        }
      }

      const updatePayload: Record<string, any> = {};

      // Build issue text cleanly from explicit issue OR title/description/category
      const rawCategory = req.body?.category ? String(req.body.category).trim().toLowerCase() : '';
      const rawTitle = req.body?.title !== undefined ? String(req.body.title).trim() : '';
      const rawDesc =
        req.body?.description !== undefined
          ? String(req.body.description).trim()
          : req.body?.notes !== undefined
            ? String(req.body.notes).trim()
            : '';

      if (req.body?.issue !== undefined && String(req.body.issue).trim()) {
        updatePayload.issue = String(req.body.issue).trim().slice(0, 1000);
      } else if (rawTitle || rawDesc) {
        const catPrefix = rawCategory ? `[${rawCategory.toUpperCase()}] ` : '';
        if (rawTitle && rawDesc && !rawDesc.toLowerCase().startsWith(rawTitle.toLowerCase())) {
          updatePayload.issue = `${catPrefix}${rawTitle}: ${rawDesc}`.slice(0, 1000);
        } else {
          updatePayload.issue = `${catPrefix}${rawTitle || rawDesc}`.slice(0, 1000);
        }
      }

      if (req.body?.priority !== undefined) {
        updatePayload.priority = normalizeTicketPriority(String(req.body.priority));
      }

      if (req.body?.status !== undefined) {
        const normStatus = normalizeTicketStatus(String(req.body.status));
        if (!normStatus) {
          return res.status(400).json({
            success: false,
            error: 'Invalid status. Expected OPEN, IN_PROGRESS, or RESOLVED.',
          });
        }
        updatePayload.status = normStatus;
      }

      if (req.body?.subscriber_username !== undefined) {
        const cleanSub = String(req.body.subscriber_username).replace(/^@+/, '').trim().toLowerCase();
        if (cleanSub) {
          if (
            auth.scope.isIsolated &&
            !auth.scope.allowedSubscriberUsernames?.has(cleanSub)
          ) {
            return res.status(403).json({
              success: false,
              error: 'Access Denied: Target subscriber is outside your Dealer/Sub-Dealer scope.',
            });
          }
          updatePayload.subscriber_username = cleanSub;
        }
      }

      if (req.body?.assigned_agent_id !== undefined) {
        updatePayload.assigned_agent_id = req.body.assigned_agent_id
          ? String(req.body.assigned_agent_id).trim()
          : null;
      }
      if (req.body?.assigned_agent_name !== undefined) {
        updatePayload.assigned_agent_name = req.body.assigned_agent_name
          ? String(req.body.assigned_agent_name).trim().slice(0, 120)
          : null;
      }

      if (rawCategory) {
        updatePayload.category = rawCategory.slice(0, 60);
      }
      if (req.body?.notes !== undefined) {
        updatePayload.notes = req.body.notes ? String(req.body.notes).trim().slice(0, 1000) : null;
      }
      if (req.body?.description !== undefined) {
        updatePayload.description = req.body.description
          ? String(req.body.description).trim().slice(0, 1000)
          : null;
      }

      const { data: updatedRow, error: updErr, appliedPayload } = await safeUpdateTicketAdaptive(
        db,
        String(existing.id),
        updatePayload
      );

      if (updErr) {
        return res.status(500).json({ success: false, error: updErr.message || 'Failed to update complaint.' });
      }

      return res.json({
        success: true,
        data: updatedRow || { ...existing, ...appliedPayload },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to update complaint.',
      });
    }
  };

  const handleDeleteComplaint = async (req: Request, res: Response) => {
    try {
      const db = await getWorkingInvoicesDb(primaryDb);
      const auth = await resolveComplaintActor(req, db);
      if (!auth.ok || !auth.caller) {
        return res.status(auth.statusCode || 401).json({ success: false, error: auth.error });
      }

      const ticketParam = String(req.params.id || '').trim();
      if (!ticketParam || ticketParam.length > 80) {
        return res.status(400).json({ success: false, error: 'Invalid complaint ID.' });
      }

      const ticketNoHint = req.body?.ticket_no || req.body?.ticketNumber || req.query?.ticket_no;
      const { row: existing, error: fetchErr } = await findTicketByIdOrNo(
        db,
        ticketParam,
        ticketNoHint ? String(ticketNoHint) : undefined
      );

      if (fetchErr) {
        return res.status(500).json({ success: false, error: fetchErr.message });
      }
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Complaint ticket not found.' });
      }

      if (auth.scope.isIsolated) {
        const subUname = String(existing.subscriber_username || '').trim().toLowerCase();
        if (!subUname || !auth.scope.allowedSubscriberUsernames?.has(subUname)) {
          return res.status(403).json({
            success: false,
            error: 'Access Denied: Complaint ticket is outside your Dealer/Sub-Dealer scope.',
          });
        }
      }

      const { error: delErr } = await db.from('tickets').delete().eq('id', existing.id);
      if (delErr) {
        return res.status(500).json({ success: false, error: delErr.message || 'Failed to delete complaint.' });
      }

      return res.json({
        success: true,
        data: { id: existing.id, ticket_no: existing.ticket_no },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to delete complaint.',
      });
    }
  };

  app.patch('/api/complaints/:id', handleUpdateComplaint);
  app.put('/api/complaints/:id', handleUpdateComplaint);
  app.post('/api/complaints/:id/update', handleUpdateComplaint);
  app.delete('/api/complaints/:id', handleDeleteComplaint);
  app.post('/api/complaints/:id/delete', handleDeleteComplaint);

  app.patch('/api/tickets/:id', handleUpdateComplaint);
  app.put('/api/tickets/:id', handleUpdateComplaint);
  app.post('/api/tickets/:id/update', handleUpdateComplaint);
  app.delete('/api/tickets/:id', handleDeleteComplaint);
  app.post('/api/tickets/:id/delete', handleDeleteComplaint);
}
