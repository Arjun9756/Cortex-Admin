import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import pool from '../../config/db.config.js';
import env from '../../config/env.config.js';
import { RowDataPacket } from 'mysql2';
import { snowflake } from '../../utils/SnowFlakeIdGenerator.js';
import { requireAdmin } from '../../middleware/auth.middleware.js';
import { buildClickUpAuthorizeUrl, exchangeClickUpCode } from './providers/clickup.provider.js';

export type OAuthProvider = 'github' | 'slack' | 'jira' | 'clickup';
const SUPPORTED_PROVIDERS: readonly OAuthProvider[] = ['github', 'slack', 'jira', 'clickup'];
const MAX_IN_MEMORY_ENTRIES = 10_000;

export function isSupportedProvider(value: string): value is OAuthProvider {
    return (SUPPORTED_PROVIDERS as readonly string[]).includes(value);
}

/**
 * Constant-time string comparison to prevent timing side-channel leaks.
 */
export function timingSafeStringEqual(a: string, b: string): boolean {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) {
        return false;
    }
    return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Serializes a value safely for embedding inside an HTML <script> block,
 * neutralizing `</script>`, `<!--`, and Unicode line separators.
 */
export function safeJsonForScript(value: unknown): string {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

/**
 * Validates and sanitizes client return URLs to prevent javascript:/data: XSS
 * and credential-in-URL phishing.
 */
export function sanitizeReturnUrl(rawUrl: unknown): string {
    if (typeof rawUrl !== 'string') return 'http://localhost:5173';
    const trimmed = rawUrl.trim();
    if (!trimmed || trimmed.length > 2048) return 'http://localhost:5173';
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            return 'http://localhost:5173';
        }
        if (parsed.username || parsed.password) {
            return 'http://localhost:5173';
        }
        parsed.searchParams.delete('claim_ticket');
        parsed.searchParams.delete('error');
        parsed.searchParams.delete('code');
        parsed.searchParams.delete('state');
        return parsed.toString();
    } catch {
        return 'http://localhost:5173';
    }
}

/**
 * Validates client webhook URLs (requires https:, or http: for localhost/127.0.0.1 only).
 */
