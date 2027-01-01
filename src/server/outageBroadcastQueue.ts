import type { SupabaseClient } from '@supabase/supabase-js';
import {
  computeRandomBroadcastDelayMs,
  estimateRemainingSeconds,
  type OutageRecipient,
} from '../lib/outageBroadcast.ts';
import { baileysManager } from './baileysManager.ts';

export type OutageBroadcastJobStatus =
  | 'running'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface OutageBroadcastErrorItem {
  phone: string;
  username: string;
  error: string;
  at: string;
}

export interface OutageBroadcastJobSnapshot {
  id: string;
  ownerUserId: string;
  status: OutageBroadcastJobStatus;
  targetLabel: string;
  areas: string[];
  prefixes: string[];
  allActiveClients: boolean;
  message: string;
  totalClients: number;
  totalUnique: number;
  skippedCount: number;
  duplicateCount: number;
  sentCount: number;
  failedCount: number;
  processedCount: number;
  estimatedRemainingSec: number;
  currentPhone: string | null;
  startedAt: string;
  finishedAt: string | null;
  cancelRequested: boolean;
  lastDelayMs: number | null;
  recentErrors: OutageBroadcastErrorItem[];
}

interface OutageBroadcastInternalJob extends OutageBroadcastJobSnapshot {
  recipients: OutageRecipient[];
  preferredSenderPortalUserId: string | null;
  senderCompanyName: string;
  senderTier: string;
  fallbackAdminIds: string[];
  cancelWaiters: Array<() => void>;
}

const MAX_RETAINED_JOBS = 25;
const MAX_RECENT_ERRORS = 12;

const jobs = new Map<string, OutageBroadcastInternalJob>();

function toSnapshot(job: OutageBroadcastInternalJob): OutageBroadcastJobSnapshot {
  return {
    id: job.id,
    ownerUserId: job.ownerUserId,
    status: job.status,
    targetLabel: job.targetLabel,
    areas: [...job.areas],
    prefixes: [...job.prefixes],
    allActiveClients: job.allActiveClients,
    message: job.message,
    totalClients: job.totalClients,
    totalUnique: job.totalUnique,
    skippedCount: job.skippedCount,
    duplicateCount: job.duplicateCount,
    sentCount: job.sentCount,
    failedCount: job.failedCount,
    processedCount: job.processedCount,
    estimatedRemainingSec: job.estimatedRemainingSec,
    currentPhone: job.currentPhone,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    cancelRequested: job.cancelRequested,
    lastDelayMs: job.lastDelayMs,
    recentErrors: [...job.recentErrors],
  };
}

function pruneOldJobs(): void {
  if (jobs.size <= MAX_RETAINED_JOBS) return;
  const finished = Array.from(jobs.values())
    .filter((j) => j.status !== 'running')
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  while (jobs.size > MAX_RETAINED_JOBS && finished.length > 0) {
    const oldest = finished.shift();
    if (oldest) jobs.delete(oldest.id);
  }
}

function sleepInterruptible(
  job: OutageBroadcastInternalJob,
  ms: number
): Promise<void> {
  if (job.cancelRequested || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const idx = job.cancelWaiters.indexOf(finish);
      if (idx >= 0) job.cancelWaiters.splice(idx, 1);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    job.cancelWaiters.push(finish);
  });
}

async function runSequentialQueue(
  job: OutageBroadcastInternalJob,
  supabase: SupabaseClient | null
): Promise<void> {
  try {
    for (let i = 0; i < job.recipients.length; i++) {
      if (job.cancelRequested) {
        job.status = 'cancelled';
        break;
      }

      const recipient = job.recipients[i];
      job.currentPhone = `+${recipient.normalizedPhone}`;

      const result = await baileysManager.sendOutageBroadcastMessage({
        supabase,
        normalizedPhone: recipient.normalizedPhone,
        messageBody: job.message,
        targetLabel: job.targetLabel,
        subscriberId: recipient.id,
        subscriberUsername: recipient.username || null,
        dealerId: recipient.dealerId,
        subDealerId: recipient.subDealerId,
        preferredSenderPortalUserId: job.preferredSenderPortalUserId,
        senderCompanyName: job.senderCompanyName,
        senderTier: job.senderTier,
        fallbackAdminIds: job.fallbackAdminIds,
      });

      job.processedCount += 1;
      if (result.ok && result.status === 'sent') {
        job.sentCount += 1;
      } else {
        job.failedCount += 1;
        job.recentErrors.unshift({
          phone: `+${recipient.normalizedPhone}`,
          username: recipient.username || '',
          error: result.error || 'Delivery failed',
          at: new Date().toISOString(),
        });
        if (job.recentErrors.length > MAX_RECENT_ERRORS) {
          job.recentErrors.length = MAX_RECENT_ERRORS;
        }
      }

      const remaining = Math.max(0, job.totalUnique - job.processedCount);
      job.estimatedRemainingSec = estimateRemainingSeconds(remaining);

      if (job.cancelRequested) {
        job.status = 'cancelled';
        break;
      }

      if (i < job.recipients.length - 1) {
        const delayMs = computeRandomBroadcastDelayMs();
        job.lastDelayMs = delayMs;
        await sleepInterruptible(job, delayMs);
        if (job.cancelRequested) {
          job.status = 'cancelled';
          break;
        }
      }
    }

    if (job.status === 'running') {
      job.status = job.cancelRequested ? 'cancelled' : 'completed';
    }
  } catch (err: any) {
    job.status = 'failed';
    job.recentErrors.unshift({
      phone: job.currentPhone || 'queue',
      username: '',
      error: String(err?.message || 'Unexpected broadcast queue failure'),
      at: new Date().toISOString(),
    });
  } finally {
    job.currentPhone = null;
    job.estimatedRemainingSec = 0;
    job.finishedAt = new Date().toISOString();
    const waiters = [...job.cancelWaiters];
    job.cancelWaiters = [];
    for (const w of waiters) w();
    pruneOldJobs();
  }
}

