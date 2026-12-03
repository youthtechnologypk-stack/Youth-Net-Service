// Authentication & RBAC (Role-Based Access Control) Types

export type SystemRole =
  | 'SUPER_ADMIN'
  | 'ADMIN'
  | 'MANAGER'
  | 'AGENT'
  | 'CLIENT'
  | 'DEALER'
  | 'SUB_DEALER';
export type ResellerTierLevel = 'MASTER' | 'DEALER' | 'SUB_DEALER';
export type GisMapPermissionLevel = 'none' | 'view' | 'edit';
export type TenantStaffRole = 'OWNER' | 'MANAGER' | 'BILLING_AGENT' | 'FIELD_TECH';

export interface UserAccount {
  id: string;
  username: string; // e.g. "admin", "manager", "agent", "client", "dealer1"
  fullName: string;
  displayName?: string;
  email?: string;
  role: SystemRole;
  tenant_id?: string | null; // Multi-Tenant Commercial SaaS ISP slug (default 'youth-net')
  tenant_role?: TenantStaffRole | null; // Two-Tier SaaS staff role (OWNER, MANAGER, BILLING_AGENT, FIELD_TECH)
  passwordHash?: string; // scrypt / bcrypt hash
  password?: string; // Stored plain/temporary credential for portal access
  phone: string;
  isActive: boolean;
  area?: string; // Normalized area/coverage sector
  cashInHand?: number; // Normalized field cash in hand
  mustChangePassword?: boolean;
  linkedAgentId?: string; // Foreign key linking to FieldAgent
  linkedCustomerId?: string; // Foreign key linking to Customer
  assignedArea?: string; // Compatibility alias
  department?: string; // For Managers: NOC, Operations, Accounts, Field SLA
  cashLimit?: number; // For Agents: Cash Collection Limit in PKR
  balance?: number; // Cash in hand or user wallet balance
  base_salary?: number; // Base monthly salary compensation
  advance_balance?: number; // Outstanding advance salary balance
  grantClientPortal?: boolean; // For Clients: Grant Self-Service Portal Access
  sendWhatsAppNotice?: boolean;
  package_speed?: string; // Subscribed speed tier (e.g. "20 Mbps")
  monthly_fee?: number; // Monthly fee in PKR
  commercial_rate?: number; // Custom commercial package rate in PKR
  discount_amount?: number; // Monthly per-subscriber discount in PKR (default 0)
  package_volume_gb?: number; // FUP data limit in GB (e.g. 1500)
  cnic?: string;
  address?: string;
  permissions?: Record<string, any>; // Granular feature override flags (JSONB)
  can_access_gis_map?: boolean; // Role-based Fiber GIS & Map enable/disable flag
  gis_map_permission?: GisMapPermissionLevel; // 'none' | 'view' | 'edit'
  // Multi-Tier Reseller (Dealer & Sub-Dealer) fields
  tier_level?: ResellerTierLevel | string | null;
  parent_dealer_id?: string | null;
  dealer_id?: string | null;
  wallet_balance?: number;
  credit_limit?: number;
  bandwidth_pool_cap_mbps?: number;
  max_active_users?: number;
  can_create_subdealers?: boolean;
  company_name?: string | null;
  whatsapp_status?: string | null;
  whatsapp_phone?: string | null;
  whatsapp_auto_send?: boolean | null;
  whatsapp_support_phone?: string | null;
  allow_subdealer_whatsapp?: boolean | null;
  createdAt: string;
  lastLoginAt?: string;
}

export interface JwtTokenPayload {
  userId: string;
  username: string;
  fullName?: string;
  email: string;
  role: SystemRole;
  tenant_id?: string;
  tenantId?: string;
  tenantSlug?: string;
  tenantRole?: TenantStaffRole | 'SUPER_ADMIN' | string;
  linkedAgentId?: string;
  linkedCustomerId?: string;
  iat: number;
  exp: number;
}

export interface AuthSession {
  user: UserAccount;
  accessToken: string;
  refreshToken: string;
  expiresInSeconds: number;
}

export interface ResetCredentialPayload {
  userId: string;
  newPassword?: string;
  autoGeneratePassword?: boolean;
  mustChangePassword?: boolean;
  sendWhatsAppNotice?: boolean;
}

export interface CredentialShareDetails {
  username: string;
  temporaryPassword: string;
  portalUrl: string;
  role: SystemRole;
  phone: string;
  displayName: string;
  whatsAppPayloadText: string;
}