export function validateWebhookUrl(rawUrl: unknown): string | null {
    if (typeof rawUrl !== 'string') return null;
    const trimmed = rawUrl.trim().replace(/\/+$/, '');
    if (!trimmed || trimmed.length > 500) return null;
    try {
        const parsed = new URL(trimmed);
        if (parsed.username || parsed.password) return null;
        if (parsed.protocol === 'https:') return parsed.toString().replace(/\/+$/, '');
        if (parsed.protocol === 'http:' && (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1')) {
            return parsed.toString().replace(/\/+$/, '');
        }
        return null;
    } catch {
        return null;
    }
}

function enforceMapCapacity<K, V>(map: Map<K, V>, maxEntries = MAX_IN_MEMORY_ENTRIES): void {
    while (map.size >= maxEntries) {
        const oldestKey = map.keys().next().value;
        if (oldestKey === undefined) break;
        map.delete(oldestKey);
    }
}

// Store temporary OAuth states (10 min TTL)
interface OAuthStateInfo {
    provider: OAuthProvider;
    licenseKey: string;
    clientId: string;
    returnUrl: string;
    createdAt: number;
}
const authStates = new Map<string, OAuthStateInfo>();

// Store short-lived single-use claim tickets (60s TTL)
interface ClaimTicketInfo {
    ticket: string;
    licenseKey: string;
    provider: OAuthProvider;
    accessToken: string;
    refreshToken?: string | null;
    expiresAt?: Date | null;
    scopes: string[];
    accountId: string;
    accountName: string;
    accountEmail: string;
    metadata?: {
        cloudId?: string;
        siteName?: string;
        siteUrl?: string;
        teamId?: string;
        teamName?: string;
        [key: string]: any;
    };
    signingSecret?: string | null;
    createdAt: number;
}
const claimTickets = new Map<string, ClaimTicketInfo>();

// Cleanup helpers
function cleanExpired() {
    const now = Date.now();
    for (const [state, info] of authStates.entries()) {
        if (now - info.createdAt > 600000) authStates.delete(state);
    }
    for (const [ticket, info] of claimTickets.entries()) {
        if (now - info.createdAt > 60000) claimTickets.delete(ticket);
    }
}
setInterval(cleanExpired, 30000).unref();

// Production-grade Dynamic Base URL resolution (Host Header & Proxy Aware)
function getBaseUrl(req: Request): string {
    // 1. If request is coming from or explicitly targeting admin.cortexco.in
    const rawHost = (req.headers['x-forwarded-host'] as string) || req.get('host') || '';
    const firstHost = rawHost.split(',')[0]?.trim().toLowerCase() || '';
    if (firstHost.includes('admin.cortexco.in') || firstHost.includes('cortexco.in')) {
        return 'https://admin.cortexco.in';
    }

    // 2. If ADMIN_PUBLIC_URL is configured and NOT the outdated vercel domain
    if (env.ADMIN_PUBLIC_URL && env.ADMIN_PUBLIC_URL.trim() && !env.ADMIN_PUBLIC_URL.includes('cortex-admin-two.vercel.app')) {
        const clean = env.ADMIN_PUBLIC_URL.trim().replace(/\/+$/, '');
        return clean.startsWith('http') ? clean : `https://${clean}`;
    }

    // 3. Fallback strictly to canonical production admin domain
    return 'https://admin.cortexco.in';
}

export type OAuthQueryFn = (sql: string, params?: any[]) => Promise<any>;

export function createOAuthRouter(deps?: { queryFn?: OAuthQueryFn }): Router {
    const router = Router();
    const queryFn: OAuthQueryFn = deps?.queryFn ?? ((sql: string, params?: any[]) => pool.query(sql, params));

    // Helper to validate license key
    async function validateLicense(licenseKey: string): Promise<{ valid: boolean; clientId?: string; error?: string }> {
        if (!licenseKey) {
            return { valid: false, error: 'License key is required' };
        }
        const [rows] = await queryFn(
            'SELECT id, client_id, status, expiry_date FROM licenses WHERE license_key = ?',
            [licenseKey.trim()]
        ) as [RowDataPacket[], any];
        if (!rows || rows.length === 0) {
            return { valid: false, error: 'License key not found' };
        }
        const license = rows[0];
        if (!license) {
            return { valid: false, error: 'License record not found' };
        }
        if (license.status !== 'active') {
            return { valid: false, error: `License is ${license.status}. Please renew your license.` };
        }
        if (license.expiry_date && new Date(license.expiry_date).getTime() < Date.now()) {
            return { valid: false, error: 'License has expired.' };
        }
        return { valid: true, clientId: license.client_id };
    }

// 0. GET /api/oauth/connectors - Return all client connectors for Admin Console (Admin only)
router.get('/connectors', requireAdmin, async (req: Request, res: Response) => {
    try {
        const [rows]: any = await queryFn(`
            SELECT cc.id, cc.client_id, cc.license_key, cc.provider, cc.status,
                   cc.account_name, cc.account_email, cc.account_id, cc.scopes,
                   cc.webhook_url, cc.connected_at, cc.updated_at,
                   c.name as client_name, c.email as client_email
            FROM client_connectors cc
            LEFT JOIN clients c ON cc.client_id = c.id
            ORDER BY cc.connected_at DESC
        `);
        return res.json({ success: true, data: rows });
    } catch (err: any) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// 1. GET /api/oauth/:provider/authorize (and /start alias)
router.get(['/:provider/authorize', '/:provider/start'], async (req: Request, res: Response) => {
    try {
        const rawProvider = String(req.params.provider || '').toLowerCase();
        if (!isSupportedProvider(rawProvider)) {
            return res.status(400).json({ success: false, error: `Unsupported provider: ${rawProvider}` });
        }
        const provider: OAuthProvider = rawProvider;

        const rawLicenseKey = (req.query.license_key as string) || (req.query.licenseKey as string) || '';
        const licenseKey = typeof rawLicenseKey === 'string' ? rawLicenseKey.trim() : '';
        if (!licenseKey || licenseKey.length > 128) {
            return res.status(400).json({ success: false, error: 'Valid license_key is required' });
        }
        const returnUrl = sanitizeReturnUrl(req.query.return_url || req.query.returnUrl);

        // 1. Verify Client License
        const licenseCheck = await validateLicense(licenseKey);
        if (!licenseCheck.valid || !licenseCheck.clientId) {
            return res.status(403).json({
                success: false,
                error: licenseCheck.error || 'Invalid Cortex license'
            });
        }

        // 2. Determine provider credentials from Cortex-admin environment
        let clientId = '';
        if (provider === 'github') clientId = env.GITHUB_CLIENT_ID || process.env.GITHUB_CLIENT_ID || '';
        if (provider === 'slack') clientId = env.SLACK_CLIENT_ID || process.env.SLACK_CLIENT_ID || '';
        if (provider === 'jira') clientId = env.JIRA_CLIENT_ID || process.env.JIRA_CLIENT_ID || '';
        if (provider === 'clickup') clientId = env.CLICKUP_CLIENT_ID || process.env.CLICKUP_CLIENT_ID || '';

        if (!clientId) {
            return res.status(500).json({
                success: false,
                error: `OAuth credentials for ${provider.toUpperCase()} are not yet configured on Cortex-Admin server. Please configure ${provider.toUpperCase()}_CLIENT_ID and ${provider.toUpperCase()}_CLIENT_SECRET.`
            });
        }

        cleanExpired();
        enforceMapCapacity(authStates);

        const state = crypto.randomBytes(24).toString('hex');
        authStates.set(state, {
            provider,
            licenseKey,
            clientId: licenseCheck.clientId,
            returnUrl,
            createdAt: Date.now()
        });

        const baseUrl = getBaseUrl(req);
        const callbackUrl = `${baseUrl}/api/oauth/${provider}/callback`;

        let redirectUrl = '';
        if (provider === 'github') {
            const scopes = encodeURIComponent('repo read:org user:email read:user');
            redirectUrl = `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(callbackUrl)}&scope=${scopes}&state=${encodeURIComponent(state)}`;
        } else if (provider === 'slack') {
            const botScopes = encodeURIComponent('channels:read,channels:join,channels:history,groups:read,groups:history,users:read,users:read.email,team:read');
            redirectUrl = `https://slack.com/oauth/v2/authorize?client_id=${encodeURIComponent(clientId)}&scope=${botScopes}&redirect_uri=${encodeURIComponent(callbackUrl)}&state=${encodeURIComponent(state)}`;
        } else if (provider === 'jira') {
            const scopes = encodeURIComponent('read:jira-work read:jira-user manage:jira-webhook offline_access read:me');
            redirectUrl = `https://auth.atlassian.com/authorize?audience=api.atlassian.com&client_id=${encodeURIComponent(clientId)}&scope=${scopes}&redirect_uri=${encodeURIComponent(callbackUrl)}&state=${encodeURIComponent(state)}&response_type=code&prompt=consent`;
        } else if (provider === 'clickup') {
            redirectUrl = buildClickUpAuthorizeUrl(clientId, callbackUrl, state);
        }

        return res.redirect(redirectUrl);
    } catch (err: any) {
        console.error('[OAuthBroker] Authorize error:', err);
        return res.status(500).json({ success: false, error: err?.message });
    }
});

// 2. GET /api/oauth/:provider/callback
router.get('/:provider/callback', async (req: Request, res: Response) => {
    try {
        const rawProvider = String(req.params.provider || '').toLowerCase();
        if (!isSupportedProvider(rawProvider)) {
            return renderBridgeHtml(res, {
                success: false,
                provider: rawProvider,
                error: `Unsupported OAuth provider: ${rawProvider}`,
                returnUrl: 'http://localhost:5173'
            });
        }
        const provider: OAuthProvider = rawProvider;
        const code = (req.query.code as string) || '';
        const state = (req.query.state as string) || '';
        const error = (req.query.error as string) || (req.query.error_description as string);

        const stateInfo = state ? authStates.get(state) : undefined;
        const returnUrl = stateInfo?.returnUrl || 'http://localhost:5173';

        if (error) {
            console.error(`[OAuthBroker] Provider error from ${provider}:`, error);
            return renderBridgeHtml(res, {
                success: false,
                provider,
                error: `Authorization cancelled or denied: ${error}`,
                returnUrl
            });
        }

        if (!code || !stateInfo || stateInfo.provider !== provider) {
            return renderBridgeHtml(res, {
                success: false,
                provider,
                error: 'Invalid or expired OAuth state session. Please try again.',
                returnUrl
            });
        }

        authStates.delete(state);

        // Re-verify license is still active and non-expired at callback time
        const callbackLicenseCheck = await validateLicense(stateInfo.licenseKey);
        if (!callbackLicenseCheck.valid) {
            return renderBridgeHtml(res, {
                success: false,
                provider,
                error: callbackLicenseCheck.error || 'License is no longer active.',
                returnUrl
            });
        }

        const baseUrl = getBaseUrl(req);
        const callbackUrl = `${baseUrl}/api/oauth/${provider}/callback`;

        // 3. Exchange Code with Provider
        let accessToken = '';
        let refreshToken: string | null = null;
        let expiresAt: Date | null = null;
        let accountId = '';
        let accountName = 'Connected Account';
        let accountEmail = '';
        let scopes: string[] = [];
        let ticketMetadata: any = {};

        if (provider === 'github') {
            const clientId = env.GITHUB_CLIENT_ID || process.env.GITHUB_CLIENT_ID || '';
            const clientSecret = env.GITHUB_CLIENT_SECRET || process.env.GITHUB_CLIENT_SECRET || '';

            const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: callbackUrl })
            });
            const tokenData = (await tokenRes.json()) as any;
            if (tokenData.error || !tokenData.access_token) {
                throw new Error(tokenData.error_description || tokenData.error || 'Failed to exchange GitHub code');
            }
            accessToken = tokenData.access_token;
            if (tokenData.refresh_token) {
                refreshToken = tokenData.refresh_token;
            }
            if (tokenData.expires_in) {
                expiresAt = new Date(Date.now() + tokenData.expires_in * 1000);
            }
            scopes = tokenData.scope ? tokenData.scope.split(/[\s,]+/).map((s: string) => s.trim()).filter(Boolean) : [];

            // Fetch GitHub profile
            try {
                const uRes = await fetch('https://api.github.com/user', {
                    headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'Cortex-Admin/1.0' }
                });
                if (uRes.ok) {
                    const uData = (await uRes.json()) as any;
                    accountId = String(uData.id);
                    accountName = uData.name || uData.login || 'GitHub User';
                    accountEmail = uData.email || '';
                }
            } catch (uErr: any) {
                console.warn('[OAuthBroker] Could not fetch user profile:', uErr?.message);
            }

            // Fallback: If user's public email is private/null, fetch primary verified email via /user/emails
            if (!accountEmail) {
                try {
                    const eRes = await fetch('https://api.github.com/user/emails', {
                        headers: { Authorization: `Bearer ${accessToken}`, 'User-Agent': 'Cortex-Admin/1.0' }
                    });
                    if (eRes.ok) {
                        const emails = (await eRes.json()) as any[];
                        if (Array.isArray(emails) && emails.length > 0) {
                            const primary = emails.find((e) => e.primary && e.verified) || emails.find((e) => e.verified) || emails[0];
                            if (primary?.email) {
                                accountEmail = primary.email;
                            }
                        }
                    }
                } catch (eErr: any) {
                    console.warn('[OAuthBroker] Could not fetch user emails:', eErr?.message);
                }
            }
        } else if (provider === 'slack') {
            const clientId = env.SLACK_CLIENT_ID || process.env.SLACK_CLIENT_ID || '';
            const clientSecret = env.SLACK_CLIENT_SECRET || process.env.SLACK_CLIENT_SECRET || '';

            const formData = new URLSearchParams();
            formData.append('client_id', clientId);
            formData.append('client_secret', clientSecret);
            formData.append('code', code);
            formData.append('redirect_uri', callbackUrl);

            const tokenRes = await fetch('https://slack.com/api/oauth.v2.access', {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: formData.toString()
            });
            const tokenData = (await tokenRes.json()) as any;
            if (!tokenData.ok) {
                throw new Error(tokenData.error || 'Failed to exchange Slack code');
            }
            accessToken = tokenData.access_token;
            accountName = tokenData.team?.name || 'Slack Team';
            accountId = tokenData.team?.id || '';
            scopes = tokenData.scope ? tokenData.scope.split(',').map((s: string) => s.trim()) : [];
        } else if (provider === 'jira') {
            const clientId = env.JIRA_CLIENT_ID || process.env.JIRA_CLIENT_ID || '';
            const clientSecret = env.JIRA_CLIENT_SECRET || process.env.JIRA_CLIENT_SECRET || '';

            const tokenRes = await fetch('https://auth.atlassian.com/oauth/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({
                    grant_type: 'authorization_code',
                    client_id: clientId,
                    client_secret: clientSecret,
                    code,
                    redirect_uri: callbackUrl
                })
            });
            const tokenData = (await tokenRes.json()) as any;
            if (tokenData.error || !tokenData.access_token) {
                throw new Error(tokenData.error_description || tokenData.error || 'Failed to exchange Jira code');
            }
            accessToken = tokenData.access_token;
            refreshToken = tokenData.refresh_token || null;
            if (tokenData.expires_in) {
                expiresAt = new Date(Date.now() + tokenData.expires_in * 1000);
            }
            scopes = tokenData.scope ? tokenData.scope.split(' ') : [];

            // 1. Fetch user identity profile (/me) for authentic verified email
            try {
                const meRes = await fetch('https://api.atlassian.com/me', {
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        Accept: 'application/json'
                    }
                });
                if (meRes.ok) {
                    const meData = (await meRes.json()) as any;
                    if (meData.email) accountEmail = meData.email;
                    if (meData.name) accountName = meData.name;
                    if (meData.account_id) accountId = meData.account_id;
                }
            } catch (meErr: any) {
                console.warn('[OAuthBroker] Could not fetch Atlassian /me user profile:', meErr?.message);
            }

            // 2. Fetch accessible resources for site and Cloud ID
            let cloudId = '';
            let siteName = '';
            let siteUrl = '';
            try {
                const resRes = await fetch('https://api.atlassian.com/oauth/token/accessible-resources', {
                    headers: {
                        Authorization: `Bearer ${accessToken}`,
                        Accept: 'application/json'
                    }
                });
                if (resRes.ok) {
                    const resources = (await resRes.json()) as any[];
                    if (resources && resources.length > 0) {
                        const primary = resources[0];
                        cloudId = primary.id;
                        siteName = primary.name || 'Jira Cloud';
                        siteUrl = primary.url || '';
                        if (!accountId) accountId = cloudId;
                        accountName = accountName ? `${accountName} (${siteName})` : siteName;
                    }
                }
            } catch (rErr: any) {
                console.warn('[OAuthBroker] Could not fetch Atlassian accessible resources:', rErr?.message);
            }

            if (cloudId) accountId = cloudId;
            ticketMetadata = { cloudId, siteName, siteUrl };
        } else if (provider === 'clickup') {
            const clientId = env.CLICKUP_CLIENT_ID || process.env.CLICKUP_CLIENT_ID || '';
            const clientSecret = env.CLICKUP_CLIENT_SECRET || process.env.CLICKUP_CLIENT_SECRET || '';
            const cuResult = await exchangeClickUpCode({
                clientId,
                clientSecret,
                code
            });
            accessToken = cuResult.accessToken;
            refreshToken = cuResult.refreshToken;
            expiresAt = cuResult.expiresAt;
            accountId = cuResult.accountId;
            accountName = cuResult.accountName;
            accountEmail = cuResult.accountEmail;
            scopes = cuResult.scopes;
            ticketMetadata = cuResult.metadata;
        }

        // 4. Sync status into MySQL client_connectors
        try {
            const connectorId = snowflake.nextID().toString();
            await queryFn(
                `INSERT INTO client_connectors (
                    id, client_id, license_key, provider, status, 
                    account_name, account_email, account_id, scopes, connected_at, updated_at
                )
                VALUES (?, ?, ?, ?, 'connected', ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
                ON DUPLICATE KEY UPDATE 
                    status = 'connected',
                    account_name = VALUES(account_name),
                    account_email = VALUES(account_email),
                    account_id = VALUES(account_id),
                    scopes = VALUES(scopes),
                    updated_at = CURRENT_TIMESTAMP`,
                [
                    connectorId,
                    stateInfo.clientId,
                    stateInfo.licenseKey,
                    provider,
                    accountName,
                    accountEmail,
                    accountId,
                    JSON.stringify(scopes)
                ]
            );
        } catch (dbErr: any) {
            console.error('[OAuthBroker] Error upserting client_connectors:', dbErr?.message);
        }

        // 5. Generate short-lived claim ticket (60s TTL)
        cleanExpired();
        enforceMapCapacity(claimTickets);
        const ticket = `cortex_ticket_${crypto.randomBytes(32).toString('hex')}`;
        claimTickets.set(ticket, {
            ticket,
            licenseKey: stateInfo.licenseKey,
            provider,
            accessToken,
            refreshToken,
            expiresAt,
            scopes,
            accountId,
            accountName,
            accountEmail,
            metadata: ticketMetadata,
            signingSecret: provider === 'slack' ? (env.SLACK_SIGNING_SECRET || process.env.SLACK_SIGNING_SECRET || process.env.SLACK_SECRET || null) : null,
            createdAt: Date.now()
        });

        // 6. Return Bridge HTML with ticket handoff
        return renderBridgeHtml(res, {
            success: true,
            provider,
            ticket,
            accountName,
            returnUrl
        });
    } catch (err: any) {
        console.error('[OAuthBroker] Callback exchange error:', err);
        return renderBridgeHtml(res, {
            success: false,
            provider: String(req.params.provider || ''),
            error: err?.message || 'Token exchange failed',
            returnUrl: 'http://localhost:5173'
        });
    }
});

