import { RowDataPacket, ResultSetHeader } from 'mysql2';
import pool from '../../config/db.config.js';

export const CURRENT_TERMS_VERSION = '2027-01-01';

export type PlanType = 'pilot_60d' | 'monthly' | 'annual' | 'enterprise';
export type PaymentStatus = 'current' | 'overdue_grace' | 'overdue_15d' | 'waived';

export interface ComplianceUpdateInput {
    terms_version?: string;
    terms_accepted_at?: string | null;
    plan_type?: PlanType;
    order_form_ref?: string | null;
    auto_renewal?: boolean;
    dpa_signed?: boolean;
    payment_status?: PaymentStatus;
    overdue_since?: string | null;
    registry_token_revoked?: boolean;
    termination_date?: string | null;
    deletion_confirmed_at?: string | null;
    breach_notice_at?: string | null;
    compliance_notes?: string | null;
}

function toSqlDateTime(value: string | null | undefined): string | null {
    if (!value) return null;
    const d = new Date(value);
    if (isNaN(d.getTime())) return null;
    return d.toISOString().slice(0, 19).replace('T', ' ');
}

function addDaysSqlDateTime(value: string | null | undefined, days: number): string | null {
    if (!value) return null;
    const d = new Date(value);
    if (isNaN(d.getTime())) return null;
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 19).replace('T', ' ');
}

