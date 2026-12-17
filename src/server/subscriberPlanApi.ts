import type { Express, Request, Response } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { verifyJwtToken } from './authMiddleware.ts';
import { resolveStaffPermissions } from '../lib/staffPermissions.ts';
import type { ResellerScope } from '../lib/resellerEngine.ts';
import { getTodayPktDateKey, pktYmdToIsoTimestamp } from '../lib/dateFilter.ts';
import { normalizeToYmd, resolveInstallationAnchorDay } from '../lib/calendarMonth.ts';
import { lookupPackageTariffPrice } from '../lib/packageTariffs.ts';
import {
  isExpiryOrBlockedProfile,
  upsertOrigPkgAndExpiryComment,
} from '../lib/mikrotikProfileSync.ts';
import {
  buildScheduledAndCreditPermissionsPatch,
  computeMidCycleProRata,
  readSubscriberCreditBalance,
  readSubscriberScheduledPlan,
  validateChangePlanPayload,
} from '../lib/planChange.ts';
import {
  getWorkingInvoicesDb,
  safeInsertInvoiceRowAdaptive,
  safeInsertPaymentTransactionAdaptive,
} from './invoicesPaymentApi.ts';

interface SubscriberPlanApiDeps {
  serverSupabase: SupabaseClient;
  resolveServerResellerScope: (req: Request) => Promise<{
    scope: ResellerScope;
    caller: Record<string, any> | null;
  }>;
  isSubscriberAllowedInScope: (
    scope: ResellerScope,
    subscriberUsername: string | null | undefined,
    recordOwnerIds?: { dealer_id?: string | null; sub_dealer_id?: string | null }
  ) => boolean;
  getAllRouters: () => Promise<Array<{ id: string; name?: string }>>;
  getRouterCredentials: (routerId: string) => Promise<any>;
  updatePppoeSecretInMikrotik: (
    params: any,
    username: string,
    updates: {
      profile?: string;
      remoteAddress?: string;
      callerId?: string;
      comment?: string;
      disabled?: boolean;
    }
  ) => Promise<{ success: boolean; error?: string }>;
  kickPppoeSessionByUsername: (
    params: any,
    username: string
  ) => Promise<{ success: boolean; message?: string; error?: string }>;
  routerOSPool?: {
    execute: <T>(params: any, action: (api: any) => Promise<T>, timeoutMs?: number) => Promise<T>;
  };
}