// 3. POST /api/oauth/claim (Called by client backend to securely claim the token)
router.post('/claim', async (req: Request, res: Response) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
        const { ticket, license_key } = req.body ?? {};
        if (typeof ticket !== 'string' || typeof license_key !== 'string' || !ticket.trim() || !license_key.trim()) {
            return res.status(400).json({ success: false, error: 'ticket and license_key are required' });
        }

        const cleanTicket = ticket.trim();
        const cleanLicenseKey = license_key.trim();
        if (!cleanTicket.startsWith('cortex_ticket_') || cleanTicket.length > 128 || cleanLicenseKey.length > 128) {
            return res.status(400).json({ success: false, error: 'Invalid ticket or license_key format' });
        }

        cleanExpired();

        const claimInfo = claimTickets.get(cleanTicket);
        if (!claimInfo) {
            return res.status(404).json({ success: false, error: 'Ticket not found or has expired. Please authorize again.' });
        }

        if (!timingSafeStringEqual(claimInfo.licenseKey, cleanLicenseKey)) {
            return res.status(403).json({ success: false, error: 'Ticket does not match the provided license key.' });
        }

        const claimLicenseCheck = await validateLicense(cleanLicenseKey);
        if (!claimLicenseCheck.valid) {
            claimTickets.delete(cleanTicket);
            return res.status(403).json({ success: false, error: claimLicenseCheck.error || 'License is no longer active.' });
        }

        // Single-use: Burn the ticket immediately!
        claimTickets.delete(cleanTicket);

        return res.json({
            success: true,
            provider: claimInfo.provider,
            accessToken: claimInfo.accessToken,
            refreshToken: claimInfo.refreshToken || null,
            expiresAt: claimInfo.expiresAt || null,
            scopes: claimInfo.scopes,
            accountId: claimInfo.accountId,
            accountName: claimInfo.accountName,
            accountEmail: claimInfo.accountEmail,
            cloudId: claimInfo.metadata?.cloudId || claimInfo.accountId,
            teamId: claimInfo.metadata?.teamId || undefined,
            teamName: claimInfo.metadata?.teamName || undefined,
            signingSecret: claimInfo.signingSecret || null,
            metadata: claimInfo.metadata || {}
        });
    } catch (err: any) {
        console.error('[OAuthBroker] Claim error:', err);
        return res.status(500).json({ success: false, error: err?.message });
    }
});