export const ComplianceModel = {
    async ensureTableReady(connection: any) {
        await connection.query(`
            CREATE TABLE IF NOT EXISTS client_compliance (
                client_id VARCHAR(32) PRIMARY KEY,
                terms_version VARCHAR(32) DEFAULT '2027-01-01',
                terms_accepted_at DATETIME NULL,
                plan_type ENUM('pilot_60d', 'monthly', 'annual', 'enterprise') DEFAULT 'pilot_60d',
                order_form_ref VARCHAR(120) NULL,
                auto_renewal TINYINT(1) DEFAULT 1,
                dpa_signed TINYINT(1) DEFAULT 0,
                payment_status ENUM('current', 'overdue_grace', 'overdue_15d', 'waived') DEFAULT 'current',
                overdue_since DATETIME NULL,
                registry_token_revoked TINYINT(1) DEFAULT 0,
                termination_date DATETIME NULL,
                deletion_due_at DATETIME NULL,
                deletion_confirmed_at DATETIME NULL,
                breach_notice_at DATETIME NULL,
                compliance_notes TEXT NULL,
                updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
                INDEX idx_compliance_payment (payment_status),
                INDEX idx_compliance_deletion_due (deletion_due_at)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
        `);
    },

    async getOverview(hours = 720) {
        const safeHours = Math.min(2160, Math.max(1, Number(hours) || 720));
        let connection;
        try {
            connection = await pool.getConnection();
            await this.ensureTableReady(connection);

            // 1. All clients joined with compliance record + license summary
            const [clients] = await connection.query<RowDataPacket[]>(`
                SELECT
                    c.id AS client_id,
                    c.org_name,
                    c.contact_name,
                    c.email,
                    c.status AS client_status,
                    c.created_at AS client_created_at,
                    COALESCE(cc.terms_version, ?) AS terms_version,
                    cc.terms_accepted_at,
                    COALESCE(cc.plan_type, 'pilot_60d') AS plan_type,
                    cc.order_form_ref,
                    COALESCE(cc.auto_renewal, 1) AS auto_renewal,
                    COALESCE(cc.dpa_signed, 0) AS dpa_signed,
                    COALESCE(cc.payment_status, 'current') AS payment_status,
                    cc.overdue_since,
                    COALESCE(cc.registry_token_revoked, 0) AS registry_token_revoked,
                    cc.termination_date,
                    cc.deletion_due_at,
                    cc.deletion_confirmed_at,
                    cc.breach_notice_at,
                    cc.compliance_notes,
                    cc.updated_at AS compliance_updated_at,
                    COALESCE(l_stats.total_licenses, 0) AS total_licenses,
                    COALESCE(l_stats.active_licenses, 0) AS active_licenses,
                    COALESCE(l_stats.revoked_licenses, 0) AS revoked_licenses,
                    COALESCE(l_stats.suspended_licenses, 0) AS suspended_licenses,
                    COALESCE(l_stats.expired_licenses, 0) AS expired_licenses,
                    l_stats.nearest_expiry,
                    l_stats.last_validated_at
                FROM clients c
                LEFT JOIN client_compliance cc ON c.id = cc.client_id
                LEFT JOIN (
                    SELECT
                        client_id,
                        COUNT(*) AS total_licenses,
                        SUM(CASE WHEN status = 'active' AND expiry_date > NOW() THEN 1 ELSE 0 END) AS active_licenses,
                        SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END) AS revoked_licenses,
                        SUM(CASE WHEN status = 'suspended' THEN 1 ELSE 0 END) AS suspended_licenses,
                        SUM(CASE WHEN status = 'expired' OR (status = 'active' AND expiry_date <= NOW()) THEN 1 ELSE 0 END) AS expired_licenses,
                        MIN(CASE WHEN status = 'active' THEN expiry_date ELSE NULL END) AS nearest_expiry,
                        MAX(last_validated_at) AS last_validated_at
                    FROM licenses
                    GROUP BY client_id
                ) l_stats ON c.id = l_stats.client_id
                ORDER BY
                    (cc.payment_status = 'overdue_15d') DESC,
                    (cc.deletion_due_at IS NOT NULL AND cc.deletion_confirmed_at IS NULL) DESC,
                    (cc.breach_notice_at IS NOT NULL) DESC,
                    c.created_at DESC
            `, [CURRENT_TERMS_VERSION]);

            // 2. Real Section 5 / Terms violation signals from usage_logs
            const [violations] = await connection.query<RowDataPacket[]>(`
                SELECT
                    u.id,
                    u.client_id,
                    u.license_id,
                    u.ip_address,
                    u.metadata,
                    u.created_at,
                    c.org_name,
                    l.license_key
                FROM usage_logs u
                LEFT JOIN clients c ON u.client_id = c.id
                LEFT JOIN licenses l ON u.license_id = l.id
                WHERE u.action_type = 'ping'
                  AND u.status = 'failed'
                  AND u.created_at >= DATE_SUB(NOW(), INTERVAL ? HOUR)
                ORDER BY u.created_at DESC
                LIMIT 100
            `, [safeHours]);

            const parsedViolations = violations.map((v: any) => {
                let meta: Record<string, any> = {};
                if (typeof v.metadata === 'string') {
                    try { meta = JSON.parse(v.metadata); } catch { meta = {}; }
                } else if (v.metadata && typeof v.metadata === 'object') {
                    meta = v.metadata;
                }
                const reason = String(meta.reason || meta.error || 'Denied ping');
                let category: 'section_5_security' | 'license_lifecycle' | 'other' = 'other';
                if (/replay|hwid|unknown license key|missing|short hwid|blocked|limit reached/i.test(reason)) {
                    category = 'section_5_security';
                } else if (/revoked|suspended|expired|inactive/i.test(reason)) {
                    category = 'license_lifecycle';
                }
                return {
                    id: v.id,
                    client_id: v.client_id,
                    license_id: v.license_id,
                    org_name: v.org_name || 'Unrecognized / External',
                    license_key: v.license_key || meta.license_key_attempted || '—',
                    ip_address: v.ip_address || '—',
                    reason,
                    category,
                    hwid: meta.hwid || meta.machine_id || null,
                    created_at: v.created_at
                };
            });

            // 3. Summary metrics
            const totalClients = clients.length;
            let termsAcceptedCount = 0;
            let dpaSignedCount = 0;
            let overdue15dCount = 0;
            let deletionPendingCount = 0;
            let tokenRevokePendingCount = 0;
            let breachActiveCount = 0;

            const actionQueue: any[] = [];
            const nowMs = Date.now();

            const normalizedClients = clients.map((row: any) => {
                const termsAccepted = Boolean(row.terms_accepted_at);
                const dpaSigned = Boolean(row.dpa_signed);
                const autoRenewal = Boolean(row.auto_renewal);
                const tokenRevoked = Boolean(row.registry_token_revoked);
                const hasTermination = Boolean(row.termination_date);
                const deletionConfirmed = Boolean(row.deletion_confirmed_at);
                const hasRevokedLicense = Number(row.revoked_licenses) > 0;

                if (termsAccepted) termsAcceptedCount++;
                if (dpaSigned) dpaSignedCount++;
                if (row.payment_status === 'overdue_15d') overdue15dCount++;
                if (row.breach_notice_at) breachActiveCount++;

                let deletionDaysLeft: number | null = null;
                if (row.deletion_due_at) {
                    deletionDaysLeft = Math.ceil((new Date(row.deletion_due_at).getTime() - nowMs) / (1000 * 60 * 60 * 24));
                    if (!deletionConfirmed) deletionPendingCount++;
                }

                let cureDaysLeft: number | null = null;
                if (row.breach_notice_at) {
                    const cureDue = new Date(row.breach_notice_at).getTime() + 30 * 24 * 60 * 60 * 1000;
                    cureDaysLeft = Math.ceil((cureDue - nowMs) / (1000 * 60 * 60 * 24));
                }

                const needsTokenRevoke = (hasTermination || hasRevokedLicense) && !tokenRevoked;
                if (needsTokenRevoke) tokenRevokePendingCount++;

                // Build actionable queue items strictly tied to Terms clauses
                const triggers: string[] = [];
                if (row.payment_status === 'overdue_15d') {
                    triggers.push('Sec 7: Payment >15d overdue (suspension eligible)');
                }
                if (row.breach_notice_at) {
                    triggers.push(`Sec 13: Breach cure (${cureDaysLeft !== null ? (cureDaysLeft >= 0 ? `${cureDaysLeft}d left` : `${Math.abs(cureDaysLeft)}d past due`) : 'active'})`);
                }
                if (row.deletion_due_at && !deletionConfirmed) {
                    triggers.push(`Sec 13: Image deletion due (${deletionDaysLeft !== null ? (deletionDaysLeft >= 0 ? `${deletionDaysLeft}d left` : `${Math.abs(deletionDaysLeft)}d overdue`) : 'pending'})`);
                }
                if (needsTokenRevoke) {
                    triggers.push('Sec 13: Revoke GHCR pull token');
                }

                const normalized = {
                    client_id: row.client_id,
                    org_name: row.org_name,
                    contact_name: row.contact_name,
                    email: row.email,
                    client_status: row.client_status,
                    terms_version: row.terms_version || CURRENT_TERMS_VERSION,
                    terms_accepted_at: row.terms_accepted_at,
                    plan_type: row.plan_type || 'pilot_60d',
                    order_form_ref: row.order_form_ref || '',
                    auto_renewal: autoRenewal,
                    dpa_signed: dpaSigned,
                    payment_status: row.payment_status || 'current',
                    overdue_since: row.overdue_since,
                    registry_token_revoked: tokenRevoked,
                    termination_date: row.termination_date,
                    deletion_due_at: row.deletion_due_at,
                    deletion_confirmed_at: row.deletion_confirmed_at,
                    deletion_days_left: deletionDaysLeft,
                    breach_notice_at: row.breach_notice_at,
                    cure_days_left: cureDaysLeft,
                    compliance_notes: row.compliance_notes || '',
                    compliance_updated_at: row.compliance_updated_at,
                    total_licenses: Number(row.total_licenses || 0),
                    active_licenses: Number(row.active_licenses || 0),
                    revoked_licenses: Number(row.revoked_licenses || 0),
                    suspended_licenses: Number(row.suspended_licenses || 0),
                    expired_licenses: Number(row.expired_licenses || 0),
                    nearest_expiry: row.nearest_expiry,
                    last_validated_at: row.last_validated_at,
                    action_triggers: triggers
                };

                if (triggers.length > 0) {
                    actionQueue.push(normalized);
                }
                return normalized;
            });

            const securitySignalsCount = parsedViolations.filter(v => v.category === 'section_5_security').length;

            return {
                terms_version: CURRENT_TERMS_VERSION,
                terms_url: 'https://cortexco.in/terms',
                window_hours: safeHours,
                summary: {
                    total_clients: totalClients,
                    terms_accepted: termsAcceptedCount,
                    dpa_signed: dpaSignedCount,
                    overdue_15d: overdue15dCount,
                    deletion_pending: deletionPendingCount,
                    token_revoke_pending: tokenRevokePendingCount,
                    breach_active: breachActiveCount,
                    security_signals: securitySignalsCount,
                    total_denials: parsedViolations.length
                },
                action_queue: actionQueue,
                clients: normalizedClients,
                violations: parsedViolations
            };
        } finally {
            if (connection) connection.release();
        }
    },

    async upsert(clientId: string, input: ComplianceUpdateInput) {
        let connection;
        try {
            connection = await pool.getConnection();
            await this.ensureTableReady(connection);

            const [existingClient] = await connection.query<RowDataPacket[]>(
                'SELECT id FROM clients WHERE id = ? LIMIT 1',
                [clientId]
            );
            if (!existingClient || existingClient.length === 0) {
                throw new Error('Client not found');
            }

            const allowedPlans = new Set<PlanType>(['pilot_60d', 'monthly', 'annual', 'enterprise']);
            const allowedPayments = new Set<PaymentStatus>(['current', 'overdue_grace', 'overdue_15d', 'waived']);

            const termsVersion = (input.terms_version || CURRENT_TERMS_VERSION).trim().slice(0, 32);
            const planType: PlanType = input.plan_type && allowedPlans.has(input.plan_type) ? input.plan_type : 'pilot_60d';
            const paymentStatus: PaymentStatus = input.payment_status && allowedPayments.has(input.payment_status) ? input.payment_status : 'current';

            const termsAcceptedAt = toSqlDateTime(input.terms_accepted_at);
            const overdueSince = toSqlDateTime(input.overdue_since);
            const terminationDate = toSqlDateTime(input.termination_date);
            // Section 13: Customer must delete container images within 15 days after termination
            const deletionDueAt = terminationDate ? addDaysSqlDateTime(input.termination_date, 15) : null;
            const deletionConfirmedAt = toSqlDateTime(input.deletion_confirmed_at);
            const breachNoticeAt = toSqlDateTime(input.breach_notice_at);
            const orderFormRef = input.order_form_ref ? String(input.order_form_ref).trim().slice(0, 120) : null;
            const complianceNotes = input.compliance_notes ? String(input.compliance_notes).trim().slice(0, 4000) : null;
            const autoRenewal = input.auto_renewal === false ? 0 : 1;
            const dpaSigned = input.dpa_signed ? 1 : 0;
            const registryTokenRevoked = input.registry_token_revoked ? 1 : 0;

            await connection.query<ResultSetHeader>(`
                INSERT INTO client_compliance (
                    client_id,
                    terms_version,
                    terms_accepted_at,
                    plan_type,
                    order_form_ref,
                    auto_renewal,
                    dpa_signed,
                    payment_status,
                    overdue_since,
                    registry_token_revoked,
                    termination_date,
                    deletion_due_at,
                    deletion_confirmed_at,
                    breach_notice_at,
                    compliance_notes
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON DUPLICATE KEY UPDATE
                    terms_version = VALUES(terms_version),
                    terms_accepted_at = VALUES(terms_accepted_at),
                    plan_type = VALUES(plan_type),
                    order_form_ref = VALUES(order_form_ref),
                    auto_renewal = VALUES(auto_renewal),
                    dpa_signed = VALUES(dpa_signed),
                    payment_status = VALUES(payment_status),
                    overdue_since = VALUES(overdue_since),
                    registry_token_revoked = VALUES(registry_token_revoked),
                    termination_date = VALUES(termination_date),
                    deletion_due_at = VALUES(deletion_due_at),
                    deletion_confirmed_at = VALUES(deletion_confirmed_at),
                    breach_notice_at = VALUES(breach_notice_at),
                    compliance_notes = VALUES(compliance_notes)
            `, [
                clientId,
                termsVersion,
                termsAcceptedAt,
                planType,
                orderFormRef,
                autoRenewal,
                dpaSigned,
                paymentStatus,
                overdueSince,
                registryTokenRevoked,
                terminationDate,
                deletionDueAt,
                deletionConfirmedAt,
                breachNoticeAt,
                complianceNotes
            ]);

            const [saved] = await connection.query<RowDataPacket[]>(
                'SELECT * FROM client_compliance WHERE client_id = ? LIMIT 1',
                [clientId]
            );
            return saved[0] || null;
        } finally {
            if (connection) connection.release();
        }
    }
};