function extractMissingColumn(err: any): string | null {
  const msg = String(err?.message || err?.details || err?.hint || '');
  const m =
    msg.match(/Could not find the ['"]([a-zA-Z0-9_]+)['"] column/i) ||
    msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+(?:of relation|does not exist)/i) ||
    msg.match(/column\s+[a-zA-Z0-9_]+\.["']?([a-zA-Z0-9_]+)["']?\s+does not exist/i) ||
    msg.match(/column\s+["']?([a-zA-Z0-9_]+)["']?\s+does not exist/i);
  return m?.[1] || null;
}

const OPTIONAL_PORTAL_USER_COLS = new Set([
  'package_rate',
  'scheduled_plan',
  'credit_balance',
  'commercial_rate',
  'monthly_fee',
  'net_balance',
  'package_speed',
  'package_name',
  'package_profile_name',
  'original_package_profile',
  'assigned_package_profile',
  'permissions',
]);

async function safeUpdatePortalUserAdaptiveServer(
  db: SupabaseClient,
  userId: string,
  payload: Record<string, any>
): Promise<{ data: any; error: any }> {
  const working: Record<string, any> = {};
  for (const [k, v] of Object.entries(payload)) {
    if (v !== undefined) working[k] = v;
  }
  let lastError: any = null;

  for (let attempt = 0; attempt < 16; attempt++) {
    if (Object.keys(working).length === 0) {
      return { data: null, error: null };
    }
    const { data, error } = await db
      .from('portal_users')
      .update(working)
      .eq('id', userId)
      .select('*')
      .maybeSingle();

    if (!error) {
      return { data, error: null };
    }

    lastError = error;
    const col = extractMissingColumn(error);
    if (col && col in working && (OPTIONAL_PORTAL_USER_COLS.has(col) || col !== 'id')) {
      delete working[col];
      continue;
    }
    break;
  }

  return { data: null, error: lastError };
}

async function safeInsertAuditLog(
  db: SupabaseClient,
  row: {
    subscriber_id?: string | null;
    username: string;
    action_type: string;
    previous_profile?: string | null;
    applied_profile?: string | null;
    triggered_by: string;
    notes: string;
    tenant_id?: string | null;
  }
): Promise<boolean> {
  const payload: Record<string, any> = {
    subscriber_id: row.subscriber_id || null,
    username: row.username,
    action_type: row.action_type,
    previous_profile: row.previous_profile || null,
    applied_profile: row.applied_profile || null,
    triggered_by: row.triggered_by,
    notes: row.notes,
    ...(row.tenant_id ? { tenant_id: row.tenant_id } : {}),
    created_at: new Date().toISOString(),
  };

  for (let attempt = 0; attempt < 5; attempt++) {
    const { error } = await db.from('expiry_audit_logs').insert([payload]);
    if (!error) return true;

    const msg = String(error.message || '').toLowerCase();
    const col = extractMissingColumn(error);
    if (col && col in payload) {
      delete payload[col];
      continue;
    }
    if (
      (msg.includes('check constraint') || String(error.code) === '23514') &&
      payload.action_type !== 'RESTORED_ON_PAYMENT'
    ) {
      payload.notes = `[${row.action_type}] ${payload.notes}`;
      payload.action_type = 'RESTORED_ON_PAYMENT';
      continue;
    }
    break;
  }
  return false;
}

export function registerSubscriberPlanApi(app: Express, deps: SubscriberPlanApiDeps): void {
  const {
    serverSupabase,
    resolveServerResellerScope,
    isSubscriberAllowedInScope,
    getAllRouters,
    getRouterCredentials,
    updatePppoeSecretInMikrotik,
    kickPppoeSessionByUsername,
    routerOSPool,
  } = deps;

  app.post('/api/subscribers/:id/change-plan', async (req: Request, res: Response) => {
    try {
      const db = await getWorkingInvoicesDb(serverSupabase);

      // 1. Authenticate caller (verify Bearer JWT when supplied, or portal headers)
      const rawAuth = String(req.headers['x-portal-auth-token'] || req.headers['authorization'] || '');
      const verifiedJwt = rawAuth.startsWith('Bearer ')
        ? verifyJwtToken(rawAuth.slice(7).trim())
        : null;
      const { scope, caller } = await resolveServerResellerScope(req);

      const effectiveCallerId = caller?.id || verifiedJwt?.userId || '';
      const effectiveCallerUsername = (caller?.username || verifiedJwt?.username || '')
        .toString()
        .trim()
        .toLowerCase();

      if (!effectiveCallerId && !effectiveCallerUsername) {
        return res.status(401).json({
          success: false,
          error: 'Authentication required to upgrade or downgrade a subscriber plan.',
        });
      }

      const actorObj = caller || {
        id: effectiveCallerId,
        username: effectiveCallerUsername,
        role: verifiedJwt?.role || 'ADMIN',
        full_name: verifiedJwt?.fullName || effectiveCallerUsername,
      };
      const perms = resolveStaffPermissions(actorObj as any);
      const roleUpper = String(actorObj.role || '').trim().toUpperCase();
      const canChangePlan =
        perms.collect_fee ||
        perms.edit_delete_invoice ||
        ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'DEALER', 'SUB_DEALER'].includes(roleUpper);

      if (!canChangePlan) {
        return res.status(403).json({
          success: false,
          error: 'Permission Denied: Fee collection or billing modification permission is required.',
        });
      }

      // 2. Validate request body
      const parsed = validateChangePlanPayload(req.body || {});
      if (parsed.ok === false) {
        return res.status(400).json({ success: false, error: parsed.error });
      }
      const {
        targetPackage,
        targetRate,
        timing,
        adjustmentMode,
        paymentMethod,
        paymentDate,
        disconnectSession,
        routerId,
        notes,
      } = parsed.data;

      if (isExpiryOrBlockedProfile(targetPackage)) {
        return res.status(400).json({
          success: false,
          error: `"${targetPackage}" is a restricted/expiry pool and cannot be assigned as a service package.`,
        });
      }

      // 3. Lookup subscriber by UUID id or username
      const rawParam = String(req.params.id || '').trim();
      if (!rawParam || rawParam.length > 100) {
        return res.status(400).json({ success: false, error: 'Invalid subscriber identifier.' });
      }

      const isUuid =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(rawParam);

      let subscriber: Record<string, any> | null = null;
      if (isUuid) {
        const { data, error } = await db
          .from('portal_users')
          .select('*')
          .eq('id', rawParam)
          .maybeSingle();
        if (error) {
          return res.status(500).json({ success: false, error: error.message });
        }
        subscriber = data || null;
      }

      if (!subscriber) {
        const cleanUname = rawParam.replace(/^@+/, '').toLowerCase();
        const { data, error } = await db
          .from('portal_users')
          .select('*')
          .ilike('username', cleanUname)
          .limit(1)
          .maybeSingle();
        if (error) {
          return res.status(500).json({ success: false, error: error.message });
        }
        subscriber = data || null;
      }

      if (!subscriber || !subscriber.id) {
        return res.status(404).json({ success: false, error: 'Subscriber not found in database.' });
      }

      const subUsername = String(subscriber.username || '').trim().toLowerCase();
      if (
        !isSubscriberAllowedInScope(scope, subUsername, {
          dealer_id: subscriber.dealer_id,
          sub_dealer_id: subscriber.sub_dealer_id,
        })
      ) {
        return res.status(403).json({
          success: false,
          error: 'Access Denied: Subscriber is outside your Dealer / Sub-Dealer scope.',
        });
      }

      const currentPackageName =
        String(
          subscriber.original_package_profile ||
            subscriber.package_profile_name ||
            subscriber.package_name ||
            subscriber.package_speed ||
            'Standard'
        ).trim() || 'Standard';

      const currentRate =
        Number(subscriber.package_rate) > 0
          ? Number(subscriber.package_rate)
          : Number(subscriber.commercial_rate) > 0
            ? Number(subscriber.commercial_rate)
            : Number(subscriber.monthly_fee) > 0
              ? Number(subscriber.monthly_fee)
              : lookupPackageTariffPrice(currentPackageName).pricePkr;

      const effectiveTargetRate =
        targetRate > 0 ? targetRate : lookupPackageTariffPrice(targetPackage).pricePkr;
      const todayYmd = getTodayPktDateKey();
      const expiryRaw = subscriber.expiry_date || subscriber.next_billing_date || null;
      const expiryYmd = normalizeToYmd(expiryRaw);
      const billingDay = resolveInstallationAnchorDay({
        installationDate: subscriber.installation_date,
        billingAnchorDay: subscriber.billing_anchor_day || subscriber.billing_day,
        createdAt: subscriber.created_at,
        expiryDate: expiryYmd,
        fallbackDate: todayYmd,
      });

      const proRata = computeMidCycleProRata({
        currentPackageName,
        currentRate,
        targetPackageName: targetPackage,
        targetRate: effectiveTargetRate,
        expiryDateRaw: expiryRaw,
        todayYmd,
        billingDay,
      });

      const performedBy = String(
        actorObj.full_name || actorObj.username || effectiveCallerUsername || 'NOC Admin'
      ).trim();

      // 4A. SCHEDULE ON NEXT RENEWAL
      if (timing === 'SCHEDULE_NEXT_RENEWAL') {
        const currentCredit = readSubscriberCreditBalance(subscriber);
        const nextPermissions = buildScheduledAndCreditPermissionsPatch(subscriber.permissions, {
          scheduledPlan: targetPackage,
          scheduledPlanRate: effectiveTargetRate,
          creditBalance: currentCredit,
        });

        const { data: updatedUser, error: updErr } = await safeUpdatePortalUserAdaptiveServer(
          db,
          subscriber.id,
          {
            scheduled_plan: targetPackage,
            permissions: nextPermissions,
          }
        );

        if (updErr) {
          return res.status(500).json({ success: false, error: updErr.message });
        }

        const auditNote =
          notes ||
          `Scheduled next-renewal plan change for @${subUsername}: ${currentPackageName} (Rs. ${currentRate.toLocaleString()}) -> ${targetPackage} (Rs. ${effectiveTargetRate.toLocaleString()}). Will apply on next cycle.`;

        await safeInsertAuditLog(db, {
          subscriber_id: subscriber.id,
          username: subUsername,
          action_type: 'PLAN_CHANGE_SCHEDULED',
          previous_profile: currentPackageName,
          applied_profile: targetPackage,
          triggered_by: performedBy,
          notes: auditNote,
          tenant_id: subscriber.tenant_id || null,
        });

        return res.json({
          success: true,
          mode: 'SCHEDULE_NEXT_RENEWAL',
          data: {
            subscriber: updatedUser || {
              ...subscriber,
              scheduled_plan: targetPackage,
              permissions: nextPermissions,
            },
            previousPackage: currentPackageName,
            previousRate: currentRate,
            targetPackage,
            targetRate: effectiveTargetRate,
            scheduledPlan: targetPackage,
            proRata,
            mikrotikSynced: false,
            sessionKicked: false,
            invoice: null,
            creditAdded: 0,
            creditBalance: currentCredit,
            message: `Scheduled "${targetPackage}" for @${subUsername} on next renewal.`,
          },
        });
      }

      // 4B. IMMEDIATE MID-CYCLE CHANGE
      const existingCredit = readSubscriberCreditBalance(subscriber);
      let newCreditBalance = existingCredit;
      let creditAdded = 0;
      let createdInvoice: any = null;
      let createdPaymentTx: any = null;
      let adjustmentLabel = 'No billing adjustment';

      if (proRata.proRataAmount > 0) {
        if (adjustmentMode === 'GENERATE_DUE' || adjustmentMode === 'MARK_PAID_NOW') {
          const isPaidNow = adjustmentMode === 'MARK_PAID_NOW';
          const compactYm = todayYmd.slice(0, 7).replace('-', '');
          const invoiceNo = `INV-ADJ-${compactYm}-${Math.floor(1000 + Math.random() * 9000)}`;
          const adjNotes =
            notes ||
            `Upgrade Pro-Rata: ${currentPackageName} -> ${targetPackage} (${proRata.remainingDays} days remaining of ${proRata.daysInCycle}-day cycle)`;

          const paidIso = isPaidNow ? pktYmdToIsoTimestamp(paymentDate) : undefined;
          const invoicePayload: Record<string, any> = {
            invoice_no: invoiceNo,
            subscriber_username: subUsername,
            amount: proRata.proRataAmount,
            base_amount: proRata.proRataAmount,
            discount_amount: 0,
            net_amount: proRata.proRataAmount,
            auto_generated: false,
            paid_amount: isPaidNow ? proRata.proRataAmount : 0,
            status: isPaidNow ? 'PAID' : 'DUE',
            due_date: todayYmd,
            billing_month: todayYmd.slice(0, 7),
            cycle_day: billingDay || Number(todayYmd.slice(8, 10)) || 1,
            package_profile: targetPackage,
            package_name: targetPackage,
            notes: adjNotes,
            dealer_id: subscriber.dealer_id || null,
            sub_dealer_id: subscriber.sub_dealer_id || null,
            created_by_id: effectiveCallerId || null,
            tenant_id: subscriber.tenant_id || 'youth-net',
            ...(isPaidNow
              ? {
                  payment_date: paymentDate,
                  paid_at: paidIso,
                  payment_method: paymentMethod,
                }
              : {}),
            created_at: new Date().toISOString(),
          };

          const invInsert = await safeInsertInvoiceRowAdaptive(db, invoicePayload);
          if (invInsert.error) {
            return res.status(500).json({
              success: false,
              error: invInsert.error.message || 'Failed to create pro-rata adjustment invoice.',
            });
          }
          createdInvoice = invInsert.data;

          if (isPaidNow && createdInvoice?.id) {
            const txRes = await safeInsertPaymentTransactionAdaptive(db, {
              invoice_id: createdInvoice.id,
              subscriber_username: subUsername,
              collected_by_id: effectiveCallerId || null,
              collected_by_name: performedBy,
              amount_paid: proRata.proRataAmount,
              payment_mode: paymentMethod,
              payment_date: paidIso,
              notes: `Mid-cycle upgrade pro-rata settled on ${paymentDate}: #${invoiceNo} (${paymentMethod})`,
              tenant_id: subscriber.tenant_id || 'youth-net',
            });
            createdPaymentTx = txRes.data || null;
          }

          adjustmentLabel = isPaidNow
            ? `Pro-rata invoice #${invoiceNo} (Rs. ${proRata.proRataAmount.toLocaleString()}) marked PAID on ${paymentDate}`
            : `Pro-rata DUE invoice #${invoiceNo} (Rs. ${proRata.proRataAmount.toLocaleString()}) generated`;
        } else {
          adjustmentLabel = `Upgrade pro-rata difference (Rs. ${proRata.proRataAmount.toLocaleString()}) waived`;
        }
      } else if (proRata.proRataAmount < 0) {
        if (adjustmentMode === 'CARRY_FORWARD_CREDIT') {
          creditAdded = proRata.absProRataAmount;
          newCreditBalance = existingCredit + creditAdded;
          adjustmentLabel = `Carry-forward credit +Rs. ${creditAdded.toLocaleString()} added (New credit balance: Rs. ${newCreditBalance.toLocaleString()})`;
        } else {
          adjustmentLabel = `Downgrade applied with no carry-forward refund`;
        }
      }

      // 5. Update portal_users with new package + rate + cleared scheduled_plan + credit_balance
      const currentScheduled = readSubscriberScheduledPlan(subscriber);
      const nextPermissions = buildScheduledAndCreditPermissionsPatch(subscriber.permissions, {
        scheduledPlan: null,
        scheduledPlanRate: null,
        creditBalance: newCreditBalance,
      });

      const userUpdatePayload: Record<string, any> = {
        package_name: targetPackage,
        package_profile_name: targetPackage,
        original_package_profile: targetPackage,
        assigned_package_profile: targetPackage,
        package_speed: targetPackage,
        package_rate: effectiveTargetRate,
        monthly_fee: effectiveTargetRate,
        commercial_rate: effectiveTargetRate,
        scheduled_plan: null,
        credit_balance: newCreditBalance,
        permissions: nextPermissions,
      };

      const { data: updatedUser, error: userUpdErr } = await safeUpdatePortalUserAdaptiveServer(
        db,
        subscriber.id,
        userUpdatePayload
      );

      if (userUpdErr) {
        return res.status(500).json({ success: false, error: userUpdErr.message });
      }

      // 6. Update MikroTik /ppp/secret profile + comment (ORIG_PKG & EXPIRY) and disconnect active session
      let mikrotikSynced = false;
      let sessionKicked = false;
      let mikrotikWarning: string | null = null;

      try {
        let creds: any = null;
        if (routerId) {
          creds = await getRouterCredentials(routerId);
        }
        if (!creds) {
          const allRouters = await getAllRouters();
          if (allRouters.length > 0) {
            creds = await getRouterCredentials(allRouters[0].id);
          }
        }

        if (creds && creds.host) {
          let existingComment = '';
          if (routerOSPool) {
            try {
              const found = await Promise.race([
                routerOSPool.execute(
                  creds,
                  async (api) => {
                    const secrets: any = await api.write('/ppp/secret/print');
                    if (Array.isArray(secrets)) {
                      return secrets.find(
                        (s: any) => String(s?.name || '').trim().toLowerCase() === subUsername
                      );
                    }
                    return null;
                  },
                  4000
                ),
                new Promise<null>((resolve) => setTimeout(() => resolve(null), 4000)),
              ]);
              if (found?.comment) existingComment = String(found.comment);
            } catch {
              // Ignore pre-read failure and proceed with constructed comment
            }
          }

          if (!existingComment) {
            existingComment = [subscriber.full_name || subUsername, subscriber.phone || '', subscriber.area || '']
              .filter(Boolean)
              .join(' | ');
          }

          const updatedComment = upsertOrigPkgAndExpiryComment(existingComment, {
            profileName: targetPackage,
            expiryYmd,
          });

          const mkUpdate = await Promise.race([
            updatePppoeSecretInMikrotik(creds, subUsername, {
              profile: targetPackage,
              ...(updatedComment ? { comment: updatedComment } : {}),
            }),
            new Promise<{ success: boolean; error?: string }>((resolve) =>
              setTimeout(() => resolve({ success: false, error: 'RouterOS timeout' }), 5000)
            ),
          ]);

          if (mkUpdate.success) {
            mikrotikSynced = true;
            if (disconnectSession) {
              const kickRes = await Promise.race([
                kickPppoeSessionByUsername(creds, subUsername),
                new Promise<{ success: boolean; error?: string }>((resolve) =>
                  setTimeout(() => resolve({ success: false, error: 'Kick timeout' }), 4000)
                ),
              ]);
              sessionKicked = Boolean(kickRes?.success);
            }
          } else {
            mikrotikWarning = mkUpdate.error || 'MikroTik secret update timed out.';
          }
        } else {
          mikrotikWarning = 'No active MikroTik NAS credentials configured.';
        }
      } catch (mkErr: any) {
        mikrotikWarning = mkErr?.message || 'MikroTik router unreachable.';
      }

      // 7. Insert activity/audit log
      const actionTag =
        proRata.direction === 'UPGRADE'
          ? 'PLAN_UPGRADED'
          : proRata.direction === 'DOWNGRADE'
            ? 'PLAN_DOWNGRADED'
            : 'PLAN_CHANGED';

      const auditNote = [
        `Mid-cycle ${proRata.direction.toLowerCase()} for @${subUsername}: ${currentPackageName} (Rs. ${currentRate.toLocaleString()}) -> ${targetPackage} (Rs. ${effectiveTargetRate.toLocaleString()})`,
        `${proRata.remainingDays}/${proRata.daysInCycle} days left`,
        adjustmentLabel,
        currentScheduled ? `Replaced prior scheduled plan (${currentScheduled})` : '',
        mikrotikSynced
          ? `MikroTik secret updated${sessionKicked ? ' & PPPoE session disconnected' : ''}`
          : mikrotikWarning
            ? `MikroTik sync pending (${mikrotikWarning})`
            : '',
        notes || '',
      ]
        .filter(Boolean)
        .join(' | ');

      await safeInsertAuditLog(db, {
        subscriber_id: subscriber.id,
        username: subUsername,
        action_type: actionTag,
        previous_profile: currentPackageName,
        applied_profile: targetPackage,
        triggered_by: performedBy,
        notes: auditNote,
        tenant_id: subscriber.tenant_id || null,
      });

      return res.json({
        success: true,
        mode: 'IMMEDIATE',
        data: {
          subscriber: updatedUser || {
            ...subscriber,
            ...userUpdatePayload,
          },
          previousPackage: currentPackageName,
          previousRate: currentRate,
          targetPackage,
          targetRate: effectiveTargetRate,
          scheduledPlan: null,
          proRata,
          mikrotikSynced,
          sessionKicked,
          mikrotikWarning,
          invoice: createdInvoice,
          paymentTransaction: createdPaymentTx,
          creditAdded,
          creditBalance: newCreditBalance,
          adjustmentSummary: adjustmentLabel,
          message: `Plan changed from "${currentPackageName}" to "${targetPackage}" for @${subUsername}. ${adjustmentLabel}.`,
        },
      });
    } catch (err: any) {
      return res.status(500).json({
        success: false,
        error: err?.message || 'Failed to execute subscriber plan change.',
      });
    }
  });
}