// 4. POST /api/oauth/disconnect (Called when client disconnects tool)
router.post('/disconnect', async (req: Request, res: Response) => {
    try {
        const { license_key, provider } = req.body ?? {};
        if (typeof license_key !== 'string' || typeof provider !== 'string' || !license_key.trim() || !provider.trim()) {
            return res.status(400).json({ success: false, error: 'license_key and provider are required' });
        }

        const cleanProvider = provider.trim().toLowerCase();
        if (!isSupportedProvider(cleanProvider)) {
            return res.status(400).json({ success: false, error: `Unsupported provider: ${cleanProvider}` });
        }

        await queryFn(
            'UPDATE client_connectors SET status = "disconnected", updated_at = CURRENT_TIMESTAMP WHERE license_key = ? AND provider = ?',
            [license_key.trim(), cleanProvider]
        );

        return res.json({ success: true, message: `Disconnected ${cleanProvider} for license` });
    } catch (err: any) {
        console.error('[OAuthBroker] Disconnect error:', err);
        return res.status(500).json({ success: false, error: err?.message });
    }
});

// 4.5. POST /api/oauth/client-webhook (Client registers or overwrites active tunnel/webhook URL)
router.post('/client-webhook', async (req: Request, res: Response) => {
    try {
        const { license_key, webhook_url, provider, account_id } = req.body ?? {};
        if (typeof license_key !== 'string' || typeof webhook_url !== 'string' || !license_key.trim() || !webhook_url.trim()) {
            return res.status(400).json({ success: false, error: 'license_key and webhook_url are required' });
        }

        const cleanUrl = validateWebhookUrl(webhook_url);
        if (!cleanUrl) {
            return res.status(400).json({ success: false, error: 'Invalid webhook_url: must be an https:// URL (or http://localhost)' });
        }

        const cleanProvider = typeof provider === 'string' && provider.trim() ? provider.trim().toLowerCase() : '';
        if (cleanProvider && !isSupportedProvider(cleanProvider)) {
            return res.status(400).json({ success: false, error: `Unsupported provider: ${cleanProvider}` });
        }

        const cleanAccountId = typeof account_id === 'string' ? account_id.trim().slice(0, 255) : '';

        // Verify valid active, non-expired license
        const licenseCheck = await validateLicense(license_key.trim());
        if (!licenseCheck.valid) {
            return res.status(403).json({ success: false, error: licenseCheck.error || 'Invalid or expired license key' });
        }

        if (cleanProvider) {
            await queryFn(
                `UPDATE client_connectors 
                 SET webhook_url = ?, 
                     account_id = COALESCE(NULLIF(?, ''), account_id),
                     updated_at = CURRENT_TIMESTAMP 
                 WHERE license_key = ? AND provider = ?`,
                [cleanUrl, cleanAccountId, license_key.trim(), cleanProvider]
            );
        } else {
            await queryFn(
                'UPDATE client_connectors SET webhook_url = ?, updated_at = CURRENT_TIMESTAMP WHERE license_key = ?',
                [cleanUrl, license_key.trim()]
            );
        }

        console.log(`[OAuthBroker] Overwrote client webhook URL for license ${license_key.trim()} (${cleanProvider || 'all'}): ${cleanUrl}`);
        return res.json({ success: true, message: 'Client webhook URL updated successfully', webhook_url: cleanUrl });
    } catch (err: any) {
        console.error('[OAuthBroker] Error updating client webhook:', err);
        return res.status(500).json({ success: false, error: err?.message });
    }
});