export function getActiveOutageBroadcastJobForOwner(
  ownerUserId: string
): OutageBroadcastJobSnapshot | null {
  for (const job of jobs.values()) {
    if (job.ownerUserId === ownerUserId && job.status === 'running') {
      return toSnapshot(job);
    }
  }
  return null;
}

export function getLatestOutageBroadcastJobForOwner(
  ownerUserId: string,
  includeAllForAdmin = false
): OutageBroadcastJobSnapshot | null {
  const candidates = Array.from(jobs.values()).filter(
    (j) => includeAllForAdmin || j.ownerUserId === ownerUserId
  );
  if (candidates.length === 0) return null;
  const running = candidates.find((j) => j.status === 'running');
  if (running) return toSnapshot(running);
  candidates.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return toSnapshot(candidates[0]);
}

export function getOutageBroadcastJobStatus(
  jobId: string,
  requesterUserId: string,
  isAdmin: boolean
): OutageBroadcastJobSnapshot | null {
  const job = jobs.get(jobId);
  if (!job) return null;
  if (!isAdmin && job.ownerUserId !== requesterUserId) return null;
  return toSnapshot(job);
}

export function startOutageBroadcastJob(params: {
  supabase: SupabaseClient | null;
  ownerUserId: string;
  targetLabel: string;
  areas: string[];
  prefixes: string[];
  allActiveClients: boolean;
  message: string;
  totalClients: number;
  skippedCount: number;
  duplicateCount: number;
  recipients: OutageRecipient[];
  preferredSenderPortalUserId: string | null;
  senderCompanyName: string;
  senderTier: string;
  fallbackAdminIds: string[];
}): {
  started: boolean;
  conflict?: boolean;
  job: OutageBroadcastJobSnapshot;
} {
  const existing = getActiveOutageBroadcastJobForOwner(params.ownerUserId);
  if (existing) {
    return { started: false, conflict: true, job: existing };
  }

  const jobId = `outage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const internalJob: OutageBroadcastInternalJob = {
    id: jobId,
    ownerUserId: params.ownerUserId,
    status: 'running',
    targetLabel: params.targetLabel,
    areas: [...params.areas],
    prefixes: [...params.prefixes],
    allActiveClients: params.allActiveClients,
    message: params.message,
    totalClients: params.totalClients,
    totalUnique: params.recipients.length,
    skippedCount: params.skippedCount,
    duplicateCount: params.duplicateCount,
    sentCount: 0,
    failedCount: 0,
    processedCount: 0,
    estimatedRemainingSec: estimateRemainingSeconds(params.recipients.length),
    currentPhone: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    cancelRequested: false,
    lastDelayMs: null,
    recentErrors: [],
    recipients: [...params.recipients],
    preferredSenderPortalUserId: params.preferredSenderPortalUserId,
    senderCompanyName: params.senderCompanyName,
    senderTier: params.senderTier,
    fallbackAdminIds: [...params.fallbackAdminIds],
    cancelWaiters: [],
  };

  jobs.set(jobId, internalJob);
  pruneOldJobs();

  // Detach background sequential execution so closing browser tabs never interrupts sending
  void runSequentialQueue(internalJob, params.supabase);

  return { started: true, job: toSnapshot(internalJob) };
}

export function cancelOutageBroadcastJob(params: {
  jobId?: string | null;
  requesterUserId: string;
  isAdmin: boolean;
}): OutageBroadcastJobSnapshot | null {
  let target: OutageBroadcastInternalJob | undefined;
  if (params.jobId) {
    const candidate = jobs.get(params.jobId);
    if (candidate && (params.isAdmin || candidate.ownerUserId === params.requesterUserId)) {
      target = candidate;
    }
  } else {
    target = Array.from(jobs.values()).find(
      (j) =>
        j.status === 'running' &&
        (params.isAdmin || j.ownerUserId === params.requesterUserId)
    );
  }

  if (!target) return null;

  if (target.status === 'running') {
    target.cancelRequested = true;
    const waiters = [...target.cancelWaiters];
    target.cancelWaiters = [];
    for (const w of waiters) w();
  }

  return toSnapshot(target);
}
