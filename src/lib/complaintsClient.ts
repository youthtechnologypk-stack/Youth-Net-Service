import { buildPortalAuthHeaders } from './whatsappRouting';
import { getActiveTenantId, getStoredSaasJwt } from './tenantState';

function buildComplaintApiHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...buildPortalAuthHeaders(),
    'x-tenant-id': getActiveTenantId(),
  };
  const saasJwt = getStoredSaasJwt();
  if (saasJwt) {
    headers['Authorization'] = `Bearer ${saasJwt}`;
  }
  return headers;
}

export interface UpdateComplaintApiPayload {
  ticket_no?: string;
  title?: string;
  description?: string;
  notes?: string;
  issue?: string;
  category?: string;
  priority?: string;
  status?: string;
  subscriber_username?: string;
  assigned_agent_id?: string | null;
  assigned_agent_name?: string | null;
}

export async function updateComplaintViaApi(
  idOrTicketNo: string,
  payload: UpdateComplaintApiPayload
): Promise<{ ok: boolean; data?: any; statusCode?: number; error?: string }> {
  try {
    const res = await fetch(`/api/complaints/${encodeURIComponent(idOrTicketNo)}`, {
      method: 'PATCH',
      headers: buildComplaintApiHeaders(),
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      return {
        ok: false,
        statusCode: res.status,
        error: json?.error || `Failed to update complaint (HTTP ${res.status}).`,
      };
    }
    return { ok: true, data: json.data };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error updating complaint.' };
  }
}

export async function deleteComplaintViaApi(
  idOrTicketNo: string,
  ticketNoHint?: string
): Promise<{ ok: boolean; data?: any; statusCode?: number; error?: string }> {
  try {
    const qs = ticketNoHint ? `?ticket_no=${encodeURIComponent(ticketNoHint)}` : '';
    const res = await fetch(`/api/complaints/${encodeURIComponent(idOrTicketNo)}${qs}`, {
      method: 'DELETE',
      headers: buildComplaintApiHeaders(),
      body: JSON.stringify(ticketNoHint ? { ticket_no: ticketNoHint } : {}),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      return {
        ok: false,
        statusCode: res.status,
        error: json?.error || `Failed to delete complaint (HTTP ${res.status}).`,
      };
    }
    return { ok: true, data: json.data };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Network error deleting complaint.' };
  }
}