// 5. POST /api/oauth/:provider/refresh (Token rotation for background operations & continuous sync)
router.post('/:provider/refresh', async (req: Request, res: Response) => {
    try {
        const provider = req.params.provider as 'github' | 'slack' | 'jira';
        const { license_key, refresh_token } = req.body;

        if (!license_key || !refresh_token) {
            return res.status(400).json({ success: false, error: 'license_key and refresh_token are required' });
        }

        // Verify client license
        const licenseCheck = await validateLicense(license_key);
        if (!licenseCheck.valid) {
            return res.status(403).json({ success: false, error: licenseCheck.error || 'Invalid license key' });
        }

        if (provider === 'jira') {
            const clientId = env.JIRA_CLIENT_ID || process.env.JIRA_CLIENT_ID || '';
            const clientSecret = env.JIRA_CLIENT_SECRET || process.env.JIRA_CLIENT_SECRET || '';

            if (!clientId || !clientSecret) {
                return res.status(500).json({ success: false, error: 'Jira OAuth credentials not configured on Cortex-Admin' });
            }

            const tokenRes = await fetch('https://auth.atlassian.com/oauth/token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({
                    grant_type: 'refresh_token',
                    client_id: clientId,
                    client_secret: clientSecret,
                    refresh_token: refresh_token.trim()
                })
            });

            const tokenData = (await tokenRes.json()) as any;
            if (!tokenRes.ok || !tokenData.access_token) {
                return res.status(tokenRes.status || 400).json({
                    success: false,
                    error: tokenData.error || 'Failed to refresh Jira token',
                    error_description: tokenData.error_description || 'Invalid grant'
                });
            }

            return res.json({
                success: true,
                provider: 'jira',
                accessToken: tokenData.access_token,
                refreshToken: tokenData.refresh_token || refresh_token,
                expiresIn: tokenData.expires_in || 3600
            });
        }

        if (provider === 'github') {
            const clientId = env.GITHUB_CLIENT_ID || process.env.GITHUB_CLIENT_ID || '';
            const clientSecret = env.GITHUB_CLIENT_SECRET || process.env.GITHUB_CLIENT_SECRET || '';

            if (!clientId || !clientSecret) {
                return res.status(500).json({ success: false, error: 'GitHub OAuth credentials not configured on Cortex-Admin' });
            }

            const tokenRes = await fetch('https://github.com/login/oauth/access_token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({
                    grant_type: 'refresh_token',
                    client_id: clientId,
                    client_secret: clientSecret,
                    refresh_token: refresh_token.trim()
                })
            });

            const tokenData = (await tokenRes.json()) as any;
            if (!tokenRes.ok || !tokenData.access_token) {
                return res.status(tokenRes.status || 400).json({
                    success: false,
                    error: tokenData.error || 'Failed to refresh GitHub token',
                    error_description: tokenData.error_description || 'Invalid grant'
                });
            }

            return res.json({
                success: true,
                provider: 'github',
                accessToken: tokenData.access_token,
                refreshToken: tokenData.refresh_token || refresh_token,
                expiresIn: tokenData.expires_in || 28800
            });
        }

        return res.status(400).json({ success: false, error: `Provider ${provider} does not support broker token refresh` });
    } catch (err: any) {
        console.error('[OAuthBroker] Refresh error:', err);
        return res.status(500).json({ success: false, error: err?.message });
    }
});

    return router;
}

