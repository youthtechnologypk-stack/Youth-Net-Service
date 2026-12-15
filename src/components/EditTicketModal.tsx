import React, { useState, useEffect } from 'react';
import { X, CheckCircle2, AlertTriangle, Wrench } from 'lucide-react';
import { supabase, SupabasePortalUser } from '../services/supabaseClient';
import { ComplaintTicket, TicketCategory } from '../types/isp';
import { FIELD_STAFF_ROLES, normalizeTicketPriority } from '../lib/anniversaryBilling';
import { useISP } from '../context/ISPContext';

export interface EditTicketModalProps {
  ticket: ComplaintTicket | null;
  isOpen: boolean;
  onClose: () => void;
  onTicketUpdated: () => void;
}

export const EditTicketModal: React.FC<EditTicketModalProps> = ({
  ticket,
  isOpen,
  onClose,
  onTicketUpdated,
}) => {
  const { updateComplaintTicket } = useISP();

  const [subscriberUsername, setSubscriberUsername] = useState('');
  const [category, setCategory] = useState<TicketCategory>('router_issue');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [priority, setPriority] = useState<'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL'>('MEDIUM');
  const [status, setStatus] = useState<'OPEN' | 'IN_PROGRESS' | 'RESOLVED'>('OPEN');
  const [assignedAgentId, setAssignedAgentId] = useState<string>('');
  const [assignedAgentName, setAssignedAgentName] = useState<string>('');
  const [agentsList, setAgentsList] = useState<SupabasePortalUser[]>([]);
  const [isLoadingAgents, setIsLoadingAgents] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Fetch real agents from portal_users
  useEffect(() => {
    if (!isOpen) return;

    const fetchAgents = async () => {
      setIsLoadingAgents(true);
      try {
        const { data } = await supabase
          .from('portal_users')
          .select('id, full_name, username, role, area')
          .in('role', [...FIELD_STAFF_ROLES])
          .order('full_name', { ascending: true });

        if (data) {
          setAgentsList(data as SupabasePortalUser[]);
        }
      } catch (err) {
        console.warn('Failed to load agents in EditTicketModal:', err);
      } finally {
        setIsLoadingAgents(false);
      }
    };

    fetchAgents();
  }, [isOpen]);

  // Populate form with ticket values when ticket changes
  useEffect(() => {
    if (ticket) {
      const subName = ticket.pppoeUsername || ticket.customerName || ticket.customerId || '';
      setSubscriberUsername(String(subName).replace(/^@+/, ''));

      const validCats: TicketCategory[] = [
        'fiber_cut',
        'no_internet',
        'slow_speed',
        'router_issue',
        'billing_issue',
      ];
      setCategory(
        ticket.category && validCats.includes(ticket.category) ? ticket.category : 'router_issue'
      );

      setTitle(ticket.title || '');
      setDescription(ticket.description || '');
      setPriority(normalizeTicketPriority(ticket.priority));

      const st = (ticket.status || 'OPEN').toUpperCase();
      if (st === 'RESOLVED' || st === 'CLOSED') {
        setStatus('RESOLVED');
      } else if (st === 'ASSIGNED' || st === 'IN_PROGRESS') {
        setStatus('IN_PROGRESS');
      } else {
        setStatus('OPEN');
      }

      setAssignedAgentId(ticket.assignedAgentId || '');
      setAssignedAgentName(ticket.assignedAgentName || '');
      setErrorMsg(null);
    }
  }, [ticket]);

  if (!isOpen || !ticket) return null;

  const handleAgentChange = (agentId: string) => {
    setAssignedAgentId(agentId);
    if (!agentId) {
      setAssignedAgentName('');
    } else {
      const found = agentsList.find((a) => a.id === agentId);
      setAssignedAgentName(found?.full_name || found?.username || '');
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setErrorMsg('Please enter ticket issue title');
      return;
    }

    setIsSubmitting(true);
    setErrorMsg(null);
    try {
      const mappedStatus: ComplaintTicket['status'] =
        status === 'RESOLVED' ? 'resolved' : status === 'IN_PROGRESS' ? 'in_progress' : 'open';

      await updateComplaintTicket(ticket.id, {
        ticketNumber: ticket.ticketNumber,
        subscriberUsername: subscriberUsername.trim().replace(/^@+/, '').toLowerCase() || undefined,
        category,
        title: title.trim(),
        description: description.trim(),
        priority: priority.toLowerCase() as ComplaintTicket['priority'],
        status: mappedStatus,
        assignedAgentId: assignedAgentId || null,
        assignedAgentName: assignedAgentName || null,
      });

      onTicketUpdated();
      onClose();
    } catch (err: any) {
      setErrorMsg(err?.message || 'Failed to update complaint ticket');
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/75 backdrop-blur-sm p-3 overflow-y-auto animate-fade-in font-sans">
      <div className="w-[95vw] sm:w-full max-w-lg max-h-[90vh] overflow-y-auto mx-auto my-auto rounded-2xl box-border bg-[#0f172a] border border-slate-700 shadow-2xl relative">
        {/* Modal Header */}
        <div className="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-900/60">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-cyan-600/20 border border-cyan-500/40 flex items-center justify-center text-cyan-400">
              <Wrench className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-sm font-bold text-white flex items-center gap-2">
                <span>Edit Ticket {ticket.ticketNumber}</span>
                <span className="text-[10px] px-2 py-0.5 rounded font-mono uppercase bg-slate-800 text-slate-300 border border-slate-700">
                  @{subscriberUsername || ticket.customerName || ticket.customerId}
                </span>
              </h3>
              <p className="text-[11px] text-slate-400 font-mono">
                Update subscriber, category, priority, status, technician &amp; notes
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-white transition p-1 cursor-pointer rounded-lg hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Modal Form */}
        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs font-sans">
          {errorMsg && (
            <div className="p-3 bg-rose-950/80 border border-rose-700 text-rose-300 rounded-xl flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          {/* Subscriber & Issue Category */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-slate-300 font-semibold block">Subscriber Username</label>
              <input
                type="text"
                value={subscriberUsername}
                onChange={(e) => setSubscriberUsername(e.target.value)}
                placeholder="e.g. ali_khan"
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2 text-white font-mono placeholder-slate-500 focus:outline-none focus:border-cyan-500"
              />
            </div>

            <div className="space-y-1.5">
              <label className="text-slate-300 font-semibold block">Issue Category</label>
              <select
                value={category}
                onChange={(e) => setCategory(e.target.value as TicketCategory)}
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white focus:outline-none focus:border-cyan-500"
              >
                <option value="fiber_cut">Fiber Cut (2h SLA)</option>
                <option value="no_internet">No Internet (3h SLA)</option>
                <option value="slow_speed">Slow Speed / Latency</option>
                <option value="router_issue">Router / ONT Fault</option>
                <option value="billing_issue">Billing / Walled Garden</option>
              </select>
            </div>
          </div>

          {/* Ticket Issue Title */}
          <div className="space-y-1.5">
            <label className="text-slate-300 font-semibold block">Ticket Issue / Fault Title</label>
            <input
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Optical Signal Low, Fiber Cut on Pole 12"
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
              required
            />
          </div>

          {/* Description / Notes */}
          <div className="space-y-1.5">
            <label className="text-slate-300 font-semibold block">Description / Technical Notes</label>
            <textarea
              rows={3}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Complaint observations, signal reading (-dBm), or technician notes..."
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3.5 py-2.5 text-white placeholder-slate-500 focus:outline-none focus:border-cyan-500"
            />
          </div>

          {/* Priority & Status Grid */}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label className="text-slate-300 font-semibold block">SLA Priority</label>
              <select
                value={priority}
                onChange={(e) => setPriority(e.target.value as any)}
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white focus:outline-none focus:border-cyan-500 font-mono"
              >
                <option value="LOW">LOW (Standard)</option>
                <option value="MEDIUM">MEDIUM (4h SLA)</option>
                <option value="HIGH">HIGH (2h SLA)</option>
                <option value="CRITICAL">CRITICAL (Immediate)</option>
              </select>
            </div>

            <div className="space-y-1.5">
              <label className="text-slate-300 font-semibold block">Ticket Status</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as any)}
                className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2 text-white focus:outline-none focus:border-cyan-500 font-mono"
              >
                <option value="OPEN">Open</option>
                <option value="IN_PROGRESS">In Progress</option>
                <option value="RESOLVED">Resolved</option>
              </select>
            </div>
          </div>

          {/* Assigned Technician Dropdown */}
          <div className="space-y-1.5">
            <label className="text-slate-300 font-semibold block flex items-center justify-between">
              <span>Assigned Field Technician</span>
              {isLoadingAgents && <span className="text-[10px] text-cyan-400 font-mono">Loading agents...</span>}
            </label>
            <select
              value={assignedAgentId}
              onChange={(e) => handleAgentChange(e.target.value)}
              className="w-full bg-slate-950 border border-slate-700 rounded-xl px-3 py-2.5 text-white focus:outline-none focus:border-cyan-500 font-sans"
            >
              <option value="">-- No Technician Assigned (Unassigned) --</option>
              <optgroup label="Registered Field Agents:">
                {agentsList.map((ag) => (
                  <option key={ag.id} value={ag.id}>
                    👤 {ag.full_name} (@{ag.username}) - {ag.area || 'Field Node'}
                  </option>
                ))}
              </optgroup>
            </select>
            {assignedAgentName && (
              <span className="text-[11px] text-emerald-400 font-mono block">
                ✓ Currently linked to: {assignedAgentName}
              </span>
            )}
          </div>

          {/* Metadata Info Box */}
          <div className="bg-slate-950/80 p-3 rounded-xl border border-slate-800 text-[11px] font-mono space-y-1 text-slate-400">
            <div className="flex justify-between">
              <span>Node / Area:</span>
              <span className="text-cyan-400">{ticket.areaNode || 'Main Distribution Node'}</span>
            </div>
            <div className="flex justify-between">
              <span>Created At:</span>
              <span>{ticket.createdAt ? new Date(ticket.createdAt).toLocaleString() : 'Recent'}</span>
            </div>
          </div>

          {/* Actions */}
          <div className="pt-2 flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium rounded-xl transition cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={isSubmitting}
              className="px-5 py-2 bg-cyan-600 hover:bg-cyan-500 text-slate-950 font-bold rounded-xl transition shadow-lg shadow-cyan-950/40 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <CheckCircle2 className="w-4 h-4" />
              <span>{isSubmitting ? 'Saving...' : 'Save Changes'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