export const oauthRouter = createOAuthRouter();

function escapeBridgeHtml(str: string): string {
    return str
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

// Bridge HTML renderer for popup / browser redirection
function renderBridgeHtml(
    res: Response,
    opts: { success: boolean; provider: string; ticket?: string; accountName?: string; error?: string; returnUrl: string }
) {
    const { success, provider, ticket, accountName, error, returnUrl } = opts;
    const cleanProvider = escapeBridgeHtml((provider || '').toUpperCase());
    const safeAccountName = escapeBridgeHtml(accountName || '');
    const safeError = escapeBridgeHtml(error || 'An error occurred during authorization.');
    const safeReturnUrl = sanitizeReturnUrl(returnUrl);
    const hasExplicitReturnUrl = Boolean(returnUrl && returnUrl !== 'http://localhost:5173');
    const targetOrigin = hasExplicitReturnUrl ? new URL(safeReturnUrl).origin : '*';
    const nonce = crypto.randomBytes(16).toString('base64');

    res.setHeader(
        'Content-Security-Policy',
        `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');

    const scriptPayload = safeJsonForScript({
        type: success ? 'CORTEX_OAUTH_TICKET' : 'CORTEX_OAUTH_ERROR',
        provider: provider || '',
        ticket: ticket || '',
        error: error || ''
    });

    return res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <meta charset="utf-8">
            <meta name="referrer" content="no-referrer">
            <title>${success ? `${cleanProvider} Connected` : 'Connection Failed'}</title>
            <style nonce="${nonce}">
                body {
                    background: #090d16;
                    color: #f8fafc;
                    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    height: 100vh;
                    margin: 0;
                }
                .card {
                    background: #111827;
                    border: 1px solid ${success ? '#22c55e' : '#ef4444'};
                    padding: 36px;
                    border-radius: 16px;
                    text-align: center;
                    max-width: 440px;
                    box-shadow: 0 25px 50px -12px rgba(0, 0, 0, 0.5);
                }
                .icon {
                    width: 56px;
                    height: 56px;
                    background: ${success ? 'rgba(34, 197, 94, 0.15)' : 'rgba(239, 68, 68, 0.15)'};
                    color: ${success ? '#22c55e' : '#ef4444'};
                    border-radius: 50%;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    font-size: 28px;
                    margin: 0 auto 18px;
                }
                h2 { margin: 0 0 8px; font-size: 20px; }
                p { color: #94a3b8; font-size: 14px; margin: 0 0 24px; line-height: 1.5; }
                .btn {
                    background: #6366f1;
                    color: #fff;
                    border: none;
                    padding: 10px 24px;
                    border-radius: 8px;
                    font-weight: 600;
                    cursor: pointer;
                }
            </style>
        </head>
        <body>
            <div class="card">
                <div class="icon">${success ? '✓' : '✕'}</div>
                <h2>${success ? `${cleanProvider} Authorized!` : 'Authorization Failed'}</h2>
                <p>${success ? `Successfully authorized ${safeAccountName || cleanProvider}. Returning to Cortex...` : safeError}</p>
                <button class="btn" id="btn-return-app" type="button">Return to App</button>
            </div>
            <script nonce="${nonce}">
                (function () {
                    const payload = ${scriptPayload};
                    const safeReturnUrl = ${safeJsonForScript(safeReturnUrl)};
                    const targetOrigin = ${safeJsonForScript(targetOrigin)};
                    const isSuccess = ${safeJsonForScript(success)};

                    function proceed() {
                        if (window.opener) {
                            window.opener.postMessage(payload, targetOrigin);
                            window.close();
                        } else {
                            const target = new URL(safeReturnUrl);
                            if (isSuccess && payload.ticket) {
                                target.searchParams.set('claim_ticket', payload.ticket);
                            }
                            target.searchParams.set('provider', payload.provider);
                            if (payload.error) {
                                target.searchParams.set('error', payload.error);
                            }
                            window.location.href = target.toString();
                        }
                    }

                    const btn = document.getElementById('btn-return-app');
                    if (btn) btn.addEventListener('click', proceed);
                    setTimeout(proceed, 1000);
                })();
            </script>
        </body>
        </html>
    `);
}
